/* ===========================================================================
 * verificar-pasos.cjs — Pruebas de flujo de Microinventarios (node:test).
 * ---------------------------------------------------------------------------
 * Ejecuta el script REAL de app.js en un DOM mínimo dentro de un contexto vm y
 * verifica el flujo a CINCO pasos (sin Paso 5 "Existencia en SICAR") y que el
 * PDF sale sin las columnas SICAR / "Dif. sistema".
 *
 * Corre con:   node --test         (o `npm test`)
 *
 * Dos trampas del entorno que este archivo evita a propósito:
 *   1) Los nodos del DOM se crean en el reino del test y se exponen al vm. Como
 *      los getters/funciones del reino del test se compilan en los scripts
 *      principales (no ven `nodos`, que vive en el buffer del módulo), TODA
 *      lectura/escritura del DOM debe pasar por la variable `nodo` creada DENTRO
 *      del contexto vm; si el test llama a `documento.getElementById` desde aquí
 *      obtendría otro nodo y leería siempre vacío.
 *   2) `const`/`let` del script no se adjuntan al objeto global del vm: las
 *      funciones y el estado se recogen con una expresión evaluada en el contexto.
 *
 * El código de la app vive en app.js (módulo ES); aquí se importa tal cual, se
 * quitan sus `import` y se sustituyen por stubs (Firebase y la config del test). */
const { test, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const vm = require("vm");

/* Alias histórico `ok` → aserción estricta. Se mantiene para no reescribir cada
   llamada y porque su mensaje es el mismo que se imprime en el reporte. */
const ok = (c, m) => assert.ok(c, m);

let code = fs.readFileSync("app.js", "utf8");
/* Los imports pueden ocupar VARIAS líneas (listas largas): el `;` final puede
   quedar en otra línea, así que se quitan con [^;]+ sin exigir fin de línea. */
const imports = [...code.matchAll(/^import [^;]+;$/gms)].map(m => m[0]);
imports.forEach(s => { code = code.replace(s, ""); });
/* fusion.js se inyecta tal cual: se le quitan `export` e `import` (ahora importa
   fusionarCrono de crono.js, que se inyecta ANTES en el mismo ámbito) para que
   declare sus funciones en el mismo contexto vm que app.js. */
const fusionJS = fs.readFileSync("fusion.js", "utf8")
  .replace(/^export /gm, "")
  .replace(/^import [^;]+;$/gm, "");
/* crono.js (cronómetro de conteo, módulo puro): se inyecta antes de fusion.js y
   de app.js, que ambos lo usan. */
const cronoJS = fs.readFileSync("crono.js", "utf8").replace(/^export /gm, "");
/* Los módulos puros que app.js importa (contrato de esquema, purga, reporte e
   historial) se inyectan igual: sin imports ni `export`, sus funciones quedan en
   el mismo contexto vm que la app. Se quitan también los `import` (historial.js y
   reporte.js importan folioTerminado/barraAvanceHTML de esquema.js, que en el
   sandbox ya está declarado en el mismo ámbito): dejar un `import` suelto rompe
   el script con «Cannot use import statement outside a module». */
const sinExports = (archivo) =>
  fs.readFileSync(archivo, "utf8")
    .replace(/^export /gm, "")
    .replace(/^export\{[^}]*\};?$/gm, "")
    .replace(/^import [^;]+;$/gm, "");
const esquemaJS = sinExports("esquema.js");
const depuracionJS = sinExports("depuracion.js");
const reporteJS = sinExports("reporte.js");
const historialJS = sinExports("historial.js");
/* fusion.js REAL (no un stub): el test de flujo debe ejercitar la MISMA política
   de fusión que usa la app en producción, además de las funciones de app.js. */
code = esquemaJS + "\n" + depuracionJS + "\n" + reporteJS + "\n" + historialJS + "\n" + cronoJS + "\n" + fusionJS + "\n" +
  "const initializeApp=()=>({}),getFirestore=()=>({}),collection=()=>({})," +
  "setDoc=()=>Promise.resolve(),getDocs=()=>Promise.resolve({docs:[]}),deleteDoc=()=>Promise.resolve()," +
  /* runTransaction: la app guarda con transacción (ver store.save() en app.js).
     El stub ejecuta la función con un `tx` mínimo que devuelve el documento
     configurado en globalThis.__remoto (o "vacío") y captura la escritura en
     globalThis.__capturado, para comprobar qué se envió sin un Firestore real.
     `__transaccionFn` permite que los tests simulen rechazos de Firestore
     (permission-denied, red); se declara aquí porque los stubs de Firebase van
     todos con `var` para no chocar con el `const` del script real. */
  "doc=(_db, ...ruta)=>({ruta}),__transaccionFn=null;" +
  "globalThis.__setTx=f=>{ globalThis.__transaccionFn=f; };" +
  "globalThis.__resetTx=()=>{ globalThis.__transaccionFn=null; };\n" +
  /* El stub base se captura en una constante declarada ANTES de exponer el
     envoltorio: `__transaccionFn`/`runTransaction` viven en el objeto global y
     el envoltorio se leería a sí mismo (RangeError de recursión).
     IMPORTANTE: la transacción real escribe EN EL SERVIDOR y `store.save()` devuelve
     el documento que quedó (`escrito`) para usarlo como BASE confirmada. Por eso el
     stub imita al SDK: tras `set()`, la lectura siguiente (`get`) devuelve ya el
     documento escrito (antes se quedaba con el remoto viejo y la app creía que el
     servidor tenía otra cosa distinta a lo que acababa de guardar). */
  "const __txBase=async(_db,fn)=>{ let __ultimo=null; let __escribio=false; let __ruta=null;" +
  "  const __mismoDoc=()=>{ const r=globalThis.__remoto; if(!r) return false;" +
  "    if(!__ruta || __ruta.length<2) return true; return r.id===__ruta[__ruta.length-1] || !('id' in r); };" +
  "  await fn({get:(ref => { __ruta = (ref && ref.ruta) || null; return Promise.resolve({exists:()=>!!(__ultimo||(__mismoDoc() && globalThis.__remoto))," +
  "    data:()=>JSON.parse(JSON.stringify(__ultimo||((__mismoDoc() && globalThis.__remoto)||null)))}); }) ," +
  "    set:(ref,datos)=>{ __ruta = (ref && ref.ruta) || __ruta; globalThis.__capturado={ref,datos}; __escribio=true; __ultimo=JSON.parse(JSON.stringify(datos)); }," +
  "    delete:()=>{ globalThis.__capturado={ref:null,datos:null}; __escribio=true; } });" +
  "  if(__escribio){ globalThis.__remoto = JSON.parse(JSON.stringify(__ultimo)); }" +
  "  return __escribio ? __ultimo : null; };" +
  "globalThis.__resetNube=()=>{ globalThis.__remoto=null; globalThis.__capturado=null; globalThis.__snapCb=null; };" +
  "globalThis.runTransaction=async(_db,fn)=>await (globalThis.__transaccionFn||__txBase)(_db,fn);\n" +
  /* `marcarCampo` y `camposMarcados` son funciones de fusion.js: el sandbox evalúa
     TODO en el mismo contexto vm, así que se exponen juntas para que los tests
     puedan marcar campos como lo haría el usuario al capturar. */
  "globalThis.__firmar=firmar; globalThis.__marcar=fusionar;\n" +
  "var serverTimestamp=()=>({__st:true}),getDoc=()=>Promise.resolve({exists:()=>false,data:()=>null})," +
  /* onSnapshot: escucha en vivo del folio abierto. El stub registra el callback y
     devuelve la función para cancelarla, como el SDK real. */
  "onSnapshot=(_ref,cb)=>{ globalThis.__snapCb=cb; globalThis.__snapLlamadas=(globalThis.__snapLlamadas||0)+1; return ()=>{ globalThis.__snapCancel=1; }; }," +
  "getAuth=()=>({}),signInWithEmailAndPassword=()=>Promise.resolve(),signOut=()=>Promise.resolve()," +
  "onAuthStateChanged=()=>{},setPersistence=()=>Promise.resolve(),browserLocalPersistence={},browserSessionPersistence={}," +
  "sendEmailVerification=()=>Promise.resolve();\n" +
  /* Stub del súper buscador (busqueda.js): app.js importa `buscarRegistros`.
     Los tests de flujo no abren el Historial, pero se define para que el vm
     nunca falle por una referencia ausente. Devuelve todos los registros. */
  "const buscarRegistros=(registros)=>((registros||[]).map(registro=>({registro,partidas:[]})));\n" +
  "const normalizarTexto=(s)=>{ if(s==null) return \"\"; return String(s).normalize(\"NFD\").replace(/\\p{Diacritic}/gu,\"\").toLowerCase().replace(/\\s+/g,\" \").trim(); };\n" +
  /* La config REAL no se versiona (firebase-config.js está en .gitignore). Se
     inyecta un fixture equivalente para reproducir el modo nube (cloud === true)
     sin depender de un archivo ausente en CI. */
  "const firebaseConfig={apiKey:'AIzaSyTEST',projectId:'microinventarios-test'};\n" + code;

/* --- Nodos del DOM (un solo objeto por id, con innerHTML capturado) --- */
const nodos = {};
const pantallas = [];
const protoNodo = {
  get innerHTML() { return this._html; },
  set innerHTML(v) { this._html = v; pantallas.push(v); }
};
function nodo(id) {
  if (nodos[id]) return nodos[id];
  const n = Object.create(protoNodo);
  Object.assign(n, {
    id, _html: "", textContent: "", value: "", hidden: false, disabled: false,
    files: [], isConnected: true, dataset: {}, style: {},
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    insertAdjacentHTML() {}, querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
    getAttribute: () => "", setAttribute() {}
  });
  nodos[id] = n;
  return n;
}
["app","badge","mail","sesion","login","loginErr","loginBtn","formLogin","nNueva","nHist","salir"].forEach(nodo);

const sandbox = {
  console, setTimeout, clearTimeout, setInterval, clearInterval,
  firebase: {}, pdfjsLib: { GlobalWorkerOptions: {} }, jspdf: {},
  Date, Math, JSON, Number, String, Array, Object, Promise, confirm: () => true,
  alert: () => {}, location: { reload() {} }, navigator: { onLine: true }, Blob: class {},
  /* Objetos que usa el flujo del Paso 5 (compartir el PDF y vista previa). */
  File: class { constructor(partes, nombre, opciones){ this.name = nombre; this.type = (opciones || {}).type; } },
  URL: { createObjectURL: () => "blob:pdf", revokeObjectURL: () => {} },
  /* window.addEventListener se usa para pagehide/beforeunload (autoguardado al
     cerrar). En el DOM real existe; aquí se ignora sin registrarlo. */
  addEventListener: () => {}, removeEventListener: () => {}
};
/* --- DOMParser mínimo para los fixtures CFDI ---
   Node no trae DOMParser. La app lo usa en extraerXML()/leerCabeceraCFDI() para
   leer el comprobante. En vez de un motor XML completo, se implementa un parser
   ligero que reconoce etiquetas (con o sin cierre), atributos y self-closing, que
   es lo que necesitan los fixtures. Expone getElementsByTagName(), getAttribute(),
   querySelector() y querySelectorAll() con la semántica que usa la app. */
function parseXML(texto){
  const raiz = { tag: "#doc", attrs: {}, hijos: [] };
  const pila = [raiz];
  const re = /<([!?/]?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*"[^"]*")*)\s*(\/?)>/g;
  let m;
  while((m = re.exec(texto))){
    const [, cierre, tag, attrsTxt, auto] = m;
    if(cierre === "!" || cierre === "?") continue;           /* <!DOCTYPE/<?xml */
    if(cierre === "/"){                                        /* cierre de etiqueta */
      if(pila.length > 1) pila.pop();
      continue;
    }
    const attrs = {};
    const ra = /([\w:.-]+)\s*=\s*"([^"]*)"/g;
    let a;
    while((a = ra.exec(attrsTxt))) attrs[a[1]] = a[2];
    const nodo = { tag, attrs, hijos: [] };
    pila[pila.length - 1].hijos.push(nodo);
    if(!auto) pila.push(nodo);                                 /* abierta: anida */
  }
  const recorrer = (n, fn) => { fn(n); n.hijos.forEach(h => recorrer(h, fn)); };
  const doc = {
    querySelector: sel => (sel === "parsererror" ? null : null),
    getElementsByTagName(t){ const out = []; recorrer(raiz, n => { if(n.tag === t) out.push(el(n)); }); return out; },
    querySelectorAll(sel){
      const tags = sel.split(",").map(s => s.replace(/[[\].]/g, "").trim()).filter(Boolean);
      const out = [];
      recorrer(raiz, n => { if(tags.some(t => n.attrs && t in n.attrs)) out.push(el(n)); });
      return out;
    }
  };
  const el = n => ({ getAttribute: k => (k in n.attrs ? n.attrs[k] : null) });
  return doc;
}
sandbox.DOMParser = function(){ this.parseFromString = t => parseXML(String(t)); };

sandbox.globalThis = sandbox;
vm.createContext(sandbox);
/* `nodo` se declara DENTRO del contexto: sus closures ven el `nodos` del test,
   así que el vm y el test comparten exactamente los mismos objetos. */
sandbox.__nodos = nodos;
sandbox.__pantallas = pantallas;
sandbox.__handlers = {};
/* El almacén vive como funciones planas: un objeto pasado desde el test no ve las
   escrituras que hace el propio closure del store dentro del contexto. */
const ls = { datos: {} };
sandbox.__lsGet = k => (k in ls.datos ? ls.datos[k] : null);
sandbox.__lsSet = (k, v) => { ls.datos[k] = String(v); };
sandbox.__lsDel = k => { delete ls.datos[k]; };
sandbox.__ls = () => JSON.stringify(ls.datos);
vm.runInContext([
  "var nodos = globalThis.__nodos;",
  "var nodo = id => { if (nodos[id]) return nodos[id]; const n = Object.create(nodos.__proto__);",
  "  Object.assign(n, {id, _html:'', textContent:'', value:'', hidden:false, disabled:false,",
  "    files:[], isConnected:true, dataset:{}, classList:{toggle(){},add(){},remove(){},contains:()=>false},",
  "    insertAdjacentHTML(){}, querySelector:()=>null, querySelectorAll:()=>[], addEventListener(){},",
  "    getAttribute:()=>'', setAttribute(){}}); nodos[id]=n; return n; };",
  "var document = { get app(){ return nodo('app'); }, getElementById: id => nodo(id),",
  /* La app llama a querySelector('#app'), querySelector('[data-d=\"0\"]'), etc.
     El stub normaliza: quita '#', corchetes y comillas, y cae a un nodo genérico
     para los selectores que no son un id simple. */
  "  querySelector: sel => { const id = String(sel).replace(/^#/, '').replace(/^\\[data-[a-z]+=?.?([^\\]\"']*).?\\]$/, '$1');",
  "    return nodo(nodos[id] ? id : 'gen:' + sel); },",
  "  querySelectorAll: () => [],",
  /* La app registra el manejador de clics con addEventListener: se guarda para
     poder disparar clics reales en las pruebas de navegación. */
  "  addEventListener: (ev, fn) => { globalThis.__handlers[ev] = fn; },",
  "  body: { classList: { add() {}, remove() {} } }, createElement: () => nodo('tmp') };",
  "var localStorage = { getItem: k => globalThis.__lsGet(k),",
  "  setItem: (k, v) => { globalThis.__lsSet(k, v); },",
  "  removeItem: k => { globalThis.__lsDel(k); } };",
  "var window = globalThis;"
].join("\n"), sandbox);


/* El script real de la app se ejecuta al final, como en el navegador. */
vm.runInContext(code, sandbox, { filename: "index.html" });

/* Handles y helpers, evaluados dentro del contexto para compartir reino. */
vm.runInContext([
  "globalThis.app = { ULTIMO, PASOS, completa, resumen, resultado, normalizar, guardable, blank,",
  "  huella, hayAvance, botonOtroFolio, bloqueAjuste, paso, render, crearPDF, A, sumarReal,",
  "  sincronizarVerificador, avanceFolio, folioTerminado, barraAvanceHTML, actualizarBarraAvance,",
  "  pasoCompleto, llegoAlUltimoPaso,",
  "  renderHist: () => renderHist(),",
  "  procesarLoteXML, auditoriaDesdeCFDI, claveFacturaDe, partidasDeCFDI, extraerXML,",
  "  leerArchivoFactura, pintarExtraccion, aplicarExtraccion, CAMPOS_CABECERA,",
  "  pintarCamposFusionados: () => pintarCamposFusionados(), refrescarEnfocado: () => refrescarEnfocado(),",
  "  aplicarRemoto: (d) => aplicarRemoto(d), hayPendienteLocal: (a) => hayPendienteLocal(a),",
  "  vigilarHistorial, cortarHistorial, idDispositivo, leerFactura,",
  "  actualizarCrono, tiempoPaso, tiempoTotal, bloqueCronoHTML, pintarCronoTiempo, textoCrono,",
  "  pausarCronoAlSalir: (o) => pausarCronoAlSalir(o), guardarAlSalir: (o) => guardarAlSalir(o), cerrarTramo,",
  "  textoIndicador, texto: () => nodo('app').innerHTML, estado: () => ({vista, msg}), cloud,",
  "  avisoRemoto, desuscribirFolio, suscribirFolio, marcaSello,",
  "  problemaDePermiso, motivoPermiso, msgNoGuardado, AVISO_PERMISO, AVISO_RED, firebaseError,",
  "  CORREO_AUTORIZADO, esCorreoAutorizado, mostrarApp,",
  "  mostrarRestringido: () => nodo('app').innerHTML,",
  "  rechazo: () => rechazoGuardado, indicador: () => textoIndicador(),",
  "  guardar: () => globalThis.__guardar(),",
  "  comAbierto: () => comAbierto, alternarComentario, cerrarComentario, campoEnfocado,",
  "  motivoVisible, motivoVigente, tieneComentario,",
  "  purgarFoliosVencidos, borrarVencidos, leerMarcaPurga, soltarFolioPurgado, store,",
  "  listaVista: () => window._list, setVista: v => { vista = v; },",
  "  estadoAuto: () => ({ msg: autoguardadoMsg, rechazo: rechazoGuardado, guardando: autoguardando }),",
  "  editado: () => editadoPor, remoto: () => folioRemoto,",
  "  autoguardar: () => globalThis.__auto(),",
  "  intentos: () => globalThis.__intentos, aviso: () => avisoSinGuardar() };",
  /* Envoltorios que corren dentro del contexto para ver las variables del closure.
     `__autos` cuenta las escrituras reales disparadas (para comprobar que un eco no
     provoca un guardado) y `__intentos` las que pide el propio test. */
  "globalThis.__intentos = 0;",
  "globalThis.__autos = 0; const __auto0 = autoguardar; autoguardar = async () => { globalThis.__autos++; return await __auto0(); };",
  "globalThis.__auto = async () => { globalThis.__intentos++; return await autoguardar(); };",
  "globalThis.__guardar = async () => await guardar();"
].join("\n"), sandbox);
const app = sandbox.app;
const A = app.A;

/* Aislamiento entre pruebas: el "servidor" simulado (__remoto), lo capturado, la
   escucha activa y los listeners del DOM no deben arrastrarse de una prueba a otra.
   Desde que la transacción escribe de verdad en el servidor del stub (para que
   `store.save()` devuelva el documento que quedó como BASE confirmada), sin esto
   una prueba veía el folio que dejó la anterior. */
beforeEach(() => {
  if (typeof sandbox.__resetNube === "function") sandbox.__resetNube();
  sandbox.__remoto = null;
  sandbox.__capturado = null;
  sandbox.__snapCb = null; sandbox.__snapLlamadas = 0;
  /* Se corta la escucha del folio (sin pasar por marcarFolioBorrado: no hay
     snapshot inexistente de por medio) y se olvida el bloqueo "folio eliminado". */
  try {
    vm.runInContext(
      "if(_cancelarFolio){ try{ _cancelarFolio(); }catch(e){} } _cancelarFolio=null; _folioId=null;" +
      " folioRemoto=null; folioDesconocido=false; editadoPor='';" +
      " if(encontrado){ encontrado=false; rechazoGuardado='';" +
      "   if(autoguardadoMsg===AVISO_FOLIO_BORRADO) autoguardadoMsg=''; }",
      sandbox);
  } catch (e) { /* aún sin dominio cargado */ }
  /* El refresco visual del cronómetro abre un setInterval: en Node (sandbox vm)
     mantendría vivo el proceso entre pruebas. Se apaga en cada aislamiento. */
  /* (si aun no hay dominio, no hay nada que parar) */
  vm.runInContext("if(typeof pararRefrescoCrono === 'function') pararRefrescoCrono();", sandbox);
});

/* Al terminar TODO el archivo se apaga el refresco visual del cronómetro: su
   setInterval (del reino de Node, porque el sandbox usa el setInterval real)
   impediría que el proceso de pruebas terminara. */
after(() => {
  vm.runInContext("if(typeof pararRefrescoCrono === 'function') pararRefrescoCrono();", sandbox);
});

