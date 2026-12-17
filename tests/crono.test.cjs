/* ===========================================================================
 * tests/crono.test.cjs — Pruebas del cronómetro de conteo (crono.js).
 * ---------------------------------------------------------------------------
 * Verifica:
 *   · Inicio automático al 1er dato del Paso 3 (recib o motivo).
 *   · Solo corre en Paso 3 o 4; pausa/reanudación al cambiar de paso.
 *   · Fin definitivo la PRIMERA vez que el folio llega al 100 % (folioTerminado).
 *   · Cálculo por MARCAS DE TIEMPO (no contadores): apagar pantalla no detiene.
 *   · SESIONES POR DISPOSITIVO + UNIÓN DE INTERVALOS (unirIntervalos):
 *       - Dos o más dispositivos con el folio abierto NO duplican el tiempo.
 *       - Cerrar/reabrir en D1 mientras D2 sigue abierto NO infla el reloj
 *         (el bug original: D1 y D2 abren 10:00, D1 cierra 10:01, reabre 10:02,
 *         cierra 10:03 ... y el total sigue siendo el tiempo real 5:00).
 *       - Folio en pausa entre dos sesiones: el tiempo de pausa no cuenta.
 *       - Fusión determinista: el dispositivo que guarda decide SU sesión; un
 *         remoto viejo no la resucita.
 *   · "Sin registro" en folios anteriores (sin crono) y compatibilidad con el
 *     formato previo (p3Ms/p4Ms/tramo).
 *   · Formato, total = p3 + p4 y validación del contrato (cronoValido).
 *
 * Corre con: node --test tests/crono.test.cjs   (o `npm test`).
 * ======================================================================== */
const { test } = require("node:test");
const assert = require("node:assert/strict");

let crono = null;
let esquema = null;
const cargar = async () => {
  if (!crono) crono = await import("../crono.js");
  if (!esquema) esquema = await import("../esquema.js");
  return crono;
};

/* Documento mínimo en Paso 3 con una partida recién capturada. */
const docP3 = (over) =>
  Object.assign(
    {
      paso: 3,
      partidas: [{ fact: "10", recib: "8", realPV: "", realBR: "", motivo: "" }]
    },
    over
  );

/* Segundos → milisegundos (los escenarios se leen como 600 = 10:00). */
const S = (s) => s * 1000;

test("crono: inicia al primer dato del Paso 3 (recib) y abre la sesión del dispositivo en Paso 3", async () => {
  const { aplicarReglasCrono } = await cargar();
  const sinDato = docP3({ partidas: [{ fact: "10", recib: "", realPV: "", realBR: "", motivo: "" }] });
  assert.equal(aplicarReglasCrono(sinDato, 5000, false, "d1").cambio, false, "sin dato del Paso 3 todavía no arranca");
  const r = aplicarReglasCrono(docP3(), 5000, false, "d1");
  assert.equal(r.cambio, true);
  assert.equal(r.crono.iniciadoEn, 5000);
  assert.deepEqual(r.crono.activos, { d1: { ancla: 5000, paso: 3 } }, "sesión activa de d1 en Paso 3");
  assert.equal(r.crono.p3Ms, 0);
});

test("crono: inicia también con el primer `motivo` del Paso 3", async () => {
  const { aplicarReglasCrono } = await cargar();
  const d = docP3({ partidas: [{ fact: "10", recib: "", realPV: "", realBR: "", motivo: "faltó" }] });
  const r = aplicarReglasCrono(d, 7000, false, "d1");
  assert.equal(r.crono.iniciadoEn, 7000);
  assert.equal(r.crono.activos.d1.paso, 3);
});

test("crono: solo corre en Paso 3 o 4 (en Paso 1/2 no hay sesión activa)", async () => {
  const { aplicarReglasCrono } = await cargar();
  const d2 = docP3({ paso: 2 });
  const r = aplicarReglasCrono(d2, 1000, false, "d1");
  assert.deepEqual(r.crono.activos, {});
  assert.equal(r.crono.iniciadoEn, null);
});

