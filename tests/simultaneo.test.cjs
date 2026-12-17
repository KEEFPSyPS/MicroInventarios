/* ===========================================================================
 * tests/simultaneo.test.cjs — Edición SIMULTÁNEA del mismo folio (emulador).
 * ---------------------------------------------------------------------------
 * Dos DISPOSITIVOS de la MISMA cuenta autorizada editan el mismo folio a la vez.
 * Se usa el emulador de Firestore con las reglas REALES (firestore.rules) y la
 * política de fusión REAL (fusion.js). Es el escenario que en producción perdería
 * datos con el antiguo setDoc().
 *
 * USUARIO ÚNICO: la plataforma solo habilita refaccionariahepa@gmail.com. El
 * trabajo simultáneo sigue siendo real (la misma persona con el móvil y la
 * computadora, o dos pestañas), así que los dos clientes usan ESE correo con
 * `uid` distintos: son dos sesiones del mismo usuario, no dos usuarios. Así se
 * conserva intacta toda la cobertura de fusión concurrente sin romper la regla
 * de correo único.
 *
 * EJECUCIÓN:
 *   npm run test:rules
 *   # equivale a:
 *   firebase emulators:exec --only firestore "node --test tests/simultaneo.test.cjs"
 *
 * CASOS CUBIERTOS (los exigidos para el trabajo en dos dispositivos):
 *   1. Partidas DISTINTAS: cada dispositivo toca su propia fila → no se pierde ninguna.
 *   2. La MISMA partida: ganan los números más recientes.
 *  2b. Campos DISTINTOS de la MISMA partida (recib de uno, realPV/realBR del otro):
 *      se conservan los dos cambios, porque un vacío nunca pisa un dato capturado.
 *   3. ALTAS simultáneas: una fila nueva de cada lado sobrevive.
 *   4. BAJA contra EDICIÓN: gana la acción más reciente.
 *   5. ESTADO VIEJO contra NUEVO: el `paso` no retrocede.
 *   6. El guardado NUNCA copia `actualizadoEn` ni `rev` del documento LEÍDO.
 * ======================================================================== */
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  initializeTestEnvironment,
  assertSucceeds
} = require("@firebase/rules-unit-testing");
const { doc, setDoc, getDoc, runTransaction, serverTimestamp } = require("firebase/firestore");

/* fusion.js es un módulo ES; se importa en dinámico (este archivo es CJS). */
let fusionar, asignarPids, marcarBorrada, cronoADocumento;

const PROJECT_ID = "microinventarios-simultaneo-test";

/* EL ÚNICO CORREO AUTORIZADO (firestore.rules:esUsuarioAutorizado). Los dos
   «clientes» de las pruebas son dos SESIONES/DISPOSITIVOS de esa misma cuenta:
   mismo correo, `uid` distinto (cada dispositivo tiene su propia sesión). */
const CUENTA = "refaccionariahepa@gmail.com";
const ANA = CUENTA;
const BETO = CUENTA;

let entorno;

before(async () => {
  ({ fusionar, asignarPids, marcarBorrada } = await import("../fusion.js"));
  ({ cronoADocumento } = await import("../crono.js"));
  entorno = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: fs.readFileSync(path.join(__dirname, "..", "firestore.rules"), "utf8"),
      host: "127.0.0.1",
      port: 8080
    }
  });
});

after(async () => {
  if (entorno) await entorno.cleanup();
});

beforeEach(async () => {
  if (entorno) await entorno.clearFirestore();
});

/* Cliente autenticado (una cuenta por "dispositivo"). */
const cliente = (uid, email) =>
  entorno.authenticatedContext(uid, { email, email_verified: true }).firestore();

/* Siembra el documento inicial sin pasar por las reglas (para preparar el estado). */
async function sembrar(datos) {
  await entorno.withSecurityRulesDisabled(async (c) => {
    await setDoc(doc(c.firestore(), "auditorias", datos.id), datos);
  });
}

/* --- La MISMA función de guardado que usa app.js (store.save()):
   lectura + fusión + escritura dentro de UNA transacción. Aquí se replica para
   probarla contra el emulador real, incluida la parte que NO debe copiar sellos. */
async function guardar(db, local, sello) {
  await assertSucceeds(
    runTransaction(db, async (tx) => {
      const ref = doc(db, "auditorias", local.id);
      const snap = await tx.get(ref);
      const remoto = snap.exists() ? snap.data() : null;
      const docFinal = fusionar(remoto, local, sello);
      docFinal.actualizadoEn = serverTimestamp();
      docFinal.partidas = asignarPids(docFinal.partidas).map((p) => {
        const copia = Object.assign({}, p);
        delete copia._t;
        delete copia._m;
        return copia;
      });
      delete docFinal._m;
      delete docFinal._fb;
      /* Firestore no admite arrays anidados: los tramos del cronómetro viajan
         como mapas { i, f } (ver crono.js:cronoADocumento / fusion.js:firmar). */
      if (docFinal.crono != null) docFinal.crono = cronoADocumento(docFinal.crono);
      tx.set(ref, docFinal);
    })
  );
}

/* Documento base válido según las reglas (contenidoValido()). */
function base(id, uid, email, over = {}) {
  return {
    id,
    uid,
    email,
    fecha: "2026-06-10",
    proveedor: "Proveedor SA",
    folio: id,
    verificador: "Ana",
    paso: 3,
    creado: 1700000000000,
    actualizado: hace(1),
    actualizadoEn: hace(1),
    actualizadoPor: email,
    rev: 1,
    partidas: [{ pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "8", realPV: "4", realBR: "4", real: "8" }],
    ...over
  };
}

const leer = (db, id) => getDoc(doc(db, "auditorias", id)).then((s) => s.data());
const partida = (datos, pid) => (datos.partidas || []).find((p) => p.pid === pid);

/* Marcas de tiempo COHERENTES con el reloj real: en producción el cliente envía
   `Date.now()` y el servidor sella con su propia hora. Comparar contra fechas de
   2023 mediría mal la recencia porque cualquier guardado del servidor (hoy)
   parecería "más nuevo". Por eso aquí se usan marcas relativas al reloj actual,
   con márgenes amplios (horas) para que el orden sea inequívoco pese al tiempo
   que tarde la prueba en correr. */
const ahora = () => Date.now();
const hace = (horas) => ahora() - horas * 3600000;   /* el "más viejo" */
const dentro = (horas) => ahora() + horas * 3600000; /* el "más nuevo" */

/* ============ 1) Partidas DISTINTAS ============ */
test("dos usuarios editan partidas DISTINTAS: no se pierde ninguna partida", async () => {
  const id = "sim-distintas";
  await sembrar(
    base(id, "u-ana", ANA, {
      rev: 4,
      partidas: [
        { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "8", realPV: "4", realBR: "4", real: "8" },
        { pid: "p2", codigo: "B2", desc: "Dos", fact: "5", recib: "5", realPV: "5", realBR: "", real: "5" }
      ]
    })
  );
  const ana = cliente("u-ana", ANA);
  const beto = cliente("u-beto", BETO);

  /* Ana AGREGA una partida nueva (p3) y Beto AGREGA otra (p4) partiendo los dos de
     un estado que ignora al del otro. Ninguna de las dos altas puede perderse. */
  const estadoAna = base(id, "u-ana", ANA, {
    actualizado: dentro(1),
    actualizadoEn: dentro(1),
    partidas: [
      { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "8", realPV: "4", realBR: "4", real: "8" },
      { pid: "p2", codigo: "B2", desc: "Dos", fact: "5", recib: "5", realPV: "5", realBR: "", real: "5" },
      { pid: "p3", codigo: "A3", desc: "De Ana", fact: "2", recib: "2", realPV: "2", realBR: "", real: "2" }
    ]
  });
  const estadoBeto = base(id, "u-ana", ANA, {
    actualizado: dentro(2),
    actualizadoEn: dentro(2),
    partidas: [
      { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "8", realPV: "4", realBR: "4", real: "8" },
      { pid: "p2", codigo: "B2", desc: "Dos", fact: "5", recib: "5", realPV: "5", realBR: "", real: "5" },
      { pid: "p4", codigo: "B4", desc: "De Beto", fact: "3", recib: "3", realPV: "3", realBR: "", real: "3" }
    ]
  });

  await guardar(ana, estadoAna, { por: ANA, en: dentro(1) });
  await guardar(beto, estadoBeto, { por: BETO, en: dentro(2) });

  const final = await leer(beto, id);
  const pids = final.partidas.map((p) => p.pid).sort();
  assert.deepEqual(
    pids,
    ["p1", "p2", "p3", "p4"],
    "ninguna partida se pierde: ni las del otro usuario ni las de uno mismo"
  );
  assert.equal(final.partidas.length, 4, "el folio conserva las cuatro partidas");
});