test("arranque y modelo de pasos (PV/BR, sin SICAR)", async () => {
ok(app.cloud === true, "la app arrancó en modo nube (con la config del test)");
ok(typeof app.texto() === "string", "el DOM mínimo responde al render (largo " + app.texto().length + ")");

/* --- Captura completa en 5 pasos, sin capturar nunca "sicar" ---
   ACTUALIZADO (regla estricta de folio terminado): el documento debe traer el
   MOTIVO de la diferencia del Paso 3 y AMBOS conteos del Paso 4 (realPV y
   realBR). La versión anterior dejaba el motivo vacío con `recib` 8 < `fact` 10:
   ese folio ya NO cuenta como terminado (pasoCompleto(a,3) exige el motivo). */
A.fecha = "2026-09-29"; A.linea = "Volkswagen"; A.proveedor = "Proveedor SA";
A.folio = "A-9912"; A.encargado = "Luis";
A.partidas = [{ codigo: "ABC-1", desc: "Filtro", fact: "10" }];
app.normalizar(A);
A.paso = 3; A.partidas[0].recib = "8"; A.partidas[0].motivo = "Faltaron 2 piezas en el camión";
A.paso = 4; A.verificador = "Ana"; A.partidas[0].realPV = "4"; A.partidas[0].realBR = "3"; A.partidas[0].real = "7";
A.paso = 5;

ok(app.ULTIMO === 5, "ULTIMO === 5 (cinco pasos)");
ok(app.PASOS.length === 5, "PASOS tiene 5 entradas: " + app.PASOS.map(p => p.t).join(" | "));
ok(!app.PASOS.some(p => /sicar/i.test(p.t)), "ningun paso se llama SICAR");
ok(app.PASOS[4].t === "Hallazgos y reporte", "el paso 5 es 'Hallazgos y reporte'");
ok(app.completa(A) === true, "con recib y real (sin sicar) la auditoria esta COMPLETA");
ok(app.PASOS[4].ok(A) === true, "el paso 5 se evalua sin exigir sicar");

/* --- Responsable automático: linea y encargado YA NO se capturan ---
   Objetivo: las auditorías NUEVAS no escriben `linea` ni `encargado` (el
   responsable sale de la sesión → campo `email`), pero las VIEJAS que sí los
   traen se siguen leyendo sin romper nada. */
const nuevo = app.blank();
ok(!("linea" in nuevo) && !("encargado" in nuevo),
   "blank() NO crea linea ni encargado");
ok(nuevo.email === "", "blank() reserva el campo email para el responsable de la sesión");

/* El Paso 1 ya no exige linea ni encargado: con fecha, proveedor y folio basta. */
const p1 = app.blank();
p1.fecha = "2026-05-05"; p1.proveedor = "ACME"; p1.folio = "F-1";
ok(app.PASOS[0].ok(p1) === true, "el Paso 1 se completa sin linea ni encargado");
delete p1.proveedor;
ok(app.PASOS[0].ok(p1) === false, "el Paso 1 sigue exigiendo proveedor");

/* normalizar(): ausente → se elimina (doc nuevo); válido → se conserva (doc viejo). */
const sinCampos = app.normalizar({ id: "n1", fecha: "2026-05-05", proveedor: "P", folio: "F-2",
  partidas: [{ codigo: "C", desc: "D", fact: "1" }], paso: 1 });
ok(!("linea" in sinCampos) && !("encargado" in sinCampos),
   "normalizar() no escribe linea/encargado cuando no vienen (doc nuevo)");
ok(app.guardable(sinCampos) === true, "guardable() acepta un documento sin linea/encargado");

const viejoOk = app.normalizar({ id: "v2", fecha: "2026-05-05", proveedor: "P", folio: "F-3",
  linea: "Volkswagen", encargado: "Luis", partidas: [{ codigo: "C", desc: "D", fact: "1" }], paso: 1 });
ok(viejoOk.linea === "Volkswagen" && viejoOk.encargado === "Luis",
   "normalizar() CONSERVA linea/encargado válidos de un documento viejo");

const viejoMalo = app.normalizar({ id: "v3", fecha: "2026-05-05", proveedor: "P", folio: "F-4",
  linea: "Nissan", encargado: 5, partidas: [{ codigo: "C", desc: "D", fact: "1" }], paso: 1 });
ok(!("linea" in viejoMalo) && !("encargado" in viejoMalo),
   "normalizar() descarta linea/encargado inválidos (las reglas los denegarían)");

/* hayAvance(): sin linea/encargado, un folio vacío sigue sin contar como avance. */
const vacio = app.blank();
ok(app.hayAvance(vacio) === false, "hayAvance() es false en un folio recién abierto (sin linea/encargado)");
ok(app.hayAvance(p1) === true, "hayAvance() detecta folio/proveedor aunque no haya linea/encargado");

/* La app real solo pinta con sesión iniciada (cloud && !usuario sale de render()).
   En el navegador eso lo resuelve onAuthStateChanged; aquí se simula un usuario
   verificado, igual que en la vista previa de firebaseConfig. */
vm.runInContext("usuario = { uid: 'prueba-uid', email: 'prueba@ejemplo.mx', emailVerified: true };", sandbox);

/* --- Render y navegacion --- */
A.paso = 1;
sandbox.__chk = "";
vm.runInContext("globalThis.__diag = (() => { try { render(); return 'ok'; } catch (e) { return String(e && e.message || e); } })()", sandbox);
const htmlPaso1 = app.texto();
ok(sandbox.__diag === "ok", "render() no lanza excepción (diag=" + sandbox.__diag + ")");
ok(htmlPaso1.length > 100, "render() en Paso 1 pinto la pantalla (largo " + htmlPaso1.length + ")");
ok(/Paso 1/.test(htmlPaso1) && /Paso 5/.test(htmlPaso1) && !/Paso 6/.test(htmlPaso1),
   "la barra muestra los pasos 1..5 y ninguno 6: " + (htmlPaso1.match(/<b>Paso \d<\/b>/g) || []).join(" "));
for (const n of [1, 2, 3, 4, 5]) {
  A.paso = n;
  const h = app.paso(n);
  ok(typeof h === "string" && h.length > 50 && !/sicar/i.test(h), "paso(" + n + ") devuelve HTML sin sicar");
}
const hall = app.paso(5);
ok(!/SICAR/i.test(hall), "la pantalla de hallazgos no lista columna SICAR");
ok(/data-go="4"/.test(hall), "el boton Anterior del paso 5 lleva al paso 4");

/* --- Paso 1: sin campos Línea/Encargado; responsable de solo lectura --- */
const p1ui = app.paso(1);
ok(!/data-i="c" data-k="linea"/.test(p1ui) && !/<select/.test(p1ui),
   "el Paso 1 ya no ofrece el selector de Línea");
ok(!/data-k="encargado"/.test(p1ui),
   "el Paso 1 ya no ofrece el campo Encargado");
ok(/data-i="c" data-k="fecha"/.test(p1ui) && /data-k="proveedor"/.test(p1ui) && /data-k="folio"/.test(p1ui),
   "el Paso 1 conserva fecha, proveedor y folio (ahora identificados con data-i=\"c\")");
ok(/Responsable/.test(p1ui) && /readonly/.test(p1ui) && /prueba@ejemplo\.mx/.test(p1ui),
   "el Paso 1 muestra el responsable de la sesión como solo lectura");

/* --- Paso 4: conteo dividido en dos columnas (PV y BR) que suman el total --- */
const p4 = app.paso(4);
ok(/data-k="realPV"/.test(p4) && /data-k="realBR"/.test(p4),
   "el Paso 4 ofrece columnas separadas de captura para PV y BR");
ok(/Piso de Ventas/.test(p4) && /Bodega/.test(p4) && /Total real/.test(p4),
   "el Paso 4 etiqueta PV (Piso de Ventas), BR (Bodega) y el Total real");
ok(!/data-k="division"/.test(p4) && !/<select/.test(p4),
   "el Paso 4 ya no usa el selector de división (ahora son dos cantidades)");
ok(!app.PASOS[3].ok({ verificador: "V", partidas: [{ realPV: "", realBR: "3" }] }),
   "el Paso 4 no se da por ok si falta la cantidad de PV");
ok(!app.PASOS[3].ok({ verificador: "V", partidas: [{ realPV: "4", realBR: "" }] }),
   "el Paso 4 no se da por ok si falta la cantidad de BR");
ok(app.PASOS[3].ok({ verificador: "V", partidas: [{ realPV: "4", realBR: "3" }] }),
   "el Paso 4 se da por ok con PV y BR capturados en cada partida");
ok(app.sumarReal({ realPV: "4", realBR: "3" }) === "7",
   "sumarReal() suma PV + BR = 7");
ok(app.sumarReal({ realPV: "", realBR: "" }) === "",
   "sumarReal() deja el total vacío si no hay conteo en ninguna división");
ok(app.sumarReal({ realPV: "4", realBR: "" }) === "4",
   "sumarReal() toma solo PV si BR está vacío (parte no contada en Bodega)");

/* --- Verificador automático (Paso 4): sale de la sesión, ya no se captura ---
   El verificador se autocompleta con el correo de quien tiene la sesión abierta,
   solo si está vacío, y se fija antes de guardar/avanzar para que quede en el PDF.
   Una auditoría VIEJA con su verificador escrito a mano lo conserva. */

/* UI: el campo es de solo lectura y muestra el correo de la sesión. */
ok(/Verificador/.test(p4) && /readonly/.test(p4) && /prueba@ejemplo\.mx/.test(p4),
   "el Paso 4 muestra el Verificador de la sesión como solo lectura");
ok(!/data-f="verificador"/.test(p4),
   "el Paso 4 ya no expone el Verificador como campo editable (data-f)");

/* El Paso 4 avanza con solo PV/BR: sin verificador sigue ok. */
ok(app.PASOS[3].ok({ partidas: [{ realPV: "4", realBR: "3" }] }) === true,
   "el Paso 4 se da por ok con PV y BR aunque no haya verificador");
ok(app.PASOS[3].ok({ verificador: "", partidas: [{ realPV: "4", realBR: "3" }] }) === true,
   "el Paso 4 se da por ok con el verificador vacío");

/* huella() detecta el cambio del verificador → el autoguardado se dispara.
   Se comprueban dos documentos idénticos salvo por el verificador. */
const baseHuella = { folio: "F-1", fecha: "2026-05-05", proveedor: "P", email: "e", paso: 4,
  partidas: [{ codigo: "C", desc: "D", fact: "1", recib: "1", realPV: "1", realBR: "0", real: "1" }] };
const conVerif = Object.assign({}, baseHuella, { verificador: "prueba@ejemplo.mx" });
const sinVerif = Object.assign({}, baseHuella, { verificador: "" });
ok(app.huella(conVerif) !== app.huella(sinVerif),
   "huella() cambia cuando se fija el verificador (dispara el autoguardado)");

/* Autocompletado y respeto del valor guardado. Se prueba sobre una copia LOCAL del
   documento para no alterar la auditoría A que usan las pruebas siguientes. */
const rVerif = await vm.runInContext(
  "(function(){" +
  "  const respaldo = A;" +
  "  const out = {};" +
  /* 1) Con sesión y verificador vacío → toma el correo de la sesión. */
  "  A = blank(); A.verificador = ''; sincronizarVerificador(); out.conSesion = A.verificador;" +
  /* 2) No pisa un verificador ya escrito (auditoría vieja / ya verificada). */
  "  A.verificador = 'Ana'; sincronizarVerificador(); out.respetado = A.verificador;" +
  /* 3) Sin sesión no hay correo que asignar: queda vacío y no falla. */
  "  const u = usuario; usuario = null;" +
  "  A = blank(); A.verificador = ''; sincronizarVerificador(); out.sinSesion = A.verificador;" +
  /* 4) Sin sesión el Paso 4 sigue avanzando con solo PV/BR. */
  "  out.pasoOkSinSesion = PASOS[3].ok({ partidas: [{ realPV: '4', realBR: '3' }] });" +
  "  usuario = u;" +
  "  A = respaldo;" +
  "  return JSON.stringify(out);" +
  "})()", sandbox);
const vv = JSON.parse(rVerif);
ok(vv.conSesion === "prueba@ejemplo.mx",
   "sincronizarVerificador() completa el verificador con el correo de la sesión");
ok(vv.respetado === "Ana",
   "sincronizarVerificador() NO pisa un verificador ya guardado");
ok(vv.sinSesion === "",
   "sin sesión sincronizarVerificador() deja el verificador vacío sin fallar");
ok(vv.pasoOkSinSesion === true,
   "sin sesión el Paso 4 sigue avanzando con solo PV/BR");


/* --- Resumen, resultado y bloque de ajuste --- */
const r = app.resumen([A]);
ok(r.part === 1 && r.falt === 2 && r.sobr === 0,
   "resumen: part=" + r.part + " falt=" + r.falt + " sobr=" + r.sobr + " (recib 8 vs fact 10)");
ok(r.neto === undefined, "resumen ya no devuelve neto (real vs SICAR)");
ok(r.totalAjuste === r.recib + r.real, "totalAjuste = recibido + real = " + r.totalAjuste);
ok(r.real === 7 && r.realPV === 4 && r.realBR === 3,
   "resumen separa el conteo: realPV=" + r.realPV + " realBR=" + r.realBR + " real=" + r.real);
ok(r.real === r.realPV + r.realBR, "resumen: real (PV+BR) = " + r.real);
ok(app.resultado({ codigo: "x", fact: "10", recib: "8", real: "7", sicar: "99" }) === "Faltante en recepci\u00f3n",
   "resultado() ignora el sicar de un documento viejo");
ok(!/SICAR/.test(app.bloqueAjuste(r)), "el bloque de ajuste en pantalla no cita SICAR");

/* --- Normalizacion de un documento viejo (paso 6 + campo sicar) --- */
const viejo = app.normalizar({ id: "v1", fecha: "2026-09-01", linea: "Chevrolet", folio: "V-1",
  proveedor: "P", creado: 1, partidas: [{ codigo: "C", desc: "D", fact: "5", recib: "5", real: "5", sicar: "4" }], paso: 6 });
ok(viejo.paso === 5, "un documento guardado en el paso 6 se degrada al paso " + viejo.paso);
ok(!("sicar" in viejo.partidas[0]), "normalizar() descarta sicar (hasOnly() lo rechazaria)");
ok(Object.keys(viejo.partidas[0]).join(",") === "codigo,desc,fact,recib,realPV,realBR,motivo,comentario,real,pid",
   "la partida queda con los seis campos de siempre, los textos nuevos (motivo y comentario vacíos) y su pid estable: " + Object.keys(viejo.partidas[0]).join(","));
ok(viejo.partidas[0].realPV === "5" && viejo.partidas[0].realBR === "" && viejo.partidas[0].real === "5",
   "un documento viejo con solo 'real' migra su total a PV (realPV=5, realBR='', real=5)");
/* ACTUALIZADO (regla estricta): este documento NO está terminado. Migra su total
   a PV y deja BR vacío, así que el Paso 4 está incompleto aunque tenga `real`.
   Antes contaba como completo y por eso aparecía en «Terminadas». Se documenta
   aquí el cambio de expectativa: completa() ahora exige realPV Y realBR. */
ok(app.completa(viejo) === false,
   "un documento viejo migrado (BR vacío) se queda en «En captura»: el Paso 4 exige PV y BR");
ok(app.avanceFolio(viejo).terminado === false && app.avanceFolio(viejo).porcentaje < 100,
   "y su barra de avance no llega al 100 %: " + app.avanceFolio(viejo).porcentaje + " %");
ok(app.guardable(viejo) === true, "el documento normalizado pasa guardable()");

/* --- Huella, avance y boton de otro folio --- */
ok(app.huella(A) !== app.huella(viejo), "huella() distingue documentos distintos");
ok(app.hayAvance(A) === true, "hayAvance() detecta la captura en curso");
ok(/Empezar otro folio/.test(app.botonOtroFolio()), "botonOtroFolio() se sigue ofreciendo");

});

/* --- PDF: helpers y casos aislados ---
   Cada corrida rearma el espía de jsPDF (sandbox.jspdf) para contar páginas,
   tablas y textos de esa corrida. Las pruebas de PDF viven en test() propios
   para que un fallo no oculte los demás casos. */

/* El documento A se deja EN EL PASO 5 para las pruebas de PDF: el bloque anterior
   lo movió al Paso 1 para pintar la pantalla, y desde la regla estricta
   (folioTerminado) un folio fuera del Paso 5 ya no se puede reportar. Como el
   `A.paso = 1` ocurre DENTRO de una prueba, se fuerza `paso: 5` en el momento de
   reportar (tiempo de prueba). Solo se toca el paso: las partidas y el resto de
   los campos del documento se respetan para no alterar lo que cada prueba arma. */
const conPasoFinal = (d) => (d && d.folio && d.folio === A.folio ? Object.assign({}, d, { paso: 5 }) : d);

const correrPDF = (docs, titulo) => {
  const spy = { tablas: [], textos: [], guardado: "", paginas: 1, addPage: 0 };
  const JsPDF = function () {
    const api = {
      internal: { pageSize: { getWidth: () => 612, getHeight: () => 792 } },
      lastAutoTable: { finalY: 300 },
      setFillColor() {}, rect() {}, setTextColor() {}, setFont() {}, setFontSize() {},
      setDrawColor() {}, line() {},
      addPage() { spy.addPage++; spy.paginas++; api.lastAutoTable = { finalY: 100 }; },
      setPage() {}, getNumberOfPages: () => spy.paginas,
      text: t => { spy.textos.push(String(t)); (spy.orden = spy.orden || []).push({ tipo: "texto", valor: String(t) }); },
      /* Cada fila avanza el cursor ~20pt: así un folio con muchas partidas empuja
         el `y` más allá del alto de página y se ejercita el salto de página. */
      autoTable: o => { spy.tablas.push({ head: o.head[0], filas: o.body.length, resalta: o.didParseCell, body: o.body });
        /* Se registra el ORDEN global de los eventos de dibujo (texto vs tabla) para
           poder comprobar que el tiempo va ARRIBA de la tabla de artículos. */
        (spy.orden = spy.orden || []).push({ tipo: "tabla", startY: o.startY });
        api.lastAutoTable = { finalY: (o.startY || 100) + o.body.length * 20 }; },
      save: n => { spy.guardado = n; }
    };
    return api;
  };
  /* app.js exige que el plugin autoTable esté registrado (jsPDF.API.autoTable),
     igual que cuando se carga jspdf-autotable desde el CDN. */
  JsPDF.API = { autoTable: true };
  sandbox.jspdf = { jsPDF: JsPDF };
  sandbox.jsPDF = JsPDF;
  /* Se reporta el documento con el paso 5 forzado (ver conPasoFinal). */
  const utiles = (Array.isArray(docs) ? docs : []).map(conPasoFinal);
  app.crearPDF(utiles, titulo);
  return spy;
};



test("PDF por folio: la tabla de artículos tiene las columnas de siempre y la de incidencia", () => {
  const pdf = correrPDF([Object.assign({}, A)], "Prueba");
  const detalle = pdf.tablas.filter(t => /C\u00f3digo/.test(t.head.join("")))[0];
  ok(!!detalle && detalle.head.join("|") ===
    "C\u00f3digo|Descripci\u00f3n|Fact.|Recib.|Dif. recep.|Real PV|Real BR|Real total|Resultado|Incidencia / comentario",
     "la tabla por partida conserva el orden y agrega la columna de incidencia/comentario (Fase 3): " +
     (detalle ? detalle.head.join(" | ") : "sin tabla"));
  const celda = i => ({ section: "body", column: { index: i }, row: { raw: [] }, cell: { styles: {} } });
  let c = celda(8); c.row.raw[8] = "Faltante en recepci\u00f3n"; detalle.resalta(c);
  ok(Array.isArray(c.cell.styles.fillColor), "un hallazgo pinta la fila usando el indice 8 (Resultado)");
  c = celda(8); c.row.raw[8] = "Conforme"; detalle.resalta(c);
  ok(!c.cell.styles.fillColor, "una partida conforme no se pinta");
  /* El motivo (Paso 3) y el comentario (Paso 4) llegan al PDF en su columna. */
  const doc = Object.assign({}, A, {
    partidas: [Object.assign({}, A.partidas[0], { motivo: "Faltó una caja", comentario: "Revisar con el proveedor" })]
  });
  const pdf2 = correrPDF([doc], "Prueba");
  const tabla2 = pdf2.tablas.filter(t => /C\u00f3digo/.test(t.head.join("")))[0];
  const nota = tabla2 && tabla2.body[0][9];
  ok(nota && /Motivo: Falt\u00f3 una caja/.test(nota) && /Comentario: Revisar con el proveedor/.test(nota),
     "el motivo y el comentario salen en la columna de incidencia del PDF: " + nota);
});


test("PDF por folio: una sola partida", () => {
  const spyUna = correrPDF([Object.assign({}, A)], "Prueba 1 partida");
  ok(spyUna.tablas.length === 1 && spyUna.tablas[0].filas === 1,
     "PDF con 1 partida: una tabla de 1 fila");
  ok(/Folio A-9912/.test(spyUna.textos.join(" ")), "PDF con 1 partida: incluye el encabezado del folio");
});

test("PDF por folio: muchas partidas obliga a saltar de página", () => {
  const muchas = app.normalizar({
    id: "muchas", fecha: "2026-09-01", folio: "M-1", proveedor: "P", email: "e@e.mx", verificador: "V", paso: 5,
    partidas: Array.from({ length: 60 }, (_, i) => ({ codigo: "C-" + i, desc: "Art " + i, fact: "10", recib: "10", realPV: "5", realBR: "5", real: "10" }))
  });
  const spyMuchas = correrPDF([muchas], "Prueba muchas partidas");
  ok(spyMuchas.tablas.length === 1 && spyMuchas.tablas[0].filas === 60,
     "PDF con muchas partidas: una tabla de 60 filas");
  ok(spyMuchas.addPage >= 1, "PDF con muchas partidas: salta de página (" + spyMuchas.addPage + ")");
  ok(/Página 1 de/.test(spyMuchas.textos.join(" ")), "PDF con muchas partidas: numera las páginas");
});

test("PDF: auditoría vieja no rompe y usa `encargado` como responsable", () => {
  /* ACTUALIZADO (regla estricta de folio terminado): el fixture trae ahora las
     DOS divisiones del conteo (realPV y realBR). Un documento migrado con solo
     `real` deja BR vacío y ya NO se puede reportar (el PDF del día no debe
     incluir un folio que sigue en captura). */
  const viejoPDF = app.normalizar({ id: "vp", fecha: "2026-09-01", linea: "Chevrolet", encargado: "Luis",
    folio: "V-9", proveedor: "P", paso: 5,
    partidas: [{ codigo: "C", desc: "D", fact: "5", recib: "5", realPV: "5", realBR: "0", real: "5" }] });
  const spyViejo = correrPDF([viejoPDF], "Prueba auditoría vieja");
  ok(spyViejo.tablas.length === 1, "PDF de auditoría vieja: una sola tabla");
  ok(/Luis/.test(spyViejo.textos.join(" ")), "PDF de auditoría vieja: usa `encargado` como responsable");
  ok(!/Resumen general/.test(spyViejo.textos.join(" ")) && !/Conteo total para ajuste de inventario/.test(spyViejo.textos.join(" ")),
     "PDF de auditoría vieja: tampoco imprime las tablas retiradas");
});

test("PDF del día: una tabla por folio y nombre de archivo del día", () => {
  /* ACTUALIZADO: los fixtures traen las DOS divisiones del conteo; con solo
     `real` el folio se queda en captura y no entra al reporte del día. */
  const dia1 = app.normalizar({ id: "d1", fecha: "2026-09-01", folio: "D1", proveedor: "P1", email: "e@e.mx", verificador: "V", paso: 5, partidas: [{ codigo: "C1", desc: "A", fact: "1", recib: "1", realPV: "1", realBR: "0", real: "1" }] });
  const dia2 = app.normalizar({ id: "d2", fecha: "2026-09-01", folio: "D2", proveedor: "P2", email: "e@e.mx", verificador: "V", paso: 5, partidas: [{ codigo: "C2", desc: "B", fact: "2", recib: "2", realPV: "2", realBR: "0", real: "2" }] });
  const spyDia = correrPDF([dia1, dia2], "Reporte del día 2026-09-01");
  ok(spyDia.tablas.length === 2, "PDF del día: una tabla por folio (" + spyDia.tablas.length + ")");
  ok(spyDia.guardado.indexOf("hallazgos_dia_2026-09-01") === 0, "PDF del día: nombre de archivo correcto: " + spyDia.guardado);
});

/* --- Fase 3, Paso 4 y 5: comentario por artículo y compartir el PDF ----------
   `compartirPDF` se prueba aquí porque forma parte del flujo del Paso 5: debe
   usar la Web Share API cuando el sistema admite archivos y, cuando no, descargar
   el PDF y abrir su vista previa. El objeto navigator del sandbox es mutable a
   propósito para representar un móvil y un escritorio. */


test("compartir el PDF: en móvil usa la hoja del sistema (navigator.share con el archivo)", async () => {
  const r = await vm.runInContext(`(async () => {
    const spy = { guardado: "" };
    jspdf.jsPDF = function () {
      return {
        internal: { pageSize: { getWidth: () => 612, getHeight: () => 792 } },
        lastAutoTable: { finalY: 300 },
        setFillColor() {}, rect() {}, setTextColor() {}, setFont() {}, setFontSize() {},
        setDrawColor() {}, line() {}, setPage() {}, text() {}, addPage() {},
        getNumberOfPages: () => 1, autoTable: () => {},
        save: (n) => { spy.guardado = n; },
        output: () => ({ tipo: "blob" })
      };
    };
    jspdf.jsPDF.API = { autoTable: true };
    /* Móvil: el sistema SI sabe compartir archivos. */
    navigator.canShare = (o) => !!(o && o.files && o.files.length);
    navigator.share = async (o) => { globalThis.__share = o; };
    const r = await compartirPDF([A], "Folio de prueba");
    return JSON.stringify({ r, guardado: spy.guardado });
  })()`, sandbox);
  const salida = JSON.parse(r);
  ok(salida.r === "compartido", "compartirPDF() informa 'compartido' cuando el sistema lo acepta: " + salida.r);
  const enviado = sandbox.__share;
  ok(enviado && Array.isArray(enviado.files) && enviado.files.length === 1,
     "se comparte UN archivo PDF: " + JSON.stringify(enviado && enviado.files && enviado.files.length));
  ok(/^hallazgos_folio_.*\.pdf$/.test(enviado.files[0].name),
     "el archivo compartido es el PDF del folio: " + enviado.files[0].name);
  ok(salida.guardado === "", "al compartir NO se descarga una copia en el dispositivo");
});

test("compartir el PDF: en escritorio descarga, avisa y abre la vista previa", async () => {
  const r = JSON.parse(await vm.runInContext(`(async () => {
    const spy = { guardado: "", abierto: "" };
    jspdf.jsPDF = function () {
      return {
        internal: { pageSize: { getWidth: () => 612, getHeight: () => 792 } },
        lastAutoTable: { finalY: 300 },
        setFillColor() {}, rect() {}, setTextColor() {}, setFont() {}, setFontSize() {},
        setDrawColor() {}, line() {}, setPage() {}, text() {}, addPage() {},
        getNumberOfPages: () => 1, autoTable: () => {},
        save: (n) => { spy.guardado = n; },
        output: () => new Uint8Array(0)
      };
    };
    jspdf.jsPDF.API = { autoTable: true };
    /* Escritorio: el navegador NO puede compartir archivos. */
    navigator.canShare = undefined;
    navigator.share = undefined;
    globalThis.URL.createObjectURL = () => "blob:pdf";
    globalThis.URL.revokeObjectURL = () => {};
    window.open = (u) => { spy.abierto = u; };
    const r = await compartirPDF([A], "Folio de prueba");
    return JSON.stringify({ r, guardado: spy.guardado, abierto: spy.abierto });
  })()`, sandbox));
  ok(r.r === "descargado", "sin Web Share de archivos, compartirPDF() descarga: " + r.r);
  ok(/^hallazgos_folio_.*\.pdf$/.test(r.guardado), "el PDF se descarga con su nombre: " + r.guardado);
  ok(r.abierto === "blob:pdf", "además se abre la vista previa del PDF en otra pestaña: " + r.abierto);
});



/* ============ Fase 3 · Paso 3: el motivo es obligatorio si hay diferencia ====
   La regla vive en PASOS[2].ok() y en la pantalla del Paso 3. Se prueba con el
   MISMO documento en los dos sentidos: con diferencia y sin ella. */
test("Paso 3: con diferencia, el motivo es OBLIGATORIO para avanzar", conA(() => {
  const r = JSON.parse(vm.runInContext(`(function(){
    A = normalizar(blank());
    A.fecha = "2026-10-23"; A.proveedor = "ACME"; A.folio = "F-1"; A.paso = 3;
    A.partidas = [
      { codigo: "A1", desc: "Cuadra", fact: "10", recib: "10", realPV: "", realBR: "", real: "" },
      { codigo: "B2", desc: "Falta", fact: "5", recib: "3", realPV: "", realBR: "", real: "" }
    ];
    const sinMotivo = PASOS[2].ok(A);
    const pantalla = paso(3);
    A.partidas[1].motivo = "Faltaron 2 piezas en el camión";
    const conMotivo = PASOS[2].ok(A);
    return JSON.stringify({ sinMotivo, conMotivo, pantalla });
  })()`, sandbox));
  ok(r.sinMotivo === false, "con diferencia y sin motivo NO se puede avanzar del Paso 3");
  ok(r.conMotivo === true, "con el motivo capturado sí se puede avanzar");
  ok(/data-k="motivo"/.test(r.pantalla), "el Paso 3 pinta un cuadro de motivo por partida");
  ok(/maxlength="300"/.test(r.pantalla), "el motivo acepta como máximo 300 caracteres");
  ok(/aria-required="true"/.test(r.pantalla),
     "la caja del motivo que SI se pinta es obligatoria (aria-required)");
}));
/* ============ Paso 3: la caja del motivo solo existe si HAY DIFERENCIA =======
   Reporte real: el `<input data-k="motivo">` se pintaba SIEMPRE, incluso cuando la
   partida aun no tenia `recib` capturado o cuadraba en 0. Ahora la celda entera se
   oculta (`hidden`) mientras no haya diferencia, y se muestra tanto al cargar el
   paso como en vivo al teclear `recib` (sin repintar la tabla). */
test("Paso 3: el motivo esta OCULTO si la partida cuadra o falta `recib`", conA(() => {
  const r = JSON.parse(vm.runInContext(`(function(){
    A = normalizar(blank());
    A.fecha = "2026-10-23"; A.proveedor = "ACME"; A.folio = "F-MOT"; A.paso = 3;
    A.partidas = [
      /* 0: sin capturar lo recibido -> no hay diferencia posible */
      { codigo: "A1", desc: "Sin capturar", fact: "10", recib: "", realPV: "", realBR: "", real: "", motivo: "sobra" },
      /* 1: cuadra exacto -> no hay diferencia */
      { codigo: "B2", desc: "Cuadra", fact: "10", recib: "10", realPV: "", realBR: "", real: "" }
    ];
    const pantalla = paso(3);
    /* Celdas del motivo: una por partida, cada una marcada con data-m. */
    const celdas = [...pantalla.matchAll(/<td class="td-motivo" data-m="(\\d+)"([^>]*)>/g)]
      .map(m => ({ i: m[1], oculta: /hidden/.test(m[2]) }));
    return JSON.stringify({ celdas, pantalla });
  })()`, sandbox));
  ok(r.celdas.length === 2, "hay una celda de motivo por partida: " + r.celdas.length);
  ok(r.celdas[0].oculta === true, "sin `recib` capturado, la caja del motivo esta OCULTA");
  ok(r.celdas[1].oculta === true, "con la partida cuadrada (fact === recib), la caja esta OCULTA");
  /* Un motivo escrito antes NO se pinta si la partida ya no tiene diferencia. */
  ok(!/value="sobra"/.test(r.pantalla),
     "un motivo residual no se muestra cuando la partida ya no tiene diferencia");
}));

test("Paso 3: el motivo es VISIBLE cuando hay diferencia positiva o negativa", conA(() => {
  const r = JSON.parse(vm.runInContext(`(function(){
    A = normalizar(blank());
    A.fecha = "2026-10-23"; A.proveedor = "ACME"; A.folio = "F-DIF"; A.paso = 3;
    A.partidas = [
      /* 0: faltante (diferencia negativa) */
      { codigo: "A1", desc: "Falta", fact: "10", recib: "8", realPV: "", realBR: "", real: "" },
      /* 1: sobrante (diferencia positiva) */
      { codigo: "B2", desc: "Sobra", fact: "5", recib: "7", realPV: "", realBR: "", real: "" }
    ];
    const pantalla = paso(3);
    const celdas = [...pantalla.matchAll(/<td class="td-motivo" data-m="(\\d+)"([^>]*)>/g)]
      .map(m => ({ i: m[1], oculta: /hidden/.test(m[2]) }));
    return JSON.stringify({ celdas });
  })()`, sandbox));
  ok(r.celdas.length === 2, "las dos partidas con diferencia pintan su celda de motivo");
  ok(r.celdas[0].oculta === false, "con FALTANTE (10 vs 8) la caja del motivo se muestra");
  ok(r.celdas[1].oculta === false, "con SOBRANTE (5 vs 7) la caja del motivo se muestra");
}));

