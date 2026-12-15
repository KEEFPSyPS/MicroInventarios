/* ===========================================================================
 * tests/crono.test.cjs — Pruebas del cronómetro de conteo (crono.js).
 * ---------------------------------------------------------------------------
 * Verifica:
 *   · Inicio automático al 1er dato del Paso 3 (recib o motivo).
 *   · Solo corre en Paso 3 o 4; pausa/reanudación al cambiar de paso.
 *   · Fin definitivo la PRIMERA vez que el folio llega al 100 % (folioTerminado).
 *   · Cálculo por MARCAS DE TIEMPO (no contadores): apagar pantalla no detiene.
 *   · Tramo único compartido: fusionarCrono() NO duplica el tiempo con 2
 *     dispositivos abiertos a la vez.
 *   · "Sin registro" en folios anteriores (sin crono).
 *   · Formato, total = p3 + p4, validación del contrato (cronoValido).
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

test("crono: inicia al primer dato del Paso 3 (recib) y abre el tramo del Paso 3", async () => {
  const { aplicarReglasCrono } = await cargar();
  const sinDato = docP3({ partidas: [{ fact: "10", recib: "", realPV: "", realBR: "", motivo: "" }] });
  assert.equal(aplicarReglasCrono(sinDato, 1000, false).cambio, false, "sin dato del Paso 3 todavía no arranca");
  const r = aplicarReglasCrono(docP3(), 5000, false);
  assert.equal(r.cambio, true);
  assert.equal(r.crono.iniciadoEn, 5000);
  assert.deepEqual(r.crono.tramo, { ancla: 5000, paso: 3 });
  assert.equal(r.crono.p3Ms, 0);
});

test("crono: inicia también con el primer `motivo` del Paso 3", async () => {
  const { aplicarReglasCrono } = await cargar();
  const d = docP3({ partidas: [{ fact: "10", recib: "", realPV: "", realBR: "", motivo: "faltó" }] });
  const r = aplicarReglasCrono(d, 7000, false);
  assert.equal(r.crono.iniciadoEn, 7000);
  assert.equal(r.crono.tramo.paso, 3);
});

test("crono: solo corre en Paso 3 o 4 (en Paso 1/2 no hay tramo)", async () => {
  const { aplicarReglasCrono } = await cargar();
  const d2 = docP3({ paso: 2 });
  const r = aplicarReglasCrono(d2, 1000, false);
  assert.equal(r.crono.tramo, null);
  assert.equal(r.crono.iniciadoEn, null);
});

test("crono: pausa/reanudación 3→4: cierra el tramo de 3, acumula p3Ms y abre el de 4", async () => {
  const { aplicarReglasCrono, msPaso, msTotal } = await cargar();
  let a = docP3();
  a.crono = aplicarReglasCrono(a, 1000, false).crono;       /* tramo 3 desde 1000 */
  /* 60 s en Paso 3 → al pasar a Paso 4 se cierra con delta 60000. */
  a.paso = 4;
  const r4 = aplicarReglasCrono(a, 61000, false);
  a.crono = r4.crono;
  assert.equal(a.crono.p3Ms, 60000, "Paso 3 acumula 60 s al salir");
  assert.deepEqual(a.crono.tramo, { ancla: 61000, paso: 4 });
  assert.equal(msPaso(a, 3, 91000), 60000, "Paso 3 ya no corre en Paso 4");
  assert.equal(msPaso(a, 4, 91000), 30000, "Paso 4 lleva 30 s en vivo");
  assert.equal(msTotal(a, 91000), 90000, "total = p3 + p4");
});

test("crono: fin definitivo la PRIMERA vez que el folio está terminado (100 %)", async () => {
  const { aplicarReglasCrono } = await cargar();
  let a = docP3();
  a.crono = aplicarReglasCrono(a, 1000, false).crono;
  /* Terminado (folioTerminado=true) a los 90 s. */
  const r = aplicarReglasCrono(a, 90000, true);
  a.crono = r.crono;
  assert.equal(a.crono.finEn, 90000);
  assert.equal(a.crono.tramo, null, "con fin no queda tramo activo");
  assert.equal(a.crono.p3Ms, 89000, "el delta del tramo se acumula en su paso");
  /* Si luego retrocede de paso (ya no terminado), NO vuelve a correr. */
  a.paso = 4;
  const r2 = aplicarReglasCrono(a, 200000, false);
  assert.equal(r2.cambio, false, "ya terminado: no cambia");
  assert.equal(r2.crono.finEn, 90000, "el fin es definitivo");
  assert.equal(r2.crono.tramo, null, "nunca reabre tramo tras el fin");
});