/* ============ 2) La MISMA partida ============ */
test("dos usuarios editan la MISMA partida: gana el guardado más reciente", async () => {
  const id = "sim-misma";
  await sembrar(base(id, "u-ana", ANA, { rev: 2 }));

  const ana = cliente("u-ana", ANA);
  const beto = cliente("u-beto", BETO);

  const deAna = base(id, "u-ana", ANA, {
    partidas: [{ pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "6", realPV: "6", realBR: "", real: "6" }]
  });
  const deBeto = base(id, "u-ana", ANA, {
    actualizado: dentro(2),
    actualizadoEn: dentro(2),
    partidas: [{ pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "9", realPV: "2", realBR: "3", real: "5" }]
  });

  await guardar(ana, deAna, { por: ANA, en: dentro(1) });    /* antes */
  await guardar(beto, deBeto, { por: BETO, en: dentro(2) }); /* después */

  const final = await leer(beto, id);
  assert.equal(partida(final, "p1").recib, "9", "gana el conteo del guardado más reciente (Beto)");
  assert.equal(partida(final, "p1").real, "5", "`real` se recalcula de PV+BR");
  assert.equal(final.actualizadoPor, BETO, "el sello de autor es el del último que guardó");
});

/* ============ 2b) CAMPOS DISTINTOS de la MISMA partida ============ */
test("dos usuarios editan campos DISTINTOS de la MISMA partida: se conservan los dos", async () => {
  const id = "sim-campos-distintos";
  /* La partida p1 está sin contar: nadie capturó todavía ni lo recibido ni el real. */
  await sembrar(
    base(id, "u-ana", ANA, {
      rev: 2,
      partidas: [
        { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "", realPV: "", realBR: "", real: "" }
      ]
    })
  );

  const ana = cliente("u-ana", ANA);
  const beto = cliente("u-beto", BETO);

  /* Ana captura lo RECIBIDO (9) y no toca el conteo real. */
  const deAna = base(id, "u-ana", ANA, {
    actualizado: dentro(1),
    actualizadoEn: dentro(1),
    partidas: [
      { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "9", realPV: "", realBR: "", real: "" }
    ]
  });
  /* Beto captura el conteo REAL (PV 5 + BR 4) partiendo de una pantalla que no vio
     lo de Ana: su fila trae `recib` VACÍO. */
  const deBeto = base(id, "u-ana", ANA, {
    actualizado: dentro(2),
    actualizadoEn: dentro(2),
    partidas: [
      { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "", realPV: "5", realBR: "4", real: "9" }
    ]
  });

  await guardar(ana, deAna, { por: ANA, en: dentro(1) });   /* primero Ana */
  await guardar(beto, deBeto, { por: BETO, en: dentro(2) }); /* luego Beto */

  const final = await leer(beto, id);
  const p1 = partida(final, "p1");
  assert.equal(p1.recib, "9", "lo RECIBIDO capturado por Ana sobrevive al guardado de Beto");
  assert.equal(p1.realPV, "5", "el conteo REAL (PV) de Beto se conserva");
  assert.equal(p1.realBR, "4", "y también BR");
  assert.equal(p1.real, "9", "`real` se recalcula de PV+BR");
  assert.equal(final.actualizadoPor, BETO, "el sello de autor es del último que guardó");
  assert.equal(final.rev, 4, "rev avanza una unidad por cada guardado (2 → 3 → 4)");
  assert.equal(final.partidas.length, 1, "no se duplica la partida: es la MISMA fila por `pid`");
});

/* ============ 3) ALTAS simultáneas ============ */
test("dos usuarios dan de alta una partida nueva a la vez: sobreviven las dos", async () => {
  const id = "sim-altas";
  await sembrar(base(id, "u-ana", ANA));

  const ana = cliente("u-ana", ANA);
  const beto = cliente("u-beto", BETO);

  const deAna = base(id, "u-ana", ANA, {
    actualizado: dentro(1),
    actualizadoEn: dentro(1),
    partidas: [
      { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "8", realPV: "4", realBR: "4", real: "8" },
      { pid: "pNuevoAna", codigo: "NA", desc: "Nueva de Ana", fact: "3", recib: "3", realPV: "3", realBR: "", real: "3" }
    ]
  });
  const deBeto = base(id, "u-ana", ANA, {
    actualizado: dentro(2),
    actualizadoEn: dentro(2),
    partidas: [
      { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "8", realPV: "4", realBR: "4", real: "8" },
      { pid: "pNuevoBeto", codigo: "NB", desc: "Nueva de Beto", fact: "4", recib: "4", realPV: "4", realBR: "", real: "4" }
    ]
  });

  await guardar(ana, deAna, { por: ANA, en: dentro(1) });
  await guardar(beto, deBeto, { por: BETO, en: dentro(2) });

  const final = await leer(beto, id);
  const pids = final.partidas.map((p) => p.pid).sort();
  assert.deepEqual(pids, ["p1", "pNuevoAna", "pNuevoBeto"], "las dos altas simultáneas se conservan");
});

/* ============ 4) BAJA contra EDICIÓN ============ */
test("baja contra edición: gana la acción más reciente", async () => {
  const id = "sim-baja";
  await sembrar(
    base(id, "u-ana", ANA, {
      partidas: [
        { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "8", realPV: "4", realBR: "4", real: "8" },
        { pid: "p2", codigo: "B2", desc: "Dos", fact: "5", recib: "5", realPV: "5", realBR: "", real: "5" }
      ]
    })
  );
  const ana = cliente("u-ana", ANA);
  const beto = cliente("u-beto", BETO);

  /* Beto BORRA p2 a T=3000 (queda registrado en `borradas`). */
  const borrado = base(id, "u-ana", ANA, {
    actualizado: dentro(3),
    actualizadoEn: dentro(3),
    borradas: marcarBorrada([], "p2", dentro(3)),
    partidas: [{ pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "8", realPV: "4", realBR: "4", real: "8" }]
  });
  await guardar(beto, borrado, { por: BETO, en: dentro(3) });

  /* Ana, con una pantalla VIEJA (sin saber del borrado), EDITA p2 a T=2000. */
  const editadoAntes = base(id, "u-ana", ANA, {
    actualizado: dentro(2),
    actualizadoEn: dentro(2),
    partidas: [
      { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "8", realPV: "4", realBR: "4", real: "8" },
      { pid: "p2", codigo: "B2", desc: "Dos", fact: "5", recib: "6", realPV: "6", realBR: "", real: "6", _t: dentro(2) }
    ]
  });
  await guardar(ana, editadoAntes, { por: ANA, en: dentro(2) });

  let final = await leer(beto, id);
  assert.ok(!partida(final, "p2"), "una edición ANTERIOR al borrado NO revive la partida");

  /* Ahora Ana edita p2 DESPUÉS del borrado (T=4000) y la partida se restaura. */
  const editadoDespues = base(id, "u-ana", ANA, {
    actualizado: dentro(4),
    actualizadoEn: dentro(4),
    partidas: [
      { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "8", realPV: "4", realBR: "4", real: "8" },
      { pid: "p2", codigo: "B2", desc: "Dos", fact: "5", recib: "6", realPV: "6", realBR: "", real: "6", _t: dentro(4) }
    ]
  });
  await guardar(ana, editadoDespues, { por: ANA, en: dentro(4) });

  final = await leer(beto, id);
  assert.equal(partida(final, "p2").recib, "6", "una edición POSTERIOR al borrado restaura la partida");
});

/* ============ 5) ESTADO VIEJO contra NUEVO ============ */
test("el paso lo decide quien guarda (retroceso libre) y el folio no se pisa", async () => {
  const id = "sim-viejo";
  /* El documento en Firestore ya va en el PASO 5 con el folio capturado. */
  /* El folio sembrado YA estaba finalizado (paso 5) y la regla de negocio es que
     esa marca se fije al llegar al Paso 5 (app.js/normalizar). Aquí se siembra
     con su marca, como quedaría en producción. */
  await sembrar(base(id, "u-ana", ANA, { paso: 5, folio: "F-REAL", proveedor: "Real SA", rev: 6, finalizadoEn: hace(2) }));
  /* La primera escritura de la escena (paso 2) tiene que CONSERVAR finalizadoEn:
     por eso el documento local también lo trae, como el cliente que lo abrió. */
  const marcaFin = Date.now() - 2 * 3600000;

  /* Ana abre una pestaña con un estado ANTIGUO en memoria (paso 2, sin proveedor
     ni folio) y guarda. Desde la auditoría del 2026-10 el PASO ya NO se fuerza al
     máximo: volver a un paso anterior es una decisión legítima del usuario (botón
     Anterior / barra de pasos) y debe quedar guardada. Lo que SÍ se conserva es el
     CONTENIDO: un campo capturado no se pisa con un vacío. */
  const viejo = base(id, "u-ana", ANA, {
    paso: 2,
    folio: "",
    proveedor: "",
    finalizadoEn: marcaFin,
    actualizado: hace(5),
    actualizadoEn: hace(5),
    partidas: [{ pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "8", realPV: "4", realBR: "4", real: "8" }]
  });
  const db = cliente("u-ana", ANA);
  await guardar(db, viejo, { por: ANA, en: hace(5) });

  const final = await leer(db, id);
  assert.equal(final.paso, 2, "el paso guardado es el que eligió el usuario (2), no el máximo (5)");
  assert.equal(final.folio, "F-REAL", "un campo capturado NO se pisa con un vacío del estado viejo");
  assert.equal(final.proveedor, "Real SA", "el proveedor capturado se conserva");
  assert.equal(partida(final, "p1").recib, "8", "la partida del estado viejo sigue siendo válida");
  /* La marca de finalización NO se pierde al retroceder: es la referencia de la
     purga semanal (depuracion.js). */
  assert.ok(final.finalizadoEn > 0, "el folio conserva su marca de finalización tras retroceder");
});