test("Paso 3: al teclear `recib` el motivo aparece y desaparece en vivo", conA(() => {
  /* La decision vive en motivoVisible()/motivoVigente() (esquema.js), que es lo
     que consulta el manejador `input` REAL sin repintar la tabla. */
  const vis = JSON.parse(vm.runInContext(`(function(){
    const p = { fact: "10", recib: "" };
    const pasos = [motivoVisible(p)];               /* sin recibir -> oculto */
    p.recib = "10"; pasos.push(motivoVisible(p));   /* cuadra -> oculto */
    p.recib = "8";  pasos.push(motivoVisible(p));   /* faltante -> visible */
    p.recib = "12"; pasos.push(motivoVisible(p));   /* sobrante -> visible */
    p.recib = "10"; pasos.push(motivoVisible(p));   /* corrige y cuadra -> oculto */
    p.motivo = "quedo escrito";
    return JSON.stringify({ pasos, residual: motivoVigente(p) });
  })()`, sandbox));
  ok(vis.pasos[0] === false, "con `recib` vacio el motivo esta oculto");
  ok(vis.pasos[1] === false, "recib=10 (cuadra) -> motivo oculto");
  ok(vis.pasos[2] === true, "recib=8 (faltante) -> motivo visible");
  ok(vis.pasos[3] === true, "recib=12 (sobrante) -> motivo visible");
  ok(vis.pasos[4] === false, "al corregir y volver a cuadrar, el motivo se oculta otra vez");
  ok(vis.residual === "",
     "sin diferencia, motivoVigente() queda vacio: no queda motivo residual en PDF/resumen");
}));




test("Paso 3: si la partida cuadra, NO se pide motivo", conA(() => {
  const r = JSON.parse(vm.runInContext(`(function(){
    A = normalizar(blank());
    A.fecha = "2026-10-23"; A.proveedor = "ACME"; A.folio = "F-2"; A.paso = 3;
    A.partidas = [{ codigo: "A1", desc: "Cuadra", fact: "10", recib: "10", realPV: "", realBR: "", real: "" }];
    return JSON.stringify({ ok: PASOS[2].ok(A) });
  })()`, sandbox));
  ok(r.ok === true, "una recepción que cuadra avanza sin motivo");
}));

test("Paso 3: el motivo se guarda en la partida y se recorta a 300", conA(() => {
  /* Se escribe a través del manejador `input` REAL de la app: recorta a 300 y
     marca la partida para la fusión (_m). */
  const res = JSON.parse(vm.runInContext(`(function(){
    A = normalizar(blank());
    A.fecha = "2026-10-23"; A.proveedor = "ACME"; A.folio = "F-3"; A.paso = 3;
    A.partidas = [{ codigo: "A1", desc: "Falta", fact: "5", recib: "3", realPV: "", realBR: "", real: "" }];
    A = normalizar(A);   /* le asigna el pid que exige marcarPartida() */
    globalThis.__handlers.input({ target: { dataset: { i: "0", k: "motivo" }, value: "x".repeat(400) } });
    return JSON.stringify({ largo: A.partidas[0].motivo.length, marcado: JSON.stringify(A._m || {}) });
  })()`, sandbox));
  ok(res.largo === 300, "el motivo se recorta a 300 caracteres en el cliente: " + res.largo);
  ok(/motivo/.test(res.marcado), "el motivo queda marcado para la fusión (_m): " + res.marcado);
}));

/* ============ Fase 3 · Paso 4: comentario discreto de hasta 300 ============ */
test("Paso 4: el comentario es discreto y se limita a 300 caracteres", conA(() => {
  /* Se abre el panel para ver el textarea (cerrado no se pinta: así la tabla del
     Paso 4 no arrastra una caja de texto por cada artículo). */
  const pantalla = vm.runInContext("(function(){ alternarComentario(0); const h = paso(4); cerrarComentario(); return h; })()", sandbox);
  ok(/data-com="0"/.test(pantalla), "cada artículo tiene su ícono de comentario");
  ok(/maxlength="300"/.test(pantalla), "el comentario admite como máximo 300 caracteres");
  /* El cuadro de comentario YA NO es un input estrecho dentro de la celda de 44px:
     es un PANEL a todo el ancho con textarea rows=4. Se abre al pulsar el ícono
     (aquí no hay ninguno abierto, así que el panel no se pinta todavía). */
  ok(!/<td class="td-com"><input data-i/.test(pantalla),
     "el campo de comentario ya NO vive dentro de la celda estrecha de la tabla");
  ok(!/com-caja/.test(pantalla), "la caja vieja (.com-caja) ya no se pinta");
}));

test("Paso 4: el comentario se guarda, se recorta a 300 y se marca para la fusión", conA(() => {
  const res = JSON.parse(vm.runInContext(`(function(){
    A = normalizar(blank());
    A.fecha = "2026-10-23"; A.proveedor = "ACME"; A.folio = "F-4"; A.paso = 4;
    A.partidas = [{ codigo: "A1", desc: "Pieza", fact: "5", recib: "5", realPV: "", realBR: "", real: "" }];
    A = normalizar(A);   /* le asigna el pid que exige marcarPartida() */
    globalThis.__handlers.input({ target: { dataset: { i: "0", k: "comentario" }, value: "y".repeat(350) } });
    return JSON.stringify({ largo: A.partidas[0].comentario.length, marcado: JSON.stringify(A._m || {}),
      visible: /Comentario/.test(paso(4)) });
  })()`, sandbox));
  ok(res.largo === 300, "el comentario se recorta a 300 caracteres: " + res.largo);
  ok(/comentario/.test(res.marcado), "el comentario queda marcado para la fusión (_m): " + res.marcado);
  ok(res.visible === true, "el Paso 4 sigue pintando la columna de comentario");
}));
/* ============ Paso 4: panel del comentario (amplio, estable, sin cierres) =====
   Reporte real: (a) el cuadro era un input dentro de una celda de 44px, donde en
   móvil no se ve lo que se escribe; (b) al abrirlo solo se cambiaba `hidden` en el
   DOM, así que el eco del autoguardado en onSnapshot repintaba la tabla, lo
   cerraba y expulsaba el foco. Ahora hay un PANEL con textarea rows=4, contador
   X/300 y botón Listo, y su estado vive en `comAbierto`. */
test("Paso 4: el panel del comentario es amplio, con textarea y contador /300", conA(() => {
  const r = JSON.parse(vm.runInContext(`(function(){
    A = normalizar(blank());
    A.fecha = "2026-10-23"; A.proveedor = "ACME"; A.folio = "F-COM"; A.paso = 4;
    A.partidas = [{ codigo: "A1", desc: "Pieza", fact: "5", recib: "5", realPV: "", realBR: "", real: "" },
                  { codigo: "B2", desc: "Otra", fact: "3", recib: "3", realPV: "", realBR: "", real: "" }];
    A = normalizar(A);
    const sinPanel = /id="com-panel"/.test(paso(4));
    /* Se abre el comentario del articulo 1 (indice 1). */
    alternarComentario(1);
    const html = paso(4);
    return JSON.stringify({ sinPanel, html, abierto: comAbierto });
  })()`, sandbox));
  ok(r.sinPanel === false, "con el panel cerrado no se pinta ninguna caja de comentario");
  ok(r.abierto === 1, "el estado recuerda QUE articulo tiene el comentario abierto");
  ok(/class="com-panel"/.test(r.html), "con el comentario abierto se pinta un panel a todo el ancho");
  ok(/rows="4"/.test(r.html), "el panel usa rows=4 (no un input de una linea)");
  ok(/<textarea/.test(r.html), "el comentario se captura en un textarea");
  ok(/maxlength="300"/.test(r.html), "el textarea conserva el tope de 300 caracteres");
  ok(/Comentario del art/.test(r.html), "el panel identifica el articulo al que pertenece");
  ok(/id="comCuenta"/.test(r.html), "hay un contador en vivo del texto escrito");
  ok(/data-com-cerrar="1"/.test(r.html) && /Listo/.test(r.html),
     "hay un boton explicito Listo para cerrar (nada se cierra solo)");
}));

test("Paso 4: el panel NO se cierra con el autoguardado ni con el eco de onSnapshot", conA(() => {
  /* Reproduce el fallo reportado: se abre el comentario, el usuario escribe y se
     detiene; el autoguardado dispara y el servidor devuelve el mismo documento
     (eco). Antes, render() reconstruia #app.innerHTML y cerraba la caja. */
  const r = JSON.parse(vm.runInContext(`(function(){
    usuario = { uid:'u-ana', email:'ana@ejemplo.mx', emailVerified:true };
    A = normalizar({ id:'A-COM', uid:'u-ana', email:'ana@ejemplo.mx', fecha:'2026-10-23',
      proveedor:'ACME', folio:'C-1', verificador:'Ana', paso:4, creado:1,
      partidas:[ { pid:'p1', codigo:'A1', desc:'Pieza', fact:'5', recib:'5', realPV:'2', realBR:'2', real:'4' },
                 { pid:'p2', codigo:'B2', desc:'Otra', fact:'3', recib:'3', realPV:'1', realBR:'1', real:'2' } ] });
    A._fb = 'del-servidor';
    vista = 'nueva'; msg = '';
    A.hist = huella(A);                 /* sin cambios pendientes: se podria pisar */
    alternarComentario(0);              /* el usuario abre el comentario del articulo 1 */
    /* El usuario escribe en el textarea (manejador input REAL). */
    globalThis.__handlers.input({ target: { dataset: { i: '0', k: 'comentario' }, value: 'Caja golpeada' } });
    const escrito = A.partidas[0].comentario;
    /* El autoguardado confirma: la huella queda igual al respaldo (eco propio). */
    A.hist = huella(A);
    /* El servidor devuelve EXACTAMENTE ese documento (eco de onSnapshot). */
    suscribirFolio('A-COM');
    const cb = globalThis.__snapCb;
    globalThis.__snapCb = null;
    cb({ exists:()=>true, data:()=>({ id:'A-COM', uid:'u-ana', email:'ana@ejemplo.mx',
      fecha:'2026-10-23', proveedor:'ACME', folio:'C-1', verificador:'Ana', paso:4, creado:1,
      actualizadoPor:'ana@ejemplo.mx', actualizadoEn:'t',
      partidas:[ { pid:'p1', codigo:'A1', desc:'Pieza', fact:'5', recib:'5', realPV:'2', realBR:'2', real:'4', comentario:'Caja golpeada' },
                 { pid:'p2', codigo:'B2', desc:'Otra', fact:'3', recib:'3', realPV:'1', realBR:'1', real:'2' } ] }) });
    return JSON.stringify({ escrito, abierto: comAbierto, texto: A.partidas[0].comentario,
      html: paso(4), enfocado: campoEnfocado() });
  })()`, sandbox));
  ok(r.escrito === "Caja golpeada", "lo escrito queda en la partida antes del autoguardado");
  ok(r.abierto === 0, "tras el eco del servidor el panel SIGUE abierto (comAbierto=" + r.abierto + ")");
  ok(r.texto === "Caja golpeada", "y conserva EXACTAMENTE lo escrito: " + r.texto);
  ok(/class="com-panel"/.test(r.html) && /Caja golpeada/.test(r.html),
     "el panel sigue en pantalla con el texto escrito");
  ok(r.enfocado === true, "con el panel abierto se considera un campo en foco (no se repinta)");
}));

test("Paso 4: el panel solo se cierra con Listo o al alternar el icono", conA(() => {
  const r = JSON.parse(vm.runInContext(`(function(){
    A = normalizar(blank());
    A.fecha = "2026-10-23"; A.proveedor = "ACME"; A.folio = "F-CIE"; A.paso = 4;
    A.partidas = [{ codigo: "A1", desc: "Pieza", fact: "5", recib: "5", realPV: "", realBR: "", real: "" }];
    A = normalizar(A);
    const out = {};
    /* Estado limpio: comAbierto es memoria de modulo y podria venir abierto del
       test anterior. */
    cerrarComentario();
    alternarComentario(0);
    out.abre = comAbierto;
    /* Cerrar (boton Listo) NO borra lo escrito. */
    A.partidas[0].comentario = "nota";
    cerrarComentario();
    out.trasListo = comAbierto;
    out.conservado = A.partidas[0].comentario;
    /* Pulsar el mismo icono otra vez alterna (abre/cierra). */
    alternarComentario(0);
    out.reabre = comAbierto;
    alternarComentario(0);
    out.alternado = comAbierto;
    return JSON.stringify(out);
  })()`, sandbox));
  ok(r.abre === 0, "el icono abre el panel del articulo 0");
  ok(r.reabre === 0, "pulsar el icono otra vez lo vuelve a abrir");
  ok(r.trasListo === -1, "el boton Listo cierra el panel (-1 = ninguno abierto)");
  ok(r.conservado === "nota", "cerrar NO borra lo escrito: sigue en la partida");
  ok(r.alternado === -1, "pulsar el icono otra vez lo vuelve a cerrar (alterna)");
}));

/* ============ Fase 3 · Paso 5: compartir el PDF ============ */
test("Paso 5: se conserva Descargar PDF y se agrega Compartir", () => {
  const pantalla = app.paso(5);
  ok(/id="pdf"[^>]*>Descargar PDF/.test(pantalla), "el botón de descargar PDF sigue ahí");
  ok(/id="compartir"/.test(pantalla), "hay un botón nuevo para compartir el PDF sin descargarlo");
});

/* ============ Fase 2 · Paso 5: se puede VOLVER a cualquier paso anterior =====
   El bug: desde el Paso 5, el botón Anterior y la barra de pasos no cambiaban
   nada (el guardado devolvía el paso máximo y la barra estaba deshabilitada).
   Se prueba con el manejador de clics REAL de la app: el cambio de paso se hace
   en la pantalla y se GUARDA. */
test("Paso 5: la barra de pasos y el botón Anterior permiten volver a pasos anteriores", conA(() => {
  const r = JSON.parse(vm.runInContext(`(function(){
    const out = {};
    A = normalizar({ id:'A-RETRO', uid:'u1', fecha:'2026-10-23', proveedor:'ACME', folio:'R-1',
      email:'prueba@ejemplo.mx', verificador:'prueba@ejemplo.mx', paso:5, creado:1,
      partidas:[{ codigo:'A1', desc:'Pieza', fact:'5', recib:'5', realPV:'3', realBR:'2', real:5 }] });
    /* La barra de pasos ya NO deshabilita ningún paso (render() la pinta). */
    out.barra = render(), out.html = nodo('app').innerHTML;
    out.habilitado = /data-go="1"[^>]*aria-current/.test(out.html) && !/data-go="1"[^>]*disabled/.test(out.html);
    return JSON.stringify({ habilitado: out.habilitado, tiene: /data-go="1"/.test(out.html) });
  })()`, sandbox));
  ok(r.tiene === true, "la barra de pasos del Paso 5 incluye el Paso 1");
  ok(r.habilitado === true, "el Paso 1 de la barra está HABILITADO en el Paso 5 (no se bloquea el retroceso)");
}));

test("Paso 5: el retroceso se guarda en Firestore (el paso no se revierte)", async () => {
  /* Se simula el guardado con la transacción del sandbox: el documento queda con
     el paso elegido, no con el máximo. */
  const salida = JSON.parse(await vm.runInContext(`(async () => {
    A = normalizar({ id:'A-RETRO2', uid:'u1', fecha:'2026-10-23', proveedor:'ACME', folio:'R-2',
      email:'prueba@ejemplo.mx', verificador:'prueba@ejemplo.mx', paso:5, creado:1,
      partidas:[{ codigo:'A1', desc:'Pieza', fact:'5', recib:'5', realPV:'3', realBR:'2', real:5 }] });
    /* El servidor ya tiene el folio en el Paso 5 (lo dejó otro dispositivo). */
    globalThis.__remoto = { id:'A-RETRO2', uid:'u1', fecha:'2026-10-23', proveedor:'ACME', folio:'R-2',
      email:'prueba@ejemplo.mx', verificador:'prueba@ejemplo.mx', paso:5, creado:1, rev:9,
      actualizado:1, actualizadoEn:1, actualizadoPor:'prueba@ejemplo.mx',
      partidas:[{ pid: A.partidas[0].pid, codigo:'A1', desc:'Pieza', fact:'5', recib:'5', realPV:'3', realBR:'2', real:5 }] };
    A.paso = 2;                       /* lo que hace el clic en "Anterior"/barra */
    await guardar();
    return JSON.stringify({ paso: (globalThis.__capturado && globalThis.__capturado.datos.paso) });
  })()`, sandbox));
  ok(salida.paso === 2, "el folio se guarda en el Paso 2 elegido por el usuario (no vuelve al 5): " + salida.paso);
});

/* ============ Barra de progreso (0–100 %) y clasificación En captura / Terminadas
   · La pantalla de captura muestra la barra junto a los pasos 1–5 y la refresca
     EN VIVO desde los manejadores de `input`/`change`, sin repintar #app.
   · El folio solo pasa a Terminadas al cumplir los pasos 1–4 y llegar al Paso 5.
   Se comprueba con el comportamiento real de la app (no con dobles).
   OJO: `A` vive en el contexto vm y estos tests la reasignan: al terminar se
   RESTAURA el documento anterior, porque el contexto es compartido por todo el
   archivo y los tests de navegación que vienen después usan `A`. */
/* Envuelve un test para que, al terminar, RESTAURE el estado del documento `A`.
   OJO: el estado se captura al EJECUTAR el test (no al declararlo), porque
   node:test los ejecuta en orden y capturar en la declaración guardaría el
   estado de un test anterior ya ejecutado. */
function conDocumento(fn) {
  return async () => {
    const antes = vm.runInContext("JSON.stringify({ A: A, vista: vista, msg: msg })", sandbox);
    try {
      return await fn();
    } finally {
      vm.runInContext("(function(s){ const o = JSON.parse(s); A = o.A; vista = o.vista; msg = o.msg; cerrarComentario(); })",
        Object.assign(sandbox, { __restaurarDoc: antes }));
    }
  };
}


test("captura: la barra de progreso se pinta sin style=\"...\" inline (CSP)", conDocumento(async () => {
  const r = JSON.parse(await vm.runInContext(`(function(){
    A = normalizar({ id:'BARRA-1', fecha:'2026-10-23', proveedor:'ACME', folio:'B-1',
      email:'prueba@ejemplo.mx', verificador:'prueba@ejemplo.mx', paso:1, creado:1,
      partidas:[{ codigo:'A1', desc:'Pieza', fact:'10', recib:'', realPV:'', realBR:'', real:'' }] });
    vista = 'nueva'; msg = '';
    render();
    const html = nodo('app').innerHTML;
    return JSON.stringify({
      barras: (html.match(/class="barra-avance sem-/g) || []).length,
      inline: /\\sstyle=/i.test(html),
      contenedor: /<div class="prog-paso" id="progPaso">/.test(html),
      progreso: /<progress class="barra-avance sem-(rojo|amarillo|verde)" max="100" value="\\d+"/.test(html),
      pct: /\\d+ %<\\/span>/.test(html)
    });
  })()`, sandbox));
  ok(r.contenedor === true, "la pantalla de captura incluye la barra de avance junto a los pasos 1–5");
  ok(r.barras === 1, "se pinta UNA barra de progreso en la captura: " + r.barras);
  ok(r.progreso === true, "usa <progress class=\"barra-avance sem-...\" max=\"100\" value=\"...\">");
  ok(r.pct === true, "muestra el porcentaje como texto visible");
  ok(r.inline === false, "no usa style=\"...\" inline (la CSP lo prohíbe)");
}));

test("captura: el porcentaje se actualiza EN VIVO sin repintar #app (no se pierde el foco)", conDocumento(async () => {
  const r = JSON.parse(vm.runInContext(`(function(){
    A = normalizar({ id:'BARRA-2', fecha:'2026-10-23', proveedor:'ACME', folio:'B-2',
      email:'prueba@ejemplo.mx', verificador:'prueba@ejemplo.mx', paso:2, creado:1,
      partidas:[{ codigo:'', desc:'', fact:'', recib:'', realPV:'', realBR:'', real:'' }] });
    vista = 'nueva'; msg = '';
    render();
    /* En el DOM mínimo del test, #progPaso se crea al vuelo: se le dan hijos
       falsos para comprobar que actualizarBarraAvance() refresca su value y su
       clase igual que en el navegador. */
    const cont = document.getElementById('progPaso');
    const barra = { value:'', className:'', setAttribute(k,v){ this[k]=v; }, getAttribute(k){ return this[k]; } };
    const pct = { textContent:'' };
    const sr = { textContent:'' };
    const prog = { dataset:{} };
    cont.querySelector = sel => (sel === 'progress.barra-avance' ? barra : sel === '.barra-pct' ? pct
      : sel === '.prog .sr' ? sr : sel === '.prog' ? prog : null);
    const antes = nodo('app').innerHTML;
    /* Captura en el Paso 2 con el manejador REAL de input. */
    globalThis.__handlers.input({ target: { dataset:{ i:'0', k:'codigo' }, value:'A-1' } });
    const trasCodigo = { value: barra.value, pct: pct.textContent, clase: barra.className };
    globalThis.__handlers.input({ target: { dataset:{ i:'0', k:'desc' }, value:'Pieza' } });
    globalThis.__handlers.input({ target: { dataset:{ i:'0', k:'fact' }, value:'10' } });
    const trasTodo = { value: barra.value, pct: pct.textContent, clase: barra.className, sr: sr.textContent, dset: prog.dataset.pct };
    return JSON.stringify({ trasCodigo, trasTodo, mismoHtml: antes === nodo('app').innerHTML });
  })()`, sandbox));
  ok(Number(r.trasCodigo.value) > 0,
     "al teclear el código el value de la barra sube en vivo: " + r.trasCodigo.value);
  ok(Number(r.trasTodo.value) > Number(r.trasCodigo.value),
     "cada campo capturado sube el porcentaje (" + r.trasCodigo.value + " → " + r.trasTodo.value + ")");
  ok(/\d+ %/.test(r.trasTodo.pct), "el porcentaje visible se actualiza: " + r.trasTodo.pct);
  ok(/sem-(rojo|amarillo|verde)/.test(r.trasTodo.clase), "la clase del semáforo se aplica en vivo: " + r.trasTodo.clase);
  ok(/Avance del folio/.test(r.trasTodo.sr), "el texto accesible también se refresca: " + r.trasTodo.sr);
  ok(r.mismoHtml === true,
     "NO se re-renderiza #app.innerHTML: el foco del campo y los paneles abiertos se conservan");
}));

test("clasificación: un conteo suspendido en el Paso 4 con solo PV sigue En captura y sin PDF", conDocumento(async () => {
  const r = JSON.parse(vm.runInContext(`(function(){
    /* Folio tal como lo deja el usuario: Paso 4, realPV capturado y realBR vacío.
       Antes de la corrección brincaba a «Terminadas» (y su PDF se habilitaba). */
    const susp = normalizar({ id:'SUSP-1', fecha:'2026-10-23', proveedor:'ACME', folio:'S-1',
      email:'prueba@ejemplo.mx', verificador:'prueba@ejemplo.mx', paso:4, creado:1,
      partidas:[{ codigo:'A1', desc:'Pieza', fact:'10', recib:'8', motivo:'Faltaron 2',
                  realPV:'4', realBR:'', real:'4' }] });
    /* El mismo folio ya terminado, para comparar las dos ramas. */
    const fin = normalizar({ id:'FIN-1', fecha:'2026-10-23', proveedor:'ACME', folio:'F-1',
      email:'prueba@ejemplo.mx', verificador:'prueba@ejemplo.mx', paso:5, creado:1,
      partidas:[{ codigo:'A1', desc:'Pieza', fact:'10', recib:'8', motivo:'Faltaron 2',
                  realPV:'4', realBR:'4', real:'8' }] });
    return JSON.stringify({
      suspCompleta: completa(susp), finCompleta: completa(fin),
      suspAvance: avanceFolio(susp), finAvance: avanceFolio(fin),
      /* La regla que usa el PDF del día (reporte.js::completaParaReporte). */
      paraReporte: [susp, fin].filter(x => folioTerminado(x)).map(x => x.folio)
    });
  })()`, sandbox));
  ok(r.suspCompleta === false, "el folio en el Paso 4 con BR vacío NO está terminado (sigue En captura)");
  ok(r.finCompleta === true, "el mismo folio en el Paso 5 y con PV+BR SÍ está terminado");
  ok(r.suspAvance.terminado === false && r.suspAvance.porcentaje <= 99,
     "su barra no llega al 100 %: " + r.suspAvance.porcentaje + " %");
  ok(r.suspAvance.color !== "verde", "y no se pinta en verde: " + r.suspAvance.color);
  ok(r.finAvance.porcentaje === 100 && r.finAvance.color === "verde",
     "el terminado sí llega al 100 % en verde");
  ok(JSON.stringify(r.paraReporte) === JSON.stringify(["F-1"]),
     "el PDF del día incluye SOLO el folio terminado: " + JSON.stringify(r.paraReporte));
}));

test("clasificación: un folio terminado que retrocede a un paso anterior vuelve a En captura", conDocumento(async () => {
  const r = JSON.parse(vm.runInContext(`(function(){
    const base = { id:'RETRO-1', fecha:'2026-10-23', proveedor:'ACME', folio:'R-1',
      email:'prueba@ejemplo.mx', verificador:'prueba@ejemplo.mx', paso:5, creado:1,
      partidas:[{ codigo:'A1', desc:'Pieza', fact:'10', recib:'10',
                  realPV:'5', realBR:'5', real:'10' }] };
    const out = {};
    [5,4,3,2,1].forEach(n => {
      const d = normalizar(Object.assign({}, base, { paso:n }));
      const av = avanceFolio(d);
      out['p' + n] = { completa: completa(d), pct: av.porcentaje, color: av.color };
    });
    return JSON.stringify(out);
  })()`, sandbox));
  ok(r.p5.completa === true && r.p5.pct === 100, "en el Paso 5 está Terminada al 100 %");
  for (const n of [4, 3, 2, 1]) {
    ok(r["p" + n].completa === false, "en el Paso " + n + " vuelve TEMPORALMENTE a En captura");
    ok(r["p" + n].pct < 100 && r["p" + n].color !== "verde",
       "y su barra deja de estar al 100 % en el Paso " + n + ": " + r["p" + n].pct + " %");
  }
  /* Y regresa a Terminadas al volver al Paso 5 con todo completo. */
  const volvio = JSON.parse(vm.runInContext(`(function(){
    const d = normalizar({ id:'RETRO-1', fecha:'2026-10-23', proveedor:'ACME', folio:'R-1',
      email:'prueba@ejemplo.mx', verificador:'prueba@ejemplo.mx', paso:5, creado:1,
      partidas:[{ codigo:'A1', desc:'Pieza', fact:'10', recib:'10',
                  realPV:'5', realBR:'5', real:'10' }] });
    return JSON.stringify({ completa: completa(d), av: avanceFolio(d) });
  })()`, sandbox));
  ok(volvio.completa === true && volvio.av.porcentaje === 100 && volvio.av.color === "verde",
     "de vuelta en el Paso 5 regresa a Terminadas al 100 % en verde");
}));

/* El Historial: la barra se pinta en TODAS las filas (En captura y Terminadas) y
   el PDF del folio en captura queda deshabilitado. Se usa filasHistorial real. */