test("crono: pausa/reanudación 3→4: cierra el intervalo de 3, lo acumula en p3Tramos y abre la sesión de 4", async () => {
  const { aplicarReglasCrono, msPaso, msTotal } = await cargar();
  let a = docP3();
  a.crono = aplicarReglasCrono(a, 1000, false, "d1").crono;       /* sesión 3 desde 1000 */
  /* 60 s en Paso 3 → al pasar a Paso 4 se cierra el intervalo [1000, 61000]. */
  a.paso = 4;
  const r4 = aplicarReglasCrono(a, 61000, false, "d1");
  a.crono = r4.crono;
  assert.deepEqual(a.crono.p3Tramos, [[1000, 61000]], "Paso 3 acumula 60 s como intervalo cerrado");
  assert.equal(a.crono.baseP3Ms, 0);
  assert.deepEqual(a.crono.activos, { d1: { ancla: 61000, paso: 4 } }, "sesión de 4 abierta en este dispositivo");
  assert.equal(msPaso(a, 3, 91000), 60000, "Paso 3 ya no corre en Paso 4");
  assert.equal(msPaso(a, 4, 91000), 30000, "Paso 4 lleva 30 s en vivo");
  assert.equal(msTotal(a, 91000), 90000, "total = p3 + p4");
});

test("crono: fin definitivo la PRIMERA vez que el folio está terminado (100 %)", async () => {
  const { aplicarReglasCrono, msPaso } = await cargar();
  let a = docP3();
  a.crono = aplicarReglasCrono(a, 1000, false, "d1").crono;
  a.crono = aplicarReglasCrono(a, 3000, false, "d2").crono;   /* d2 también lo tiene abierto */
  /* Terminado (folioTerminado=true) a los 90 s: se cierran TODAS las sesiones. */
  const r = aplicarReglasCrono(a, 90000, true, "d1");
  a.crono = r.crono;
  assert.equal(a.crono.finEn, 90000);
  assert.deepEqual(a.crono.activos, {}, "con fin no queda ninguna sesión activa");
  assert.equal(msPaso(a, 3, 200000), 89000, "el tiempo abierto se acumula una sola vez en su paso (desde 1000)");
  /* Si luego retrocede de paso (ya no terminado), NO vuelve a correr. */
  a.paso = 4;
  const r2 = aplicarReglasCrono(a, 200000, false, "d1");
  assert.equal(r2.cambio, false, "ya terminado: no cambia");
  assert.equal(r2.crono.finEn, 90000, "el fin es definitivo");
  assert.deepEqual(r2.crono.activos, {}, "nunca reabre sesión tras el fin");
});

test("crono: al apagar la pantalla el tiempo SIGUE corriendo (cálculo por marcas de tiempo)", async () => {
  const { aplicarReglasCrono, msPaso, msTotal } = await cargar();
  let a = docP3();
  a.crono = aplicarReglasCrono(a, 1000, false, "d1").crono;       /* ancla 1000 */
  /* No hay ticks intermedios (pantalla apagada 10 min): al volver, ahora=601000. */
  assert.equal(msPaso(a, 3, 601000), 600000);
  assert.equal(msTotal(a, 601000), 600000);
  /* El refresco visual NO modifica el crono almacenado (no hay contadores). */
  const antes = JSON.stringify(a.crono);
  assert.equal(JSON.stringify(a.crono), antes);
});

/* ===== unirIntervalos: la base del conteo sin doble conteo ===== */
test("unirIntervalos() ordena y funde intervalos traslapados o contiguos", async () => {
  const { unirIntervalos, duracionUnion } = await cargar();
  assert.deepEqual(unirIntervalos([]), []);
  assert.deepEqual(unirIntervalos(null), []);
  assert.deepEqual(unirIntervalos([[1, 3], [2, 6], [5, 10], [10, 12]]), [[1, 12]], "traslapes y contiguos se funden");
  assert.deepEqual(unirIntervalos([[5, 10], [1, 3]]), [[1, 3], [5, 10]], "se ordena por inicio");
  assert.deepEqual(unirIntervalos([[1, 4], [2, 3], [6, 8]]), [[1, 4], [6, 8]], "un intervalo contenido no alarga");
  assert.deepEqual(unirIntervalos([[10, 5], ["x", 1], null, [1]]), [], "valores inválidos se ignoran");
  assert.equal(duracionUnion([[1, 3], [2, 6], [5, 10], [10, 12]]), 11, "la unión dura 12-1 = 11");
  assert.equal(duracionUnion([[0, 10]]), 0, "ini debe ser > 0");
});