/* ============ 5b) RETROCESO LIBRE DESDE EL PASO 5 ============ */
test("retroceso desde el Paso 5 a CUALQUIER paso anterior queda guardado", async () => {
  const id = "sim-retroceso";
  await sembrar(base(id, "u-ana", ANA, { paso: 5, folio: "F-5", rev: 8 }));
  const db = cliente("u-ana", ANA);

  for (const destino of [1, 2, 3, 4]) {
    /* Lo que hace app.js al pulsar "Anterior" o la barra de pasos: cambia A.paso
       y guarda. La regla `paso is int && paso >= 1 && paso <= 6` lo acepta. */
    const local = base(id, "u-ana", ANA, {
      paso: destino,
      actualizado: hace(1),
      actualizadoEn: hace(1)
    });
    await guardar(db, local, { por: ANA, en: dentro(1) });
    const tras = await leer(db, id);
    assert.equal(tras.paso, destino, "el paso " + destino + " se guarda tal cual (no se revierte al 5)");
  }
});


/* ============ 7) FLUJO DE PANTALLA (BUG 2: PV/BR que "no se deja borrar") =====
   Dos personas en el Paso 4 del MISMO folio, cada una en su dispositivo (relojes
   desfasados +10 / −10 min). Se ejecuta el app.js REAL en un contexto `vm` con un
   DOM mínimo y una "nube" compartida: el test teclea en los inputs (listener
   `input` de la app), corre el autoguardado con su debounce y entrega a cada
   pantalla el documento del servidor por su onSnapshot, como en producción.
   Toda la comunicación entre reinos va por función (nunca por objetos JSON del
   vm), para que la copia del documento sea la que vería el navegador. */
const vm = require("node:vm");

const estado = { doc: null };    /* documento único del folio (sin _m/_fb/_t) */
let reloj = 1700000000000;       /* reloj base; cada cliente suma su desfase */

/* Stubs de Firebase (mismo contexto vm que app.js). */
const stubs = `
const __db = { ruta: "auditorias" };
const initializeApp = () => ({});
const getFirestore = () => __db;
const collection = () => ({});
const getDocs = () => Promise.resolve({ docs: [] });
const deleteDoc = () => Promise.resolve();
const getAuth = () => ({});
const signInWithEmailAndPassword = () => Promise.resolve();
const signOut = () => Promise.resolve();
const onAuthStateChanged = () => {};
const setPersistence = () => Promise.resolve();
const browserLocalPersistence = {}, browserSessionPersistence = {};
const sendEmailVerification = () => Promise.resolve();
const serverTimestamp = () => ({ __st: true });
const doc = (db, id) => ({ ruta: "auditorias/" + id, id: id });
globalThis.runTransaction = async (db, fn) => {
  const tx = {
    get: () => Promise.resolve({ exists: () => !!globalThis.__NUBE.doc, data: () => globalThis.__NUBE.doc }),
    set: (_ref, d) => { globalThis.__NUBE.doc = d; }
  };
  return await fn(tx);
};
const onSnapshot = (ref, cb) => { globalThis.__SNAP = cb; return () => { globalThis.__SNAP = null; }; };
const buscarRegistros = (registros) => (registros || []).map((registro) => ({ registro, partidas: [] }));
const normalizarTexto = (s) => String(s == null ? "" : s).toLowerCase().trim();
const firebaseConfig = { apiKey: "AIzaSyTEST", projectId: "microinventarios-test" };
`;

/* DOM mínimo: ids, más los selectores que usa el Paso 4. */
const dom = `
var __nodos = {};
var __nodo = (id) => { if (__nodos[id]) return __nodos[id]; const n = Object.create(globalThis.__proto);
  n.id = id; __nodos[id] = n; return n; };
var document = {
  activeElement: null,
  getElementById: (id) => globalThis.__nodo(id),
  querySelector: (sel) => { const s = String(sel); const mk = s.match(/data-k="([^"]*)"/);
    if (mk) { const mi = s.match(/data-i="([^"]*)"/); return globalThis.__nodo("q:" + (mi ? "i=" + mi[1] + "," : "") + "k=" + mk[1]); }
    const m = s.match(/data-([a-z]+)="([^"]*)"/);
    return globalThis.__nodo(m ? "q:" + m[1] + "=" + m[2] : "q:" + s); },
  querySelectorAll: (sel) => { const m = String(sel).match(/data-i="(\\d+)"/);
    return m ? [{ dataset: { i: m[1] } }] : []; },
  addEventListener: (ev, fn) => { (globalThis.__handlers[ev] = globalThis.__handlers[ev] || []).push(fn); },
  body: { classList: { add() {}, remove() {} } },
  createElement: () => globalThis.__nodo("tmp")
};
var localStorage = { datos: {}, getItem: (k) => (k in localStorage.datos ? localStorage.datos[k] : null),
  setItem: (k, v) => { localStorage.datos[k] = String(v); }, removeItem: (k) => { delete localStorage.datos[k]; } };
var window = globalThis;
`;

/* Un dispositivo: la app real con su reloj (desfase en minutos) y su nube. */
function dispositivo(usuario, desfase) {
  let code = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8").replace(/^import [^;]+;$/gms, "");
  const fusionJS = fs.readFileSync(path.join(__dirname, "..", "fusion.js"), "utf8")
    .replace(/^export /gm, "")
    .replace(/^import [^;]+;$/gm, "");
  /* Módulos puros que app.js importa (esquema, purga, reporte, historial y el
     cronómetro): sin `export` ni `import` para que sus funciones queden en el
     contexto vm del dispositivo (historial.js y reporte.js importan de
     esquema.js, que aquí ya está declarado en el mismo ámbito). */
  const puros = ["esquema.js", "depuracion.js", "reporte.js", "historial.js", "crono.js"]
    .map((f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8")
      .replace(/^export /gm, "")
      .replace(/^export\{[^}]*\};?$/gm, "")
      .replace(/^import [^;]+;$/gm, ""))
    .join("\n");
  const proto = { value: "", textContent: "", hidden: false, disabled: false, files: [], isConnected: true,
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    insertAdjacentHTML() {}, addEventListener() {}, getAttribute: () => "", setAttribute() {} };
  Object.defineProperty(proto, "innerHTML", { get() { return this._html || ""; }, set(v) { this._html = v; } });
  const timers = [];
  const sb = {
    console, JSON, Math, Number, String, Array, Object, Promise, Error, Reflect,
    setInterval: () => 0, clearInterval: () => {},
    setTimeout: (fn) => { timers.push(fn); return 0; },
    clearTimeout: () => {},
    /* Solo Date.now() va desfasado: el constructor queda real para que las
       copias JSON no mezclen reinos (Date de este realm). */
    Date: class extends Date { static now() { return reloj + desfase * 60000; } },
    confirm: () => true, alert: () => {}, location: { reload() {} }, navigator: { onLine: true },
    Blob: class {}, addEventListener: () => {}, removeEventListener: () => {},
    DOMParser: function () { this.parseFromString = () => { throw new Error("sin XML"); }; },
    __proto: proto, __NUBE: estado, __handlers: {}, __uid: usuario.uid, __email: usuario.email
  };
  sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(dom, sb);
  vm.runInContext(puros + "\n" + fusionJS + "\n" + stubs + code, sb, { filename: "app.js" });
  const ctx = (expr) => vm.runInContext(expr, sb);

  const p = {
    ctx,
    /* Abre el folio en el Paso 4 (como elegirAbierto) y se suscribe en vivo. */
    abrir(id, datos) {
      ctx("usuario = { uid: globalThis.__uid, email: globalThis.__email, emailVerified: true };");
      ctx("vista = 'nueva'; msg = '';");
      const d = datos || { id, fecha: "2026-06-10", proveedor: "ACME", folio: "A-1001", email: usuario.email,
        verificador: usuario.email, paso: 4, creado: 1700000000000,
        partidas: [{ codigo: "A-1", desc: "Filtro", fact: "10", recib: "8", realPV: "", realBR: "", real: "" }] };
      /* Como `elegirAbierto()`: la BASE confirmada es la copia del servidor. */
      ctx("A = normalizar(" + JSON.stringify(d) + "); A._base = JSON.parse(JSON.stringify(A)); A._remoto = JSON.parse(JSON.stringify(A));" +
          " A.hist = huella(A); suscribirFolio(A.id);");
      return p;
    },
    /* Tecla en un input del paso: dispara el MISMO listener de app.js. */
    teclear(campo, valor) {
      (sb.__handlers.input || []).forEach((fn) => fn({ target: { dataset: { i: "0", k: campo }, value: valor } }));
      return p;
    },
    /* Corre el autoguardado pendiente (debounce) y espera a la transacción. */
    async guardar() {
      while (timers.length) {
        const fn = timers.shift();
        fn();
        for (let k = 0; k < 20; k++) await new Promise((r) => setImmediate(r));
      }
      return p;
    },
    /* El servidor entrega a esta pantalla el documento actual (onSnapshot). */
    snapshot() {
      const cb = sb.__SNAP;
      const d = estado.doc == null ? null : JSON.parse(JSON.stringify(estado.doc));
      if (cb) cb({ exists: () => !!d, data: () => JSON.parse(JSON.stringify(d)) });
      return p;
    },
    partida() { return JSON.parse(ctx("JSON.stringify(A.partidas[0])")); },
    auto() { return ctx("autoguardadoMsg + ' | ' + rechazoGuardado"); },
    /* --- Apoyo para las pruebas de 4 dispositivos / campo enfocado --- */
    id() { return ctx("A && A.id"); },
    paso() { return ctx("A && A.paso"); },
    campo(campo) { return ctx("A.partidas[0]." + campo); },
    /* Enfoca un campo como si el cursor estuviera en él: el repintado de ESE
       campo se pospone hasta salir, como pasa en el navegador real. */
    enfocar(campo) {
      sb.document.activeElement = { dataset: { i: "0", k: campo }, id: "" };
      return p;
    },
    soltar() { sb.document.activeElement = null; return p; },
    valorEnPantalla(campo) {
      /* Cada campo es su propio nodo en el stub: [data-i="0"][data-k="x"] → q:i=0,k=x. */
      const cab = ["folio", "proveedor", "fecha", "email", "verificador"];
      if (cab.includes(campo)) return sb.__nodo("q:i=c,k=" + campo).value;
      return sb.__nodo("q:i=0,k=" + campo).value;
    },
    /* Dispara el focusout del campo (el listener REAL de app.js refresca). */
    salirDelCampo(campo) {
      sb.document.activeElement = null;
      (sb.__handlers.focusout || []).forEach((fn) => fn({ target: { dataset: { i: "0", k: campo }, id: "" } }));
      return p;
    },
    avisoVisible() { return sb.__nodo("aviso-remoto").textContent || ""; },
    /* Arranca la app como al iniciar sesión, con un folio NUEVO en blanco (aún SIN
       guardar). Devuelve el id local. */
    iniciarNuevo() {
      ctx("usuario = { uid: globalThis.__uid, email: globalThis.__email, emailVerified: true };");
      ctx("vista = 'nueva'; msg = ''; A = blank(); A.folio = 'F-' + Math.floor(Math.random()*1e6);" +
          " A.proveedor = 'ACME'; A.paso = 1;" +
          " A.partidas[0].codigo = 'C1'; A.partidas[0].desc = 'Pieza'; A.partidas[0].fact = '10';" +
          " A.partidas = asignarPids(A.partidas); render();");
      return p;
    },
    /* ¿Está escuchando en vivo este dispositivo? (la escucha se registra en el stub) */
    escuchando() { return typeof sb.__SNAP === "function"; },
    /* Guarda el folio en pantalla de inmediato (sin correr el debounce). */
    async guardarYa() { await ctx("guardar()"); return p; }
  };
  return p;
}

