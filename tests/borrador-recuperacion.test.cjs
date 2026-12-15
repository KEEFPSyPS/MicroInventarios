/* ===========================================================================
 * tests/borrador-recuperacion.test.cjs — Recuperar el borrador local al arrancar.
 * ---------------------------------------------------------------------------
 * Ejecuta el app.js REAL en un sandbox vm (mismo patrón que verificar-pasos.cjs)
 * con Firebase SIMULADO y comprueba las 4 reglas aprobadas el 2026-10-23:
 *   1) solo se ofrece con sesión iniciada y la pantalla ya pintada; repinta al
 *      recuperar;
 *   2) "Descartar" exige una SEGUNDA confirmación explícita, y retomar es la
 *      acción por defecto;
 *   3) si el folio ya no existe en el servidor NO se recrea en silencio: pregunta
 *      y explica que cambia el responsable;
 *   4) el caso normal (retomar y fusionar) sigue funcionando igual que antes.
 *
 * Corre con: node --test tests/borrador-recuperacion.test.cjs  (o `npm test`).
 * ======================================================================== */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const RAIZ = path.resolve(__dirname, "..");
/* app.js es un módulo ES: se le quitan sus `import` (los stubs de abajo cubren esos
   nombres) para poder ejecutarlo dentro del contexto vm. */
let APP = fs.readFileSync(path.join(RAIZ, "app.js"), "utf8");
[...APP.matchAll(/^import[^;]+;$/gm)].forEach((m) => {
  APP = APP.replace(m[0], "");
});
/* Módulos puros que app.js importa: se inyectan sin `export` (igual que
   fusion.js) para que sus funciones queden en el contexto vm. Se quitan también
   los `import` (historial.js y reporte.js importan de esquema.js, que aquí ya
   está en el mismo ámbito). */
const sinExports = (archivo) =>
  fs.readFileSync(path.join(RAIZ, archivo), "utf8")
    .replace(/^export /gm, "")
    .replace(/^export\{[^}]*\};?$/gm, "")
    .replace(/^import [^;]+;$/gm, "");
const ESQUEMA = sinExports("esquema.js");
const DEPURACION = sinExports("depuracion.js");
const REPORTE = sinExports("reporte.js");
const HISTORIAL = sinExports("historial.js");
const CRONO = sinExports("crono.js");
const FUSION = fs.readFileSync(path.join(RAIZ, "fusion.js"), "utf8")
  .replace(/^export /gm, "")
  .replace(/^import [^;]+;$/gm, "");
const BUSQUEDA = fs
  .readFileSync(path.join(RAIZ, "busqueda.js"), "utf8")
  .replace(/^export\s+/gm, "")
  .replace(/^export\s*\{[^}]*\};?\s*$/gm, "");

const CLAVE_BORRADOR = "auditorias_borrador";

/* Stubs de Firebase. `__remoto` es el servidor (getDocs y la transacción lo leen)
   y `__capturado` guarda lo que la app intentó escribir. */
const STUBS =
  "const initializeApp=()=>({}),getFirestore=()=>({}),getAuth=()=>({})," +
  "collection=()=>({}),doc=()=>({}),setDoc=()=>Promise.resolve()," +
  "deleteDoc=()=>Promise.resolve(),serverTimestamp=()=>({__st:true})," +
  "getDoc=()=>Promise.resolve({exists:()=>false,data:()=>null})," +
  "onSnapshot=()=>()=>{},signInWithEmailAndPassword=()=>Promise.resolve()," +
  "signOut=()=>Promise.resolve(),onAuthStateChanged=()=>{},setPersistence=()=>Promise.resolve()," +
  "browserLocalPersistence={},browserSessionPersistence={},sendEmailVerification=()=>Promise.resolve();" +
  "getDocs=()=>Promise.resolve({docs:(globalThis.__remoto ? [globalThis.__remoto] : [])" +
  ".map(d=>({id:d.id,data:()=>d}))});" +
  "const __txBase=async(_db,fn)=>await fn({get:()=>Promise.resolve({exists:()=>!!globalThis.__remoto," +
  "data:()=>globalThis.__remoto}),set:(ref,datos)=>{ globalThis.__capturado=datos;" +
  " globalThis.__remoto=JSON.parse(JSON.stringify(datos)); }});" +
  "globalThis.runTransaction=async(_db,fn)=>await __txBase(_db,fn);";


