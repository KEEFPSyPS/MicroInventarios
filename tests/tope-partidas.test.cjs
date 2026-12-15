/* ===========================================================================
 * tests/tope-partidas.test.cjs — Aviso claro cuando un folio supera el tope.
 * ---------------------------------------------------------------------------
 * Ejecuta el app.js REAL en un sandbox vm (mismo patrón que verificar-pasos.cjs)
 * con Firebase SIMULADO y comprueba:
 *   1) un rechazo de las reglas por el tope NO se muestra como permisos ni como
 *      red, sino con el número de partidas y cuántas hay que borrar;
 *   2) si el documento ya supera el tope, el aviso lo dice con las cifras;
 *   3) un rechazo de permisos de verdad conserva su mensaje;
 *   4) un rechazo de red conserva el suyo;
 *   5) una factura con más partidas que el tope avisa al cargarla;
 *   6) el lote de XML avisa qué folio quedó recortado y cuántas partidas.
 *
 * El tope NO se fija aquí: se lee el MAX_PARTIDAS real de app.js para que estos
 * tests sigan valiendo cuando la cifra se actualice.
 *
 * Corre con: node --test tests/tope-partidas.test.cjs  (o `npm test`).
 * ======================================================================== */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const RAIZ = path.resolve(__dirname, "..");
/* app.js es un módulo ES: se le quitan sus `import` (los stubs de Firebase de abajo
   cubren esos nombres) para poder ejecutarlo dentro del contexto vm. */
let APP = fs.readFileSync(path.join(RAIZ, "app.js"), "utf8");
[...APP.matchAll(/^import[^;]+;$/gm)].forEach((m) => {
  APP = APP.replace(m[0], "");
});
/* Módulos puros que app.js importa: se inyectan sin `export` para que sus
   funciones queden en el mismo contexto vm (igual que fusion.js y busqueda.js).
   Sin ellos, app.js falla con "TOPES is not defined".
   También se quitan los `import`: historial.js y reporte.js importan
   folioTerminado/barraAvanceHTML de esquema.js, que en el sandbox ya está
   declarado en el mismo ámbito (un `import` suelto rompería el script con
   «Cannot use import statement outside a module»). */
const sinExports = (archivo) =>
  fs.readFileSync(archivo, "utf8")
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

/* MAX_PARTIDAS real de la app. Vive en esquema.js (app.js ya no lo declara: lo
   importa), así que se lee de ahí. */
const TOPE = Number((ESQUEMA.match(/const MAX_PARTIDAS = (\d+);/) || [])[1]);
assert.ok(TOPE > 0, "no se pudo leer MAX_PARTIDAS de esquema.js");


/* Stubs de Firebase. `__error` hace que la transacción falle con ese error, que es
   como llega un rechazo de reglas o de red desde el SDK. `__remoto` imita al
   servidor: lo escrito se lee de vuelta tal cual (un documento viejo en el servidor
   NO debe recortar lo que la pantalla tiene mientras el guardado falla). */
const STUBS =
  "const initializeApp=()=>({}),getFirestore=()=>({}),getAuth=()=>({})," +
  "collection=()=>({}),doc=()=>({}),setDoc=()=>Promise.resolve()," +
  "deleteDoc=()=>Promise.resolve(),serverTimestamp=()=>({__st:true})," +
  "getDoc=()=>Promise.resolve({exists:()=>false,data:()=>null})," +
  "onSnapshot=()=>()=>{},signInWithEmailAndPassword=()=>Promise.resolve()," +
  "signOut=()=>Promise.resolve(),onAuthStateChanged=()=>{},setPersistence=()=>Promise.resolve()," +
  "browserLocalPersistence={},browserSessionPersistence={},sendEmailVerification=()=>Promise.resolve();" +
  "getDocs=()=>Promise.resolve({docs:(globalThis.__docs||[]).map(d=>({id:d.id,data:()=>d}))});" +
  "const __txBase=async(_db,fn)=>await fn({get:()=>Promise.resolve({exists:()=>!!globalThis.__remoto," +
  "data:()=>globalThis.__remoto}),set:(ref,datos)=>{ globalThis.__capturado=datos;" +
  " globalThis.__remoto=JSON.parse(JSON.stringify(datos)); }});" +
  "globalThis.runTransaction=async(_db,fn)=>{" +
  "  if(globalThis.__error) throw globalThis.__error;" +
  "  return await __txBase(_db,fn); };";