/* ============ 6) NO copiar sellos ni rev del documento LEÍDO ============ */

test("BUG 2 · DOS CLIENTES en el Paso 4: A escribe PV, B lo cambia y luego lo borra", async () => {
  reloj = 1700000000000;
  estado.doc = null;
  const folio = "sim-" + Date.now().toString(36);

  /* A (reloj +10 min) abre el folio y captura PV = 5. */
  const a = dispositivo({ uid: "u-ana", email: ANA }, 10).abrir(folio);
  a.teclear("realPV", "5");
  await a.guardar();
  assert.equal(estado.doc.partidas[0].realPV, "5", "el PV de A llega a Firestore: " + a.auto());

  /* B (reloj −10 min) abre el MISMO folio y ve lo que hay en el servidor. */
  const b = dispositivo({ uid: "u-beto", email: BETO }, -10).abrir(folio);
  b.snapshot();
  assert.equal(b.partida().realPV, "5", "B ve el PV que capturo A");

  /* B cambia PV a 3. */
  b.teclear("realPV", "3");
  await b.guardar();
  assert.equal(estado.doc.partidas[0].realPV, "3", "el cambio de PV de B llega a Firestore");
  assert.equal(b.partida().realPV, "3", "la pantalla de B muestra 3: " + b.auto());
  a.snapshot();
  assert.equal(a.partida().realPV, "3", "A ve el PV cambiado por B");

  /* B BORRA PV: en un input type=number eso llega como value "". */
  b.teclear("realPV", "");
  await b.guardar();
  assert.equal(estado.doc.partidas[0].realPV, "", "el borrado de PV de B llega a Firestore");
  assert.equal(estado.doc.partidas[0].real, "", "el total vuelve a quedar vacio");
  assert.equal(b.partida().realPV, "", "la pantalla de B no revive el 5: " + b.auto());
  a.snapshot();
  assert.equal(a.partida().realPV, "", "A ve el PV borrado por B");

  /* B escribe BR = 2 y despues la BORRA. */
  b.teclear("realBR", "2");
  await b.guardar();
  assert.equal(estado.doc.partidas[0].realBR, "2", "el BR de B llega a Firestore");
  b.teclear("realBR", "");
  await b.guardar();
  assert.equal(estado.doc.partidas[0].realBR, "", "el borrado de BR de B llega a Firestore");
  assert.equal(b.partida().realBR, "", "la pantalla de B no revive el BR");
  assert.equal(b.partida().realPV, "", "la pantalla de B no revive el PV");
});

test("BUG 2 · con el ECO en vivo del servidor: la pantalla del que borra no revive el valor", async () => {
  reloj = 1700000000000;
  estado.doc = null;
  const folio = "eco-" + Date.now().toString(36);

  /* A (reloj +10 min) captura PV = 5; B (reloj −10 min) lo abre y lo ve. */
  const a = dispositivo({ uid: "u-ana", email: ANA }, 10).abrir(folio);
  a.teclear("realPV", "5");
  await a.guardar();
  const b = dispositivo({ uid: "u-beto", email: BETO }, -10).abrir(folio);
  b.snapshot();

  /* B BORRA PV. Inmediatamente después, SU PROPIA escritura vuelve por su escucha
     en vivo (copia con el sello del SERVIDOR, mayor que el reloj de B). */
  b.teclear("realPV", "");
  await b.guardar();
  assert.equal(estado.doc.partidas[0].realPV, "", "el borrado llega a Firestore");
  b.snapshot();
  assert.equal(b.partida().realPV, "", "el eco del servidor NO repone el 5 en la pantalla de B: " + b.auto());

  /* Y si B sigue guardando (por cualquier otro cambio), tampoco revive. */
  b.teclear("realBR", "2");
  await b.guardar();
  b.snapshot();
  assert.equal(estado.doc.partidas[0].realPV, "", "el PV sigue vacío en Firestore tras guardar BR");
  assert.equal(b.partida().realPV, "", "el PV sigue vacío en la pantalla de B");
});

test("BUG 2 · A rectifica el PV y B (reloj atrasado) lo borra después: gana el borrado", async () => {
  reloj = 1700000000000;
  estado.doc = null;
  const folio = "rect-" + Date.now().toString(36);

  const b = dispositivo({ uid: "u-beto", email: BETO }, -10).abrir(folio);
  const a = dispositivo({ uid: "u-ana", email: ANA }, 10).abrir(folio);
  /* A (reloj adelantado) captura 7; B lo ve. */
  a.teclear("realPV", "7");
  await a.guardar();
  b.snapshot();
  assert.equal(b.partida().realPV, "7", "B ve el 7 de A");
  /* B CORRIGE el PV a 4 (su reloj va atrás, pero su escritura es posterior). */
  b.teclear("realPV", "4");
  await b.guardar();
  assert.equal(estado.doc.partidas[0].realPV, "4", "la corrección de B llega a Firestore");
  a.snapshot();
  assert.equal(a.partida().realPV, "4", "A ve la corrección de B");
  /* A vuelve a escribir 7 y B, que lo había corregido, lo BORRA al final. */
  a.teclear("realPV", "7");
  await a.guardar();
  b.teclear("realPV", "");
  await b.guardar();
  assert.equal(estado.doc.partidas[0].realPV, "", "el borrado final de B gana: " + b.auto());
});

test("BUG 2 · B teclea SIN haber recibido el valor de A (pantalla vieja): no queda un PV imposible", async () => {
  reloj = 1700000000000;
  estado.doc = null;
  const folio = "viejo-" + Date.now().toString(36);

  /* A (reloj +10 min) captura PV = 5. */
  const a = dispositivo({ uid: "u-ana", email: ANA }, 10).abrir(folio);
  a.teclear("realPV", "5");
  await a.guardar();
  /* B (reloj −10 min) abrió el folio ANTES: su pantalla no recibió el 5
     (escucha caída o documento anterior), y teclea 3 en PV. */
  const b = dispositivo({ uid: "u-beto", email: BETO }, -10).abrir(folio);
  assert.equal(b.partida().realPV, "", "la pantalla de B aún no tiene el 5");
  b.teclear("realPV", "3");
  await b.guardar();
  /* Lo que B tecleó a propósito (y marcó) es lo que vale: no se mezcla con un 5
     que su pantalla nunca vio, y el total tiene que ser coherente con PV/BR. */
  assert.equal(estado.doc.partidas[0].realPV, "3", "el PV tecleado por B llega a Firestore");
  assert.equal(estado.doc.partidas[0].real, "3", "`real` es coherente con PV/BR (3, no 5)");
});