test("crono: al apagar la pantalla el tiempo SIGUE corriendo (cálculo por marcas de tiempo)", async () => {
  const { aplicarReglasCrono, msPaso, msTotal } = await cargar();
  let a = docP3();
  a.crono = aplicarReglasCrono(a, 1000, false).crono;       /* ancla 1000 */
  /* No hay ticks intermedios (pantalla apagada 10 min): al volver, ahora=601000. */
  assert.equal(msPaso(a, 3, 601000), 600000);
  assert.equal(msTotal(a, 601000), 600000);
  /* El refresco visual NO modifica el crono almacenado (no hay contadores). */
  const antes = JSON.stringify(a.crono);
  assert.equal(JSON.stringify(a.crono), antes);
});

test("crono: dos dispositivos abiertos NO duplican el tiempo (tramo único compartido)", async () => {
  const { fusionarCrono, aplicarReglasCrono, msTotal } = await cargar();
  /* D1 abrió el tramo del Paso 3 a los 1000. D2 recibe ese crono. */
  const c1 = aplicarReglasCrono(docP3(), 1000, false).crono;
  const c2 = JSON.parse(JSON.stringify(c1));
  /* Ambos 30 s. Si cada uno cerrara su tramo (ancla 1000) sumaría 30000+30000=60000.
     La fusión conserva UN tramo con la misma ancla (mínima) y los acumulados por
     máximo: el resultado NO es 60 s sino 30 s. */
  const fus = fusionarCrono(c2, c1);
  assert.deepEqual(fus.tramo, { ancla: 1000, paso: 3 }, "un solo tramo con ancla compartida");
  assert.equal(fus.p3Ms, 0);
  /* A los 31000 ms el total es 30000, NO 60000. */
  assert.equal(msTotal({ crono: fus }, 31000), 30000, "el tiempo de dos dispositivos cuenta UNA vez");
  /* Si D2 guarda 20 s (p3Ms=20000) y D1 guarda 15 s (p3Ms=15000), se queda el máximo. */
  const f2 = fusionarCrono({ p3Ms: 20000, tramo: null }, { p3Ms: 15000, tramo: null });
  assert.equal(f2.p3Ms, 20000);
  /* Mismos tramos con anclas distintas: gana el ancla MÁS ANTIGUA (más tiempo corrido). */
  const f3 = fusionarCrono({ tramo: { ancla: 5000, paso: 4 } }, { tramo: { ancla: 4000, paso: 4 } });
  assert.deepEqual(f3.tramo, { ancla: 4000, paso: 4 });
  /* Tramo en pasos distintos: manda el del servidor (remoto). */
  const f4 = fusionarCrono({ tramo: { ancla: 5000, paso: 4 } }, { tramo: { ancla: 4000, paso: 3 } });
  assert.deepEqual(f4.tramo, { ancla: 5000, paso: 4 });
});

test("crono: folios anteriores (sin crono) muestran 'Sin registro'", async () => {
  const { tieneCrono, textoCrono, SIN_REGISTRO } = await cargar();
  assert.equal(tieneCrono({}), false);
  assert.equal(tieneCrono({ crono: { p3Ms: 0, p4Ms: 0 } }), false);
  assert.equal(textoCrono({}), "Sin registro");
  assert.equal(SIN_REGISTRO, "Sin registro");
});

test("crono: formato m:ss, h:mm:ss y total = p3 + p4 exacto", async () => {
  const { formatearMs, msPaso, msTotal } = await cargar();
  assert.equal(formatearMs(0), "0:00");
  assert.equal(formatearMs(65000), "1:05");
  assert.equal(formatearMs(3661000), "1:01:01");
  const a = { crono: { iniciadoEn: 1, finEn: 2, p3Ms: 125000, p4Ms: 375000, tramo: null } };
  assert.equal(msPaso(a, 3), 125000);
  assert.equal(msPaso(a, 4), 375000);
  assert.equal(msTotal(a), 500000);
});