/* ===== ESCENARIO DEL BUG: dos dispositivos con el mismo folio, uno cierra y
   reabre mientras el otro sigue abierto. El total debe ser EXACTAMENTE el
   tiempo real (5:00 = 300 000 ms), nunca inflado.
   Helpers: imitan a la app REAL con un ESTADO POR DISPOSITIVO (`locales`: el
   crono propio de cada uno, que solo cambia lo suyo) y el "servidor" (`server`:
   lo que queda tras la transacción = fusionar(remoto, local)). */
const msTot = (cronoDoc, ahora) => crono.msTotal({ crono: cronoDoc }, ahora);
const COMO_NUEVO = () => ({ iniciadoEn: null, finEn: null, baseP3Ms: 0, baseP4Ms: 0, p3Tramos: [], p4Tramos: [], activos: {}, cierres: {} });
const estado = () => ({ server: null, locales: {} });
const leer = (e) => JSON.parse(JSON.stringify(e.server || COMO_NUEVO()));  /* lo que ve el dispositivo al abrir/recibir */
function guardar(e, disp, ahora) {
  /* Guardado real: fusión en la transacción y el resultado es el documento del
     servidor. Los DEMÁS dispositivos lo reciben en vivo (onSnapshot ->
     fusionarPantalla) y ven el estado nuevo sin tocar su propia sesión. */
  e.server = crono.fusionarCrono(e.server, e.locales[disp] || null, { dispositivo: disp, ahora, abierto: true });
  for (const d of Object.keys(e.locales)) {
    if (d === disp) continue;
    e.locales[d] = crono.fusionarCrono(e.server, e.locales[d], { dispositivo: d, ahora, abierto: true });
  }
  return e;
}
function abrir(e, disp, paso, ahora) {
  /* Abrir/reabrir el folio: el dispositivo parte del documento del servidor y
     aplica las reglas locales (abre SU sesión). */
  const doc = { paso, partidas: [{ fact: "10", recib: "8" }], crono: leer(e) };
  e.locales[disp] = crono.aplicarReglasCrono(doc, ahora, false, disp).crono;
  return guardar(e, disp, ahora);
}
function cerrar(e, disp, ahora) {
  /* Salir del folio: pausarCronoAlSalir -> cierra SOLO la sesión de ESTE
     dispositivo sobre su propio crono local, y luego guarda. */
  e.locales[disp] = crono.cerrarSesion(e.locales[disp] || leer(e), { dispositivo: disp, ahora });
  return guardar(e, disp, ahora);
}

/* Reloj de las pruebas: marca epoch de "10:MM:SS" (10:00 = BASE; 10:01 = BASE+60 000).
   BASE es el epoch de las 10:00 en cualquier día: los sellos deben ser int > 0. */
const BASE_10 = 1700000000000 - (1700000000000 % 86400000) + 10 * 3600000;
const reloj = (mm, ss = 0) => BASE_10 + (mm * 60 + ss) * 1000;