/* ============ 6) NO copiar sellos ni rev del documento LEÍDO ============ */

test("el guardado NUNCA copia actualizadoEn ni rev del documento leído", async () => {
  const id = "sim-sellos";
  /* Documento con un rev ALTO y sellos claramente reconocibles. */
  await sembrar(
    base(id, "u-ana", ANA, { rev: 42, actualizado: 111, actualizadoEn: 111, actualizadoPor: "otro@ejemplo.mx" })
  );
  const db = cliente("u-beto", BETO);
  const local = base(id, "u-ana", ANA, {
    actualizado: hace(1),
    actualizadoEn: hace(1),
    actualizadoPor: "otro@ejemplo.mx",
    rev: 42
  });

  /* Se guarda por la ruta real (transacción + fusor) y se inspecciona el resultado. */
  await guardar(db, local, { por: BETO, en: dentro(9) });

  const final = await leer(db, id);
  assert.equal(final.actualizadoPor, BETO, "actualizadoPor es el correo del que guarda, no el leído");
  assert.notEqual(final.actualizadoPor, "otro@ejemplo.mx", "no se imita al autor anterior");
  assert.equal(final.rev, 43, "rev avanza sobre el máximo leído (42) → 43");
  const ms = final.actualizadoEn && final.actualizadoEn.toMillis ? final.actualizadoEn.toMillis() : null;
  assert.ok(ms && ms > 111, "actualizadoEn es un sello NUEVO del servidor, no el 111 del documento leído");
});

/* ============ 8) CUATRO DISPOSITIVOS con la MISMA CUENTA ============
   La operación real: todas las personas entran con refaccionariahepa@gmail.com,
   cada una desde su dispositivo. Se simulan CUATRO sesiones de esa cuenta (uid
   distinto, mismo correo) creando el mismo folio: uno lo CREA y los demás lo abren
   y editan en los pasos 1 a 4, en todos los sentidos. Lo que NO puede pasar es
   que se pierda un dato ni que se pise un valor confirmado. */
const CUATRO = ["u-d1", "u-d2", "u-d3", "u-d4"];
const DISPS = ["dsp_disp1_a1", "dsp_disp2_b2", "dsp_disp3_c3", "dsp_disp4_d4"];

function docNuevo(id, uid, dispositivoId, partidas) {
  return {
    id, uid, email: CUENTA, fecha: "2026-06-10", proveedor: "Proveedor SA", folio: id,
    verificador: CUENTA, paso: 1, creado: hace(1), actualizado: hace(1), actualizadoEn: hace(1),
    actualizadoPor: CUENTA, rev: 1, dispositivoId,
    partidas: partidas || [{ pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "", realPV: "", realBR: "", real: "" }]
  };
}

test("CUATRO dispositivos (misma cuenta): uno crea, los demás abren y editan en pasos 1 a 4 sin perder datos", async () => {
  const id = "sim-cuatro";
  const dbs = CUATRO.map((u) => cliente(u, CUENTA));

  /* (paso 1) D1 CREA el folio con su dispositivoId. */
  const creado = docNuevo(id, CUATRO[0], DISPS[0]);
  await guardar(dbs[0], creado, { por: CUENTA, en: dentro(1), dispositivo: DISPS[0] });
  let final = await leer(dbs[1], id);
  assert.equal(final.id, id, "D2 ya ve el folio que creó D1");
  assert.equal(final.dispositivoId, DISPS[0], "el documento guarda el ID del dispositivo que guardó (campo normal)");
  assert.equal(final.paso, 1);

  /* (paso 2) D2 y D3 editan CABECERA y PARTIDAS a la vez, cada uno con su
     dispositivo. D2 cambia el proveedor; D3 agrega la partida p2. */
  const d2 = docNuevo(id, CUATRO[0], DISPS[0]);
  d2.proveedor = "Proveedor NUEVO SA";
  d2.actualizado = dentro(1); d2.actualizadoEn = dentro(1);
  d2.dispositivoId = DISPS[1];
  await guardar(dbs[1], d2, { por: CUENTA, en: dentro(2), dispositivo: DISPS[1] });
  const d3 = docNuevo(id, CUATRO[0], DISPS[0], [
    { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "", realPV: "", realBR: "", real: "" },
    { pid: "p2", codigo: "B2", desc: "Dos", fact: "5", recib: "", realPV: "", realBR: "", real: "" }
  ]);
  /* D3 trabaja con la pantalla que ya recibió el cambio de D2 (así es en vivo). */
  d3.proveedor = "Proveedor NUEVO SA";
  d3.actualizado = dentro(2); d3.actualizadoEn = dentro(2);
  d3.paso = 2;
  d3.dispositivoId = DISPS[2];
  await guardar(dbs[2], d3, { por: CUENTA, en: dentro(3), dispositivo: DISPS[2] });
  final = await leer(dbs[3], id);
  assert.equal(final.proveedor, "Proveedor NUEVO SA", "el proveedor de D2 sobrevive al guardado de D3");
  assert.deepEqual(final.partidas.map((p) => p.pid).sort(), ["p1", "p2"], "la partida p2 de D3 se conserva");
  assert.equal(final.dispositivoId, DISPS[2], "el último guardado sella SU dispositivo, no el heredado");

  /* (paso 3) D1 captura recib en p1 y D4 captura recib en p2: campos distintos. */
  const d1b = docNuevo(id, CUATRO[0], DISPS[0], [
    { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "10", realPV: "", realBR: "", real: "" },
    { pid: "p2", codigo: "B2", desc: "Dos", fact: "5", recib: "", realPV: "", realBR: "", real: "" }
  ]);
  d1b.proveedor = "Proveedor NUEVO SA";
  d1b.paso = 3;
  d1b.dispositivoId = DISPS[0];
  await guardar(dbs[0], d1b, { por: CUENTA, en: dentro(4), dispositivo: DISPS[0] });
  const d4 = docNuevo(id, CUATRO[0], DISPS[0], [
    { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "", realPV: "", realBR: "", real: "" },
    { pid: "p2", codigo: "B2", desc: "Dos", fact: "5", recib: "4", realPV: "", realBR: "", real: "" }
  ]);
  d4.proveedor = "Proveedor NUEVO SA";
  d4.paso = 3;
  d4.dispositivoId = DISPS[3];
  await guardar(dbs[3], d4, { por: CUENTA, en: dentro(5), dispositivo: DISPS[3] });
  final = await leer(dbs[0], id);
  assert.equal(partida(final, "p1").recib, "10", "lo recibido de D1 en p1 se conserva");
  assert.equal(partida(final, "p2").recib, "4", "lo recibido de D4 en p2 se conserva");

  /* (paso 4) D2 captura PV de p1 y D4 la BR de p1; D3 captura PV de p2. */
  const d2b = docNuevo(id, CUATRO[0], DISPS[0], [
    { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "10", realPV: "6", realBR: "", real: "" },
    { pid: "p2", codigo: "B2", desc: "Dos", fact: "5", recib: "4", realPV: "", realBR: "", real: "" }
  ]);
  d2b.proveedor = "Proveedor NUEVO SA";
  d2b.paso = 4;
  d2b.dispositivoId = DISPS[1];
  await guardar(dbs[1], d2b, { por: CUENTA, en: dentro(6), dispositivo: DISPS[1] });
  const d4b = docNuevo(id, CUATRO[0], DISPS[0], [
    { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "10", realPV: "", realBR: "4", real: "" },
    { pid: "p2", codigo: "B2", desc: "Dos", fact: "5", recib: "4", realPV: "", realBR: "", real: "" }
  ]);
  d4b.proveedor = "Proveedor NUEVO SA";
  d4b.paso = 4;
  d4b.dispositivoId = DISPS[3];
  await guardar(dbs[3], d4b, { por: CUENTA, en: dentro(7), dispositivo: DISPS[3] });
  const d3b = docNuevo(id, CUATRO[0], DISPS[0], [
    { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "10", realPV: "", realBR: "", real: "" },
    { pid: "p2", codigo: "B2", desc: "Dos", fact: "5", recib: "4", realPV: "4", realBR: "", real: "" }
  ]);
  d3b.proveedor = "Proveedor NUEVO SA";
  d3b.paso = 4;
  d3b.dispositivoId = DISPS[2];
  await guardar(dbs[2], d3b, { por: CUENTA, en: dentro(8), dispositivo: DISPS[2] });
  final = await leer(dbs[3], id);
  assert.equal(partida(final, "p1").realPV, "6", "la PV de D2 en p1 se conserva");
  assert.equal(partida(final, "p1").realBR, "4", "la BR de D4 en p1 se conserva");
  assert.equal(partida(final, "p1").real, "10", "real = PV + BR (6 + 4)");
  assert.equal(partida(final, "p2").realPV, "4", "la PV de D3 en p2 se conserva");
  assert.equal(partida(final, "p2").recib, "4", "lo recibido de D4 en p2 sigue");
  assert.equal(final.paso, 4, "el paso 4 quedó guardado");
  assert.equal(final.dispositivoId, DISPS[2], "dispositivoId es el del último que guardó (D3)");
  assert.notEqual(final.dispositivoId, DISPS[0], "no es el del creador ni el heredado");
  assert.equal(final.actualizadoPor, CUENTA, "todos son la misma cuenta");
});