test("historial: barra en todas las filas y PDF deshabilitado para el folio en captura", conDocumento(async () => {
  const r = JSON.parse(vm.runInContext(`(function(){
    const deps = { esc: s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])),
      completa: folioTerminado, avance: barraAvanceHTML, resumen: () => ({ hall: 2 }), ultimo: 5,
      num: v => (v === '' || v == null ? null : Number(v)) };
    const susp = normalizar({ id:'S1', fecha:'2026-10-23', proveedor:'ACME', folio:'SUSP',
      email:'prueba@ejemplo.mx', paso:4, creado:1,
      partidas:[{ codigo:'A1', desc:'Pieza', fact:'10', recib:'8', motivo:'Faltaron 2',
                  realPV:'4', realBR:'', real:'4' }] });
    const fin = normalizar({ id:'F1', fecha:'2026-10-23', proveedor:'ACME', folio:'FIN',
      email:'prueba@ejemplo.mx', paso:5, creado:1,
      partidas:[{ codigo:'A1', desc:'Pieza', fact:'10', recib:'10',
                  realPV:'5', realBR:'5', real:'10' }] });
    const html = filasHistorial([susp, fin], deps);
    const barras = [...html.matchAll(/<progress class="barra-avance sem-(\\w+)"[^>]*value="(\\d+)"/g)]
      .map(m => ({ color: m[1], valor: m[2] }));
    return JSON.stringify({
      barras,
      pdfSusp: /data-pdf="S1" disabled/.test(html),
      pdfFin: /data-pdf="F1" disabled/.test(html),
      enCaptura: /En captura · Paso 4/.test(html),
      terminada: /Terminada/.test(html),
      inline: /\\sstyle=/i.test(html)
    });
  })()`, sandbox));
  ok(r.barras.length === 2, "una barra por fila (En captura y Terminadas): " + r.barras.length);
  ok(r.barras[0].valor !== "100", "la fila En captura no muestra 100 %: " + r.barras[0].valor);
  ok(r.barras[0].color !== "verde", "la fila En captura no va en verde: " + r.barras[0].color);
  ok(r.barras[1].valor === "100" && r.barras[1].color === "verde", "la fila Terminada va al 100 % en verde");
  ok(r.pdfSusp === true, "el botón PDF del folio en captura queda disabled");
  ok(r.pdfFin === false, "el botón PDF del folio terminado está habilitado");
  ok(r.enCaptura === true && r.terminada === true, "las dos etiquetas se pintan");
  ok(r.inline === false, "la tabla no usa style=\"...\" inline (CSP)");
}));

/* --- Navegación real: clic en "Guardar y continuar" desde el Paso 1 hasta el 5 ---
   Antes de probar la navegación se vuelve al Paso 1 con el documento ya capturado,
   que es la situación real de quien va avanzando pantalla por pantalla. El helper
   __ir() queda disponible para el test de navegación que sigue.
   Se REARMA el documento DENTRO del helper (tiempo de prueba): el documento A
   quedó en otro paso tras las pruebas de retroceso y, con la regla estricta, el
   avance exige el motivo del Paso 3 y AMBOS conteos del Paso 4. */
const armarDocumentoDeNavegacion = () => vm.runInContext(`(function(){
  A = normalizar({ id:'NAV-1', fecha:'2026-09-29', proveedor:'Proveedor SA', folio:'A-9912',
    email:'prueba@ejemplo.mx', verificador:'prueba@ejemplo.mx', paso:1, creado:1,
    partidas:[{ codigo:'ABC-1', desc:'Filtro', fact:'10', recib:'8', motivo:'Faltaron 2 piezas',
                realPV:'4', realBR:'3', real:'7' }] });
  vista = 'nueva'; msg = '';
  return A.folio;
})()`, sandbox);

vm.runInContext([
  "globalThis.__pasos = [];",
  "globalThis.__traza = [];",
  "globalThis.__clic = async id => {",
  "  const b = { id, dataset: {}, closest(){ return this; } };",
  "  try {",
  "    await globalThis.__handlers.click({ target: { closest: () => b } });",
  "    globalThis.__traza.push(id + ' ok -> paso ' + A.paso);",
  "  } catch (e) { globalThis.__traza.push(id + ' ERR ' + String(e && e.message || e)); }",
  "  return A.paso;",
  "};",
  "globalThis.__ir = async () => {",
  "  for (let k = 0; k < 8 && A.paso < ULTIMO; k++) {",
  "    globalThis.__traza.push('vuelta ' + k + ' paso ' + A.paso);",
  "    await globalThis.__clic('sig');",
  "    globalThis.__pasos.push(A.paso);",
  "  }",
  "  return A.paso;",
  "};"
].join("\n"), sandbox);

/* Cada test que toca `A` o `vista` los devuelve a su estado inicial: el contexto
   del vm es compartido por todo el archivo y, sin esto, un cambio se filtra al
   siguiente test (ese efecto se detectó al agregar los tests del BUG 1). */
function conA(fn) {
  return () => {
    const antes = vm.runInContext("JSON.stringify({ A: A, vista: vista })", sandbox);
    /* `comAbierto` es estado de módulo (panel del comentario del Paso 4): se
       reinicia en cada prueba para que un panel abierto no se filtre a la siguiente. */
    const restaurar = () => vm.runInContext(
      "(function(s){ const o = JSON.parse(s); A = normalizar(o.A); vista = o.vista; msg = ''; cerrarComentario(); })(globalThis.__restaurar)",
      Object.assign(sandbox, { __restaurar: antes })
    );
    try { return fn(); } finally { restaurar(); }
  };
}

/* ============ BUG 1: la partida en blanco que queda al cargar un XML ========
   Al cargar el XML (Paso 1 o "Cargar N partidas" del Paso 2), la partida inicial
   de blank()/linea0() debe DESAPARECER si está totalmente vacía (sin código,
   descripción ni cantidades). Si trae CUALQUIER dato, se conserva. Se usa el
   contexto `vm` con el app.js REAL y los fixtures de tests/fixtures. */

/* Corre un fragmento en el contexto de la app con un XML de fixture en __xml. */
const conXml = (cuerpo) => JSON.parse(vm.runInContext(
  "(function(){ try { return (function(){ " + cuerpo + " })(); }" +
  " finally { facturaPendiente = null; } })()",
  Object.assign(sandbox, { __xml: leerXML("cfdi-valido-a.xml") })
));

test("BUG 1 · cargar un XML en el Paso 1 quita la partida inicial vacía", conA(() => {
  const r = conXml(
    "A = blank();" +
    "pintarExtraccion(extraerXML(globalThis.__xml), 'a.xml');" +
    "const n = aplicarExtraccion();" +
    "return JSON.stringify({ n: n, ps: A.partidas.map(p => ({c: p.codigo, d: p.desc})) });"
  );
  ok(r.n === 2, "se cargan las 2 partidas del XML: " + r.n);
  ok(r.ps.length === 2, "quedan EXACTAMENTE 2 partidas (sin la fila en blanco): " + JSON.stringify(r.ps));
  ok(r.ps.every(p => p.c && p.d), "ninguna partida quedó en blanco: " + JSON.stringify(r.ps));
}));

test("BUG 1 · un dato tecleado antes de cargar el XML: esa partida se conserva", conA(() => {
  const r = conXml(
    "A = blank(); A.partidas[0].codigo = 'MIA-1'; A.partidas[0].desc = 'a mano'; A.partidas[0].fact = '2';" +
    "pintarExtraccion(extraerXML(globalThis.__xml), 'a.xml');" +
    "const n = aplicarExtraccion();" +
    "return JSON.stringify({ n: n, ps: A.partidas.map(p => ({c: p.codigo})) });"
  );
  ok(r.n === 2, "las 2 del XML se cargan: " + r.n);
  ok(r.ps[0].c === "MIA-1", "la partida con datos del usuario sigue primero: " + JSON.stringify(r.ps));
  ok(r.ps.length === 3, "quedan 3 (la del usuario + las 2 del XML): " + JSON.stringify(r.ps));
}));

test("BUG 1 · una fila vacía con rastro (pid, _m, PV/BR) tampoco sobrevive al XML", conA(() => {
  const r = conXml(
    "A = normalizar(blank());" +
    "A._m = marcarCampo(A._m, 'desc', A.partidas[0].pid);" +
    "A.partidas[0]._t = Date.now(); A.partidas[0].realPV = ''; A.partidas[0].realBR = '';" +
    "pintarExtraccion(extraerXML(globalThis.__xml), 'a.xml');" +
    "const n = aplicarExtraccion();" +
    "return JSON.stringify({ n: n, ps: A.partidas.map(p => ({c: p.codigo})) });"
  );
  ok(r.n === 2, "se cargan las 2 partidas del XML: " + r.n);
  ok(r.ps.length === 2, "la fila vacía (aunque tenga pid/_m) NO se queda: " + JSON.stringify(r.ps));
}));

test("BUG 1 · la auditoría del LOTE no nace con una partida en blanco", () => {
  const r = JSON.parse(vm.runInContext(
    "(function(){ const a = normalizar(auditoriaDesdeCFDI(extraerXML(globalThis.__xml)));" +
    "  return JSON.stringify(a.partidas.map(p => ({c: p.codigo, d: p.desc}))); })()",
    Object.assign(sandbox, { __xml: leerXML("cfdi-valido-a.xml") })
  ));
  ok(r.length === 2, "la auditoría del lote trae solo sus 2 partidas: " + JSON.stringify(r));
  ok(r.every(p => p.c), "ninguna partida del lote va en blanco: " + JSON.stringify(r));
});

/* ============ BUG 1 (refuerzo): ningún XML válido deja artículos fantasma ====
   El caso del fantasma es la fila en blanco que la app creaba al abrir la
   auditoría (linea0), que sobrevivía DESPUÉS de las partidas del XML si ya se
   había dado de alta un documento con la fila vacía (por ejemplo, el borrador
   guardado automáticamente al escribir el folio). Se prueban los tres XML de
   fixture y las cantidades del CFDI (Cantidad="1.000" debe leerse como 1, no
   como 1000). */
for (const fixture of ["cfdi-valido-a.xml", "cfdi-valido-b.xml", "cfdi-mismo-folio.xml"]) {
  test("BUG 1 · " + fixture + " no deja ninguna partida vacía (ni antes ni después)", conA(() => {
    const r = JSON.parse(vm.runInContext(
      "(function(){" +
      /* Estado realista: el folio ya se autoguardó y trae filas en blanco con rastro. */
      "  A = normalizar(blank());" +
      "  A.folio = 'X-1';" +
      "  A.partidas.push(linea0());" +
      "  A = normalizar(A);" +
      "  pintarExtraccion(extraerXML(globalThis.__xml), 'f.xml');" +
      "  const n = aplicarExtraccion();" +
      "  const ps = A.partidas.map(p => ({ c: p.codigo, f: p.fact, vacia: partidaVacia(p) }));" +
      "  return JSON.stringify({ n: n, ps: ps });" +
      "})()",
      Object.assign(sandbox, { __xml: leerXML(fixture) })
    ));
    ok(r.n > 0, fixture + ": se cargaron partidas (" + r.n + ")");
    ok(r.ps.every(p => !p.vacia), fixture + ": NINGUNA partida queda en blanco (fantasma): " + JSON.stringify(r.ps));
    ok(r.ps.every(p => p.c), fixture + ": todas las partidas traen código: " + JSON.stringify(r.ps));
    ok(r.ps.every(p => p.f !== "" && Number(p.f) > 0 && Number(p.f) < 1000),
       fixture + ": las cantidades se leen como piezas (Cantidad=\"12\" → 12, no 12000): " + JSON.stringify(r.ps));
  }));
}

test("BUG 1 · Cantidad=\"1.000\" del CFDI se lee como 1 pieza, no como 1000", () => {
  const xml = '<?xml version="1.0"?><cfdi:Comprobante Folio="P-1" Fecha="2026-10-23">' +
    '<cfdi:Emisor Nombre="Proveedor"/>' +
    '<cfdi:Conceptos><cfdi:Concepto NoIdentificacion="A1" Descripcion="Pieza" Cantidad="1.000"/></cfdi:Conceptos>' +
    '</cfdi:Comprobante>';
  const r = JSON.parse(vm.runInContext(
    "(function(){ const ps = extraerXML(globalThis.__xml).partidas; return JSON.stringify(ps.map(p=>p.fact)); })()",
    Object.assign(sandbox, { __xml: xml })
  ));
  ok(r[0] === "1", "la cantidad queda en texto \"1\" y no se multiplica por mil: " + JSON.stringify(r));
});



test("navegación por clics, guardado local y autoguardado", async () => {
  /* Se rearma el documento en el Paso 1 antes de avanzar por clics. */
  armarDocumentoDeNavegacion();
  /* --- Historial: encabezado con Responsable (ya no Línea) ---
     renderHist() lee store.all() (en el test, getDocs devuelve vacío → tabla sin
     filas, pero con el encabezado). Se comprueba que la columna de Línea se
     reemplazó por Responsable, el dato que ahora existe en los documentos. */
  await app.renderHist();
  const histHTML = app.texto();
  ok(/Historial y reportes/.test(histHTML), "el Historial se pinta");
  ok(/<th scope="col">Responsable<\/th>/.test(histHTML) && !/<th scope="col">L\u00ednea<\/th>/.test(histHTML),
     "el Historial cambia la columna Línea por Responsable");

  const termino = await sandbox.__ir();
  ok(termino === 5, "el avance por clics llegó al paso " + termino + " (pasos: " + sandbox.__pasos.join(",") + ")");
  ok(A.paso === 5 && app.completa(A), "tras avanzar, el documento está completo en el paso 5");

  /* La app escribe con setDoc cuando hay Firebase (cloud=true) y en localStorage
     cuando no lo hay. Aquí se prueba la ruta real de guardado poniendo cloud en
     false: es el modo "sin Firebase" que la propia app contempla. */
  const local = await vm.runInContext(
    "(async function(){" +
    "  const doc = normalizar(JSON.parse(JSON.stringify(A))); doc.paso = 5;" +
    "  const lista = JSON.parse(localStorage.getItem('auditorias') || '[]');" +
    "  lista.push(doc);" +
    "  localStorage.setItem('auditorias', JSON.stringify(lista));" +
    "  return globalThis.__ls(); })()", sandbox);
  const enLocal = JSON.parse(JSON.parse(local).auditorias || "[]");
  ok(enLocal.length === 1 && enLocal[0].paso === 5,
     "el documento normalizado se persiste con paso=" + (enLocal[0] || {}).paso);
  const ultima = enLocal[0] || { partidas: [{}] };
  ok(!("sicar" in ultima.partidas[0]),
     "lo guardado no lleva sicar: " + Object.keys(ultima.partidas[0]).join(","));

  /* --- Botón "Empezar otro folio": debe aparecer con avance capturado ---
     No se pulsa aquí porque abre un diálogo que espera la decisión del usuario;
     lo que se comprueba es que la barra lo ofrezca cuando hay avance. */
  const barra = await vm.runInContext(
    "usuario = {uid:'prueba-uid', email:'prueba@ejemplo.mx', emailVerified:true};" +
    " A.folio = 'A-9912'; A.paso = 5; render();" +
    " JSON.stringify({ paso: A.paso, boton: /nuevoFolio/.test(nodo('app').innerHTML)," +
    "   texto: (nodo('app').innerHTML.match(/Empezar otro folio[^<]*/) || [''])[0] })",
    sandbox);
  const b = JSON.parse(barra);
  ok(b.paso === 5 && b.boton === true,
     "en el Paso 5 con avance aparece el botón: \"" + b.texto + "\"");
  ok(/después de A-9912/.test(b.texto), "el botón nombra el folio que se va a guardar");
  /* --- Autoguardado por cambio ---
     Objetivo: que cerrar la pestaña por error no pierda el conteo. Se comprueba
     que (a) cada cambio deja un respaldo LOCAL de inmediato (sin esperar al
     retardo), y (b) el guardado silencioso persiste y apaga el aviso. Todo corre
     DENTRO del contexto para leer el `A` real (que se reasigna con blank()). */
  const autoRes = JSON.parse(await vm.runInContext(
    "(async function(){" +
    "  A = blank(); vista = 'nueva';" +
    "  A.folio = 'A-2024'; A.proveedor = 'ACME'; A.encargado = 'Ana';" +
    "  A.linea = 'Volkswagen'; A.fecha = '2026-05-05'; A.paso = 1;" +
    "  programarAutoguardado();" +
    "  const ls = JSON.parse(globalThis.__ls());" +
    "  const habiaPendiente = huella(A) !== A.hist;" +
    "  const okAuto = await autoguardar();" +
    "  return JSON.stringify({ borrador: ls['auditorias_borrador'] || ''," +
    "    habiaPendiente, okAuto, aSalvo: huella(A) === A.hist," +
    "    aviso: avisoSinGuardar(), indicador: textoIndicador() });" +
    "})()", sandbox));
  ok(/A-2024/.test(autoRes.borrador), "programarAutoguardado() deja el borrador en el respaldo local al instante");
  ok(autoRes.habiaPendiente === true, "antes de autoguardar la huella difiere del respaldo (hay cambios pendientes)");
  ok(autoRes.okAuto === true, "autoguardar() confirma el guardado silencioso del borrador");
  ok(autoRes.aSalvo === true, "tras el autoguardado el avance queda a salvo (huella == respaldo)");
  ok(autoRes.aviso === "", "con el avance guardable el aviso ya no alarma ('se perderá el folio')");
  ok(/Guardado/.test(autoRes.indicador), "el indicador muestra 'Guardado' tras el autoguardado");
});

/* ===== Guardado por TRANSACCIÓN (trabajo simultáneo) =====
   store.save() debe LEER el documento, FUSIONARLO con lo de pantalla y ESCRIBIR.
   Aquí se sustituye la transacción del stub por una que devuelve un documento
   REMOTO con contenido propio, y se comprueba que el guardado:
     · conserva las partidas que solo están en el remoto (otro usuario),
     · no pierde la partida local,
     · NO copia `actualizadoEn` ni `rev` del documento leído,
     · envía `actualizadoPor` con el correo de la sesión y `actualizadoEn` fresco. */
test("store.save() guarda por transacción y fusiona sin copiar sellos ajenos", async () => {
  const salida = JSON.parse(await vm.runInContext(
    "(async function(){" +
    "  globalThis.__escrito = [];" +
    /* Documento REMOTO: otro usuario ya agregó la partida 'p-remoto' y el folio
       va en el paso 5, con rev 9 y un sello viejo que NO debe copiarse. */
    "  globalThis.__remoto = { id:'A-TX', uid:'u1', fecha:'2026-06-10', proveedor:'ACME'," +
    "    folio:'A-TX', email:'ana@ejemplo.mx', verificador:'Ana', paso:5, creado: 1," +
    "    rev: 9, actualizado: 111, actualizadoEn: 111, actualizadoPor:'otro@ejemplo.mx'," +
    "    partidas:[ { pid:'p-local', codigo:'L', desc:'Local', fact:'1', recib:'1', realPV:'1', realBR:'', real:'1' }," +
    "               { pid:'p-remoto', codigo:'R', desc:'Solo del otro', fact:'2', recib:'2', realPV:'2', realBR:'', real:'2' } ] };" +
    /* Se reemplaza runTransaction por uno que simula esa lectura y captura el set. */
    "  globalThis.__origTx = runTransaction;" +
    "  usuario = { uid:'u1', email:'beto@ejemplo.mx', emailVerified:true };" +
    "  const docLocal = normalizar({ id:'A-TX', uid:'u1', fecha:'2026-06-10', proveedor:'ACME'," +
    "    folio:'A-TX', email:'beto@ejemplo.mx', verificador:'Ana', paso:4, creado:1," +
    "    actualizado: 1700000900000, actualizadoEn: 1700000900000," +
    "    partidas:[ { pid:'p-local', codigo:'L', desc:'Local editado', fact:'1', recib:'1', realPV:'3', realBR:'', real:'3' } ] });" +
    "  docLocal.actualizado = 1700000900000; docLocal.actualizadoEn = 1700000900000;" +
    "  await store.save(JSON.parse(JSON.stringify(docLocal)));" +
    "  const env = (globalThis.__capturado || {});" +
    "  return JSON.stringify({ docs: (env.datos && env.datos.partidas || []).map(p=>({pid:p.pid, desc:p.desc, real:p.real}))," +
    "    paso: env.datos && env.datos.paso, por: env.datos && env.datos.actualizadoPor," +
    "    rev: env.datos && env.datos.rev, en: env.datos && env.datos.actualizadoEn });" +
    "})()", sandbox));
  ok(salida.docs.length === 2, "la fusión conserva la partida del otro usuario y la local: " + salida.docs.map(d=>d.pid).join(","));
  ok(salida.docs.some(d => d.pid === "p-remoto"), "la partida creada por el otro usuario NO se pierde");
  const local = salida.docs.find(d => d.pid === "p-local");
  ok(local && local.real === "3", "la edición local de su propia partida se conserva");
  ok(salida.paso === 4, "el paso lo decide el cliente que guarda (4), no el máximo del servidor (5): quedó en " + salida.paso);
  ok(salida.por === "beto@ejemplo.mx", "actualizadoPor es el correo de la sesión, no el leído (otro@ejemplo.mx)");
  ok(salida.rev === 10, "rev avanza sobre el máximo observado (9) → " + salida.rev);
  ok(salida.en && salida.en.__st === true, "actualizadoEn viaja como serverTimestamp() y NO se copia del documento leído");
});

/* ===== Escucha en vivo del folio abierto (onSnapshot) =====
   Cuando OTRO dispositivo edita el mismo folio, la pantalla debe enterarse sin
   recargar; y si aqui hay captura en curso, NUNCA se debe pisar lo tecleado.
   USUARIO UNICO: todos usan la MISMA cuenta, asi que el "otro" se reconoce por el
   identificador INTERNO del dispositivo (dispositivoId), nunca por el correo. */
test("la escucha en vivo adopta el cambio ajeno solo si no hay captura en curso", async () => {
  const r = JSON.parse(await vm.runInContext(
    "(async function(){" +
    "  usuario = { uid:'u-ana', email:'ana@ejemplo.mx', emailVerified:true };" +
    "  const D_ANA = idDispositivo();" +
    "  const D_BETO = 'dsp_otro_dispositivo_1234';" +
    "  const CRONO_ANA = { iniciadoEn: 1000, finEn: null, p3Ms: 0, p4Ms: 0, tramo: { ancla: 1000, paso: 3 } };" +
    "  A = normalizar({ id:'A-LIVE', uid:'u-ana', email:'ana@ejemplo.mx', fecha:'2026-06-10'," +
    "    proveedor:'ACME', folio:'A-LIVE', verificador:'Ana', paso:3, creado:1," +
    "    crono: JSON.parse(JSON.stringify(CRONO_ANA))," +
    "    partidas:[ { pid:'p1', codigo:'A1', desc:'Uno', fact:'10', recib:'8', realPV:'4', realBR:'4', real:'8' } ] });" +
    "  A._fb = 'descargado-del-servidor';" +
    "  A.dispositivoId = D_ANA;" +
    "  A._base = JSON.parse(JSON.stringify(A));" +
    "  vista = 'nueva'; msg = '';" +
    "  A.hist = huella(A);" +
    "  suscribirFolio('A-LIVE');" +
    "  const cb = globalThis.__snapCb;" +
    "  globalThis.__snapCb = null;" +
    "  const out = { hayCallback: typeof cb === 'function', mismoDisp: esDeOtro({ dispositivoId: D_ANA }), otroDisp: esDeOtro({ dispositivoId: D_BETO }), sinDisp: esDeOtro({}) };" +
    "  const eco = { id:'A-LIVE', uid:'u-ana', email:'ana@ejemplo.mx', fecha:'2026-06-10'," +
    "    proveedor:'ACME', folio:'A-LIVE', verificador:'Ana', paso:3, creado:1, dispositivoId: D_ANA," +
    "    actualizadoPor:'ana@ejemplo.mx', actualizadoEn: 'w'," +
    "    crono: JSON.parse(JSON.stringify(CRONO_ANA))," +
    "    partidas:[ { pid:'p1', codigo:'A1', desc:'Uno', fact:'10', recib:'8', realPV:'4', realBR:'4', real:'8' } ] };" +
    "  out.ecoAvisoPrevio = avisoRemoto();" +
    "  out.ecoEditadoPorPrevio = editadoPor;" +
    "  cb({ exists:()=>true, data:()=>eco });" +
    "  out.ecoRecib = A.partidas[0].recib;" +
    "  out.ecoPaso = A.paso;" +
    "  out.ecoPuedoPisar = puedoPisar();" +
    "  out.ecoAviso = avisoRemoto();" +
    "  out.ecoEditadoPor = editadoPor;" +
    "  out.ecoBorrado = encontrado;" +
    "  out.ecoAutos = globalThis.__autos || 0;" +
    "  out.remotoInicial = !!(folioRemoto && folioRemoto.actualizadoPor === 'ana@ejemplo.mx');" +
    "  cb({ exists:()=>true, data:()=>({ id:'A-LIVE', uid:'u-ana', email:'ana@ejemplo.mx'," +
    "    fecha:'2026-06-10', proveedor:'ACME', folio:'A-LIVE', verificador:'Ana', paso:4, creado:1, dispositivoId: D_BETO," +
    "    actualizadoPor:'ana@ejemplo.mx', actualizadoEn: 'x'," +
    "    partidas:[ { pid:'p1', codigo:'A1', desc:'Uno', fact:'10', recib:'9', realPV:'5', realBR:'4', real:'9' } ] }) });" +
    "  out.adoptadoRecib = A.partidas[0].recib;" +
    "  out.autosTrasBeto = globalThis.__autos || 0;" +
    "  out.pasoTrasAdoptar = A.paso;" +
    "  out.avisoTrasAdoptar = avisoRemoto();" +
    "  out.avisoTexto = AVISO_OTRO_DISPOSITIVO;" +
    "  A.partidas[0].recib = '7'; marcarPartida(0, 'recib');" +
    "  cb({ exists:()=>true, data:()=>({ id:'A-LIVE', uid:'u-ana', email:'ana@ejemplo.mx'," +
    "    fecha:'2026-06-10', proveedor:'ACME', folio:'A-LIVE', verificador:'Ana', paso:5, creado:1, dispositivoId: D_BETO," +
    "    actualizadoPor:'ana@ejemplo.mx', actualizadoEn: 'y'," +
    "    partidas:[ { pid:'p1', codigo:'A1', desc:'Uno', fact:'10', recib:'2', realPV:'1', realBR:'1', real:'2' } ] }) });" +
    "  out.tecleado = A.partidas[0].recib;" +
    "  out.pasoSinPisar = A.paso;" +
    "  out.aviso = avisoRemoto();" +
    "  desuscribirFolio(); suscribirFolio('A-LIVE');" +
    "  out.autosAntes = globalThis.__autos || 0;" +
    "  globalThis.__snapCb({ exists:()=>true, data:()=>({ id:'A-LIVE', uid:'u-ana', email:'ana@ejemplo.mx'," +
    "    fecha:'2026-06-10', proveedor:'ACME', folio:'A-LIVE', verificador:'Ana', paso:5, creado:1, dispositivoId: D_ANA," +
    "    actualizadoPor:'ana@ejemplo.mx', actualizadoEn: 'z'," +
    "    partidas:[ { pid:'p1', codigo:'A1', desc:'Uno', fact:'10', recib:'7', realPV:'5', realBR:'2', real:'7' } ] }) });" +
    "  out.avisoPropio = avisoRemoto();" +
    "  out.autosDespues = globalThis.__autos || 0;" +
    "  out.cancelado = globalThis.__snapCancel === 1;" +
    "  return JSON.stringify(out);" +
    "})()", sandbox));
  ok(r.hayCallback === true, "suscribirFolio registra la escucha en vivo");
  ok(r.mismoDisp === false && r.otroDisp === true && r.sinDisp === true,
     "el cambio ajeno se decide por dispositivoId, NO por correo (mismo=" + r.mismoDisp + " otro=" + r.otroDisp + " sinCampo=" + r.sinDisp + ")");
  ok(r.ecoBorrado === false, "el eco de una copia viva no debe confundirse con un folio eliminado");
  ok(r.ecoAutos === r.autosAntes && r.autosAntes === r.autosDespues,
     "el eco de la descarga no dispara ninguna escritura nueva (disparos: " + r.autosDespues + ")");
  ok(r.ecoEditadoPor === "", "el eco de lo descargado no marca aviso de otro dispositivo -> '" + r.ecoEditadoPor + "'");
  ok(r.ecoPuedoPisar === true, "el eco de la descarga llega con la huella en paz (habia margen para adoptar)");
  ok(r.ecoRecib === "8" && r.ecoPaso === 3, "el eco de la descarga no toca ni los datos ni el paso");
  ok(r.ecoAviso === "" || r.ecoAviso === undefined, "el primer snapshot no se marca como edicion ajena -> '" + r.ecoAviso + "'");
  ok(r.remotoInicial === true, "el eco de la apertura queda como ultimo estado conocido del servidor");
  ok(r.autosTrasBeto === r.autosAntes, "adoptar el cambio ajeno no dispara tampoco una escritura");
  ok(r.adoptadoRecib === "9", "sin captura en curso, se ADOPTA el cambio ajeno (recib -> " + r.adoptadoRecib + ")");
  ok(r.pasoTrasAdoptar === 4, "con la pantalla adoptada, el paso avanza al del servidor: " + r.pasoTrasAdoptar);
  ok(r.avisoTexto === "Actualizado desde otro dispositivo", "el aviso es el pedido: " + r.avisoTexto);
  ok(/Actualizado desde otro dispositivo/.test(r.avisoTrasAdoptar || ""), "el aviso visible dice que lo actualizo otro dispositivo: " + r.avisoTrasAdoptar);
  ok(r.tecleado === "7", "con captura en curso NO se pisa lo tecleado: recib sigue siendo " + r.tecleado);
  ok(r.pasoSinPisar === 4, "tampoco cambia el paso mientras se captura: " + r.pasoSinPisar);
  ok(/Actualizado desde otro dispositivo/.test(r.aviso || ""), "pero si se avisa: " + r.aviso);
  ok(!/beto|ana@ejemplo/.test(r.aviso || ""), "el aviso NO nombra correos (todos usan la misma cuenta)");
  ok(r.avisoPropio === "", "un eco del propio guardado no se marca como edicion ajena");
  ok(r.cancelado === true, "desuscribirFolio() cancela la escucha anterior");
});