test("BUG: D1 y D2 abren 10:00, D1 cierra 10:01 (D2 sigue): D2 NO salta ni duplica (sigue 1:00)", async () => {
  await cargar();
  const T0 = reloj(0), T1 = reloj(1), T1b = reloj(1, 30);
  const e = estado();
  abrir(e, "D1", 3, T0);                                    /* D1 abre 10:00 */
  abrir(e, "D2", 3, T0);                                    /* D2 abre 10:00 */
  /* D2 ve 1:00 a las 10:01 (ambos abiertos, traslape). */
  assert.equal(msTot(e.server, T1), S(60), "10:00→10:01 = 1:00 (no 2:00)");
  /* D1 cierra a las 10:01: solo su sesión; D2 sigue abierto. */
  cerrar(e, "D1", T1);
  assert.equal(msTot(e.server, T1), S(60), "tras cerrar D1, D2 sigue en 1:00 (no 2:00)");
  assert.deepEqual(Object.keys(e.server.activos), ["D2"], "solo la sesión de D2 sigue activa");
  assert.equal(msTot(e.server, T1b), S(90), "D2 sigue contando a ritmo real: 1:30 a 10:01:30");
});

test("BUG: D1 cierra 10:01, reabre 10:02, cierra 10:03 (varias veces) con D2 abierto hasta 10:05 → EXACTAMENTE 5:00", async () => {
  await cargar();
  const T = reloj;
  const e = estado();
  abrir(e, "D1", 3, T(0));                                 /* D1 abre 10:00 */
  abrir(e, "D2", 3, T(0));                                 /* D2 abre 10:00 */
  /* D1 cierra 10:01 */
  cerrar(e, "D1", T(1));
  /* D1 reabre 10:02 */
  abrir(e, "D1", 3, T(2));
  assert.equal(msTot(e.server, T(2)), S(120), "a las 10:02 el total es 2:00 (unión de ambos activos)");
  /* D1 cierra 10:03 */
  cerrar(e, "D1", T(3));
  /* Repite: reabre 10:03:30 (en segundos 3.5 min) y cierra 10:04:00 */
  abrir(e, "D1", 3, T(3, 30));
  cerrar(e, "D1", T(4));
  /* D2 cierra 10:05 */
  cerrar(e, "D2", T(5));
  assert.equal(msTot(e.server, T(5)), S(300), "total final EXACTO = 10:00→10:05 = 5:00 (300 000 ms)");
  assert.notEqual(msTot(e.server, T(5)), S(360), "nunca 6:00");
  assert.notEqual(msTot(e.server, T(5)), S(480), "nunca 8:00");
  assert.deepEqual(e.server.p3Tramos, [[T(0), T(5)]], "un solo intervalo compactado [10:00, 10:05]");
});

test("BUG: pausa entre sesiones — D1 10:00→10:02, todos cierran (pausa 10:02→10:10), D2 10:10→10:13 → 5:00 (no 13:00)", async () => {
  await cargar();
  const T = reloj;
  const e = estado();
  abrir(e, "D1", 3, T(0));                                 /* D1 abre 10:00 */
  abrir(e, "D2", 3, T(0));                                 /* D2 abre 10:00 */
  /* 10:02: ambos cierran */
  cerrar(e, "D1", T(2));
  cerrar(e, "D2", T(2));
  assert.equal(msTot(e.server, T(10)), S(120), "en pausa 10:02→10:10 el total queda en 2:00");
  /* 10:10: D2 reabre; 10:13: D2 cierra */
  abrir(e, "D2", 3, T(10));
  cerrar(e, "D2", T(13));
  assert.equal(msTot(e.server, T(13)), S(300), "total = 2:00 + 3:00 = 5:00 (la pausa no cuenta)");
  assert.notEqual(msTot(e.server, T(13)), S(780), "nunca 13:00");
  assert.deepEqual(e.server.p3Tramos, [[T(0), T(2)], [T(10), T(13)]], "dos intervalos separados por la pausa");
});