/* ============ 9) EL MISMO CAMPO a la vez ============
   Dos dispositivos editan el MISMO campo (recib de p1): cada uno lo marca (_m), así
   que el que GUARDA DESPUÉS gana con SU valor (decisión deliberada). Queda el
   último guardado, rev avanza y el dispositivoId es del que guardó al final. */
test("dos dispositivos editan el MISMO campo al mismo tiempo: queda el último que guardó", async () => {
  const id = "sim-mismo-campo";
  await sembrar(base(id, "u-d1", CUENTA, {
    dispositivoId: DISPS[0],
    partidas: [{ pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "5", realPV: "", realBR: "", real: "" }]
  }));
  const d1 = cliente("u-d1", CUENTA);
  const d2 = cliente("u-d2", CUENTA);
  const marca = (pid, campo) => ({ cabecera: [], partidas: { [pid]: [campo] } });

  /* D1 escribe recib=8 (marcado) y guarda. */
  const a = base(id, "u-d1", CUENTA, {
    dispositivoId: DISPS[0], _m: marca("p1", "recib"),
    partidas: [{ pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "8", realPV: "", realBR: "", real: "" }],
    actualizado: dentro(1), actualizadoEn: dentro(1)
  });
  await guardar(d1, a, { por: CUENTA, en: dentro(1), dispositivo: DISPS[0] });
  /* D2, desde su pantalla vieja (recib=5), escribe recib=3 (marcado) y guarda. */
  const b = base(id, "u-d1", CUENTA, {
    dispositivoId: DISPS[0], _m: marca("p1", "recib"),
    partidas: [{ pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "3", realPV: "", realBR: "", real: "" }],
    actualizado: dentro(2), actualizadoEn: dentro(2)
  });
  await guardar(d2, b, { por: CUENTA, en: dentro(2), dispositivo: DISPS[1] });
  /* Ahora D1 vuelve a escribir recib=9 (lo último). */
  const c = base(id, "u-d1", CUENTA, {
    dispositivoId: DISPS[0], _m: marca("p1", "recib"),
    partidas: [{ pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "9", realPV: "", realBR: "", real: "" }],
    actualizado: dentro(3), actualizadoEn: dentro(3)
  });
  await guardar(d1, c, { por: CUENTA, en: dentro(3), dispositivo: DISPS[0] });

  const final = await leer(d2, id);
  assert.equal(partida(final, "p1").recib, "9", "queda el valor del último que guardó (D1: 9)");
  assert.equal(final.dispositivoId, DISPS[0], "el dispositivo del último que guardó");
  assert.equal(final.rev, 4, "rev avanza en cada guardado (1 inicial + 3)");
});

/* ============ 10) FOLIO VIEJO sin dispositivoId ============
   Los documentos anteriores al campo normal dispositivoId deben seguir funcionando:
   se leen, se fusionan y al guardar quedan con el ID del que guardó. */
test("un folio SIN dispositivoId (anterior) se actualiza y queda con el ID del que guarda", async () => {
  const id = "sim-viejo-sin-disp";
  const viejo = base(id, "u-d1", CUENTA);
  delete viejo.dispositivoId;
  await sembrar(viejo);
  const db = cliente("u-d2", CUENTA);
  const local = base(id, "u-d1", CUENTA, {
    partidas: [{ pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "7", realPV: "", realBR: "", real: "" }],
    actualizado: dentro(1), actualizadoEn: dentro(1)
  });
  await guardar(db, local, { por: CUENTA, en: dentro(1), dispositivo: DISPS[1] });
  const final = await leer(db, id);
  assert.equal(final.dispositivoId, DISPS[1], "al guardar se escribe el dispositivo del que guarda");
  assert.equal(partida(final, "p1").recib, "7", "el dato del guardado se conserva");
});

/* ============ 11) PANTALLA · CUATRO DISPOSITIVOS con la MISMA CUENTA ============
   Cuatro dispositivos con la MISMA cuenta (refaccionariahepa@gmail.com, cada uno
   con su propio `uid` de sesión y su propio identificador INTERNO de dispositivo).
   Uno CREA el folio y los demás lo abren. Cambios en TODOS los sentidos en pasos 1
   a 4, inclusive con un CAMPO ENFOCADO: lo que agrega otro dispositivo se ve al
   instante (o al salir del campo si es el campo con el cursor) sin perder datos.
   Se usa el app.js REAL en el `vm` compartido con la nube `estado`. */
function sandboxNuevo(usuario) { return dispositivo(usuario, 0); }

test("PANTALLA · 4 dispositivos (misma cuenta): un folio NUEVO se escucha desde el primer guardado y todos ven los cambios", async () => {
  reloj = 1700000000000;
  estado.doc = null;
  const d1 = sandboxNuevo({ uid: "u-d1", email: CUENTA }).iniciarNuevo();
  const d2 = sandboxNuevo({ uid: "u-d2", email: CUENTA });
  const d3 = sandboxNuevo({ uid: "u-d3", email: CUENTA });
  const d4 = sandboxNuevo({ uid: "u-d4", email: CUENTA });

  /* ANTES de guardar: el folio nuevo (creado en "Auditoría del día") YA se escucha
     en vivo. Antes solo se escuchaba al abrir desde el Historial. */
  assert.equal(d1.escuchando(), true, "todo folio en pantalla escucha desde que existe (aunque aún no esté guardado)");

  /* D1 guarda el folio por primera vez (lo CREA en Firestore). */
  await d1.guardarYa();
  assert.ok(estado.doc, "D1 creó el folio en la nube");
  const folioId = estado.doc.id;
  assert.ok(/^dsp_/.test(estado.doc.dispositivoId), "el documento lleva el ID interno del dispositivo: " + estado.doc.dispositivoId);
  assert.equal(estado.doc.actualizadoPor, CUENTA, "el correo del token (todos usan la misma cuenta)");

  /* Los otros tres ABREN el folio (como desde el Historial): reciben la copia del
     servidor y escuchan en vivo. */
  const delServidor = JSON.parse(JSON.stringify(estado.doc));
  d2.abrir(folioId, delServidor); d3.abrir(folioId, delServidor); d4.abrir(folioId, delServidor);
  const idD2 = d2.ctx("idDispositivo()"), idD3 = d3.ctx("idDispositivo()"), idD4 = d4.ctx("idDispositivo()");
  assert.notEqual(idD2, idD3, "cada dispositivo tiene su identificador interno");
  assert.notEqual(idD2, idD4); assert.notEqual(idD3, idD4);
  d2.snapshot(); d3.snapshot(); d4.snapshot();
  assert.equal(d1.campo("codigo"), "C1", "D1 tiene su partida capturada");

  /* (paso 2) D2 escribe el código en el Paso 2 y guarda. */
  d2.teclear("codigo", "C-OBJ");
  await d2.guardarYa();
  assert.equal(estado.doc.partidas[0].codigo, "C-OBJ", "D2 guardó cambio de partida");
  /* D1, D3 y D4 lo ven AL INSTANTE por su escucha (sin recargar). */
  d1.snapshot(); d3.snapshot(); d4.snapshot();
  assert.equal(d1.campo("codigo"), "C-OBJ", "D1 ve al instante lo que agregó D2");
  assert.equal(d3.campo("codigo"), "C-OBJ", "D3 también");
  assert.equal(d4.campo("codigo"), "C-OBJ", "D4 también");

  /* (paso 3) D3 captura recib y D4 captura realPV/realBR a la vez (campos distintos). */
  d3.teclear("recib", "9");
  await d3.guardarYa();
  d4.teclear("realPV", "5"); await d4.guardarYa();
  d4.teclear("realBR", "3"); await d4.guardarYa();
  d1.snapshot(); d2.snapshot();
  assert.equal(d1.campo("recib"), "9", "D1 ve lo recibido de D3");
  assert.equal(d1.campo("realPV"), "5", "D1 ve la PV de D4");
  assert.equal(d1.campo("realBR"), "3", "D1 ve la BR de D4");
  assert.equal(d2.campo("recib"), "9", "D2 también ve lo de D3");
  assert.equal(d2.campo("realPV"), "5", "D2 también ve la PV de D4");
});

test("PANTALLA · con un CAMPO ENFOCADO se ve el cambio del otro en los demás campos y NO se pierde lo tecleado", async () => {
  reloj = 1700000000000;
  estado.doc = null;
  /* D1 crea el folio (Paso 1 con datos). */
  const d1 = dispositivo({ uid: "u-d1", email: CUENTA }, 0).iniciarNuevo();
  await d1.guardarYa();
  const folioId = estado.doc.id;

  /* D2 abre el MISMO folio y deja el cursor EN `realPV` (enfocado) sin escribir
     todavía. D1, en su dispositivo, captura `realPV` = 6 y guarda. */
  const d2 = dispositivo({ uid: "u-d2", email: CUENTA }, 0).abrir(folioId, JSON.parse(JSON.stringify(estado.doc)));
  d2.snapshot();  /* ya abierto con la copia del servidor */
  d2.enfocar("realPV");
  /* D1 teclea realPV y guarda. */
  d1.teclear("realPV", "6"); await d1.guardarYa();
  const docD1 = JSON.parse(JSON.stringify(estado.doc));
  assert.equal(docD1.partidas[0].realPV, "6");
  /* D2 recibe el cambio por su escucha. */
  d2.snapshot();
  /* En el MODELO ya está el 6 (no se pierde) y el campo enfocado NO se pisó
     mientras el cursor estaba en él (no se pierde el foco/cursor). */
  assert.equal(d2.campo("realPV"), "6", "el modelo de D2 ya tiene el valor de D1");
  /* Al salir del campo (focusout), la pantalla muestra el 6. */
  d2.salirDelCampo("realPV");
  assert.equal(d2.valorEnPantalla("realPV"), "6", "al salir del campo, la pantalla muestra el valor que llegó de otro dispositivo");
});