/* ===== Rechazo de permisos vs. fallo de red al guardar =====
   En producción, al guardar un folio de OTRA cuenta, Firestore responde
   permission-denied y la pantalla mostraba "Sin conexión: guardado local":
   engañoso, porque la conexión funcionaba y lo que fallaba era el permiso.
   Se comprueba que:
     1) permission-denied → aviso FIJO y claro (no "Sin conexión"),
     2) el aviso sale en ROJO (gr) en el indicador,
     3) NO hay bucle de reintentos: autoguardar() solo escribe UNA vez,
     4) la copia local del trabajo SIGUE intacta (no se descarta),
     5) un fallo real de red conserva el aviso de siempre,
     6) guardar() nunca lanza (nada de "Uncaught (in promise)"). */
test("permission-denied avisa claro, no reintenta en bucle y conserva la copia local", async () => {
  const r = JSON.parse(await vm.runInContext(
    "(async function(){" +
    "  const out = {};" +
    /* Sesión con el correo AUTORIZADO: lo que se prueba aquí es el rechazo por
       PERMISOS (un update denegado), no el bloqueo por correo. Con una cuenta no
       autorizada el mensaje sería el de acceso restringido, que se prueba aparte. */
    "  usuario = { uid:'u-aut', email:'refaccionariahepa@gmail.com', emailVerified:true };" +
    /* Cada intento de escritura cuenta y falla con permission-denied, tal como
       responde Firestore cuando las reglas rechazan el documento (p. ej. porque la
       identidad del creador intenta modificarse). */
    "  globalThis.__txIntentos = 0;" +
    "  globalThis.__setTx(async () => { globalThis.__txIntentos++; const e = new Error('Missing or insufficient permissions.');" +
    "    e.code = 'permission-denied'; throw e; });" +
    "  A = blank(); vista = 'nueva'; msg = '';" +
    "  A.id = 'A-AJENO'; A.folio = 'A-AJENO'; A.proveedor = 'ACME'; A.fecha = '2026-06-10';" +
    "  A.paso = 1; A.trimestre = '2026-T2';" +
    "  A.partidas = [ { codigo:'C1', desc:'Cosa', fact:'5', recib:'5', realPV:'5', realBR:'', real:'5' } ];" +
    "  programarAutoguardado();" +               /* respaldo local inmediato */
    "  const borradorAntes = localStorage.getItem('auditorias_borrador') || '';" +
    /* El avance aún NO está a salvo: la huella difiere del respaldo, así que
       hay algo real que perder si el rechazo descartara la copia local. */
    "  out.habiaPendiente = huella(A) !== A.hist;" +
    "  out.borradorLargo = borradorAntes.length;" +
    "  out.okAuto = await autoguardar();" +       /* primer y único intento */
    "  out.intentosTrasUno = globalThis.__txIntentos;" +
    "  out.msg = autoguardadoMsg;" +
    "  out.rechazo = rechazoGuardado;" +
    "  out.indicador = textoIndicador();" +
    "  out.launcho = false;" +
    /* El guardado explícito tampoco puede lanzar: es el "Uncaught (in promise)". */
    "  try{ out.okGuardar = await guardar(); }catch(e){ out.launcho = true; }" +
    "  out.intentosTotales = globalThis.__txIntentos;" +
    "  out.borradorDespues = localStorage.getItem('auditorias_borrador') || '';" +
    "  out.sinConexionEnIndicador = /Sin conexión/.test(out.indicador);" +
    "  out.msgNoGuardado = msgNoGuardado();" +
    /* Sin cambios NUEVOS no se reescribe; con un cambio nuevo, sí: solo UN
       intento más. No hay bucle automático por el simple hecho de haber fallado. */
    "  out.intentosAntesDeCambio = globalThis.__txIntentos;" +
    "  A.partidas[0].recib = '4';" +
    "  await autoguardar();" +
    "  out.intentosTrasCambio = globalThis.__txIntentos;" +
    "  globalThis.__resetTx();" +
    "  return JSON.stringify(out);" +
    "})()", sandbox));
  ok(r.okAuto === false, "autoguardar() informa que la escritura NO quedó a salvo");
  ok(/No tienes permiso para guardar este folio con tu cuenta/.test(r.msg),
     "el aviso por permisos es fijo y claro: " + r.msg);
  ok(r.sinConexionEnIndicador === false, "el indicador NO dice 'Sin conexión' cuando el fallo es de permisos");
  ok(/class="guardado gr"/.test(r.indicador), "el aviso de permisos se pinta en rojo: " + r.indicador);
  ok(r.rechazo === r.msg, "el motivo del rechazo queda en el estado del autoguardado");
  ok(r.intentosTrasUno === 1, "un solo intento de escritura por guardado (sin reintentos en bucle): " + r.intentosTrasUno);
  ok(r.launcho === false && r.okGuardar === false, "guardar() devuelve false y NO lanza (no hay 'Uncaught (in promise)')");
  ok(r.intentosAntesDeCambio === 2, "no se reintenta solo mientras no haya cambios nuevos: " + r.intentosAntesDeCambio);
  ok(r.intentosTrasCambio === 3, "con un cambio nuevo sí se vuelve a intentar UNA vez: " + r.intentosTrasCambio);
  ok(r.habiaPendiente === true, "antes del intento había avance sin guardar (algo que proteger)");
  ok(r.borradorLargo > 0, "el respaldo local del trabajo existe antes del intento (" + r.borradorLargo + " caracteres)");
  /* El borrador local debe sobrevivir al rechazo con el MISMO trabajo dentro:
     no se descarta ni se pierde la captura pendiente. */
  ok(/A-AJENO/.test(r.borradorDespues) && /"codigo":"C1"/.test(r.borradorDespues),
     "la copia local del trabajo sigue intacta tras el rechazo (no se descarta)");
  ok(/fecha, proveedor y folio/.test(r.msgNoGuardado) === false,
     "el mensaje del guardado explícito muestra el motivo real, no el genérico: " + r.msgNoGuardado);
});

test("un fallo de red conserva el aviso 'Sin conexión' y no se confunde con permisos", async () => {
  const r = JSON.parse(await vm.runInContext(
    "(async function(){" +
    "  usuario = { uid:'u-luis', email:'luis@ejemplo.mx', emailVerified:true };" +
    "  globalThis.__setTx(async () => { const e = new Error('Failed to fetch'); e.code = 'unavailable'; throw e; });" +
    "  A = blank(); vista = 'nueva'; msg = '';" +
    "  A.id = 'A-RED'; A.folio = 'A-RED'; A.proveedor = 'ACME'; A.fecha = '2026-06-10';" +
    "  A.paso = 1; A.trimestre = '2026-T2';" +
    "  A.partidas = [ { codigo:'C1', desc:'Cosa', fact:'5', recib:'5', realPV:'5', realBR:'', real:'5' } ];" +
    "  const okAuto = await autoguardar();" +
    "  const out = { okAuto, msg: autoguardadoMsg, indicador: textoIndicador()," +
    "    esPermiso: problemaDePermiso({code:'unavailable'})," +
    "    permisosDeRed: problemaDePermiso({code:'permission-denied', message:'ERR_BLOCKED_BY_CLIENT'}) };" +
    "  globalThis.__resetTx();" +
    "  return JSON.stringify(out);" +
    "})()", sandbox));
  ok(r.okAuto === false, "autoguardar() devuelve false ante un fallo de red");
  ok(r.msg === "Sin conexión: guardado local" ||
     /No se pudo guardar en la nube|No se pudo conectar con Firestore|Sin conexión/.test(r.msg),
     "el fallo de red conserva un aviso de conexión (no de permisos): " + r.msg);
  ok(/gn/.test(r.indicador), "el aviso de red usa el color de aviso (gn): " + r.indicador);
  ok(r.okAuto === false && r.msg.indexOf("permiso") === -1,
     "el fallo de red no se confunde con un rechazo de permisos: " + r.msg);
  ok(r.esPermiso === false, "'unavailable' NO se clasifica como rechazo de permisos");
  ok(r.permisosDeRed === false,
     "un permission-denied que en realidad es un bloqueo de red NO se trata como permisos");
});

/* ===== Carga múltiple de XML: un CFDI = una auditoría =====
   Cubre: parser CFDI, clave de duplicados (UUID o proveedor·folio), cálculo del
   paso inicial, el lote completo (válidos + sin partidas + ilegible + duplicado
   + mismo folio con otro proveedor), el cotejo contra lo YA GUARDADO (una sola
   lectura de store.all() al inicio; mayúsculas/acentos ignorados) y que un solo
   archivo NO se trata como lote.
   Se leen fixtures reales de tests/fixtures. */
const rutaFixture = n => require("path").join(__dirname, "tests", "fixtures", n);
const leerXML = n => fs.readFileSync(rutaFixture(n), "utf8");
const archivoFalso = (nombre, texto) => ({ name: nombre, size: texto.length, text: () => Promise.resolve(texto) });

test("carga múltiple de XML: helpers de dedupe y paso inicial", () => {
  const { claveFacturaDe, partidasDeCFDI, auditoriaDesdeCFDI, extraerXML } = app;

  /* Clave de duplicado: UUID cuando existe; si no, proveedor·folio. */
  ok(claveFacturaDe({ uuid: "ABC", proveedor: "P", folio: "F" }) === "uuid:abc",
     "con UUID la clave usa el UUID");
  ok(claveFacturaDe({ proveedor: "Refaccionaria", folio: "A-1" }) === "pf:refaccionaria\u00b7a-1",
     "sin UUID la clave usa proveedor·folio en minúsculas");

  /* partidasDeCFDI: descarta sin código o sin cantidad y completa los seis campos. */
  const ps = partidasDeCFDI([
    { codigo: "C1", desc: "D", fact: "5" },
    { codigo: "", desc: "sin codigo", fact: "2" },
    { codigo: "C2", desc: "sin cantidad", fact: "" }
  ]);
  ok(ps.length === 1 && ps[0].codigo === "C1" && ps[0].fact === "5",
     "solo queda la partida con codigo y cantidad: " + ps.length);
  ok(Object.keys(ps[0]).join(",") === "codigo,desc,fact,recib,real,realPV,realBR",
     "la partida del lote trae los siete campos: " + Object.keys(ps[0]).join(","));

  /* extraerXML sobre un fixture real. */
  const res = extraerXML(leerXML("cfdi-valido-a.xml"));
  ok(res.partidas.length === 2, "el fixture válido trae 2 partidas");
  ok(res.cabecera.folio === "A-1001", "el folio del fixture viene del atributo Folio: " + res.cabecera.folio);
  ok(res.cabecera.uuid === "11111111-1111-1111-1111-111111111111", "el UUID del timbre se expone aparte");

  /* Paso inicial: con cabecera completa y partidas → 2; sin partidas → 1. */
  const conTodo = auditoriaDesdeCFDI(res);
  ok(conTodo.paso === 2, "con cabecera completa y partidas el paso inicial es 2, no " + conTodo.paso);
  ok(typeof conTodo.email === "string", "el responsable sale de la sesión (email)");
  ok(!("linea" in conTodo) && !("encargado" in conTodo), "la auditoría del lote no escribe linea ni encargado");
  const sinPartes = auditoriaDesdeCFDI({ partidas: [], cabecera: res.cabecera });
  ok(sinPartes.paso === 1, "sin partidas el paso inicial es 1, no " + sinPartes.paso);
});

test("carga múltiple de XML: lote omite y sigue", async () => {
  /* Lote de 8: 4 válidos (a y b con UUID; mismo-folio con OTRO proveedor; pf-1 sin
     UUID), 2 duplicados (dup con el UUID de a; pf-2 con el mismo proveedor·folio de
     pf-1) y 2 omitidos (sin partidas e ilegible). */
  const lote = [
    archivoFalso("a.xml", leerXML("cfdi-valido-a.xml")),
    archivoFalso("b.xml", leerXML("cfdi-valido-b.xml")),
    archivoFalso("dup.xml", leerXML("cfdi-duplicado.xml")),
    archivoFalso("mismo-folio.xml", leerXML("cfdi-mismo-folio.xml")),
    archivoFalso("pf-1.xml", leerXML("cfdi-pf-1.xml")),
    archivoFalso("pf-2.xml", leerXML("cfdi-pf-2.xml")),
    archivoFalso("sin-partidas.xml", leerXML("cfdi-sin-partidas.xml")),
    archivoFalso("roto.xml", leerXML("cfdi-roto.xml"))
  ];
  const r = await vm.runInContext(
    "(async function(){ usuario = {uid:'prueba-uid', email:'auditor@ejemplo.mx'};" +
    "  return JSON.stringify(await procesarLoteXML(globalThis.__lote)); })()",
    Object.assign(sandbox, { __lote: lote }));
  const res = JSON.parse(r);
  ok(res.guardados.length === 4, "se guardan 4 auditorías del lote, no " + res.guardados.length);
  ok(res.omitidos.length === 4, "se omiten 4 archivos, no " + res.omitidos.length);
  const motivos = res.omitidos.map(o => o.motivo).join(" | ");
  ok((motivos.match(/repetida/g) || []).length === 2,
     "los 2 duplicados (UUID y proveedor·folio) se omiten por repetidos: " + motivos);
  ok(/sin partidas|conceptos/i.test(motivos), "el archivo sin partidas se omite con su motivo: " + motivos);
  ok(res.guardados.every(g => g.paso === 2), "las 4 auditorías válidas quedan en el paso 2");
  ok(res.guardados.every(g => g.folio && g.proveedor), "cada auditoría guardada trae folio y proveedor");
  ok(/4 de 8/.test(res.resumenTexto), "el resumen informa 4 de 8: " + res.resumenTexto);

  /* El resumen visible queda en la región aria-live #facturaMsg. */
  const msg = sandbox.__nodos["facturaMsg"] ? sandbox.__nodos["facturaMsg"].innerHTML : "";
  ok(/guardados/.test(msg) && /lista-lote/.test(msg),
     "el resumen del lote se pinta en #facturaMsg (aria-live)");
});

test("carga múltiple de XML: tope de 20 archivos y 5 MB por archivo", async () => {
  const valido = leerXML("cfdi-valido-b.xml");
  /* 19 válidos con UUID distinto (ninguno duplicado) + 1 de más de 5 MB (dentro de
     los 20) + 3 válidos de sobra (fuera del tope). Esperado: 1 omitido por tamaño,
     19 guardados y 3 ignorados por cantidad. */
  const lote = [];
  for(let i = 0; i < 19; i++){
    lote.push(archivoFalso("f" + i + ".xml",
      valido.replace("22222222-2222-2222-2222-222222222222",
                     "22222222-2222-2222-2222-2222222222" + String(i).padStart(2, "0"))));
  }
  const grande = archivoFalso("grande.xml", valido);
  grande.size = (5 * 1024 * 1024) + 1;
  lote.push(grande);
  for(let i = 19; i < 22; i++){
    lote.push(archivoFalso("g" + i + ".xml",
      valido.replace("22222222-2222-2222-2222-222222222222",
                     "22222222-2222-2222-2222-2222222222" + String(i).padStart(2, "0"))));
  }
  const r = await vm.runInContext(
    "(async function(){ usuario = {uid:'prueba-uid', email:'auditor@ejemplo.mx'};" +
    "  return JSON.stringify(await procesarLoteXML(globalThis.__lote2)); })()",
    Object.assign(sandbox, { __lote2: lote }));
  const res = JSON.parse(r);
  ok(res.porCantidad === 23 - 20, "se avisa que 3 archivos pasaron del tope de 20: " + res.porCantidad);
  ok(res.omitidos.some(o => /5 MB/.test(o.motivo)),
     "el archivo de más de 5 MB se omite: " + res.omitidos.map(o => o.motivo).join(" | "));
  ok(res.guardados.length === 19, "se guardan 19 auditorías (20 menos el grande), no " + res.guardados.length);
});

test("carga múltiple de XML: un solo archivo conserva el flujo de siempre (no es lote)", async () => {
  /* El disparador real es el `change` del input #factura. Con UN solo archivo NO
     debe entrar a la rama de lote (que guarda y manda al Historial): debe rellenar
     la auditoría en pantalla, como siempre. Se invoca el manejador guardado por el
     arnés (document.addEventListener) con un input de un único XML. */
  const r = await vm.runInContext(
    "(async function(){" +
    "  usuario = {uid:'prueba-uid', email:'auditor@ejemplo.mx', emailVerified:true};" +
    "  vista = 'nueva'; A = blank(); msg = '';" +
    "  const t = { id:'factura', isConnected:true, dataset:{}, value:'x'," +
    "    files:[{ name:'una.xml', size:1, text:()=>Promise.resolve(globalThis.__unoA) }] };" +
    "  globalThis.__guardadosAntes = (window._list||[]).length;" +
    "  await globalThis.__handlers.change({ target: t });" +
    "  return JSON.stringify({ vista, folio: A.folio, proveedor: A.proveedor," +
    "    msgHtml: (nodo('facturaMsg') && nodo('facturaMsg').innerHTML) || '' });" +
    "})()",
    Object.assign(sandbox, { __unoA: leerXML("cfdi-valido-a.xml") }));
  const res = JSON.parse(r);
  ok(res.vista === "nueva", "con un solo XML se permanece en la captura, no salta al Historial: " + res.vista);
  ok(res.folio === "A-1001", "el único XML rellena el folio en pantalla: " + res.folio);
  ok(res.proveedor === "Refaccionaria del Norte", "también el proveedor: " + res.proveedor);
  ok(!/lista-lote/.test(res.msgHtml), "no aparece el resumen de lote con un solo archivo");
});

/* Corre procesarLoteXML con un historial YA GUARDADO simulado: se sustituye
   store.all() por los registros indicados (una sola lectura, como en producción)
   y se restaura al terminar. Devuelve el resumen real. */
const correrLoteConGuardados = (lote, guardados) => vm.runInContext(
  "(async function(){" +
  "  usuario = {uid:'prueba-uid', email:'auditor@ejemplo.mx'};" +
  "  const original = store.all;" +
  "  store.all = async () => globalThis.__guardados;" +
  "  try{ return JSON.stringify(await procesarLoteXML(globalThis.__loteG)); }" +
  "  finally{ store.all = original; }" +
  "})()",
  Object.assign(sandbox, { __loteG: lote, __guardados: guardados }));

test("carga múltiple de XML: una factura ya guardada antes se omite del lote", async () => {
  /* El historial ya tiene "Refaccionaria del Norte" · A-1001 (cfdi-valido-a). Un
     lote con esa misma factura (mismo UUID) y otra nueva: la guardada se omite con
     motivo legible y la nueva sí se guarda. */
  const lote = [
    archivoFalso("a.xml", leerXML("cfdi-valido-a.xml")),
    archivoFalso("b.xml", leerXML("cfdi-valido-b.xml"))
  ];
  const res = JSON.parse(await correrLoteConGuardados(lote,
    [{ proveedor: "Refaccionaria del Norte", folio: "A-1001" }]));
  ok(res.guardados.length === 1, "solo se guarda la factura nueva, no " + res.guardados.length);
  ok(res.guardados[0].folio === "C-2002", "la que se guarda es la nueva (C-2002): " + res.guardados[0].folio);
  ok(res.omitidos.length === 1, "se omite 1 archivo ya capturado, no " + res.omitidos.length);
  ok(/ya capturada antes \(folio A-1001\)/.test(res.omitidos[0].motivo),
     "el motivo nombra el folio ya capturado: " + res.omitidos[0].motivo);
});

test("carga múltiple de XML: el mismo folio con OTRO proveedor sí se guarda", async () => {
  /* cfdi-mismo-folio.xml trae folio A-1001 pero de "Otro Proveedor SA": no es la
     misma factura que la ya guardada de "Refaccionaria del Norte", así que se
     guarda. La comparación contra lo guardado es por proveedor + folio. */
  const lote = [archivoFalso("mismo-folio.xml", leerXML("cfdi-mismo-folio.xml"))];
  const res = JSON.parse(await correrLoteConGuardados(lote,
    [{ proveedor: "Refaccionaria del Norte", folio: "A-1001" }]));
  ok(res.guardados.length === 1, "la factura con el mismo folio pero otro proveedor se guarda");
  ok(res.omitidos.length === 0, "no se omite nada: " + res.omitidos.map(o => o.motivo).join(" | "));
  ok(res.guardados[0].proveedor === "Otro Proveedor SA", "se guardó la del otro proveedor: " + res.guardados[0].proveedor);
});

test("carga múltiple de XML: el cotejo contra lo guardado ignora mayúsculas y acentos", async () => {
  /* Lo guardado viene "sucio" (mayúsculas y espacios sobrantes) y una variante con
     acento: el cotejo debe reconocer igual la factura gracias a normalizarTexto().
     (a) proveedor en MAYÚSCULAS + folio con espacios; (b) acento en "Póniente". */
  const loteA = [archivoFalso("a.xml", leerXML("cfdi-valido-a.xml"))];
  const resA = JSON.parse(await correrLoteConGuardados(loteA,
    [{ proveedor: "  REFACCIONARIA DEL NORTE ", folio: "  a-1001 " }]));
  ok(resA.omitidos.length === 1 && resA.guardados.length === 0,
     "con lo guardado en mayúsculas/espacios la factura se reconoce como ya capturada");

  const loteB = [archivoFalso("b.xml", leerXML("cfdi-valido-b.xml"))];
  const resB = JSON.parse(await correrLoteConGuardados(loteB,
    [{ proveedor: "Autopartes Póniente", folio: "C-2002" }]));
  ok(resB.omitidos.length === 1 && resB.guardados.length === 0,
     "un acento en el proveedor guardado no impide reconocer la factura repetida");
});
test("carga múltiple de XML: si falla la lectura del historial, el lote continúa y se avisa", async () => {
  /* store.all() rechaza (sin red / sin permiso). El cotejo contra lo guardado no se
     puede hacer, pero el lote debe seguir guardando los válidos y, además del
     console.warn, el aviso fijo debe aparecer en el resumen (aria-live #facturaMsg)
     y en el texto plano. Se comprueba también que el resto del lote (un duplicado
     interno) sigue funcionando. */
  const lote = [
    archivoFalso("a.xml", leerXML("cfdi-valido-a.xml")),
    archivoFalso("dup.xml", leerXML("cfdi-duplicado.xml")),   /* repetida dentro del lote (UUID de a) */
    archivoFalso("b.xml", leerXML("cfdi-valido-b.xml")),
    archivoFalso("pf-1.xml", leerXML("cfdi-pf-1.xml"))
  ];
  const r = await vm.runInContext(
    "(async function(){" +
    "  usuario = {uid:'prueba-uid', email:'auditor@ejemplo.mx'};" +
    "  const original = store.all;" +
    "  store.all = async () => { throw new Error('sin red'); };" +
    "  try{ return JSON.stringify(await procesarLoteXML(globalThis.__loteF)); }" +
    "  finally{ store.all = original; }" +
    "})()",
    Object.assign(sandbox, { __loteF: lote }));
  const res = JSON.parse(r);
  ok(res.cotejoFalló === true, "el resumen marca que el cotejo contra lo guardado falló");
  ok(res.guardados.length === 3, "el lote CONTINÚA y guarda los 3 válidos, no " + res.guardados.length);
  ok(res.omitidos.length === 1 && /repetida/.test(res.omitidos[0].motivo),
     "el dedupe interno sigue funcionando aunque falle el cotejo externo");
  const aviso = "No se pudo comprobar contra lo ya guardado; revisa posibles duplicados en el Historial.";
  ok(res.resumenTexto.includes(aviso), "el texto plano incluye el aviso de cotejo fallido: " + res.resumenTexto);

  const msg = sandbox.__nodos["facturaMsg"] ? sandbox.__nodos["facturaMsg"].innerHTML : "";
  ok(/No se pudo comprobar contra lo ya guardado/.test(msg),
     "el aviso aparece en la región aria-live #facturaMsg");
});

/* ===== Dos dispositivos editan CAMPOS DISTINTOS de la MISMA partida =====
   Escenario real: Ana captura lo RECIBIDO y Beto el conteo REAL (PV/BR) de la
   MISMA partida (mismo `pid`). Cada quien guarda por transacción partiendo de un
   estado que ignora al del otro (el caso clásico de dos dispositivos a la vez).

   CLASIFICACIÓN DEL COMPORTAMIENTO (comprobada abajo, sin adornos):
     · El lado MÁS RECIENTE se toma CAMPO A CAMPO, pero un valor vacío NUNCA pisa
       un dato capturado del otro lado (fusionarPartida() en fusion.js, regla
       "nada se pisa con vacío"). Por eso se conservan los DOS cambios: `recib`
       de un dispositivo y `realPV`/`realBR` del otro.
     · La marca `_t` de la FILA decide qué lado es "el más reciente", no cada
       campo. Si ambos escribieran el MISMO campo con valores DISTINTOS, gana el
       más reciente y el otro valor se pierde: eso SÍ necesitaría seguimiento
       explícito de campos por usuario (no implementado; ver más abajo). */