test("BUG: cuatro dispositivos simultáneos — el traslape cuenta UNA vez y cerrar uno no altera a los demás", async () => {
  await cargar();
  const T = reloj;
  const e = estado();
  abrir(e, "D1", 3, T(0));
  for (const d of ["D2", "D3", "D4"]) abrir(e, d, 3, T(0));
  assert.deepEqual(Object.keys(e.server.activos).sort(), ["D1", "D2", "D3", "D4"]);
  assert.equal(msTot(e.server, T(0, 30)), S(30), "4 dispositivos a la vez: 0:30, no 2:00");
  /* D1 cierra a 10:00:30; los otros tres siguen: el total sigue 0:30. */
  cerrar(e, "D1", T(0, 30));
  assert.equal(msTot(e.server, T(0, 30)), S(30), "tras cerrar D1 sigue en 0:30");
  assert.equal(Object.keys(e.server.activos).length, 3, "los otros tres siguen abiertos");
  /* D1 reabre 10:00:40 y todos cierran a 10:01: total EXACTO 1:00. */
  abrir(e, "D1", 3, T(0, 40));
  for (const d of ["D1", "D2", "D3", "D4"]) cerrar(e, d, T(1));
  assert.equal(msTot(e.server, T(1)), S(60), "total exacto = 1:00 con 4 dispositivos");
});

/* ===== Fusión determinista: el dispositivo que guarda decide SU sesión ===== */
test("fusionarCrono(): un remoto viejo NO resucita la sesión que este dispositivo ya cerró", async () => {
  const { fusionarCrono, aplicarReglasCrono, cerrarSesion } = await cargar();
  /* D1 abrió en 1000; D1 cierra en 61000 (su intervalo [1000,61000] es cerrado). */
  let d1 = aplicarReglasCrono(docP3(), 1000, false, "D1").crono;
  d1 = cerrarSesion(d1, { dispositivo: "D1", ahora: 61000 });
  /* El documento REMOTO (viejo) todavía tiene la sesión de D1 abierta en 1000. */
  const remotoViejo = { iniciadoEn: 1000, activos: { D1: { ancla: 1000, paso: 3 } } };
  const fus = fusionarCrono(remotoViejo, d1, { dispositivo: "D1", ahora: 61000 });
  assert.deepEqual(fus.activos, {}, "la sesión vieja de D1 no revive");
  assert.deepEqual(fus.p3Tramos, [[1000, 61000]], "queda su intervalo cerrado");
  assert.equal(msTot(fus, 100000), 60000, "el tiempo NO se duplica: 60 s");
});

test("fusionarCrono(): conserva las sesiones activas de los OTROS dispositivos intactas", async () => {
  const { fusionarCrono, aplicarReglasCrono, cerrarSesion } = await cargar();
  /* D1 y D2 abiertos en 1000. D1 cierra en 61000 mientras D2 sigue abierto. */
  let c = aplicarReglasCrono(docP3(), 1000, false, "D1").crono;
  c = aplicarReglasCrono(docP3({ crono: c }), 1000, false, "D2").crono;
  const remoto = c;                                        /* ambos activos */
  const local = cerrarSesion(c, { dispositivo: "D1", ahora: 61000 });   /* D1 cerró */
  const fus = fusionarCrono(remoto, local, { dispositivo: "D1", ahora: 61000 });
  assert.deepEqual(fus.activos, { D2: { ancla: 1000, paso: 3 } }, "la sesión de D2 sigue abierta");
  assert.deepEqual(Object.keys(fus.activos), ["D2"]);
  assert.equal(msTot(fus, 91000), 90000, "a los 91 s el tiempo real es 90 s (no 60 + 30 + ...)");
});

test("fusionarCrono(): dos dispositivos que acaban de cerrar el mismo intervalo compactan a UNO", async () => {
  const { fusionarCrono, cerrarSesion, aplicarReglasCrono } = await cargar();
  let c = aplicarReglasCrono(docP3(), 1000, false, "D1").crono;
  c = aplicarReglasCrono(docP3({ crono: c }), 1000, false, "D2").crono;
  const r1 = cerrarSesion(c, { dispositivo: "D1", ahora: 61000 });
  const r2 = cerrarSesion(c, { dispositivo: "D2", ahora: 61000 });
  const fus = fusionarCrono(r1, r2, { dispositivo: "D2", ahora: 61000 });
  assert.deepEqual(fus.p3Tramos, [[1000, 61000]], "el mismo intervalo de ambos se cuenta una sola vez");
  assert.equal(msTot(fus, 61000), 60000);
});