function montar() {
  const nodos = new Map();
  const nodo = (id) => {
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
  };

  const ls = {};
  const confirmaciones = [];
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
    __docs: [],
    __remoto: null,
    __capturado: null,
    __error: null,
    __confirm: confirmaciones,
    confirm: (texto) => {
      confirmaciones.push(texto);
      return true;
    }
  };

  /* DOMParser mínimo: reconoce etiquetas con atributos y self-closing, que es lo
     que necesita leerCabeceraCFDI()/extraerXML() con un CFDI de prueba. Node no
     trae DOMParser. */
  sandbox.DOMParser = function () {
    this.parseFromString = (texto) => {
      const raiz = { tag: "#doc", attrs: {}, hijos: [] };
      const pila = [raiz];
      const re = /<([!?/]?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*"[^"]*")*)\s*(\/?)>/g;
      let m;
      while ((m = re.exec(String(texto)))) {
        const [, cierre, tag, attrsTxt, auto] = m;
        if (cierre === "!" || cierre === "?") continue;
        if (cierre === "/") {
          if (pila.length > 1) pila.pop();
          continue;
        }
        const attrs = {};
        const ra = /([\w:.-]+)\s*=\s*"([^"]*)"/g;
        let a;
        while ((a = ra.exec(attrsTxt))) attrs[a[1]] = a[2];
        const nodoXml = { tag, attrs, hijos: [] };
        pila[pila.length - 1].hijos.push(nodoXml);
        if (!auto) pila.push(nodoXml);
      }
      const recorrer = (n, fn) => {
        fn(n);
        n.hijos.forEach((h) => recorrer(h, fn));
      };
      const el = (n) => ({ getAttribute: (k) => (k in n.attrs ? n.attrs[k] : null) });
      return {
        querySelector: () => null,
        getElementsByTagName(t) {
          const out = [];
          recorrer(raiz, (n) => {
            if (n.tag === t) out.push(el(n));
          });
          return out;
        },
        querySelectorAll(sel) {
          const tags = sel
            .split(",")
            .map((s) => s.replace(/[[\].]/g, "").trim())
            .filter(Boolean);
          const out = [];
          recorrer(raiz, (n) => {
            if (tags.some((t) => n.attrs && t in n.attrs)) out.push(el(n));
          });
          return out;
        }
      };
    };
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
    "globalThis.app = { A: () => A, setA: v => { A = v; }, blank, normalizar, guardar, autoguardar," +
      "  render, MAX_PARTIDAS, avisoPartidas, esPorTopeDePartidas, partidasDeCFDI," +
      "  sesion: { poner: u => { usuario = u; }, leer: () => usuario }," +
      "  estado: () => ({ msg, auto: autoguardadoMsg, rechazo: rechazoGuardado })," +
      "  api: { setFactura: v => { facturaPendiente = v; }, getRecortada: () => facturaRecortada, pendiente: () => (facturaPendiente ? facturaPendiente.partidas.length : -1) }," +
      "  aplicarExtraccion: () => aplicarExtraccion(), procesarLoteXML, lista: () => A.partidas };",
    sandbox
  );
  return { sandbox, app: sandbox.app, nodo };
}


/* Folio listo para guardarse, con `n` partidas válidas. */
function folio(app, n) {
  const a = app.blank();
  a.fecha = "2026-10-23";
  a.proveedor = "Proveedor SA";
  a.folio = "F-100";
  a.paso = 2;
  a.partidas = Array.from({ length: n }, (_, i) => ({
    pid: "p" + i,
    codigo: "C-" + i,
    desc: "Pieza " + i,
    fact: "1",
    recib: "",
    real: "",
    realPV: "",
    realBR: ""
  }));
  return a;
}

/* Sesión iniciada y verificada con el ÚNICO correo autorizado, como una pestaña
   del turno. Con cualquier otro correo la app mostraría el bloqueo de acceso
   restringido y estas pruebas dejarían de medir lo que dicen medir (el tope de
   partidas y los mensajes de permisos/red). */
function sesion(e) {
  e.app.sesion.poner({ uid: "u-aut", email: "refaccionariahepa@gmail.com", emailVerified: true });
}

test("el tope del cliente es el que se anuncia", () => {
  const e = montar();
  assert.equal(e.app.MAX_PARTIDAS, TOPE);
  assert.match(e.app.avisoPartidas(new Array(TOPE + 2).fill({})), new RegExp("límite es " + TOPE));
});

test("un rechazo por el tope NO se muestra como permisos ni como red", async () => {
  const e = montar();
  sesion(e);
  e.app.setA(folio(e.app, 3));
  /* Rechazo de las reglas: el mensaje del servidor nombra la condición del tope. */
  const err = new Error(
    "7 PERMISSION_DENIED: false for 'update' @ L120, evaluation error at L130:12 for 'update' " +
      "() when evaluating rule partidasValidas: partidas.size() <= " + TOPE
  );
  err.code = "permission-denied";
  e.sandbox.__error = err;
  assert.equal(await e.app.guardar(), false);
  const { rechazo } = e.app.estado();
  assert.ok(!/permiso|otra cuenta/i.test(rechazo), "no debe hablar de permisos: " + rechazo);
  assert.ok(!/conexi/i.test(rechazo), "no debe hablar de conexión: " + rechazo);
  assert.match(rechazo, /partidas/i);
});