test("dos dispositivos editan campos DISTINTOS de la misma partida: qué se conserva", async () => {
  const r = JSON.parse(await vm.runInContext(
    "(async function(){" +
    "  const out = {};" +
    /* --- Caso A: la fila llega con la misma marca de edición en ambos lados. --- */
    "  const remotoA = normalizar({ id:'A-CAMPOS', uid:'u-ana', fecha:'2026-06-10', proveedor:'ACME'," +
    "    folio:'A-CAMPOS', email:'ana@ejemplo.mx', verificador:'Ana', paso:4, creado:1," +
    "    actualizado: 1700000200000, actualizadoEn: 1700000200000," +
    "    partidas:[ { pid:'p1', codigo:'A1', desc:'Uno', fact:'10', recib:'9', realPV:'', realBR:'', real:'', _t: 1700000200000 } ] });" +
    "  const localA = normalizar({ id:'A-CAMPOS', uid:'u-ana', fecha:'2026-06-10', proveedor:'ACME'," +
    "    folio:'A-CAMPOS', email:'ana@ejemplo.mx', verificador:'Ana', paso:4, creado:1," +
    "    actualizado: 1700000200000, actualizadoEn: 1700000200000," +
    "    partidas:[ { pid:'p1', codigo:'A1', desc:'Uno', fact:'10', recib:'', realPV:'5', realBR:'4', real:'9', _t: 1700000200000 } ] });" +
    "  const a = fusionar(remotoA, localA, { por:'beto@ejemplo.mx', en: 1700000200000 });" +
    "  const pa = a.partidas[0];" +
    "  out.mismaMarcaRecib = pa.recib; out.mismaMarcaRealPV = pa.realPV;" +
    "  out.mismaMarcaRealBR = pa.realBR; out.mismaMarcaReal = pa.real;" +
    /* --- Caso B: los dos tocaron la MISMA fila en instantes distintos. --- */
    "  const remotoB = normalizar({ id:'A-CAMPOS', uid:'u-ana', fecha:'2026-06-10', proveedor:'ACME'," +
    "    folio:'A-CAMPOS', email:'ana@ejemplo.mx', verificador:'Ana', paso:4, creado:1," +
    "    actualizado: 1700000100000, actualizadoEn: 1700000100000," +
    "    partidas:[ { pid:'p1', codigo:'A1', desc:'Uno', fact:'10', recib:'9', realPV:'', realBR:'', real:'', _t: 1700000100000 } ] });" +
    "  const localB = normalizar({ id:'A-CAMPOS', uid:'u-ana', fecha:'2026-06-10', proveedor:'ACME'," +
    "    folio:'A-CAMPOS', email:'ana@ejemplo.mx', verificador:'Ana', paso:4, creado:1," +
    "    actualizado: 1700000200000, actualizadoEn: 1700000200000," +
    "    partidas:[ { pid:'p1', codigo:'A1', desc:'Uno', fact:'10', recib:'', realPV:'5', realBR:'4', real:'9', _t: 1700000200000 } ] });" +
    "  const b = fusionar(remotoB, localB, { por:'beto@ejemplo.mx', en: 1700000200000 });" +
    "  out.distintaMarcaRecib = b.partidas[0].recib;" +
    "  out.distintaMarcaReal = b.partidas[0].real;" +
    /* --- Caso C: la MISMA fila llegando como partida nueva de ambos lados (sin _t),
    que es como la ve un dispositivo que no ha vuelto a tocar la fila. --- */
    "  const c = fusionar(remotoA, localA, { por:'beto@ejemplo.mx', en: 1700000200000 });" +
    "  out.sumaReal = c.partidas[0].real;" +
    "  return JSON.stringify(out);" +
    "})()", sandbox));
  /* Caso A: cada quien aportó su campo; nadie pisa con vacío. */
  ok(r.mismaMarcaRecib === "9", "se conserva lo RECIBIDO capturado por el otro dispositivo: " + r.mismaMarcaRecib);
  ok(r.mismaMarcaRealPV === "5", "y se conserva el conteo REAL (PV) del que guarda: " + r.mismaMarcaRealPV);
  ok(r.mismaMarcaRealBR === "4", "también BR: " + r.mismaMarcaRealBR);
  ok(r.sumaReal === "9", "`real` se recalcula de PV+BR en la fusión: " + r.sumaReal);
  /* Caso B: cada partida trae su propia marca de edición (`_t`). Gana la marca
     más reciente, pero la fusión NO pisa un dato capturado con un vacío del otro
     lado de esa MISMA fila: lo recibido del remoto sobrevive. */
  ok(r.distintaMarcaRecib === "9",
     "lo recibido del otro dispositivo NO se pierde aunque el local traiga la fila vacía en ese campo: " + r.distintaMarcaRecib);
  ok(r.distintaMarcaReal === "9",
     "el conteo real (PV 5 + BR 4) del que guarda sí se conserva: " + r.distintaMarcaReal);
});

/* ===== Borrar un valor a propósito (`_m`) vs. una pantalla DESACTUALIZADA =====
   La regla "nada se pisa con vacío" es la red que evita que un cliente con la
   pantalla vieja borre lo que otro acaba de capturar, pero por sí sola impedía
   que un usuario vaciara a propósito un dato suyo. La solución es el seguimiento
   de campos modificados (`_m`): app.js marca el campo cuando el usuario lo toca
   (ver el evento `input`) y la fusión deja GANAR ese campo, aunque vaya vacío.
   Este test fija ese comportamiento real (el anterior documentaba el hueco). */
test("vaciar un campo a propósito SÍ se guarda (campo marcado por el usuario)", async () => {
  const r = JSON.parse(await vm.runInContext(
    "(async function(){" +
    "  const out = {};" +
    /* Firestore conserva el folio A-9912: el usuario decide borrarlo desde su
       pantalla y guardar. Se simula el guardado real (store.save → transacción). */
    "  usuario = { uid:'u-ana', email:'ana@ejemplo.mx', emailVerified:true };" +
    "  globalThis.__remoto = { id:'A-VACIA', uid:'u-ana', fecha:'2026-06-10', proveedor:'ACME'," +
    "    folio:'A-9912', email:'ana@ejemplo.mx', verificador:'Ana', paso:2, creado:1," +
    "    actualizado: 1700000100000, actualizadoEn: 1700000100000, rev: 3," +
    "    partidas:[ { pid:'p1', codigo:'A1', desc:'Filtro', fact:'10', recib:'9', realPV:'4', realBR:'4', real:'8', _t: 1700000100000 } ] };" +
    "  A = normalizar({ id:'A-VACIA', uid:'u-ana', fecha:'2026-06-10', proveedor:'ACME'," +
    "    folio:'A-VACIA', email:'ana@ejemplo.mx', verificador:'Ana', paso:2, creado:1," +
    "    actualizado: 1700000200000, actualizadoEn: 1700000200000," +
    "    partidas:[ { pid:'p1', codigo:'A1', desc:'Filtro', fact:'10', recib:'', realPV:'', realBR:'', real:'', _t: 1700000200000 } ] });" +
    "  marcarPartida(0,'recib'); marcarPartida(0,'realPV'); marcarPartida(0,'realBR');" +
    "  vista = 'nueva'; msg = '';" +
    "  respaldoLocal();" +
    "  out.respaldoTrasVaciar = globalThis.__lsGet('auditorias_borrador') || '';" +
    "  out.autoguardado = await autoguardar();" +
    "  const env = (globalThis.__capturado || {});" +
    "  const p = (env.datos && env.datos.partidas || [])[0] || {};" +
    "  out.folioEnviado = env.datos && env.datos.folio;" +
    "  out.recibEnviado = p.recib; out.realPVEnviado = p.realPV; out.realEnviado = p.real;" +
    "  out.marcaEnviada = p._m; out.mapaMarcas = env.datos && env.datos._m;" +
    "  out.fbEnviada = env.datos && env.datos._fb;" +
    /* La distinción "nunca lo capturé" (sin folio NI proveedor NI verificador y la
       fila en blanco) / "lo vacié yo" (la cabecera sigue capturada) sí existe, pero
       SOLO a nivel de folio: hayAvance() la usa para saber si hay algo que proteger. */
    "  out.folioLimpioEsAvance = hayAvance({ fecha:'2026-06-10', proveedor:'', folio:''," +
    "    partidas:[ { codigo:'', desc:'', fact:'', recib:'', realPV:'', realBR:'', real:'' } ] });" +
    "  out.cabeceraCapturadaEsAvance = hayAvance({ fecha:'2026-06-10', proveedor:'ACME', folio:''," +
    "    partidas:[ { codigo:'', desc:'', fact:'', recib:'', realPV:'', realBR:'', real:'' } ] });" +
    /* Y el caso que la regla SIGUE protegiendo: un campo que el usuario NO tocó.
       `realPV`/`realBR` NO están marcados (su pantalla no los conoce), así que
       se conserva lo capturado por el otro y `real` se recalcula con eso. */
    "  const remoto2 = { id:'A-CONS', uid:'u-ana', fecha:'2026-06-10', proveedor:'ACME'," +
    "    folio:'A-CONS', email:'ana@ejemplo.mx', verificador:'Ana', paso:3, creado:1," +
    "    actualizado: 1700000100000, actualizadoEn: 1700000100000," +
    "    partidas:[ { pid:'p1', codigo:'A1', desc:'Filtro', fact:'10', recib:'9', realPV:'4', realBR:'4', real:'8', _t: 1700000100000 } ] };" +
    "  const local2 = normalizar({ id:'A-CONS', uid:'u-ana', fecha:'2026-06-10', proveedor:'ACME'," +
    "    folio:'A-CONS', email:'ana@ejemplo.mx', verificador:'Ana', paso:3, creado:1," +
    "    actualizado: 1700000200000, actualizadoEn: 1700000200000," +
    "    partidas:[ { pid:'p1', codigo:'A1', desc:'Filtro', fact:'10', recib:'5', realPV:'', realBR:'', real:'', _t: 1700000200000 } ] });" +
    /* Solo `recib` lo tocó el usuario; de PV/BR su pantalla no sabe nada. */
    "  local2._m = marcarCampo(null,'recib','p1');" +
    "  const f2 = fusionar(remoto2, local2, { por:'ana@ejemplo.mx', en:1700000200000 });" +
    /* REPARTO DE CULPAS: `remoto2` (lo que ya está en el servidor) se creó hace
       más tiempo que el documento local, así que gana el campo que el usuario NO
       tocó: el vacío local no pisa nada. El único campo donde el local VALE es el
       que trae marcado (`recib`), y ese lo escribe el usuario. */
    /* Solo `recib` está marcado: PV/BR no viajan marcados y su vacío NO gana. */
    "  out.marcados = camposMarcados(local2, 'p1').join(',');" +
    "  out.marcado = f2.partidas[0].recib; out.noTocadoPV = f2.partidas[0].realPV;" +
    "  out.noTocadoReal = f2.partidas[0].real;" +
    "  globalThis.__remoto = null; globalThis.__capturado = null;" +
    "  return JSON.stringify(out);" +
    "})()", sandbox));
  /* Los campos VACIADOS que el usuario tocó llegan vacíos a Firestore. */
  ok(r.recibEnviado === "", "el 'recib' borrado a propósito SÍ se guarda vacío → '" + r.recibEnviado + "'");
  ok(r.realPVEnviado === "" && r.realEnviado === "",
     "y los conteos vaciados también: realPV='" + r.realPVEnviado + "', real='" + r.realEnviado + "'");
  ok(r.folioEnviado === "A-VACIA", "lo que el usuario NO tocó se conserva: folio " + r.folioEnviado);
  ok(r.autoguardado === true, "el autoguardado termina bien: el vaciado ya está a salvo en la nube");
  /* Las marcas son estado de FUSIÓN: no deben quedar en el documento persistido. */
  ok(r.marcaEnviada === undefined, "las marcas internas de la partida (`_m`) NO se envían a Firestore");
  ok(r.mapaMarcas === undefined, "el mapa de marcas de la cabecera (`_m`) tampoco viaja");
  ok(r.fbEnviada === undefined, "la firma local (`_fb`) tampoco se persiste");
  /* La regla "nada se pisa con vacío" ya no la aplica la fusión por sí sola: la
     gobierna el mapa de marcas. Lo que el usuario NO tocó sigue conservando lo
     capturado por el otro. */
  ok(r.noTocadoPV === "4",
     "un campo que el usuario NO tocó conserva lo capturado por el otro: PV " + r.noTocadoPV);
  ok(r.marcado === "5", "y el campo que sí tocó vale lo que escribió: recib " + r.marcado);
  ok(r.noTocadoReal === "8", "`real` se recalcula con lo conservado (4 + 4): " + r.noTocadoReal);
  /* El mapa de marcas dice exactamente quién tocó qué (por `pid`, no por índice). */
  ok(r.marcados === "recib", "la fusión solo ve marcado lo que el usuario tocó: '" + r.marcados + "'");
  const m1 = { cabecera: [], partidas: { p1: ["recib"] } };
  /* El mapa `_m` es estado de SESIÓN: la fusión lo INTERPRETA (decide quién gana
     cada campo) pero nunca lo copia al documento resultante. La comprobación no
     depende de que `camposMarcados` esté exportada del módulo. */
  ok(sandbox.fusionar(null, { _m: m1, partidas: [{ codigo: "A1", recib: "" }] }, { por: "x", en: 1 })._m === undefined,
     "`_m` es estado de sesión: la fusión no lo arrastra como dato (solo lo interpreta)");
  ok(r.mapaMarcas === undefined,
     "y por eso tampoco puede llegar a Firestore (el guardado lo borra antes de escribir)");
  ok(r.folioLimpioEsAvance === false,
     "un folio sin capturar (nada en cabecera ni en las filas) NO es avance: no hay nada que proteger");
  ok(r.cabeceraCapturadaEsAvance === true,
     "pero si la cabecera está capturada, el folio SÍ es avance aunque los conteos queden en blanco");
  ok(r.respaldoTrasVaciar !== "", "al vaciar los conteos el respaldo local conserva el folio en curso (la cabecera sigue capturada)");
});

test("fusión directa: un campo VACIADO a propósito gana, y solo ese campo", async () => {
  const res = await vm.runInContext(
    "(function(){" +
    "  const remoto = { id:'D1', uid:'u', fecha:'2026-06-10', proveedor:'P', folio:'D1', email:'a@b.c'," +
    "    verificador:'A', paso:3, creado:1, actualizado: 1700000100000, actualizadoEn: 1700000100000," +
    "    partidas:[ { pid:'p1', codigo:'A1', desc:'F', fact:'10', recib:'9', realPV:'4', realBR:'4', real:'8', _t: 1700000100000 } ] };" +
    "  const local = { id:'D1', uid:'u', fecha:'2026-06-10', proveedor:'P', folio:'D1', email:'a@b.c'," +
    "    verificador:'A', paso:3, creado:1, actualizado: 1700000200000, actualizadoEn: 1700000200000," +
    "    _m: { cabecera:[], partidas: { p1: ['recib'] } }," +
    "    partidas:[ { pid:'p1', codigo:'A1', desc:'F', fact:'10', recib:'', realPV:'', realBR:'', real:'', _t: 1700000200000 } ] };" +
    "  const f = fusionar(remoto, local, { por:'a@b.c', en:1700000200000 });" +
    "  const mc = camposMarcados(local.partidas[0], 'p1', local) || [];" +
    "  return JSON.stringify({ recib: f.partidas[0].recib, pv: f.partidas[0].realPV, real: f.partidas[0].real," +
    "    br: f.partidas[0].realBR, mc: mc, m: JSON.stringify(local._m) });" +
    "})()", sandbox);
  const r = JSON.parse(res);
  ok(r.recib === "", "el campo marcado y vaciado GANA (no lo revive el valor del otro): recib '" + r.recib + "'");
  ok(r.pv === "4", "un campo NO marcado conserva lo del otro: PV " + r.pv);
  ok(r.br === "4", "y `realBR` tampoco se toca: BR " + r.br);
  /* `real` es un derivado: se recalcula SIEMPRE de PV+BR, así que el total del
     servidor (4 + 4) sobrevive aunque `recib` se haya vaciado. */ 
  ok(r.real === "8", "`real` se recalcula de PV+BR (4 + 4), no de `recib`: " + r.real);
  ok(r.mc.join(",") === "recib", "camposMarcados() devuelve solo lo realmente marcado: " + r.mc.join(","));
  ok(r.m.indexOf("recib") >= 0, "el mapa `_m` conserva la marca por `pid`: " + r.m);
});

/* ===== El folio abierto se elimina desde OTRO dispositivo =====
   Escenario: Ana tiene el folio abierto (con captura en curso) y Beto lo BORRA
   desde su dispositivo. ¿Qué pasa aquí?

   Comportamiento REAL (comprobado abajo):
     · La escucha en vivo recibe el borrado y lo IGNORA (`if(!snap.exists()) return;`):
       la pantalla NO avisa de que el folio se eliminó. Eso es un hueco conocido.
     · El autoguardado NO lo recrea mientras la captura local no cumpla el esquema…
       pero SÍ lo REESCRIBE en cuanto lo cumple: la transacción ve el documento como
       inexistente (snap.exists() === false) y hace tx.set(), que vuelve a CREAR el
       folio. El trabajo del usuario no se pierde (ni se pisa: no hay nada que pisar),
       pero la "eliminación" no es definitiva frente a una pestaña abierta.
     · En cambio, tras el borrado, ELIMINAR ESTE MISMO folio (o intentar abrirlo otra
       vez) SÍ avisa con claridad: el guardado local filtra por id solo cuando el
       folio ya está en la lista, y el registro abierto no está: no se recrea desde
       el historial. El aviso llega al intentar REABRIRLO con el ID capturado. */
test("el folio eliminado desde otro dispositivo: no se avisa del borrado y el autoguardado lo recrea", async () => {
  const r = JSON.parse(await vm.runInContext(
    "(async function(){" +
    "  const out = {};" +
    "  usuario = { uid:'u-ana', email:'ana@ejemplo.mx', emailVerified:true };" +
    /* Ana tiene el folio abierto, sin cambios pendientes (ya está a salvo). */
    "  A = normalizar({ id:'A-DEL', uid:'u-ana', fecha:'2026-06-10', proveedor:'ACME'," +
    "    folio:'A-DEL', email:'ana@ejemplo.mx', verificador:'Ana', paso:4, creado:1," +
    "    partidas:[ { pid:'p1', codigo:'A1', desc:'Uno', fact:'10', recib:'9', realPV:'5', realBR:'4', real:'9' } ] });" +
    "  vista = 'nueva'; msg = ''; A.hist = huella(A);" +
    "  suscribirFolio('A-DEL');" +
    "  const cb = globalThis.__snapCb;" +
    /* 1) Beto BORRA el documento: onSnapshot entrega un snapshot que NO existe. */
    "  cb({ exists:()=>false });" +
    "  out.folioSigueAbierto = A.folio;" +
    "  out.vistaTrasBorrado = vista;" +
    "  out.avisoBorradoEnPantalla = (nodo('app').innerHTML.match(/elimin|borr|ya no existe/i) || [''])[0];" +
    "  out.msgTrasBorrado = msg;" +
    "  out.editadoPor = editadoPor;" +
    /* 2) El usuario sigue capturando: ¿el autoguardado recrea el folio borrado? */
    "  globalThis.__capturado = null;" +
    "  A.partidas[0].recib = '7'; A.partidas[0].real = '9';" +
    "  const guardado = await autoguardar();" +
    "  const env = (globalThis.__capturado || {});" +
    "  out.autoguardado = guardado;" +
    "  out.seReescribio = !!env.datos;" +
    "  out.recibRecreado = ((env.datos && env.datos.partidas || [])[0] || {}).recib;" +
    "  out.folioRecreado = env.datos && env.datos.folio;" +
    "  globalThis.__capturado = null;" +
    /* 3) Eliminarlo aquí: en modo local se filtra por id (sin error si no está). */
    "  vista = 'hist'; globalThis.__lsSet('auditorias', JSON.stringify([]));" +
    "  await store.remove('A-DEL');" +
    "  out.filasTrasEliminar = (JSON.parse(globalThis.__lsGet('auditorias') || '[]')).length;" +
    "  globalThis.__lsSet('auditorias', JSON.stringify([]));" +
    /* 4) Reabrirlo con el id capturado: nadie lo encuentra → aviso honesto. */
    "  elegirAbierto((window._list||[]).find(x=>x.id==='A-DEL') || null);" +
    "  out.avisoAlReabrir = msg;" +
    "  out.vistaTrasReabrir = vista;" +
    "  globalThis.__lsSet('auditorias', JSON.stringify([]));" +
    "  return JSON.stringify(out);" +
    "})()", sandbox));
  /* 1) El borrado ajeno se ignora por completo en pantalla (hueco conocido). */
  ok(r.folioSigueAbierto === "A-DEL", "el folio sigue abierto como si nada: " + r.folioSigueAbierto);
  ok(r.vistaTrasBorrado === "nueva", "la vista no cambia al detectar el borrado ajeno");
  ok(r.msgTrasBorrado === "", "no se marca ningún aviso al ignorar el snapshot inexistente");
  ok(r.editadoPor === "", "tampoco se registra como edición ajena");
  /* 2) Al guardar, el folio se VUELVE A CREAR (no se pierde el trabajo). */
  ok(r.autoguardado === true, "el autoguardado informa que sí quedó a salvo tras el borrado");
  ok(r.seReescribio === true, "el autoguardado REESCRIBE el documento que el otro había eliminado");
  ok(r.recibRecreado === "7", "el folio recreado conserva el trabajo en curso: recib → " + r.recibRecreado);
  ok(r.folioRecreado === "A-DEL", "el folio recreado mantiene su identidad (id y folio iguales)");
  /* 4) Reabrir un folio eliminado sí avisa (no lo resucita con datos viejos). */
  ok(/ya no existe/.test(r.avisoAlReabrir), "al reabrir un folio eliminado se avisa con claridad: " + r.avisoAlReabrir);
  ok(r.vistaTrasReabrir === "hist", "y se vuelve al historial en lugar de abrir un fantasma: " + r.vistaTrasReabrir);
});
/* ============ PURGA de folios vencidos (> 7 días tras finalizar) ============
   Reporte real: seguían viéndose folios de más de 7 días. La causa tenía dos
   frentes: (1) `purgarFoliosVencidos()` guardaba localStorage.purga_vista aunque
   algún store.remove() hubiera fallado, así que un permission-denied (reglas sin
   desplegar) bloqueaba los reintentos 20 h; (2) el Historial pintaba la lista ya
   leída SIN comprobar vencimientos, así que lo vencido seguía a la vista hasta el
   siguiente arranque. */
const DIA_MS = 24 * 60 * 60 * 1000;

/* Folio finalizado con `dias` de antigüedad desde su finalización. */
function folioVencido(id, dias, extra) {
  const ahora = Date.now();
  return Object.assign({
    id, folio: id, proveedor: "ACME", fecha: "2026-01-01", paso: 5,
    finalizadoEn: ahora - dias * DIA_MS,
    creado: ahora - (dias + 20) * DIA_MS,
    email: "prueba@ejemplo.mx", verificador: "prueba@ejemplo.mx",
    partidas: [{ pid: "p-" + id, codigo: "A1", desc: "Pieza", fact: "5", recib: "5",
                 realPV: "3", realBR: "2", real: "5" }]
  }, extra || {});
}

/* ============ USUARIO ÚNICO: bloqueo en la interfaz ============
   La seguridad real está en firestore.rules (`activo()` exige el correo), pero la
   app debe avisar ANTES de intentar operaciones que el servidor va a denegar. */
test("usuario único: el correo autorizado es exactamente refaccionariahepa@gmail.com", () => {
  ok(app.CORREO_AUTORIZADO === "refaccionariahepa@gmail.com",
    "CORREO_AUTORIZADO es el correo habilitado: " + app.CORREO_AUTORIZADO);
  ok(app.esCorreoAutorizado("refaccionariahepa@gmail.com") === true,
    "el correo autorizado pasa la comprobación");
  /* Normalización defensiva: un token manipulado con espacios o mayúsculas no
     debe colarse. */
  ok(app.esCorreoAutorizado("  RefaccionariaHepa@Gmail.com  ") === true,
    "la comparación ignora espacios y mayúsculas");
  ok(app.esCorreoAutorizado("c.moralesm1997@gmail.com") === false,
    "la cuenta antigua NO está autorizada");
  ok(app.esCorreoAutorizado("otro@ejemplo.com") === false,
    "cualquier otra cuenta NO está autorizada");
  ok(app.esCorreoAutorizado("") === false && app.esCorreoAutorizado(null) === false,
    "sin correo no hay autorización");
});

test("usuario único: una cuenta NO autorizada ve el aviso y puede cerrar sesión", async () => {
  const r = JSON.parse(await vm.runInContext(`(async function(){
    /* Se entra con una cuenta válida en Firebase Auth pero NO habilitada. */
    const u = { uid:'u-legacy', email:'c.moralesm1997@gmail.com', emailVerified:true };
    const out = {};
    /* Nada de lecturas ni escrituras mientras dura el bloqueo. */
    let lecturas = 0;
    const allReal = store.all;
    store.all = async () => { lecturas++; return []; };
    await mostrarApp(u);
    out.lecturas = lecturas;
    out.html = nodo('app').innerHTML;
    out.usuario = usuario === null ? 'null' : (usuario && usuario.email);
    out.badge = nodo('badge').textContent;
    store.all = allReal;
    return JSON.stringify(out);
  })()`, sandbox));
  ok(/Acceso restringido/.test(r.html), "se muestra la pantalla de acceso restringido");
  ok(/refaccionariahepa@gmail\.com/.test(r.html),
    "el aviso dice cuál es el único correo habilitado");
  ok(/c\.moralesm1997@gmail\.com/.test(r.html),
    "el aviso muestra con qué cuenta se entró");
  ok(/id="salirRestringido"/.test(r.html), "se ofrece el botón para cerrar sesión");
  ok(/role="alert"/.test(r.html), "el bloqueo se anuncia como alerta accesible");
  ok(r.lecturas === 0,
    "NO se intenta leer nada con una cuenta no autorizada (evita permission-denied en pantalla)");
  ok(r.usuario === "null", "el usuario queda sin sesión operativa en la app");
  ok(r.badge === "Acceso restringido", "el badge lo indica: " + r.badge);
});

test("usuario único: el correo autorizado entra normal y opera", async () => {
  const r = JSON.parse(await vm.runInContext(`(async function(){
    const u = { uid:'u-aut', email:'refaccionariahepa@gmail.com', emailVerified:true };
    const out = {};
    const allReal = store.all;
    store.all = async () => [];
    await mostrarApp(u);
    out.html = nodo('app').innerHTML;
    out.usuario = (usuario && usuario.email) || '';
    out.restringido = /Acceso restringido/.test(nodo('app').innerHTML);
    store.all = allReal;
    return JSON.stringify(out);
  })()`, sandbox));
  ok(r.restringido === false, "el correo autorizado NO ve el bloqueo");
  ok(r.usuario === "refaccionariahepa@gmail.com", "la sesión operativa es la del correo autorizado: " + r.usuario);
  ok(/Paso 1/.test(r.html), "la app se pinta con normalidad");
});

