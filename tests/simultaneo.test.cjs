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
let fusionar, asignarPids, marcarBorrada;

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
        return copia;
      });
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
  getElementById: (id) => globalThis.__nodo(id),
  querySelector: (sel) => { const m = String(sel).match(/data-([a-z]+)="([^"]*)"/);
    return globalThis.__nodo(m ? "q:" + m[1] + "=" + m[2] : "q:" + sel); },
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
  const fusionJS = fs.readFileSync(path.join(__dirname, "..", "fusion.js"), "utf8").replace(/^export /gm, "");
  /* Módulos puros que app.js importa (esquema, purga, reporte e historial): sin
     `export` ni `import` para que sus funciones queden en el contexto vm del
     dispositivo (historial.js y reporte.js importan de esquema.js, que aquí ya
     está declarado en el mismo ámbito). */
  const puros = ["esquema.js", "depuracion.js", "reporte.js", "historial.js"]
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
    abrir(id) {
      ctx("usuario = { uid: globalThis.__uid, email: globalThis.__email, emailVerified: true };");
      ctx("vista = 'nueva'; msg = '';");
      const d = { id, fecha: "2026-06-10", proveedor: "ACME", folio: "A-1001", email: usuario.email,
        verificador: usuario.email, paso: 4, creado: 1700000000000,
        partidas: [{ codigo: "A-1", desc: "Filtro", fact: "10", recib: "8", realPV: "", realBR: "", real: "" }] };
      ctx("A = normalizar(" + JSON.stringify(d) + "); A.paso = 4; A.hist = huella(A); suscribirFolio(A.id);");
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
    auto() { return ctx("autoguardadoMsg + ' | ' + rechazoGuardado"); }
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