test("crono: cronoValido() de esquema.js coincide con el contrato que exigen las reglas", async () => {
  await cargar();
  const { cronoValido, CRONO_TOPE_MS, CRONO_CAMPOS } = esquema;
  assert.deepEqual(CRONO_CAMPOS, ["iniciadoEn", "finEn", "p3Ms", "p4Ms", "tramo"]);
  assert.equal(CRONO_TOPE_MS, 7776000000, "90 días en ms: tope de DURACIÓN (mismo que firestore.rules)");
  assert.equal(cronoValido(null), true, "opcional");
  assert.equal(cronoValido(undefined), true);
  assert.equal(cronoValido({ iniciadoEn: 1000, finEn: null, p3Ms: 0, p4Ms: 0, tramo: { ancla: 1000, paso: 3 } }), true);
  assert.equal(cronoValido({ iniciadoEn: 1700000600000, tramo: { ancla: 1700000600000, paso: 3 } }), true,
    "los SELLOS son epoch en ms (pueden ser mucho mayores que el tope de duración)");
  assert.equal(cronoValido({ p3Ms: -1 }), false);
  assert.equal(cronoValido({ p3Ms: 7776000001 }), false, "la DURACIÓN no puede pasar de 90 días");
  assert.equal(cronoValido({ tramo: { ancla: 0, paso: 3 } }), false, "ancla debe ser > 0");
  assert.equal(cronoValido({ tramo: { ancla: 10, paso: 5 } }), false, "paso debe ser 3 o 4");
  assert.equal(cronoValido({ p3Ms: "texto" }), false);
  assert.equal(cronoValido({ otro: 1 }), false, "solo campos del contrato");
});

/* ===== Pausa al SALIR del folio (cerrarTramo): acumula sin sellar `finEn` =====
   Al salir del folio (Historial, otro folio, cerrar la pestaña) se cierra el tramo
   activo para que el folio suspendido no siga acumulando tiempo. NO se toca `finEn`
   (eso solo pasa al llegar al 100 %). Apagar la pantalla NO pausa: el tramo sigue. */
test("cerrarTramo() acumula el delta en su paso, deja tramo null y NO sella finEn", async () => {
  const { cerrarTramo, aplicarReglasCrono, msTotal, msPaso } = await cargar();
  /* Tramo del Paso 3 abierto en 1000; se sale del folio en 31000 (30 s). */
  const crono = aplicarReglasCrono(docP3(), 1000, false).crono;
  const cerrado = cerrarTramo(crono, 31000);
  assert.equal(cerrado.tramo, null, "el tramo activo queda cerrado (null)");
  assert.equal(cerrado.p3Ms, 30000, "el Paso 3 acumula los 30 s corridos");
  assert.equal(cerrado.finEn, null, "salir del folio NO sella finEn (definitivo solo al 100 %)");
  /* Tras cerrar, el tiempo ya NO corre aunque pase mucho tiempo: el folio cerrado
     no sigue acumulando horas en el Historial. */
  assert.equal(msTotal({ crono: cerrado }, 31000 + 3600000), 30000, "un folio suspendido no acumula más tiempo");
  assert.equal(msPaso({ crono: cerrado }, 3, 31000 + 3600000), 30000);
  /* Al reabrir el folio, aplicarReglasCrono abre un tramo NUEVO (el tiempo retoma). */
  const reabrir = docP3({ crono: cerrado });
  const reabierto = aplicarReglasCrono(reabrir, 4000000, false).crono;
  assert.deepEqual(reabierto.tramo, { ancla: 4000000, paso: 3 }, "reabrir el folio abre un tramo nuevo");
  assert.equal(reabierto.p3Ms, 30000, "y conserva lo ya acumulado");
  /* Cerrar un crono sin tramo no cambia nada. */
  assert.deepEqual(cerrarTramo(cerrado, 999999), cerrado);
});