test("usuario único: el correo autorizado SIN verificar sigue viendo la verificación", async () => {
  const r = JSON.parse(await vm.runInContext(`(async function(){
    const u = { uid:'u-aut', email:'refaccionariahepa@gmail.com', emailVerified:false };
    const out = {};
    const allReal = store.all;
    store.all = async () => [];
    await mostrarApp(u);
    out.html = nodo('app').innerHTML;
    out.restringido = /Acceso restringido/.test(out.html);
    out.verificacion = /Verifica tu correo/.test(out.html);
    store.all = allReal;
    return JSON.stringify(out);
  })()`, sandbox));
  ok(r.restringido === false, "verificar el correo no es lo mismo que estar restringido");
  ok(r.verificacion === true, "se pide verificar el correo (las reglas lo exigen)");
});


test("purga: si store.remove() falla NO se bloquea el reintento posterior", async () => {
  /* Primer intento: el borrado falla (reglas sin desplegar → permission-denied). */
  const r = JSON.parse(await vm.runInContext(`(async function(){
    usuario = { uid:'u1', email:'prueba@ejemplo.mx', emailVerified:true };
    vista = 'nueva';
    globalThis.__lsDel('purga_vista');
    const removeReal = store.remove, allReal = store.all;
    /* store.remove() rechaza como lo haría un permission-denied real. */



    store.remove = async () => { const e = new Error('Missing or insufficient permissions.'); e.code = 'permission-denied'; throw e; };
    globalThis.__listaLectura = [ ${JSON.stringify(folioVencido("V-1", 9))}, ${JSON.stringify(folioVencido("V-2", 8))} ];
    store.all = async () => globalThis.__listaLectura;
    const primero = await purgarFoliosVencidos();
    const marcaTrasFallo = localStorage.getItem('purga_vista');
    /* Segundo intento: ahora las reglas SI dejan borrar. */
    const borrados = [];
    store.remove = async (id) => { borrados.push(id); };
    const segundo = await purgarFoliosVencidos();
    store.remove = removeReal; store.all = allReal;
    return JSON.stringify({ primero, marcaTrasFallo, segundo, borrados,
      marcaFinal: JSON.parse(localStorage.getItem('purga_vista') || '{}') });
  })()`, sandbox));
  ok(r.primero === 0, "el primer intento no borra nada (todos los borrados fallan): " + r.primero);
  const marca = JSON.parse(r.marcaTrasFallo || "{}");
  ok(typeof marca.en !== "number",
     "un fallo NO fija la marca en (no bloquea la purga durante 20 h): " + r.marcaTrasFallo);
  ok(marca.fallos === 2, "se deja constancia de los 2 fallos: " + marca.fallos);
  ok(r.segundo === 2, "el reintento SI purga los mismos folios: " + r.segundo);
  ok(r.borrados.join(",") === "V-1,V-2", "se reintentaron exactamente los vencidos: " + r.borrados.join(","));
  ok(typeof r.marcaFinal.en === "number" && r.marcaFinal.borrados === 2,
     "una purga completa SI fija la marca (con techo de 20 h)");
});







test("purga: al abrir el Historial se purgan los vencidos y dejan de mostrarse", async () => {
  /* La lista que trae store.all() ya incluye un folio de 9 días: la MISMA lectura
     del Historial debe purgarlo y desaparecer de la tabla y de window._list. */
  const r = JSON.parse(await vm.runInContext(`(async function(){
    usuario = { uid:'u1', email:'prueba@ejemplo.mx', emailVerified:true };
    A = normalizar(blank());                 /* el folio abierto no es el vencido */
    vista = 'hist';
    globalThis.__lsDel('purga_vista');
    globalThis.__listaLectura = [ ${JSON.stringify(folioVencido("VIEJO", 9))},
      ${JSON.stringify(folioVencido("RECIENTE", 2))} ];
    const allReal = store.all, removeReal = store.remove;
    store.all = async () => globalThis.__listaLectura;
    const borrados = [];
    store.remove = async (id) => { borrados.push(id); };
    await renderHist();
    const enLista = (window._list || []).map(x => x.id);
    /* El cuerpo de la tabla se pinta en #histCuerpo (renderHist -> pintarCuerpo);
       en el DOM mínimo del test es un nodo propio. */
    const cuerpo = nodo('histCuerpo').innerHTML || '';
    store.all = allReal; store.remove = removeReal;
    return JSON.stringify({ borrados, enLista, cuerpo });
  })()`, sandbox));
  ok(r.borrados.length === 1 && r.borrados[0] === "VIEJO",
     "se purga el folio de 9 dias (y solo ese): " + r.borrados.join(","));
  ok(!r.enLista.includes("VIEJO"),
     "window._list deja de contener el folio vencido: " + r.enLista.join(","));
  ok(r.enLista.includes("RECIENTE"),
     "el folio de 2 dias se conserva (no ha vencido): " + r.enLista.join(","));
  ok(!/VIEJO/.test(r.cuerpo),
     "el folio vencido ya NO aparece en la tabla del Historial");
  ok(/RECIENTE/.test(r.cuerpo), "el folio vigente si sigue en la tabla");
});

test("purga: un folio finalizado sin finalizadoEn se mide por creado", async () => {
  /* Folios ATRASADOS (cargas/migraciones previas): están en el Paso 5 pero no
     llevan la marca. Se deben purgar igual, tanto por esElegibleParaPurga como por
     la purga del Historial. */
  const r = JSON.parse(await vm.runInContext(`(async function(){
    usuario = { uid:'u1', email:'prueba@ejemplo.mx', emailVerified:true };
    vista = 'hist';
    globalThis.__lsDel('purga_vista');
    const ahora = Date.now();
    const atrasado = { id:'ATRASADO', folio:'ATRASADO', proveedor:'ACME', fecha:'2026-01-01',
      paso:5, creado: ahora - 40 * 24*60*60*1000, email:'prueba@ejemplo.mx',
      verificador:'prueba@ejemplo.mx',
      partidas:[{ pid:'p1', codigo:'A1', desc:'P', fact:'5', recib:'5', realPV:'3', realBR:'2', real:'5' }] };
    const elegible = esElegibleParaPurga(atrasado, ahora);
    globalThis.__listaLectura = [atrasado];
    const allReal = store.all, removeReal = store.remove;
    store.all = async () => globalThis.__listaLectura;
    const borrados = [];
    store.remove = async (id) => { borrados.push(id); };
    await renderHist();
    store.all = allReal; store.remove = removeReal;
    return JSON.stringify({ elegible, borrados });
  })()`, sandbox));
  ok(r.elegible === true, "un folio del Paso 5 sin finalizadoEn y con 40 dias se mide por creado");
  ok(r.borrados[0] === "ATRASADO", "y la purga del Historial lo elimina: " + r.borrados.join(","));
});

test("purga: el folio ABIERTO que venció también se purga y la pantalla lo suelta", async () => {
  /* Antes se excluía con `a.id !== A.id`: un folio del Paso 5 abierto en pantalla
     NUNCA se purgaba, y por eso seguía apareciendo más de una semana después. */
  const r = JSON.parse(await vm.runInContext(`(async function(){
    usuario = { uid:'u1', email:'prueba@ejemplo.mx', emailVerified:true };
    A = normalizar(${JSON.stringify(folioVencido("ABIERTO", 9))});
    vista = 'nueva'; msg = '';
    globalThis.__lsDel('purga_vista');
    globalThis.__listaLectura = [ ${JSON.stringify(folioVencido("ABIERTO", 9))} ];
    const allReal = store.all, removeReal = store.remove;
    store.all = async () => globalThis.__listaLectura;
    const borrados = [];
    store.remove = async (id) => { borrados.push(id); };
    const n = await purgarFoliosVencidos();
    store.all = allReal; store.remove = removeReal;
    return JSON.stringify({ n, borrados, idTrasPurga: A.id, aviso: msg });
  })()`, sandbox));
  ok(r.n === 1 && r.borrados[0] === "ABIERTO",
     "la purga de arranque elimina el folio abierto que venció: " + r.borrados.join(","));
  ok(r.idTrasPurga !== "ABIERTO",
     "tras la purga la pantalla suelta el folio borrado y abre uno nuevo: " + r.idTrasPurga);
  ok(/se eliminó automáticamente/.test(r.aviso),
     "y se avisa al usuario de que su folio cumplió la retención: " + r.aviso);
});





/* ============ Borrado libre de cualquier folio (sin autor ni gerencia) ============
   El mensaje «Esta auditoría la capturó otra cuenta… Solo su autor o gerencia pueden
   eliminarla» describía una restricción que ya no existe: el usuario autorizado puede
   borrar CUALQUIER folio y el rastro queda en el historial. */
test("borrado: ya NO existe el mensaje de autor/gerencia y el folio ajeno se borra", async () => {
  const src = fs.readFileSync("app.js", "utf8");
  ok(!/Solo su autor o gerencia pueden eliminarla/.test(src),
    "el mensaje de autor/gerencia ya no está en app.js");
  ok(!/Solo su autor puede modificarla/.test(src),
    "tampoco queda el mensaje de «solo su autor»");
  ok(!/esDeLaLista/.test(src), "app.js no menciona la lista de gerencia");

  /* store.remove() sobre un folio de OTRA cuenta debe intentarse (no se bloquea en
     el cliente): el servidor lo permite y el rastro queda en el historial. */
  const r = JSON.parse(await vm.runInContext(`(async function(){
    usuario = { uid:'u-aut', email:'refaccionariahepa@gmail.com', emailVerified:true };
    /* El documento del servidor lo creó otra cuenta (registro histórico). */
    globalThis.__remoto = { id:'AJENO-1', uid:'u-legacy', email:'c.moralesm1997@gmail.com',
      folio:'AJENO-1', proveedor:'ACME', paso:3, fecha:'2026-06-10', creado:1700000000000,
      verificador:'V', partidas:[{ pid:'p1', codigo:'A1', desc:'X', fact:'1', recib:'1',
        realPV:'1', realBR:'0', real:'1' }] };
    globalThis.__historial = null;
    globalThis.__borrado = null;
    const out = {};
    const txReal = globalThis.runTransaction;
    /* Transacción mínima: el folio existe y se captura la constancia y el delete. */
    globalThis.runTransaction = async (_db, fn) => await fn({
      get: () => Promise.resolve({ exists: () => true, data: () => globalThis.__remoto }),
      set: (ref, datos) => { globalThis.__historial = datos; },
      delete: () => { globalThis.__borrado = 'borrado'; }
    });
    try { await store.remove('AJENO-1'); out.error = ''; }
    catch (e) { out.error = String(e && e.message || e); }
    globalThis.runTransaction = txReal;
    out.borrado = globalThis.__borrado;
    out.constancia = globalThis.__historial ? String(globalThis.__historial.detalle || '') : '';
    return JSON.stringify(out);
  })()`, sandbox));
  ok(r.error === "", "borrar el folio de otra cuenta NO falla en el cliente: " + r.error);
  ok(r.borrado === "borrado", "el documento se elimina");
  ok(/Eliminado por refaccionariahepa@gmail\.com/.test(r.constancia),
    "queda constancia de quién lo eliminó en el historial: " + r.constancia);
});

/* ============ FASE 1 · Eco de onSnapshot, vista previa de XML y CAMPOS_CABECERA ============
   Tres fallos reales corregidos en la Fase 1:
     1) app.js no importaba CAMPOS_CABECERA → pintarCamposFusionados()/refrescarEnfocado()
        lanzaban ReferenceError (el lint lo marcaba como no-undef).
     2) El ECO del propio guardado en onSnapshot(): tras guardar(), A._base.actualizadoEn es el
        sentinela serverTimestamp() ([object Object]) y el snapshot trae el Timestamp real, así
        que los sellos nunca coincidían. Si además no había foco ni pendientes, aplicarRemoto()
        llamaba render() completo y BORRABA la vista previa del XML en #facturaMsg (el botón
        #aplicarFact desaparecía y facturaPendiente quedaba huérfana).
     3) El Historial en vivo no se actualizaba: pintarCuerpo capturaba por closure list,
        enCaptura y terminadas, así que un cambio de onSnapshot se pintaba con la lista vieja. */

test("FASE 1 · 1 XML: el eco de onSnapshot NO borra la vista previa de #facturaMsg", async () => {
  const r = JSON.parse(await vm.runInContext(`(async function(){
    usuario = { uid:'u-ana', email:'refaccionariahepa@gmail.com', emailVerified:true };
    vista = 'nueva'; msg = '';
    A = normalizar(blank());
    A.fecha = '2026-10-23'; A.proveedor = 'Refaccionaria del Norte'; A.folio = 'A-1001'; A.paso = 1;
    A = normalizar(A);
    const archivo = { name:'a.xml', size:10, text:() => Promise.resolve(globalThis.__xmlA) };
    await leerArchivoFactura(archivo);
    const previaAntes = (nodo('facturaMsg') && nodo('facturaMsg').innerHTML) || '';
    const pendienteAntes = !!facturaPendiente && facturaPendiente.partidas.length;
    /* Se guarda como lo haría el autoguardado: _base queda con el sentinela serverTimestamp()
       (se clona como {} -> marcaSello 0) y el documento REAL del servidor trae el Timestamp. */
    await guardar();
    /* En producción, store.save() devuelve el documento con actualizadoEn =
       serverTimestamp() (sentinela); al clonarlo queda {} → marcaSello() = 0. El stub
       de transacción cambia el sentinela por un número al guardar; se reproduce aquí el
       estado REAL de A._base tras guardar() para que la prueba sea fiel. */
    const sentinela = serverTimestamp();
    const baseComoEnProd = JSON.parse(JSON.stringify(A._base));
    baseComoEnProd.actualizadoEn = JSON.parse(JSON.stringify(sentinela));
    baseComoEnProd.actualizado = 0;
    A._base = baseComoEnProd;
    const selloBase = marcaSello(A._base);
    /* La escucha se abre para el folio en pantalla (render() la abre; se asegura aquí). */
    suscribirFolio(A.id);
    const cb = globalThis.__snapCb;
    /* El SERVIDOR devuelve el mismo contenido, con un sello REAL distinto del sentinela
       serverTimestamp() de la base (se usa un sello en texto porque sobrevive al
       JSON.parse(JSON.stringify(d)) de suscribirFolio(), igual que el Timestamp del SDK
       sobrevive a la serialización real: marcaSello(remoto) da un valor != 0). Es el eco
       del propio guardado, NO un cambio ajeno. */
    const docServidor = JSON.parse(JSON.stringify(A._base));
    docServidor.actualizadoEn = "srv-1700001234567"; docServidor.actualizado = 1700001234567;
    let errorEco = '';
    try { cb({ exists:()=>true, data:()=>(docServidor) }); }
    catch (e) { errorEco = String(e && (e.stack || e.message) || e); }
    const previaDespues = (nodo('facturaMsg') && nodo('facturaMsg').innerHTML) || '';
    /* ¿Sigue pendiente la extracción para el botón Cargar partidas? */
    const pendNow = typeof facturaPendiente !== 'undefined' && facturaPendiente;
    const siguePendiente = !!(pendNow && pendNow.partidas && pendNow.partidas.length);
    return JSON.stringify({
      previaAntes, previaDespues, imagenIgual: previaAntes === previaDespues,
      tieneBoton: /aplicarFact/.test(previaDespues),
      pendienteAntes, siguePendiente, errorEco,
      selloBase, selloBaseReal: typeof selloBase === 'number' && selloBase > 0,
      hayCallback: typeof cb === 'function'
    });
  })()`, Object.assign(sandbox, { __xmlA: leerXML("cfdi-valido-a.xml") })));
  ok(r.hayCallback === true, "la escucha del folio está abierta (suscribirFolio)");
  ok(r.pendienteAntes > 0, "tras leer el XML queda la vista previa pendiente en #facturaMsg");
  ok(/aplicarFact/.test(r.previaAntes), "la vista previa trae el botón Cargar partidas (#aplicarFact)");
  ok(r.imagenIgual === true, "el eco de onSnapshot NO toca #facturaMsg: la vista previa queda IGUAL");
  ok(r.tieneBoton === true, "el botón #aplicarFact sigue en pantalla tras el eco");
  ok(r.siguePendiente === true, "facturaPendiente sigue viva tras el eco (no se perdió la extracción)");
  ok(r.selloBaseReal === false, "la base confirmada tras guardar() lleva el sentinela serverTimestamp() (sin sello real)");
  ok(!/Actualizado desde otro dispositivo/.test(String(vm.runInContext("avisoRemoto()", sandbox))),
     "el eco propio no se anuncia como cambio de otro dispositivo");
  /* Y luego de aplicar, el folio queda con las partidas del XML. */
  const n = JSON.parse(await vm.runInContext(`(async function(){
    const n = aplicarExtraccion();
    return JSON.stringify({ n, ps: A.partidas.map(p => p.codigo) });
  })()`, sandbox));
  ok(n.n === 2 && n.ps.length === 2, "después del eco la vista previa se puede aplicar igual: " + JSON.stringify(n));
});

test("FASE 1 · LOTE de XML: los guardados del lote no borran el resumen de #facturaMsg", async () => {
  const r = JSON.parse(await vm.runInContext(`(async function(){
    usuario = { uid:'u-ana', email:'refaccionariahepa@gmail.com', emailVerified:true };
    vista = 'nueva'; msg = ''; A = normalizar(blank());
    /* Dos XML distintos (a y b) como lote. Se procesa con la función real del flujo. */
    const lote = [
      { name:'a.xml', size:10, text:() => Promise.resolve(globalThis.__xmlA) },
      { name:'b.xml', size:10, text:() => Promise.resolve(globalThis.__xmlB) }
    ];
    const res = await procesarLoteXML(lote);
    const resumenAntes = (nodo('facturaMsg') && nodo('facturaMsg').innerHTML) || '';
    const tieneResumenLote = /lista-lote/.test(resumenAntes);
    /* El lote guardó cada auditoría por transacción; se abre la escucha del ÚLTIMO folio
       guardado (como lo haría abrirla desde el Historial) y el servidor devuelve su eco. */
    const ultimo = JSON.parse(JSON.stringify(globalThis.__remoto));
    A = normalizar(JSON.parse(JSON.stringify(ultimo)));
    A._base = JSON.parse(JSON.stringify(ultimo)); A._remoto = JSON.parse(JSON.stringify(ultimo));
    A.hist = huella(A);
    suscribirFolio(A.id);
    const cb = globalThis.__snapCb;
    cb({ exists:()=>true, data:()=>(JSON.parse(JSON.stringify(ultimo))) });
    const resumenDespues = (nodo('facturaMsg') && nodo('facturaMsg').innerHTML) || '';
    return JSON.stringify({ guardados: res.guardados.length, resumenAntes,
      resumenDespues, igual: resumenAntes === resumenDespues, tieneResumenLote });
  })()`, Object.assign(sandbox, { __xmlA: leerXML("cfdi-valido-a.xml"), __xmlB: leerXML("cfdi-valido-b.xml") })));
  ok(r.guardados === 2, "el lote guarda las 2 auditorías: " + r.guardados);
  ok(r.tieneResumenLote === true, "el lote deja su resumen en #facturaMsg (lista-lote)");
  ok(r.igual === true, "el eco de onSnapshot tras el lote NO borra el resumen de #facturaMsg");
});

test("FASE 1 · CAMPOS_CABECERA está importado: pintarCamposFusionados() y refrescarEnfocado() funcionan", conA(async () => {
  const r = JSON.parse(await vm.runInContext(`(function(){
    usuario = { uid:'u-ana', email:'refaccionariahepa@gmail.com', emailVerified:true };
    vista = 'nueva'; msg = '';
    A = normalizar({ id:'A-CAB', uid:'u-ana', email:'refaccionariahepa@gmail.com', fecha:'2026-10-23',
      proveedor:'ACME', folio:'CAB-1', verificador:'Ana', paso:3, creado:1,
      partidas:[ { pid:'p1', codigo:'A1', desc:'Pieza', fact:'5', recib:'4', realPV:'2', realBR:'1', real:'3', motivo:'falta 1' } ] });
    /* Se cambian valores de cabecera en el modelo y se pintan los campos: antes este
       camino lanzaba ReferenceError: CAMPOS_CABECERA is not defined. */
    A.proveedor = 'PROVEEDOR NUEVO'; A.folio = 'CAB-2';
    const campos = CAMPOS_CABECERA.slice();
    let errorPintar = '', errorRefrescar = '';
    try { pintarCamposFusionados(); } catch (e) { errorPintar = String(e && e.message || e); }
    try { refrescarEnfocado(); } catch (e) { errorRefrescar = String(e && e.message || e); }
    /* El DOM del test no normaliza ese selector: cae a un nodo 'gen:' + selector. Se
       comprueba que el campo de proveedor recibió el valor del modelo. */
    const prov = document.querySelector('[data-i="c"][data-k="proveedor"]').value;
    return JSON.stringify({ campos, errorPintar, errorRefrescar, prov });
  })()`, sandbox));
  ok(Array.isArray(r.campos) && r.campos.includes("proveedor") && r.campos.includes("folio"),
     "CAMPOS_CABECERA trae la cabecera fusionable: " + JSON.stringify(r.campos));
  ok(r.errorPintar === "", "pintarCamposFusionados() no lanza ReferenceError: '" + r.errorPintar + "'");
  ok(r.errorRefrescar === "", "refrescarEnfocado() no lanza ReferenceError: '" + r.errorRefrescar + "'");
  ok(r.prov === "PROVEEDOR NUEVO", "el campo de proveedor recibió el valor del modelo: '" + r.prov + "'");
}));

test("FASE 1 · Historial en vivo: onSnapshot actualiza enCaptura/terminadas SIN perder el texto del buscador", async () => {
  const r = JSON.parse(await vm.runInContext(`(async function(){
    usuario = { uid:'u-ana', email:'refaccionariahepa@gmail.com', emailVerified:true };
    vista = 'hist'; msg = '';
    A = normalizar(blank());
    globalThis.__lsDel('purga_vista');
    const reciente = {
      id:'EN-CAPTA', uid:'u-ana', email:'refaccionariahepa@gmail.com', fecha:'2026-10-23',
      proveedor:'Proveedor UNO', folio:'CAP-1', paso:3, creado: Date.now() - 1000, verificador:'Ana',
      partidas:[{ pid:'p1', codigo:'A1', desc:'Pieza', fact:'5', recib:'3', realPV:'', realBR:'', real:'', motivo:'faltan 2' }]
    };
    const allReal = store.all, removeReal = store.remove;
    store.all = async () => [ JSON.parse(JSON.stringify(reciente)) ];
    store.remove = async () => {};
    await renderHist();
    const cuerpoAntes = (nodo('histCuerpo') && nodo('histCuerpo').innerHTML) || '';
    /* El usuario escribe en el buscador: el texto NO debe perderse con el cambio en vivo. */
    const inp = nodo('buscarHist'); inp.value = 'Pieza';
    /* Llega un cambio en vivo: la MISMA auditoría pasó a TERMINADA (Paso 5, con real y sin
       diferencia) y la lista que entrega onSnapshot ya la trae terminada. */
    const terminada = JSON.parse(JSON.stringify(reciente));
    terminada.paso = 5; terminada.partidas[0].recib = '5'; terminada.partidas[0].motivo = '';
    terminada.partidas[0].realPV = '3'; terminada.partidas[0].realBR = '2'; terminada.partidas[0].real = '5';
    const cb = globalThis.__snapCb;
    /* vigilarHistorial() usó onSnapshot(collection); el stub deja en __snapCb el callback
       de la última escucha abierta (la del Historial). */
    cb({ docs: [ { data: () => JSON.parse(JSON.stringify(terminada)) } ] });
    const cuerpoDespues = (nodo('histCuerpo') && nodo('histCuerpo').innerHTML) || '';
    const enLista = (window._list || []).map(x => x.id);
    const textoTrasSnapshot = inp.value;
    cortarHistorial();
    store.all = allReal; store.remove = removeReal;
    return JSON.stringify({ cuerpoAntes, cuerpoDespues, enLista, textoTrasSnapshot,
      hayCb: typeof cb === 'function' });
  })()`, sandbox));
  ok(r.hayCb === true, "el Historial abre su escucha en vivo (onSnapshot)");
  ok(/EN-CAPTA/.test(r.cuerpoAntes), "al abrir, el folio en captura se pinta en la tabla");
  ok(r.enLista.includes("EN-CAPTA"), "window._list recibe la lista del snapshot");
  ok(r.cuerpoDespues !== r.cuerpoAntes, "el cuerpo de la tabla se repinta con la lista nueva");
  ok(/EN-CAPTA/.test(r.cuerpoDespues), "el folio terminado sigue en la tabla (ya como terminado)");
  ok(r.enLista.length === 1, "la lista en vivo tiene el folio actualizado: " + r.enLista.join(","));
  ok(r.textoTrasSnapshot === "Pieza", "el texto del buscador se conserva tras el cambio en vivo: '" + r.textoTrasSnapshot + "'");
  ok(!/En captura/.test(r.cuerpoDespues), "el cuerpo repintado ya no lo muestra como En captura (enCaptura/terminadas recalculados con la lista nueva)");
});

/* ============ FASE 2 · Cronómetro de conteo (app.js + crono.js + reporte.js) ============
   Verifica, con la app REAL en el vm:
     · inicio automático al 1er dato del Paso 3 y fin al llegar al 100 % (Paso 5),
     · pausa/reanudación entre Paso 3 y Paso 4 (acumulados por paso y total = p3+p4),
     · el refresco visual NO dispara guardados ni entradas de auditoría,
     · persistencia tras recargar (crono guardado en Firestore y recuperado al abrir),
     · Paso 5 muestra los tres tiempos; un folio anterior muestra "Sin registro",
     · el PDF imprime el tiempo ARRIBA de la tabla de artículos. */