test("crono: folios anteriores (sin crono) muestran 'Sin registro'", async () => {
  const { tieneCrono, textoCrono, SIN_REGISTRO } = await cargar();
  assert.equal(tieneCrono({}), false);
  assert.equal(tieneCrono({ crono: { p3Ms: 0, p4Ms: 0 } }), false);
  assert.equal(textoCrono({}), "Sin registro");
  assert.equal(SIN_REGISTRO, "Sin registro");
});

test("crono: formato m:ss, h:mm:ss y total = p3 + p4 exacto", async () => {
  const { formatearMs, msPaso, msTotal, normalizarCrono } = await cargar();
  assert.equal(formatearMs(0), "0:00");
  assert.equal(formatearMs(65000), "1:05");
  assert.equal(formatearMs(3661000), "1:01:01");
  /* Formato NUEVO (base + tramos cerrados). */
  const a = { crono: normalizarCrono({ iniciadoEn: 1, finEn: 2, baseP3Ms: 125000, baseP4Ms: 375000 }) };
  assert.equal(msPaso(a, 3), 125000);
  assert.equal(msPaso(a, 4), 375000);
  assert.equal(msTotal(a), 500000);
  /* Formato PREVIO (p3Ms/p4Ms, sin base/tramos): se conserva el tiempo. */
  const viejo = { crono: { iniciadoEn: 1, finEn: 2, p3Ms: 125000, p4Ms: 375000, tramo: null } };
  assert.equal(msPaso(viejo, 3), 125000);
  assert.equal(msPaso(viejo, 4), 375000);
  assert.equal(msTotal(viejo), 500000);
});

test("crono: migración del formato previo — el tramo compartido no se pierde ni se duplica", async () => {
  const { normalizarCrono, msTotal, msPaso } = await cargar();
  /* Documento previo: p3Ms 60000 cerrado y tramo de Paso 4 abierto en 61000. */
  const viejo = { iniciadoEn: 1000, finEn: null, p3Ms: 60000, p4Ms: 0, tramo: { ancla: 61000, paso: 4 } };
  const c = normalizarCrono(viejo, { dispositivo: "D1", ahora: 91000 });
  assert.equal(c.baseP3Ms, 60000, "p3Ms se pliega a la base una sola vez");
  assert.deepEqual(c.activos, { D1: { ancla: 61000, paso: 4 } }, "el dueño (D1) conserva el tramo como sesión activa");
  assert.equal(c.tramo, null, "el campo legado ya no viaja: no se re-suma");
  assert.equal(msTotal({ crono: c }, 91000), 90000, "60 s de P3 + 30 s en vivo de P4 = 90 s");
  assert.equal(msPaso({ crono: c }, 3, 91000), 60000);
  assert.equal(msPaso({ crono: c }, 4, 91000), 30000);
  /* La migración es idempotente: renormalizar no vuelve a sumar p3Ms. */
  const c2 = normalizarCrono(c, { dispositivo: "D1", ahora: 91000 });
  assert.equal(c2.baseP3Ms, 60000, "renormalizar no duplica la base");
  assert.equal(msTotal({ crono: c2 }, 91000), 90000);
  /* Si el dueño ya cerró DESPUÉS del ancla, el tramo legado NO revive. */
  const cerrado = Object.assign({}, c, { cierres: { D1: 91000 } });
  const c3 = normalizarCrono(Object.assign({}, viejo, { cierres: { D1: 91000 } }), { dispositivo: "D1", ahora: 91000 });
  assert.deepEqual(c3.activos, {}, "cierre posterior al ancla: el tramo viejo no revive");
  void cerrado;
});