test("PANTALLA · escribir aquí y a la vez en otro dispositivo: no se pierde lo tecleado y el aviso dice 'de otro dispositivo'", async () => {
  reloj = 1700000000000;
  estado.doc = null;
  const d1 = dispositivo({ uid: "u-d1", email: CUENTA }, 0).iniciarNuevo();
  await d1.guardarYa();
  const folioId = estado.doc.id;
  const d2 = dispositivo({ uid: "u-d2", email: CUENTA }, 0).abrir(folioId, JSON.parse(JSON.stringify(estado.doc)));
  d2.snapshot();  /* ya abierto con la copia del servidor */

  /* D1 escribe el código y guarda. D2 está tecleando `realPV` (enfocado y con
     cambio propio pendiente, aún sin guardar). */
  d1.teclear("codigo", "C-DE-D1"); await d1.guardarYa();
  d2.enfocar("realPV");
  d2.teclear("realPV", "4");     /* cambio propio de D2, sin guardar todavía */
  d2.snapshot();                 /* llega el cambio de D1 */
  /* El valor que D2 está tecleando NO se pierde en el modelo... */
  assert.equal(d2.campo("realPV"), "4", "lo teclado en D2 sigue en el modelo");
  /* ...y lo que cambió D1 SÍ se ve (en el modelo; el campo enfocado se verá al salir). */
  assert.equal(d2.campo("codigo"), "C-DE-D1", "D2 ve al instante el código que capturó D1");
  /* El aviso dice "Actualizado desde otro dispositivo" (no un correo). */
  assert.equal(d2.avisoVisible(), "✎ Actualizado desde otro dispositivo", "aviso visible: " + d2.avisoVisible());
  /* Al guardar D2, se conservan LAS DOS cosas: su realPV y el código de D1. */
  await d2.guardarYa();
  assert.equal(estado.doc.partidas[0].realPV, "4", "se guardó lo que tecleó D2");
  assert.equal(estado.doc.partidas[0].codigo, "C-DE-D1", "y NO se perdió lo que agregó D1");
  assert.equal(estado.doc.dispositivoId, d2.ctx("idDispositivo()"), "el documento queda con el ID del que guardó al final (D2)");
});

/* ============ 12) CRONÓMETRO con DOS+ dispositivos abiertos ============
   SESIONES POR DISPOSITIVO + UNIÓN DE INTERVALOS: cada dispositivo abre, cierra
   y reabre SU sesión sin tocar ni multiplicar el tiempo de los demás. Se prueba
   contra el emulador real con guardados por transacción (la MISMA ruta que app.js). */
const CRONO_D1 = "dsp_d1_cronometro";
const CRONO_D2 = "dsp_d2_cronometro";
const CRONO_D3 = "dsp_d3_cronometro";
const CRONO_D4 = "dsp_d4_cronometro";
test("CRONÓMETRO: dos dispositivos con el folio abierto NO duplican el tiempo en Firestore", async () => {
  const cronoMod = await import("../crono.js");
  const id = "sim-crono-2disp";
  const db1 = cliente("u-d1", CUENTA);
  const db2 = cliente("u-d2", CUENTA);
  /* D1 abre el folio en Paso 3 con el primer dato: inicia el cronómetro (ancla 1000). */
  const c0 = cronoMod.aplicarReglasCrono({ paso: 3, partidas: [{ fact: "10", recib: "8" }] }, 1000, false, CRONO_D1).crono;
  const d1Doc = base(id, "u-d1", CUENTA, { dispositivoId: CRONO_D1, crono: c0, paso: 3 });
  await guardar(db1, d1Doc, { por: CUENTA, en: dentro(1), dispositivo: CRONO_D1 });

  /* D2 ABRE el mismo folio (lee el crono con la sesión de D1 activa). */
  const { getDoc } = require("firebase/firestore");
  const snapAbierto = (await getDoc(doc(db2, "auditorias", id))).data();
  assert.deepEqual(snapAbierto.crono.activos[CRONO_D1], { ancla: 1000, paso: 3 }, "D2 ve la sesión de D1");

  /* D2 aplica las reglas locales (abre SU sesión) y guarda 30 s después. */
  const cD2 = cronoMod.aplicarReglasCrono(
    { paso: 3, partidas: [{ fact: "10", recib: "8" }], crono: snapAbierto.crono }, 1000, false, CRONO_D2).crono;
  const d2Doc = base(id, "u-d1", CUENTA, {
    dispositivoId: CRONO_D2,
    crono: cD2,
    paso: 3,
    /* D2 captura `recib` distinto y lo MARCA (`_m`): la fusión lo conserva. */
    _m: { cabecera: [], partidas: { p1: ["recib"] } },
    partidas: [{ pid: "p1", codigo: "A1", desc: "Uno editado por D2", fact: "10", recib: "7", realPV: "4", realBR: "4", real: "8" }]
  });
  await guardar(db2, d2Doc, { por: CUENTA, en: 31000, dispositivo: CRONO_D2, cronoAbierto: true });

  const final = (await getDoc(doc(db1, "auditorias", id))).data();
  assert.deepEqual(Object.keys(final.crono.activos).sort(), [CRONO_D1, CRONO_D2].sort(), "las dos sesiones conviven");
  assert.equal(final.crono.p3Ms, 0, "nadie cerró su sesión: acumulado sigue en 0");
  assert.equal(cronoMod.msTotal(final, 31000), 30000, "el tiempo cuenta UNA vez (30 s), no dos veces");
  assert.equal(final.partidas[0].recib, "7", "el dato de D2 se guardó");
});

test("CRONÓMETRO: al llegar al 100 % (Paso 5 terminado) el fin es definitivo y no hay sesión activa", async () => {
  const cronoMod = await import("../crono.js");
  const id = "sim-crono-fin";
  const db = cliente("u-d1", CUENTA);
  const terminado = {
    paso: 5,
    fecha: "2026-06-10", proveedor: "Proveedor SA", folio: id,
    partidas: [{ codigo: "A1", desc: "Uno", fact: "10", recib: "8", motivo: "faltan 2", realPV: "4", realBR: "4", real: "8" }]
  };
  const previo = { iniciadoEn: 1000, finEn: null, baseP3Ms: 0, baseP4Ms: 0, p3Tramos: [[1000, 50000]],
    p4Tramos: [], activos: { [CRONO_D1]: { ancla: 50000, paso: 4 } }, cierres: {} };
  const c = cronoMod.aplicarReglasCrono(Object.assign({ crono: previo }, terminado), 90000, true, CRONO_D1).crono;
  assert.equal(c.finEn, 90000);
  assert.deepEqual(c.activos, {}, "con fin no queda sesión activa");
  const docFinal = base(id, "u-d1", CUENTA, Object.assign({ dispositivoId: CRONO_D1, crono: c }, terminado));
  /* El sello va en el PASADO: al llegar al Paso 5, fusionar() fija finalizadoEn y las
     reglas exigen que no sea una fecha futura (> ahora + 15 min). */
  await guardar(db, docFinal, { por: CUENTA, en: ahora() - 1000, dispositivo: CRONO_D1 });
  const { getDoc } = require("firebase/firestore");
  const final = (await getDoc(doc(db, "auditorias", id))).data();
  assert.equal(final.crono.finEn, 90000, "el fin quedó en Firestore");
  assert.deepEqual(final.crono.activos, {}, "sin sesión activa tras el fin");
  assert.equal(cronoMod.msTotal(final, 90000), 89000, "el tiempo total es el real (1000→90000)");
});