test("FASE 2 · cronómetro: inicia al 1er dato del Paso 3 y se detiene al llegar al 100 %", conA(async () => {
  const r = JSON.parse(await vm.runInContext(`(function(){
    usuario = { uid:'u-ana', email:'refaccionariahepa@gmail.com', emailVerified:true };
    vista = 'nueva'; msg = '';
    /* Folio en Paso 3 SIN dato todavía: el cronómetro no ha arrancado. */
    A = normalizar({ id:'A-CRO', uid:'u-ana', email:'refaccionariahepa@gmail.com', fecha:'2026-10-23',
      proveedor:'ACME', folio:'CRO-1', verificador:'Ana', paso:3, creado:1,
      partidas:[ { pid:'p1', codigo:'A1', desc:'Pieza', fact:'10', recib:'', realPV:'', realBR:'', real:'' } ] });
    const antes = actualizarCrono(5000);
    const sinInicio = JSON.parse(JSON.stringify(A.crono || null));
    /* Primer dato del Paso 3: recib -> inicia el cronómetro con ancla 5000. */
    A.partidas[0].recib = '8'; A.partidas[0].motivo = 'faltaron 2';
    const inicio = actualizarCrono(5000);
    const trasInicio = JSON.parse(JSON.stringify(A.crono));
    /* Pasa a Paso 4 a los 65 s: cierra el tramo de Paso 3 (60 s) y abre el de Paso 4. */
    A.paso = 4; A.partidas[0].realPV = '4'; A.partidas[0].realBR = '4'; A.partidas[0].real = '8';
    const aP4 = actualizarCrono(65000);
    const trasP4 = JSON.parse(JSON.stringify(A.crono));
    /* Llega al 100 % (terminado: Paso 5 + todo completo) a los 125 s: fin definitivo. */
    A.paso = 5;
    const fin = actualizarCrono(125000);
    const trasFin = JSON.parse(JSON.stringify(A.crono));
    /* Tras el fin, retroceder de paso NO reinicia el cronómetro. */
    A.paso = 4;
    const retro = actualizarCrono(300000);
    return JSON.stringify({ antes, sinInicio, inicio, trasInicio, aP4, trasP4, fin, trasFin, retro,
      trasRetro: JSON.parse(JSON.stringify(A.crono)), terminado: folioTerminado(A) });
  })()`, sandbox));
  const activos = (c) => Object.keys((c && c.activos) || {});
  const sesion = (c) => { const k = Object.keys((c && c.activos) || {})[0]; return k ? c.activos[k] : null; };
  ok(r.antes === false && r.sinInicio === null, "sin dato del Paso 3 el cronómetro NO arranca todavía");
  ok(r.inicio === true && r.trasInicio.iniciadoEn === 5000 && activos(r.trasInicio).length === 1 && sesion(r.trasInicio).paso === 3,
     "el 1er dato del Paso 3 inicia el cronómetro y abre la sesión de ESTE dispositivo en Paso 3: " + JSON.stringify(r.trasInicio));
  ok(r.aP4 === true && r.trasP4.p3Tramos.length === 1 && r.trasP4.p3Tramos[0][1] - r.trasP4.p3Tramos[0][0] === 60000 && sesion(r.trasP4).paso === 4,
     "al pasar a Paso 4 se acumulan 60 s en Paso 3 (intervalo cerrado) y corre la sesión de Paso 4: " + JSON.stringify(r.trasP4));
  ok(r.fin === true && r.trasFin.finEn === 125000 && activos(r.trasFin).length === 0,
     "al llegar al 100 % se fija el fin definitivo y se cierran las sesiones: " + JSON.stringify(r.trasFin));
  ok(r.trasFin.p4Ms === 60000, "el Paso 4 acumula 60 s (65 s → 125 s): " + r.trasFin.p4Ms);
  ok(r.retro === false && r.trasRetro.finEn === 125000 && activos(r.trasRetro).length === 0,
     "retroceder de paso tras terminar NO reabre el cronómetro (fin definitivo)");
}));

test("FASE 2 · el refresco visual del cronómetro NO guarda ni dispara autoguardado", conA(async () => {
  const r = JSON.parse(await vm.runInContext(`(async function(){
    usuario = { uid:'u-ana', email:'refaccionariahepa@gmail.com', emailVerified:true };
    vista = 'nueva'; msg = '';
    A = normalizar({ id:'A-CRO2', uid:'u-ana', email:'refaccionariahepa@gmail.com', fecha:'2026-10-23',
      proveedor:'ACME', folio:'CRO-2', verificador:'Ana', paso:3, creado:1,
      crono:{ iniciadoEn: 1000, finEn: null, baseP3Ms: 0, baseP4Ms: 0, p3Tramos: [], p4Tramos: [],
              activos:{ [idDispositivo()]: { ancla: 1000, paso: 3 } }, cierres: {} },
      partidas:[ { pid:'p1', codigo:'A1', desc:'Pieza', fact:'10', recib:'8', realPV:'', realBR:'', real:'' } ] });
    A.hist = huella(A);
    const autosAntes = globalThis.__autos || 0;
    const capturadoAntes = !!globalThis.__capturado;
    /* El refresco visual se simula: pintarCronoTiempo() con el reloj adelantado (no
       modifica A.crono ni la huella). Se restaura Date.now al terminar. */
    const realNow = Date.now;
    let t = 1000;
    Date.now = ()=> (t += 1000);
    try { for (let i = 0; i < 5; i++) pintarCronoTiempo(); } finally { Date.now = realNow; }
    const hayPend = huella(A) !== A.hist;
    /* La huella incluye el crono ALMACENADO: el paso del tiempo NO la cambia. */
    const propio = A.crono.activos[idDispositivo()];
    const tramoIgual = JSON.stringify(propio) === JSON.stringify({ ancla: 1000, paso: 3 });
    /* Tampoco se programó un autoguardado (no hay timer pendiente por el refresco). */
    const timerPendiente = !!autoguardadoTimer;
    /* Y un guardado explícito tras el refresco no se dispara por huella. */
    const autosDespues = globalThis.__autos || 0;
    return JSON.stringify({ autosAntes, autosDespues, hayPend, tramoIgual, timerPendiente,
      capturadoAntes, capturadoDespues: !!globalThis.__capturado });
  })()`, sandbox));
  ok(r.tramoIgual === true, "el refresco visual no toca la sesión almacenada del cronómetro");
  ok(r.hayPend === false, "el paso del tiempo NO cambia la huella (no hay cambios que guardar)");
  ok(r.timerPendiente === false, "el refresco no programa autoguardado");
  ok(r.autosAntes === r.autosDespues, "el refresco no dispara escrituras");
  ok(r.capturadoAntes === r.capturadoDespues, "no se escribió nada en Firestore por el refresco");
}));

test("FASE 2 · persistencia tras recargar: el cronómetro guardado se retoma al reabrir el folio", conA(async () => {
  const r = JSON.parse(await vm.runInContext(`(async function(){
    usuario = { uid:'u-ana', email:'refaccionariahepa@gmail.com', emailVerified:true };
    vista = 'nueva'; msg = '';
    /* Es lo que habría quedado en Firestore: crono con p3Tramos (60 s cerrados) y
       la sesión del Paso 4 abierta en 65000 (del propio dispositivo o de otro). */
    const disp = idDispositivo();
    const crono = { iniciadoEn: 1000, finEn: null, baseP3Ms: 0, baseP4Ms: 0,
      p3Tramos: [[5000, 65000]], p4Tramos: [], activos: {}, cierres: {} };
    crono.activos[disp] = { ancla: 65000, paso: 4 };
    const guardado = { id:'A-CRO3', uid:'u-ana', email:'refaccionariahepa@gmail.com', fecha:'2026-10-23',
      proveedor:'ACME', folio:'CRO-3', verificador:'Ana', paso:4, creado:1,
      crono,
      partidas:[ { pid:'p1', codigo:'A1', desc:'Pieza', fact:'10', recib:'8', motivo:'faltan 2', realPV:'4', realBR:'', real:'4' } ] };
    /* Se "recarga": se abre el folio desde el documento del servidor (elegirAbierto). */
    elegirAbierto(guardado);
    const trasReabrir = JSON.parse(JSON.stringify(A.crono));
    /* El tiempo no se reinicia: la sesión sigue con su ancla y el Paso 3 conserva sus 60 s. */
    const p3 = msPaso(A, 3, 65000 + 5000);
    const p4 = msTotal(A, 65000 + 5000) - p3;
    const total = msTotal(A, 65000 + 5000);
    /* El texto de pantalla usa el reloj real: se comprueba el FORMATO (m:ss) y que
       un folio anterior sin crono muestre "Sin registro". */
    const texto = tiempoTotal(A);
    const viejo = JSON.parse(JSON.stringify(guardado)); delete viejo.crono;
    const textoViejo = tiempoTotal(viejo);
    return JSON.stringify({ trasReabrir, p3, p4, total, texto, textoViejo,
      iniciadoEn: A.crono && A.crono.iniciadoEn,
      ancla: A.crono && A.crono.activos && A.crono.activos[disp] && A.crono.activos[disp].ancla,
      anclaDeOtro: A.crono && A.crono.activos && A.crono.activos['otro-disp'] });
  })()`, sandbox));
  ok(r.iniciadoEn === 1000, "el inicio se conserva tras recargar: " + r.iniciadoEn);
  ok(r.ancla === 65000, "la sesión activa se retoma con su ancla (no se reinicia): " + r.ancla);
  ok(r.anclaDeOtro === undefined, "no aparece una sesión de otro dispositivo que no existía");
  ok(r.p3 === 60000, "Paso 3 conserva sus 60 s acumulados: " + r.p3);
  ok(r.p4 === 5000, "Paso 4 sigue corriendo desde el ancla: " + r.p4);
  ok(r.total === 65000, "total = p3 + p4 = 65 s: " + r.total);
  ok(/^\d+:\d{2}$|^\d+:\d{2}:\d{2}$/.test(r.texto), "el texto formateado del total es legible: " + r.texto);
  ok(r.textoViejo === "Sin registro", "un folio anterior SIN crono muestra 'Sin registro': " + r.textoViejo);
}));

test("FASE 2 · Paso 5 muestra Paso 3, Paso 4 y total; un folio viejo muestra 'Sin registro'", conA(async () => {
  const r = JSON.parse(await vm.runInContext(`(function(){
    usuario = { uid:'u-ana', email:'refaccionariahepa@gmail.com', emailVerified:true };
    vista = 'nueva'; msg = '';
    /* Folio terminado (Paso 5) CON cronómetro: p3 = 60 s, p4 = 60 s, total 2:00. */
    A = normalizar({ id:'A-CRO5', uid:'u-ana', email:'refaccionariahepa@gmail.com', fecha:'2026-10-23',
      proveedor:'ACME', folio:'CRO-5', verificador:'Ana', paso:5, creado:1,
      crono:{ iniciadoEn: 1000, finEn: 125000, p3Ms: 60000, p4Ms: 60000, tramo: null },
      partidas:[ { pid:'p1', codigo:'A1', desc:'Pieza', fact:'10', recib:'8', motivo:'faltan 2', realPV:'4', realBR:'4', real:'8' } ] });
    const htmlCon = paso(5);
    /* Folio viejo (sin crono): los tres KPIs muestran "Sin registro". */
    A = normalizar({ id:'A-CRO6', uid:'u-ana', email:'refaccionariahepa@gmail.com', fecha:'2026-10-23',
      proveedor:'ACME', folio:'CRO-6', verificador:'Ana', paso:5, creado:1,
      partidas:[ { pid:'p1', codigo:'A1', desc:'Pieza', fact:'10', recib:'10', realPV:'5', realBR:'5', real:'10' } ] });
    const htmlViejo = paso(5);
    return JSON.stringify({ htmlCon, htmlViejo });
  })()`, sandbox));
  ok(/Tiempo en Paso 3/.test(r.htmlCon) && /Tiempo en Paso 4/.test(r.htmlCon) && /Tiempo total del folio/.test(r.htmlCon),
     "el Paso 5 pinta los tres tiempos del cronómetro (Paso 3, Paso 4, total)");
  ok(/id="cronoP3"[^>]*>1:00</.test(r.htmlCon) && /id="cronoP4"[^>]*>1:00</.test(r.htmlCon) && /id="cronoTotal"[^>]*>2:00</.test(r.htmlCon),
     "los valores del cronómetro en el Paso 5 son 1:00 / 1:00 / 2:00 (total = p3 + p4)");
  ok((r.htmlViejo.match(/Sin registro/g) || []).length === 3,
     "un folio anterior sin cronómetro muestra 'Sin registro' en los tres tiempos");
}));

test("FASE 2 · el PDF imprime el tiempo ARRIBA de la tabla de artículos (y 'Sin registro' en folios viejos)", () => {
  const conCrono = { id:'P-C1', folio:'P-C1', proveedor:'ACME', fecha:'2026-10-23', email:'a@b.c', verificador:'Ana',
    paso:5, creado:1, crono:{ iniciadoEn: 1000, finEn: 125000, p3Ms: 60000, p4Ms: 60000, tramo: null },
    partidas:[{ pid:'p1', codigo:'A1', desc:'Pieza', fact:'10', recib:'8', motivo:'x', realPV:'4', realBR:'4', real:'8' }] };
  const viejo = { id:'P-C2', folio:'P-C2', proveedor:'ACME', fecha:'2026-10-23', email:'a@b.c', verificador:'Ana',
    paso:5, creado:1,
    partidas:[{ pid:'p1', codigo:'A1', desc:'Pieza', fact:'10', recib:'10', realPV:'5', realBR:'5', real:'10' }] };
  const pdfCon = correrPDF([Object.assign({}, conCrono)], "Prueba");
  const pdfViejo = correrPDF([Object.assign({}, viejo)], "Prueba viejo");
  /* Los textos del spy son secuenciales: el de tiempo debe salir ANTES del primer
     encabezado de la tabla ("Código") para estar ARRIBA de la tabla de artículos. */
  const orden = pdfCon.orden || [];
  const idxTiempo = orden.findIndex(o => o.tipo === "texto" && /Tiempo: Paso 3 1:00 · Paso 4 1:00 · Total 2:00/.test(o.valor));
  const idxTabla = orden.findIndex(o => o.tipo === "tabla");
  ok(idxTiempo >= 0, "el PDF incluye la línea de tiempo del folio: " + JSON.stringify(pdfCon.textos.filter(t=>/Tiempo/.test(t))));
  ok(idxTabla > idxTiempo, "la línea de tiempo va ARRIBA de la tabla de artículos (tiempo en " + idxTiempo + ", tabla en " + idxTabla + ")");
  ok(pdfViejo.textos.some(t => /Tiempo: Sin registro/.test(t)), "un folio anterior sin crono imprime 'Tiempo: Sin registro'");
});

/* ============ FASE 2 (correcciones): cronómetro antes de guardar y al salir del folio ============ */

test("FASE 2 · pulsar `sig` de Paso 4→5: guardar() recibe crono.finEn sellado y tramo: null", async () => {
  /* No se usa conA(): la IIFE async se suspende en el clic y conA restauraría `A`
     a mitad de la prueba. La IIFE guarda/restaura el estado al terminar. */
  const r = JSON.parse(await vm.runInContext(`(async function(){
    const previo = JSON.stringify({ A: A, vista: vista });
    try {
      usuario = { uid:'u-ana', email:'refaccionariahepa@gmail.com', emailVerified:true };
      vista = 'nueva'; msg = '';
      const ahora = Date.now();
      /* Folio en Paso 4 con todo capturado (listo para avanzar) y cronómetro corriendo en
         el Paso 4 (sesión de ESTE dispositivo abierta con ancla en el pasado). */
      const cronoSig = { iniciadoEn: ahora - 120000, finEn: null, baseP3Ms: 0, baseP4Ms: 0,
        p3Tramos: [[ahora - 120000, ahora - 60000]], p4Tramos: [], activos: {}, cierres: {} };
      cronoSig.activos[idDispositivo()] = { ancla: ahora - 60000, paso: 4 };
      A = normalizar({ id:'A-SIG5', uid:'u-ana', email:'refaccionariahepa@gmail.com', fecha:'2026-10-23',
        proveedor:'ACME', folio:'SIG-5', verificador:'Ana', paso:4, creado:1,
        crono: cronoSig,
        partidas:[ { pid:'p1', codigo:'A1', desc:'Pieza', fact:'10', recib:'10', realPV:'5', realBR:'5', real:'10' } ] });
      A.hist = huella(A);
      /* Se pulsa Guardar y continuar (sig) → Paso 5 = 100 %. */
      await globalThis.__clic('sig');
      const escrito = (globalThis.__capturado && globalThis.__capturado.datos) || null;
      return JSON.stringify({ paso: A.paso, terminado: folioTerminado(A),
        cronoMemoria: A.crono === undefined ? 'UNDEF' : JSON.stringify(A.crono),
        cronoEscrito: escrito && escrito.crono ? escrito.crono : null });
    } finally {
      const o = JSON.parse(previo);
      A = normalizar(o.A); vista = o.vista; msg = '';
    }
  })()`, sandbox));
  ok(r.paso === 5 && r.terminado === true, "el clic en sig lleva el folio al Paso 5 terminado: paso " + r.paso);
  ok(r.cronoEscrito && typeof r.cronoEscrito.finEn === "number" && r.cronoEscrito.finEn > 0,
     "el guardado de sig YA incluye crono.finEn sellado: " + JSON.stringify(r.cronoEscrito));
  ok(r.cronoEscrito && Object.keys(r.cronoEscrito.activos || {}).length === 0,
     "y las sesiones activas quedan cerradas en el mismo guardado: " + JSON.stringify(r.cronoEscrito && r.cronoEscrito.activos));
  ok(r.cronoEscrito && r.cronoEscrito.p4Ms >= 60000, "el paso 4 acumula su delta antes de guardar: " + (r.cronoEscrito && r.cronoEscrito.p4Ms));
});

test("FASE 2 · salir del folio hacia el Historial (nHist) cierra el tramo y guarda el acumulado", async () => {
  const r = JSON.parse(await vm.runInContext(`(async function(){
    const previo = JSON.stringify({ A: A, vista: vista });
    const allReal = store.all, removeReal = store.remove;
    try {
      usuario = { uid:'u-ana', email:'refaccionariahepa@gmail.com', emailVerified:true };
      vista = 'nueva'; msg = '';
      const ahora = Date.now();
      const cronoHist = { iniciadoEn: ahora - 90000, finEn: null, baseP3Ms: 0, baseP4Ms: 0,
        p3Tramos: [], p4Tramos: [], activos: {}, cierres: {} };
      cronoHist.activos[idDispositivo()] = { ancla: ahora - 30000, paso: 3 };
      A = normalizar({ id:'A-HIST', uid:'u-ana', email:'refaccionariahepa@gmail.com', fecha:'2026-10-23',
        proveedor:'ACME', folio:'HIST-1', verificador:'Ana', paso:3, creado:1,
        crono: cronoHist,
        partidas:[ { pid:'p1', codigo:'A1', desc:'Pieza', fact:'10', recib:'8', motivo:'faltan 2', realPV:'', realBR:'', real:'' } ] });
      A.hist = huella(A);
      store.all = async () => [];
      store.remove = async () => {};
      /* El usuario pulsa la pestaña Historial (nHist): sale del folio. */
      await globalThis.__clic('nHist');
      /* guardar() se dispara sin await desde nHist; se le da un turno para completar. */
      await new Promise(r => setTimeout(r, 30));
      const escrito = (globalThis.__capturado && globalThis.__capturado.datos) || null;
      return JSON.stringify({ vista, escrito: escrito ? escrito.crono : null,
        finEn: escrito && escrito.crono ? escrito.crono.finEn : 'x' });
    } finally {
      store.all = allReal; store.remove = removeReal;
      const o = JSON.parse(previo);
      A = normalizar(o.A); vista = o.vista; msg = '';
    }
  })()`, sandbox));
  ok(r.vista === "hist", "el clic en nHist lleva al Historial: " + r.vista);
  ok(r.escrito && Object.keys(r.escrito.activos || {}).length === 0, "la sesión activa quedó cerrada al salir del folio: " + JSON.stringify(r.escrito));
  ok(r.escrito && r.escrito.p3Ms >= 30000, "el Paso 3 acumuló el tiempo corrido antes de salir: " + (r.escrito && r.escrito.p3Ms));
  ok(r.finEn === null, "salir del folio NO sella finEn (solo lo hace llegar al 100 %): " + r.finEn);
});

test("FASE 2 · apagar la pantalla (visibilitychange) NO pausa; cerrar la pestaña (pagehide) SÍ pausa", conA(async () => {
  const r = JSON.parse(await vm.runInContext(`(async function(){
    usuario = { uid:'u-ana', email:'refaccionariahepa@gmail.com', emailVerified:true };
    vista = 'nueva'; msg = '';
    const ahora = Date.now();
    const dispPant = idDispositivo();
    const cronoPant = { iniciadoEn: ahora - 90000, finEn: null, baseP3Ms: 0, baseP4Ms: 0,
      p3Tramos: [], p4Tramos: [], activos: {}, cierres: {} };
    cronoPant.activos[dispPant] = { ancla: ahora - 30000, paso: 3 };
    A = normalizar({ id:'A-PANT', uid:'u-ana', email:'refaccionariahepa@gmail.com', fecha:'2026-10-23',
      proveedor:'ACME', folio:'PANT-1', verificador:'Ana', paso:3, creado:1,
      crono: cronoPant,
      partidas:[ { pid:'p1', codigo:'A1', desc:'Pieza', fact:'10', recib:'8', motivo:'faltan 2', realPV:'', realBR:'', real:'' } ] });
    A.hist = huella(A);
    /* 1) Se apaga la pantalla (visibilityState = "hidden"): la sesión debe SEGUIR activa.
       visibilitychange NO pausa el cronómetro. */
    document.visibilityState = "hidden";
    globalThis.__handlers.visibilitychange({});
    const sesionTrasApagar = A.crono.activos[dispPant];
    document.visibilityState = "visible";
    /* 2) Se cierra la pestaña: pausarCronoAlSalir (lo que hace pagehide) SÍ cierra la sesión. */
    const cerro = globalThis.app.pausarCronoAlSalir({ guardar: false });
    return JSON.stringify({ sesionTrasApagar, cerro, tras: JSON.parse(JSON.stringify(A.crono)) });
  })()`, sandbox));
  ok(r.sesionTrasApagar && r.sesionTrasApagar.paso === 3, "apagar la pantalla NO detiene el cronómetro (la sesión sigue activa)");
  ok(r.cerro === true && Object.keys(r.tras.activos || {}).length === 0 && r.tras.p3Ms >= 30000,
     "salir del folio/pestaña SÍ cierra la sesión y acumula: " + JSON.stringify(r.tras));
}));

test("FASE 2 · `crono.js` está en SHELL de sw.js y en ARCHIVOS de actualizar-version-sw.mjs", () => {
  const sw = fs.readFileSync("sw.js", "utf8");
  const versionador = fs.readFileSync("scripts/actualizar-version-sw.mjs", "utf8");
  ok(/SHELL\s*=\s*\[[^\]]*"\.\/crono\.js"/.test(sw), "sw.js incluye ./crono.js en el arreglo SHELL");
  ok(/ARCHIVOS\s*=\s*\[[^\]]*"crono\.js"/.test(versionador), "actualizar-version-sw.mjs incluye crono.js en ARCHIVOS");
});

/* ============ FASE 2 (BUG del cronómetro inflado con DOS dispositivos) ============
   Escenario real reportado: D1 y D2 (misma cuenta) abren el mismo folio; D1 sale
   (pausarCronoAlSalir) mientras D2 sigue abierto, D1 vuelve a abrir y cerrar varias
   veces. El tiempo NUNCA debe inflarse: el total final debe ser el tiempo real.
   Se corre la app REAL para D1 (actualizarCrono, pausarCronoAlSalir, normalizar,
   fusionar/fusionarCrono) y el lado D2 con el mismo crono.js/fusion.js del sandbox,
   intercambiando los documentos por el "servidor" (globalThis.__remoto). */
test("FASE 2 · BUG cronómetro: D1 cierra y reabre mientras D2 sigue abierto → el total es el real (5:00)", async () => {
  const r = JSON.parse(await vm.runInContext(`(function(){
    usuario = { uid:'u-ana', email:'refaccionariahepa@gmail.com', emailVerified:true };
    vista = 'nueva'; msg = '';
    const T = (mm, ss) => 1700000000000 + ((mm*60) + (ss||0)) * 1000;  /* 10:MM:SS del día de prueba */
    const D1 = 'dsp_d1_cronometro', D2 = 'dsp_d2_cronometro';
    const base = { id:'A-BUGCRONO', uid:'u-ana', email:'refaccionariahepa@gmail.com', fecha:'2026-10-23',
      proveedor:'ACME', folio:'BUG-1', verificador:'Ana', paso:3, creado:1,
      partidas:[ { pid:'p1', codigo:'A1', desc:'Pieza', fact:'10', recib:'8', motivo:'faltan 2', realPV:'', realBR:'', real:'' } ] };
    /* --- "Servidor" simulado: lo que queda tras fusionar(remoto, local) --- */
    let server = null;
    const guardarDe = (disp, localDoc) => {
      server = fusionar(server, localDoc, { por: 'refaccionariahepa@gmail.com', en: T(0), dispositivo: disp, cronoAbierto: true });
      return server;
    };
    /* --- D1: la app real; se fija idDispositivo fijo --- */
    idDispositivo = () => D1;
    const abrirD1 = (ahora) => { A = normalizar(Object.assign({}, base, { crono: server ? JSON.parse(JSON.stringify(server.crono)) : undefined })); actualizarCrono(ahora); };
    const cerrarD1 = (ahora) => { const realNow = Date.now; Date.now = () => ahora; try { pausarCronoAlSalir({ guardar:false }); } finally { Date.now = realNow; } return JSON.parse(JSON.stringify(A.crono)); };
    /* --- D2: mismo crono.js, su sesión propia --- */
    let cD2 = null;
    const abrirD2 = (ahora) => { const doc = { paso:3, partidas: base.partidas, crono: server ? JSON.parse(JSON.stringify(server.crono)) : null };
      cD2 = aplicarReglasCrono(doc, ahora, false, D2).crono; guardarDe(D2, Object.assign({}, base, { dispositivoId: D2, crono: cD2 })); };
    const cerrarD2 = (ahora) => { cD2 = cerrarSesion(cD2, { dispositivo: D2, ahora }); guardarDe(D2, Object.assign({}, base, { dispositivoId: D2, crono: cD2 })); };

    /* 10:00 — D1 abre y guarda; D2 abre y guarda. */
    abrirD1(T(0)); guardarDe(D1, Object.assign({}, A, { dispositivoId: D1, crono: JSON.parse(JSON.stringify(A.crono)) }));
    abrirD2(T(0));
    const total_1001 = msTotal(server, T(1));            /* ambos abiertos: 1:00 */
    /* 10:01 — D1 sale (pausarCronoAlSalir cierra SOLO su sesión) y guarda. */
    const c1cerrado = cerrarD1(T(1));
    guardarDe(D1, Object.assign({}, A, { dispositivoId: D1, crono: c1cerrado }));
    const total_tras_cierre_D1 = msTotal(server, T(1));   /* D2 sigue: sigue 1:00 */
    /* 10:02 — D1 vuelve a abrir y 10:03 cierra. */
    abrirD1(T(2)); guardarDe(D1, Object.assign({}, A, { dispositivoId: D1, crono: JSON.parse(JSON.stringify(A.crono)) }));
    const c1cerrado2 = cerrarD1(T(3));
    guardarDe(D1, Object.assign({}, A, { dispositivoId: D1, crono: c1cerrado2 }));
    /* 10:05 — D2 cierra. */
    cerrarD2(T(5));
    const totalFinal = msTotal(server, T(5));
    return JSON.stringify({ total_1001, total_tras_cierre_D1, totalFinal,
      tramos: server.crono.p3Tramos });
  })()`, sandbox));
  ok(r.total_1001 === 60000, "10:00→10:01 con ambos abiertos = 1:00 (no 2:00): " + r.total_1001);
  ok(r.total_tras_cierre_D1 === 60000, "tras cerrar D1, D2 sigue en 1:00 (no 2:00): " + r.total_tras_cierre_D1);
  ok(r.totalFinal === 300000, "total final EXACTO = 10:00→10:05 = 5:00 (300 000 ms): " + r.totalFinal);
  ok(r.totalFinal !== 360000 && r.totalFinal !== 480000, "nunca inflado (6:00 u 8:00): " + r.totalFinal);
});