test("si el documento ya supera el tope, el rechazo se explica con el número", async () => {
  const e = montar();
  sesion(e);
  e.app.setA(folio(e.app, TOPE + 5));
  const err = new Error("7 PERMISSION_DENIED");
  err.code = "permission-denied";
  e.sandbox.__error = err;
  await e.app.guardar();
  const { rechazo } = e.app.estado();
  assert.match(rechazo, new RegExp(String(TOPE + 5)), "debe decir cuántas trae: " + rechazo);
  assert.match(rechazo, new RegExp("límite es " + TOPE), "debe decir cuál es el límite: " + rechazo);
  assert.match(rechazo, /borra/i, "debe decir qué hacer: " + rechazo);
});


test("un rechazo de permisos de verdad conserva su mensaje", async () => {
  const e = montar();
  sesion(e);
  e.app.setA(folio(e.app, 3));
  /* Un rechazo REAL de permisos (las reglas no dejan escribir). Ya NO existe el
     caso «lo capturó otra cuenta»: con un usuario autorizado único ese rechazo no
     puede darse, así que se usa el mensaje genérico del servidor. */
  const err = new Error("7 PERMISSION_DENIED: false for 'update' @ L120: Missing or insufficient permissions.");
  err.code = "permission-denied";
  e.sandbox.__error = err;
  await e.app.guardar();
  assert.match(e.app.estado().rechazo, /permiso/i, "un rechazo de permisos debe seguir explicándose como tal");
});

test("un rechazo de red no se disfraza de tope", async () => {
  const e = montar();
  sesion(e);
  e.app.setA(folio(e.app, 3));
  /* Red caída: Firestore lo informa como `unavailable`, no como permission-denied.
     Con este código la app debe conservar su aviso de conexión. */
  const errRed = new Error("14 UNAVAILABLE: Failed to fetch");
  errRed.code = "unavailable";
  e.sandbox.__error = errRed;
  await e.app.guardar();
  const { rechazo } = e.app.estado();
  assert.match(rechazo, /conexi|red|bloque/i, "el aviso de red debe seguir siendo el de red: " + rechazo);
  assert.ok(!/límite es/i.test(rechazo), "no debe hablar del tope: " + rechazo);
});

test("una factura con más partidas que el tope avisa al cargarla", () => {
  const e = montar();
  sesion(e);
  /* Auditoría recién abierta (sin la fila en blanco inicial, que es lo que queda tras
     descartarla a mano): no hay nada capturado todavía. */
  e.app.setA({ ...e.app.blank(), partidas: [] });
  e.app.api.setFactura({
    /* Códigos SIN guion: aplicarExtraccion() evalúa `aNumero(fact)>0`, y un código
       como "C-1" contiene un "-" que aNumero() leería como número. */
    partidas: Array.from({ length: TOPE + 3 }, (_, i) => ({ codigo: "ART" + i, desc: "Pieza " + i, fact: "1" }))
  });
  const cargadas = e.app.aplicarExtraccion();
  assert.equal(cargadas, TOPE, "solo caben las del tope");
  assert.equal(e.app.api.getRecortada(), 3, "las 3 sobrantes quedan contadas para el aviso");
  assert.equal(e.app.lista().length, TOPE);
});

test("el lote de XML dice qué folio quedó recortado y cuántas partidas", async () => {
  const e = montar();
  sesion(e);
  /* CFDI mínimo con TOPE + 2 conceptos, leído por el mismo extraerXML de la app. */
  const conceptos = Array.from(
    { length: TOPE + 2 },
    (_, i) => `<cfdi:Concepto NoIdentificacion="ART${i}" Cantidad="1" Descripcion="Pieza ${i}"/>`
  ).join("");
  const xml =
    '<?xml version="1.0"?><cfdi:Comprobante Folio="F-777" Fecha="2026-10-23">' +
    '<cfdi:Emisor Nombre="Proveedor SA"/>' +
    `<cfdi:Conceptos>${conceptos}</cfdi:Conceptos></cfdi:Comprobante>`;
  const archivo = { name: "factura.xml", size: 1024, text: async () => xml };
  const res = await e.app.procesarLoteXML([archivo]);
  assert.equal(res.guardados.length, 1, "el folio se guarda (recortado), no se omite");
  assert.equal(res.guardados[0].sobrantes, 2, "2 partidas no cupieron");
  assert.match(res.resumenTexto, /recortad/i, "el resumen debe avisar del recorte: " + res.resumenTexto);
});