test("CRONÓMETRO · BUG: D1 cierra/reabre mientras D2 sigue abierto — el total en Firestore es EXACTAMENTE el real", async () => {
  const cronoMod = await import("../crono.js");
  const id = "sim-crono-bug";
  const db1 = cliente("u-d1", CUENTA);
  const db2 = cliente("u-d2", CUENTA);
  const { getDoc } = require("firebase/firestore");
  const T = (mm, ss = 0) => 1700000000000 + (mm * 60 + ss) * 1000;  /* 10:MM:SS del día de prueba */
  const docBase = (disp, crono) => base(id, "u-d1", CUENTA, { dispositivoId: disp, crono, paso: 3 });
  const leer = async (db) => (await getDoc(doc(db, "auditorias", id))).data();
  const cuerpo = { paso: 3, partidas: [{ fact: "10", recib: "8" }] };

  /* 10:00 — D1 abre (primer dato del Paso 3). */
  let c1 = cronoMod.aplicarReglasCrono(cuerpo, T(0), false, CRONO_D1).crono;
  await guardar(db1, docBase(CRONO_D1, c1), { por: CUENTA, en: T(0), dispositivo: CRONO_D1, cronoAbierto: true });
  /* 10:00 — D2 abre el mismo folio. */
  const s0 = await leer(db2);
  let c2 = cronoMod.aplicarReglasCrono(Object.assign({}, cuerpo, { crono: s0.crono }), T(0), false, CRONO_D2).crono;
  await guardar(db2, docBase(CRONO_D2, c2), { por: CUENTA, en: T(0), dispositivo: CRONO_D2, cronoAbierto: true });

  /* 10:01 — D1 SALE del folio (pausarCronoAlSalir -> cierra SOLO su sesión). */
  c1 = cronoMod.cerrarSesion(c1, { dispositivo: CRONO_D1, ahora: T(1) });
  await guardar(db1, docBase(CRONO_D1, c1), { por: CUENTA, en: T(1), dispositivo: CRONO_D1 });
  let s = await leer(db1);
  assert.equal(cronoMod.msTotal(s, T(1)), 60000, "tras cerrar D1, el reloj de D2 sigue en 1:00 (no 2:00)");
  assert.deepEqual(Object.keys(s.crono.activos), [CRONO_D2], "solo la sesión de D2 queda activa");
  assert.equal(cronoMod.msTotal(s, T(1, 30)), 90000, "D2 sigue a ritmo real: 1:30 a 10:01:30");

  /* 10:02 — D1 vuelve a abrir (parte del documento del servidor) y cierra 10:03. */
  c1 = cronoMod.aplicarReglasCrono(Object.assign({}, cuerpo, { crono: s.crono }), T(2), false, CRONO_D1).crono;
  await guardar(db1, docBase(CRONO_D1, c1), { por: CUENTA, en: T(2), dispositivo: CRONO_D1, cronoAbierto: true });
  c1 = cronoMod.cerrarSesion(c1, { dispositivo: CRONO_D1, ahora: T(3) });
  await guardar(db1, docBase(CRONO_D1, c1), { por: CUENTA, en: T(3), dispositivo: CRONO_D1 });

  /* 10:05 — D2 cierra su sesión. */
  c2 = cronoMod.cerrarSesion(c2, { dispositivo: CRONO_D2, ahora: T(5) });
  await guardar(db2, docBase(CRONO_D2, c2), { por: CUENTA, en: T(5), dispositivo: CRONO_D2 });
  s = await leer(db1);
  assert.equal(cronoMod.msTotal(s, T(5)), 300000, "total final EXACTO = 10:00→10:05 = 5:00 (300 000 ms)");
  assert.notEqual(cronoMod.msTotal(s, T(5)), 360000, "nunca 6:00");
  assert.notEqual(cronoMod.msTotal(s, T(5)), 480000, "nunca 8:00");
  assert.deepEqual(s.crono.p3Tramos, [{ i: T(0), f: T(5) }], "un solo intervalo compactado [10:00, 10:05] (mapa {i,f} en Firestore)");
});

test("CRONÓMETRO · pausa entre sesiones: la pausa NO cuenta (total 5:00, no 13:00)", async () => {
  const cronoMod = await import("../crono.js");
  const id = "sim-crono-pausa";
  const db1 = cliente("u-d1", CUENTA);
  const db2 = cliente("u-d2", CUENTA);
  const { getDoc } = require("firebase/firestore");
  const T = (mm) => 1700000000000 + mm * 60000;
  const docBase = (disp, crono) => base(id, "u-d1", CUENTA, { dispositivoId: disp, crono, paso: 3 });
  const leer = async (db) => (await getDoc(doc(db, "auditorias", id))).data();
  const cuerpo = { paso: 3, partidas: [{ fact: "10", recib: "8" }] };

  /* 10:00 — D1 abre; D2 abre. */
  let c1 = cronoMod.aplicarReglasCrono(cuerpo, T(0), false, CRONO_D1).crono;
  await guardar(db1, docBase(CRONO_D1, c1), { por: CUENTA, en: T(0), dispositivo: CRONO_D1, cronoAbierto: true });
  const s0 = await leer(db2);
  let c2 = cronoMod.aplicarReglasCrono(Object.assign({}, cuerpo, { crono: s0.crono }), T(0), false, CRONO_D2).crono;
  await guardar(db2, docBase(CRONO_D2, c2), { por: CUENTA, en: T(0), dispositivo: CRONO_D2, cronoAbierto: true });
  /* 10:02 — ambos cierran (folio en pausa). */
  c1 = cronoMod.cerrarSesion(c1, { dispositivo: CRONO_D1, ahora: T(2) });
  await guardar(db1, docBase(CRONO_D1, c1), { por: CUENTA, en: T(2), dispositivo: CRONO_D1 });
  c2 = cronoMod.cerrarSesion(c2, { dispositivo: CRONO_D2, ahora: T(2) });
  await guardar(db2, docBase(CRONO_D2, c2), { por: CUENTA, en: T(2), dispositivo: CRONO_D2 });
  let s = await leer(db1);
  assert.equal(cronoMod.msTotal(s, T(10)), 120000, "en pausa (10:02→10:10) el total queda en 2:00");
  /* 10:10 — D2 reabre y cierra 10:13. */
  c2 = cronoMod.aplicarReglasCrono(Object.assign({}, cuerpo, { crono: s.crono }), T(10), false, CRONO_D2).crono;
  await guardar(db2, docBase(CRONO_D2, c2), { por: CUENTA, en: T(10), dispositivo: CRONO_D2, cronoAbierto: true });
  c2 = cronoMod.cerrarSesion(c2, { dispositivo: CRONO_D2, ahora: T(13) });
  await guardar(db2, docBase(CRONO_D2, c2), { por: CUENTA, en: T(13), dispositivo: CRONO_D2 });
  s = await leer(db1);
  assert.equal(cronoMod.msTotal(s, T(13)), 300000, "total = 2:00 + 3:00 = 5:00 (la pausa no cuenta)");
  assert.notEqual(cronoMod.msTotal(s, T(13)), 780000, "nunca 13:00");
  assert.deepEqual(s.crono.p3Tramos, [{ i: T(0), f: T(2) }, { i: T(10), f: T(13) }], "dos intervalos separados por la pausa");
});

test("CRONÓMETRO · CUATRO dispositivos (misma cuenta) abren y cierran: el traslape cuenta UNA vez", async () => {
  const cronoMod = await import("../crono.js");
  const id = "sim-crono-4disp";
  const clientes = [cliente("u-d1", CUENTA), cliente("u-d2", CUENTA), cliente("u-d3", CUENTA), cliente("u-d4", CUENTA)];
  const disps = [CRONO_D1, CRONO_D2, CRONO_D3, CRONO_D4];
  const { getDoc } = require("firebase/firestore");
  const T = (mm, ss = 0) => 1700000000000 + (mm * 60 + ss) * 1000;
  const leer = async (db) => (await getDoc(doc(db, "auditorias", id))).data();
  const cuerpo = { paso: 3, partidas: [{ fact: "10", recib: "8" }] };

  /* 10:00 — los cuatro abren el folio (cada uno con su sesión). */
  for (let i = 0; i < 4; i++) {
    const db = clientes[i];
    const st = i === 0 ? null : await leer(db);
    const c = cronoMod.aplicarReglasCrono(Object.assign({}, cuerpo, { crono: st ? st.crono : null }), T(0), false, disps[i]).crono;
    await guardar(db, base(id, "u-d1", CUENTA, { dispositivoId: disps[i], crono: c, paso: 3 }),
      { por: CUENTA, en: T(0), dispositivo: disps[i], cronoAbierto: true });
  }
  let s = await leer(clientes[0]);
  assert.deepEqual(Object.keys(s.crono.activos).sort(), disps.slice().sort(), "cuatro sesiones activas");
  assert.equal(cronoMod.msTotal(s, T(0, 30)), 30000, "4 dispositivos a la vez: 0:30, no 2:00");
  /* 10:00:30 — D1 cierra: los otros tres siguen y el total no cambia. */
  const cD1 = cronoMod.cerrarSesion(s.crono, { dispositivo: CRONO_D1, ahora: T(0, 30) });
  await guardar(clientes[0], base(id, "u-d1", CUENTA, { dispositivoId: CRONO_D1, crono: cD1, paso: 3 }),
    { por: CUENTA, en: T(0, 30), dispositivo: CRONO_D1 });
  s = await leer(clientes[0]);
  assert.equal(cronoMod.msTotal(s, T(0, 30)), 30000, "tras cerrar D1 sigue en 0:30");
  assert.equal(Object.keys(s.crono.activos).length, 3, "los otros tres siguen abiertos");
  /* 10:01 — los tres restantes cierran: total EXACTO 1:00. */
  for (let i = 1; i < 4; i++) {
    const db = clientes[i];
    const st = await leer(db);
    const c = cronoMod.cerrarSesion(st.crono, { dispositivo: disps[i], ahora: T(1) });
    await guardar(db, base(id, "u-d1", CUENTA, { dispositivoId: disps[i], crono: c, paso: 3 }),
      { por: CUENTA, en: T(1), dispositivo: disps[i] });
  }
  s = await leer(clientes[0]);
  assert.equal(cronoMod.msTotal(s, T(1)), 60000, "total exacto = 1:00 con 4 dispositivos");
});