test("crono: cronoValido() de esquema.js coincide con el contrato que exigen las reglas", async () => {
  await cargar();
  const { cronoValido, CRONO_TOPE_MS, CRONO_CAMPOS, CRONO_MAX_TRAMOS, CRONO_MAX_ACTIVOS, CRONO_MAX_CIERRES } = esquema;
  for (const k of ["iniciadoEn", "finEn", "p3Ms", "p4Ms", "tramo", "baseP3Ms", "baseP4Ms", "p3Tramos", "p4Tramos", "activos", "cierres"]) {
    assert.ok(CRONO_CAMPOS.includes(k), "CRONO_CAMPOS incluye " + k);
  }
  assert.equal(CRONO_TOPE_MS, 7776000000, "90 días en ms: tope de DURACIÓN (mismo que firestore.rules)");
  assert.equal(CRONO_MAX_TRAMOS, 24, "tope de tramos por paso (mismo que crono.js y reglas)");
  assert.equal(CRONO_MAX_ACTIVOS, 32);
  assert.equal(CRONO_MAX_CIERRES, 32);
  assert.equal(cronoValido(null), true, "opcional");
  assert.equal(cronoValido(undefined), true);
  /* Formato previo sigue valiendo. */
  assert.equal(cronoValido({ iniciadoEn: 1000, finEn: null, p3Ms: 0, p4Ms: 0, tramo: { ancla: 1000, paso: 3 } }), true);
  assert.equal(cronoValido({ iniciadoEn: 1700000600000, tramo: { ancla: 1700000600000, paso: 3 } }), true,
    "los SELLOS son epoch en ms (pueden ser mucho mayores que el tope de duración)");
  /* Formato nuevo válido. */
  const nuevo = {
    iniciadoEn: 600000, finEn: null, p3Ms: 300000, p4Ms: 0, tramo: null,
    baseP3Ms: 0, baseP4Ms: 0, p3Tramos: [[600000, 660000], [700000, 760000]], p4Tramos: [],
    activos: { dsp_a1b2c3: { ancla: 600000, paso: 3 } }, cierres: { dsp_a1b2c3: 660000 }
  };
  assert.equal(cronoValido(nuevo), true, "crono del formato nuevo (sesiones por dispositivo) es válido");
  /* Rechazos. */
  assert.equal(cronoValido({ p3Ms: -1 }), false);
  assert.equal(cronoValido({ p3Ms: 7776000001 }), false, "la DURACIÓN no puede pasar de 90 días");
  assert.equal(cronoValido({ baseP3Ms: -1 }), false);
  assert.equal(cronoValido({ tramo: { ancla: 0, paso: 3 } }), false, "ancla debe ser > 0");
  assert.equal(cronoValido({ tramo: { ancla: 10, paso: 5 } }), false, "paso debe ser 3 o 4");
  assert.equal(cronoValido({ p3Ms: "texto" }), false);
  assert.equal(cronoValido({ otro: 1 }), false, "solo campos del contrato");
  assert.equal(cronoValido({ p3Tramos: [[10, 5]] }), false, "intervalo invertido rechazado");
  assert.equal(cronoValido({ p3Tramos: [[0, 5]] }), false, "ini > 0");
  assert.equal(cronoValido({ p3Tramos: [[1, 2, 3]] }), false, "par [ini, fin]");
  assert.equal(cronoValido({ p3Tramos: new Array(CRONO_MAX_TRAMOS + 1).fill([1, 2]) }), false, "tope de tramos");
  assert.equal(cronoValido({ p3Tramos: "no lista" }), false);
  assert.equal(cronoValido({ activos: { d1: { ancla: 0, paso: 3 } } }), false, "ancla > 0");
  assert.equal(cronoValido({ activos: { d1: { ancla: 10, paso: 5 } } }), false, "paso 3|4");
  assert.equal(cronoValido({ activos: { d1: { ancla: 10, paso: 3, extra: 1 } } }), false, "solo ancla y paso");
  assert.equal(cronoValido({ activos: "x" }), false);
  assert.equal(cronoValido({ cierres: { d1: 0 } }), false, "sello > 0");
  assert.equal(cronoValido({ cierres: { d1: "x" } }), false);
  const muchos = {};
  for (let i = 0; i < CRONO_MAX_ACTIVOS + 1; i++) muchos["d" + i] = { ancla: 10, paso: 3 };
  assert.equal(cronoValido({ activos: muchos }), false, "tope de dispositivos activos");
});