/* Monta la app con un borrador en localStorage y un servidor simulado.
   `respuestas` decide qué contesta la persona a cada confirm() (en orden). */
function montar({ borrador = null, servidor = null, respuestas = [true] } = {}) {
  const nodos = new Map();
  /* Crea (una sola vez) el nodo del DOM que pide la app; `nodos` es el mismo mapa
     que ve el contexto vm. */
  function crearNodo(id) {
    if (!nodos.has(id)) {
      nodos.set(id, {
        id,
        innerHTML: "",
        textContent: "",
        value: "",
        hidden: false,
        disabled: false,
        files: [],
        isConnected: true,
        dataset: {},
        style: {},
        classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
        insertAdjacentHTML() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        getAttribute: () => "",
        setAttribute() {}
      });
    }
    return nodos.get(id);
  }
  /* El nodo de la app existe desde el arranque: así el test puede mirar si quedó
     pintado sin depender de que la app lo haya pedido. */
  crearNodo("app");

  const ls = {};
  if (borrador !== null) ls[CLAVE_BORRADOR] = JSON.stringify(borrador);
  const preguntas = [];

  const sandbox = {
    console,
    Promise,
    Date,
    setTimeout: (fn, ms) => {
      if (ms === 0) fn();
      return 1;
    },
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    localStorage: {
      getItem: (k) => (k in ls ? ls[k] : null),
      setItem: (k, v) => {
        ls[k] = String(v);
      },
      removeItem: (k) => {
        delete ls[k];
      }
    },
    __nodos: nodos,
    __remoto: servidor,
    __capturado: null,
    __preguntas: preguntas,
    confirm: (texto) => {
      const i = preguntas.push(texto) - 1;
      return i < respuestas.length ? respuestas[i] : false;
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(
    [
      "var nodos = globalThis.__nodos;",
      "var nodo = id => { if (nodos[id]) return nodos[id]; const n = Object.create(nodos.__proto__);",
      "  Object.assign(n, {id, innerHTML:'', textContent:'', value:'', hidden:false, disabled:false,",
      "    files:[], isConnected:true, dataset:{}, style:{}, classList:{toggle(){},add(){},remove(){},contains:()=>false},",
      "    insertAdjacentHTML(){}, querySelector:()=>null, querySelectorAll:()=>[], addEventListener(){},",
      "    getAttribute:()=>'', setAttribute(){}}); nodos[id]=n; return n; };",
      "var document = { app: nodo('app'), getElementById: id => nodo(id),",
      "  querySelector: sel => { const id = String(sel).replace(/^#/,''); return nodo(id); },",
      "  querySelectorAll: () => [], addEventListener(){}, createElement: () => nodo('tmp'),",
      "  body: { classList: { add(){}, remove(){} } } };",
      "var window = globalThis; window.addEventListener = () => {};",
      "window.matchMedia = () => ({ matches: false });",
      "var navigator = { userAgent: 'Chrome', platform: 'Win32', onLine: true };",
      "var location = { protocol: 'https:', hostname: 'ejemplo.mx', reload(){} };",
      "var alert = () => {};",
      "var firebaseConfig = { projectId: 'demo', apiKey: 'k' };"
    ].join("\n"),
    sandbox
  );
  vm.runInContext(ESQUEMA + "\n" + DEPURACION + "\n" + REPORTE + "\n" + HISTORIAL + "\n" + CRONO + "\n" + FUSION + "\n" + BUSQUEDA + "\n" + STUBS, sandbox);
  vm.runInContext(APP, sandbox, { filename: "app.js" });

  vm.runInContext(
    "globalThis.app = { A: () => A, setA: v => { A = v; }, blank, normalizar, guardar, render," +
      "  recuperarBorrador, hayAvance," +
      "  sesion: { poner: u => { usuario = u; }, quitar: () => { usuario = null; } }," +
      "  estado: () => ({ msg }), pantalla: () => nodo('app').innerHTML };",
    sandbox
  );
  return { sandbox, app: sandbox.app, ls, preguntas, nodos };
}

/* ---------- datos ---------- */
function borradorViejo() {
  return {
    id: "folio-1",
    uid: "ana",
    email: "ana@ejemplo.mx",
    folio: "F-100",
    proveedor: "Proveedor SA",
    verificador: "Ana",
    paso: 2,
    fecha: "2026-10-23",
    creado: 1700000000000,
    partidas: [
      { pid: "p1", codigo: "A-1", desc: "Balata", fact: "10", recib: "10", realPV: "7", realBR: "0", real: "7" }
    ]
  };
}

function folioServidor() {
  return {
    id: "folio-1",
    uid: "ana",
    email: "ana@ejemplo.mx",
    folio: "F-100",
    proveedor: "Proveedor SA",
    verificador: "Ana",
    paso: 3,
    fecha: "2026-10-23",
    creado: 1700000000000,
    rev: 9,
    actualizadoPor: "ana@ejemplo.mx",
    partidas: [
      { pid: "p1", codigo: "A-1", desc: "Balata", fact: "10", recib: "10", realPV: "10", realBR: "0", real: "10" },
      { pid: "p2", codigo: "B-2", desc: "Filtro", fact: "5", recib: "5", realPV: "5", realBR: "0", real: "5" }
    ]
  };
}

function sesion(e) {
  e.app.sesion.poner({ uid: "beto", email: "beto@ejemplo.mx", emailVerified: true });
}

/* ---------- 4) caso normal: retomar y fusionar ---------- */
test("caso normal: retoma el borrador, repinta y fusiona sin pisar lo del servidor", async () => {
  const e = montar({ borrador: borradorViejo(), servidor: folioServidor(), respuestas: [true] });
  sesion(e);
  const recuperado = await e.app.recuperarBorrador();
  assert.equal(recuperado, true, "debe recuperar el borrador");

  const a = e.app.A();
  assert.equal(a.folio, "F-100");
  assert.equal(a.paso, 2);
  assert.equal(a.partidas.length, 1);
  assert.equal(a.partidas[0].realPV, "7", "se retoma el conteo de Beto");
  /* La pantalla la repinta el arranque (mostrarApp): aquí se comprueba que el
     borrador queda lista para pintarse (eso lo cubre el test del arranque). */
  assert.match(
    fs.readFileSync(path.join(RAIZ, "app.js"), "utf8"),
    /if\(await recuperarBorrador\(\)\) render\(\)/,
    "mostrarApp repinta después de recuperar"
  );
  assert.equal(e.preguntas.length, 1, "solo una pregunta cuando se retoma");
  assert.match(e.preguntas[0], /sin subir/i, "el texto debe ser honesto (no 'se estaba guardando solo')");

  const ok = await e.app.guardar();
  assert.equal(ok, true);
  const enviado = e.sandbox.__capturado;
  assert.equal(enviado.partidas.length, 2, "se conserva p2 que agregó Ana");
  assert.equal(enviado.partidas.find((p) => p.pid === "p1").realPV, "7", "gana el conteo de Beto");
  assert.equal(enviado.uid, "ana", "el folio sigue siendo de Ana");
  assert.ok(enviado.rev > 9, "rev avanza");
});

/* ---------- 1) solo con sesión iniciada ---------- */
test("sin sesión iniciada NO se ofrece el borrador (la pantalla aún no está pintada)", async () => {
  const e = montar({ borrador: borradorViejo(), servidor: folioServidor(), respuestas: [true] });
  const recuperado = await e.app.recuperarBorrador();
  assert.equal(recuperado, false);
  assert.equal(e.preguntas.length, 0, "no debe preguntar nada sin sesión");
  assert.ok(e.ls[CLAVE_BORRADOR], "el borrador se conserva para el siguiente arranque");
  assert.equal(e.nodos.get("app") ? e.nodos.get("app").innerHTML : "", "", "no se pinta nada sin sesión");
});

test("el arranque espera al primer render y repinta después de recuperar", () => {
  const src = fs.readFileSync(path.join(RAIZ, "app.js"), "utf8");
  const lineas = src.split(/\r?\n/);
  const iMostrar = lineas.findIndex((l) => /^async function mostrarApp/.test(l));
  const bloque = lineas.slice(iMostrar, iMostrar + 80);
  const iRender = bloque.findIndex((l) => /await render\(\);/.test(l));
  const iRecuperar = bloque.findIndex((l) => /await recuperarBorrador\(\)/.test(l));
  assert.ok(iRender >= 0 && iRecuperar >= 0, "mostrarApp debe pintar y luego ofrecer el borrador");
  assert.ok(iRender < iRecuperar, "la pantalla se pinta ANTES de preguntar");
  assert.match(bloque[iRecuperar], /if\(await recuperarBorrador\(\)\) render\(\)/, "al recuperar se repinta");
});

/* ---------- 2) descartar exige segunda confirmación ---------- */
test("descartar pide una SEGUNDA confirmación y 'Cancelar' conserva el borrador", async () => {
  const e = montar({ borrador: borradorViejo(), servidor: folioServidor(), respuestas: [false, false] });
  sesion(e);
  const recuperado = await e.app.recuperarBorrador();
  assert.equal(recuperado, false);
  assert.equal(e.preguntas.length, 2, "una para retomar y otra para eliminar");
  assert.match(e.preguntas[1], /única copia/i, "la segunda pregunta explica el riesgo");
  assert.match(e.preguntas[1], /ELIMINAR/, "la acción destructiva se anuncia en mayúsculas");
  assert.ok(e.ls[CLAVE_BORRADOR], "el borrador NO se borra sin confirmar de nuevo");
  assert.equal(e.app.A().folio || "", "", "no se recupera nada");
});


/* ---------- 3) folio inexistente: se pregunta, no se recrea en silencio ---------- */
test("si el folio ya no existe NO se recupera en silencio: pregunta y explica el responsable", async () => {
  const e = montar({ borrador: borradorViejo(), servidor: null, respuestas: [true, false] });
  sesion(e);
  const recuperado = await e.app.recuperarBorrador();
  assert.equal(recuperado, false, "cancelar deja el borrador sin recuperar");
  assert.equal(e.preguntas.length, 2, "pregunta si retomar y luego si guardarlo como nuevo");
  assert.match(e.preguntas[1], /ya no existe en el servidor/i);
  assert.match(e.preguntas[1], /a tu nombre/i, "debe explicar que cambia el responsable");
  assert.match(e.preguntas[1], /beto@ejemplo\.mx/, "debe decir a nombre de quién quedará");
  assert.ok(e.ls[CLAVE_BORRADOR], "el avance se conserva en el dispositivo");
  assert.equal(e.app.A().folio || "", "", "no se pinta nada");
});

test("si acepta guardarlo como folio nuevo, se guarda con id nuevo y a su nombre", async () => {
  const e = montar({ borrador: borradorViejo(), servidor: null, respuestas: [true, true] });
  sesion(e);
  const recuperado = await e.app.recuperarBorrador();
  assert.equal(recuperado, true);
  await e.app.guardar();
  const enviado = e.sandbox.__capturado;
  assert.ok(enviado, "sí se escribe");
  assert.notEqual(enviado.id, "folio-1", "el folio nuevo recibe otro id");
  assert.equal(enviado.uid, "beto", "queda a nombre de quien lo guarda");
  assert.equal(enviado.email, "beto@ejemplo.mx");
  assert.equal(enviado.folio, "F-100", "conserva el folio del papel");
  assert.ok(enviado.rev >= 1, "la fusión con la copia local arranca en rev 1");
});

/* ---------- sin novedades: no molesta ---------- */
test("sin borrador en localStorage no pregunta nada", async () => {
  const e = montar({ borrador: null, servidor: folioServidor() });
  sesion(e);
  assert.equal(await e.app.recuperarBorrador(), false);
  assert.equal(e.preguntas.length, 0);
});

test("un borrador ilegible se descarta sin molestar a la persona", async () => {
  const e = montar({ servidor: folioServidor() });
  sesion(e);
  e.ls[CLAVE_BORRADOR] = "{esto no es json";
  e.sandbox.localStorage.setItem(CLAVE_BORRADOR, "{esto no es json");
  assert.equal(await e.app.recuperarBorrador(), false);
  assert.equal(e.preguntas.length, 0, "no se pregunta por un borrador que no se puede leer");
});

test("descartar con la segunda confirmación aceptada borra el borrador", async () => {
  const e = montar({ borrador: borradorViejo(), servidor: folioServidor(), respuestas: [false, true] });
  sesion(e);
  await e.app.recuperarBorrador();
  assert.equal(e.preguntas.length, 2);
  assert.equal(e.ls[CLAVE_BORRADOR], undefined, "el borrador se elimina solo tras confirmarlo");
});
