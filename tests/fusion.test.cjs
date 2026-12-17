/* ===========================================================================
 * tests/fusion.test.cjs — Pruebas de fusion.js (node:test).
 * ---------------------------------------------------------------------------
 * Verifica la política de fusión para el trabajo SIMULTÁNEO sobre un folio:
 *   · Migración de pid en documentos viejos (sin `pid`).
 *   · Partidas distintas editadas por dos usuarios → ambas sobreviven.
 *   · Campos DISTINTOS de la MISMA partida (recib de uno, realPV/realBR del otro)
 *     → se conservan los dos; un vacío nunca pisa un dato capturado.
 *   · La misma partida editada por ambos → gana el más reciente, sin pisar con vacío.
 *   · Altas simultáneas → no se pierde ninguna.
 *   · Baja contra edición → gana la acción más reciente.
 *   · Estado viejo contra nuevo → el `paso` nunca retrocede.
 *   · Los sellos (`actualizadoPor`/`actualizadoEn`) y `rev` SIEMPRE son del
 *     cliente que guarda; JAMÁS se copian del documento remoto.
 *
 * Es CJS (require + import() dinámico) porque fusion.js es un módulo ES.
 * Corre con: node --test tests/fusion.test.cjs   (o `npm test`).
 * ======================================================================== */
const { test } = require("node:test");
const assert = require("node:assert/strict");

let fusion = null;
const cargar = async () => {
  if (!fusion) fusion = await import("../fusion.js");
  return fusion;
};

const sello = (por, en) => ({ por, en });

/* Partida base de los escenarios. */
const partida = (over) =>
  Object.assign(
    { pid: "p1", codigo: "A-1", desc: "Filtro", fact: "10", recib: "8", realPV: "4", realBR: "4", real: "8" },
    over
  );

/* Documento base (lo que hay en Firestore). */
const doc = (over) =>
  Object.assign(
    {
      id: "aud-1",
      uid: "u1",
      fecha: "2026-06-10",
      proveedor: "Proveedor SA",
      folio: "A-9912",
      email: "ana@ejemplo.mx",
      verificador: "Ana",
      paso: 3,
      creado: 1700000000000,
      actualizado: 1700000500000,
      actualizadoEn: 1700000500000,
      actualizadoPor: "ana@ejemplo.mx",
      rev: 1,
      partidas: [partida()]
    },
    over
  );

test("pidDe()/asignarPids() migran documentos viejos de forma determinista", async () => {
  const { pidDe, asignarPids } = await cargar();
  const vieja = { codigo: "A-1", desc: "Filtro", fact: "10", recib: "8" };
  /* Sin pid: se deriva del contenido. Mismo contenido → mismo pid (así dos
     clientes que abran el documento viejo lo emparejan en la fusión). */
  assert.equal(pidDe(vieja, 0), pidDe({ codigo: "A-1", desc: "Filtro", fact: "10", recib: "8" }, 0));
  assert.match(pidDe(vieja, 0), /^p[0-9a-z]+$/);
  assert.notEqual(pidDe(vieja, 0), pidDe({ codigo: "A-2", desc: "Filtro", fact: "10" }, 0),
    "contenido distinto → pid distinto");

  const conPids = asignarPids([vieja, vieja, { pid: "ya", codigo: "B" }]);
  assert.notEqual(conPids[0].pid, conPids[1].pid, "dos filas iguales no comparten pid (se desambigua)");
  assert.equal(conPids[2].pid, "ya", "un pid ya presente se respeta");
  assert.ok(!("pid" in vieja), "asignarPids() no muta la partida original");
});

test("partidas distintas editadas por dos usuarios: no se pierde ninguna", async () => {
  const { fusionar } = await cargar();
  /* En Firestore hay p1 y p2; el usuario local editó solo p2 (p1 le llegó igual). */
  const remoto = doc({
    paso: 3,
    partidas: [partida(), partida({ pid: "p2", codigo: "B-2", recib: "5" })]
  });
  const local = doc({
    paso: 4,
    actualizadoEn: 1700000900000,
    partidas: [partida(), partida({ pid: "p2", codigo: "B-2", recib: "7", real: "7" })]
  });
  const out = fusionar(remoto, local, sello("beto@ejemplo.mx", 1700000900000));
  assert.equal(out.partidas.length, 2, "las dos partidas sobreviven");
  const p2 = out.partidas.find((p) => p.pid === "p2");
  assert.equal(p2.recib, "7", "gana la edición local de la partida (más reciente)");
  assert.equal(out.paso, 4, "el paso sube al del cliente que guarda");
});

test("la misma partida: gana el más reciente y un vacío no pisa un dato capturado", async () => {
  const { fusionar } = await cargar();
  /* El remoto (más nuevo) trae `desc` vacío pero el local ya la tenía capturada. */
  const remoto = doc({
    actualizadoEn: 1700000900000,
    partidas: [partida({ desc: "", realPV: "4", realBR: "4", real: "8" })]
  });
  const local = doc({
    actualizadoEn: 1700000100000,
    partidas: [partida({ desc: "Filtro de aceite", realPV: "4", realBR: "4", real: "8" })]
  });
  const out = fusionar(remoto, local, sello("ana@ejemplo.mx", 1700000900000));
  assert.equal(out.partidas[0].desc, "Filtro de aceite",
    "un valor vacío del lado más nuevo NO borra el dato capturado");
});

test("la misma partida con conteos distintos: gana el guardado más reciente", async () => {
  const { fusionar } = await cargar();
  const remoto = doc({ actualizadoEn: 1700000100000, partidas: [partida({ realPV: "4", realBR: "4", real: "8" })] });
  const local = doc({ actualizadoEn: 1700000900000, partidas: [partida({ realPV: "6", realBR: "1", real: "7" })] });
  const out = fusionar(remoto, local, sello("beto@ejemplo.mx", 1700000900000));
  assert.equal(out.partidas[0].realPV, "6");
  assert.equal(out.partidas[0].realBR, "1");
  assert.equal(out.partidas[0].real, "7", "`real` se recalcula de PV+BR");
});

test("altas simultáneas: se conservan las de ambos lados", async () => {
  const { fusionar } = await cargar();
  const remoto = doc({ partidas: [partida(), partida({ pid: "pR", codigo: "R", desc: "Solo remoto" })] });
  const local = doc({
    actualizadoEn: 1700000900000,
    partidas: [partida(), partida({ pid: "pL", codigo: "L", desc: "Solo local" })]
  });
  const out = fusionar(remoto, local, sello("beto@ejemplo.mx", 1700000900000));
  const pids = out.partidas.map((p) => p.pid);
  assert.deepEqual(pids, ["p1", "pL", "pR"], "el orden local va primero y el alta remota se anexa");
});

test("baja contra edición: gana la acción más reciente", async () => {
  const { fusionar, marcarBorrada } = await cargar();
  /* Caso A: el borrado (remoto) es POSTERIOR → la partida no revive. */
  const bajas = marcarBorrada([], "p2", 1700000900000);
  const a = fusionar(
    doc({ borradas: bajas, partidas: [partida()] }),
    doc({ actualizadoEn: 1700000100000, partidas: [partida(), partida({ pid: "p2", codigo: "B-2" })] }),
    sello("ana@ejemplo.mx", 1700000900000)
  );
  assert.ok(!a.partidas.some((p) => p.pid === "p2"), "borrada sin edición posterior: no revive");

  /* Caso B: la edición (local) es POSTERIOR al borrado → la partida se restaura. */
  const b = fusionar(
    doc({ borradas: marcarBorrada([], "p2", 1700000100000), partidas: [partida()] }),
    doc({
      actualizadoEn: 1700000900000,
      partidas: [partida(), partida({ pid: "p2", codigo: "B-2", recib: "9", real: "9", _t: 1700000900000 })]
    }),
    sello("beto@ejemplo.mx", 1700000900000)
  );
  const restaurada = b.partidas.find((p) => p.pid === "p2");
  assert.ok(restaurada, "editada después del borrado: se restaura");
  assert.equal(restaurada.recib, "9");
});

test("el paso queda en el del cliente que guarda (no se fuerza el máximo)", async () => {
  const { fusionar } = await cargar();
  /* El cliente local tiene una pantalla en el paso 2 y el remoto va en el 5: el
     paso que se guarda es el 2, porque retroceder es una decisión del usuario
     (botón Anterior / barra de pasos). Antes se tomaba el máximo, y eso era
     justo lo que hacía que "volver del Paso 5" no funcionara. */
  const out = fusionar(
    doc({ paso: 5, actualizadoEn: 1700000900000 }),
    doc({ paso: 2, actualizadoEn: 1700000100000 }),
    sello("ana@ejemplo.mx", 1700000900000)
  );
  assert.equal(out.paso, 2, "el paso guardado es el que eligió el usuario");
  /* Un valor inválido (0) NO se escribe: se conserva el del remoto. */
  const raro = fusionar(doc({ paso: 4 }), doc({ paso: 0 }), sello("ana@ejemplo.mx", 5));
  assert.equal(raro.paso, 4, "un paso inválido local cae al del remoto");
});

test("el guardado NUNCA copia actualizadoEn ni rev del documento leído", async () => {
  const { fusionar } = await cargar();
  const remoto = doc({ rev: 7, actualizadoPor: "otro@ejemplo.mx", actualizadoEn: 111 });
  const out = fusionar(remoto, doc({ rev: 7 }), sello("beto@ejemplo.mx", 999));
  assert.equal(out.actualizadoPor, "beto@ejemplo.mx", "el sello de autor es el del token, no el leído");
  assert.equal(out.actualizadoEn, 999, "el sello de tiempo es el fresco, no el del documento leído");
  assert.notEqual(out.actualizadoEn, 111);
  assert.equal(out.rev, 8, "rev avanza una unidad sobre el máximo observado");
});

test("la fusión no muta las entradas y conserva campos válidos heredados", async () => {
  const { fusionar } = await cargar();
  const remoto = doc({ linea: "Volkswagen", encargado: "Luis" });
  const local = doc({ linea: "Chevrolet", encargado: "Luis", actualizadoEn: 1700000900000 });
  const respaldo = JSON.stringify(remoto);
  const out = fusionar(remoto, local, sello("beto@ejemplo.mx", 1700000900000));
  assert.equal(JSON.stringify(remoto), respaldo, "el documento remoto no se mutó");
  assert.equal(out.linea, "Volkswagen", "una línea válida de un documento viejo se conserva");
  assert.equal(out.encargado, "Luis");
  /* Un valor corrupto no se propaga a lo guardado. */
  const raro = fusionar(doc({ linea: "Kia" }), doc(), sello("ana@ejemplo.mx", 1));
  assert.ok(!("linea" in raro), "una línea inválida se descarta en lugar de escribirse");
});

test("firma() detecta cambios de contenido y de bajas", async () => {
  const { firma } = await cargar();
  const base = firma(doc());
  assert.equal(firma(doc()), base, "mismo contenido → misma firma");
  assert.notEqual(firma(doc({ paso: 4 })), base, "cambiar el paso cambia la firma");
  assert.notEqual(
    firma(doc({ partidas: [partida(), partida({ pid: "p2" })] })),
    base,
    "agregar una partida cambia la firma"
  );
  assert.notEqual(
    firma(doc({ borradas: [{ pid: "p2", t: 1 }] })),
    base,
    "registrar una baja cambia la firma"
  );
});

test("BUG 2 · A captura PV y B cambia solo BR: el total `real` debe sumar los dos", async () => {
  const { fusionar } = await cargar();
  const { marcarCampo } = await import("../fusion.js");
  /* 1) A (reloj +10 min) capturó PV = 7; la fila nació sin BR. */
  const trasA = fusionar(null, doc({
    actualizadoEn: 1000, actualizado: 1000, paso: 4,
    partidas: [partida({ realPV: "7", realBR: "", real: "7" })],
    _m: marcarCampo(null, "realPV", "p1")
  }), sello("ana@ejemplo.mx", 1000));
  /* 2) B (reloj −10 min) captura BR = 3 y SOLO marca BR: del PV de A su pantalla
     puede no saber nada. Las dos capturas valen y `real` es la suma. */
  const final = fusionar(trasA, doc({
    actualizadoEn: 900, actualizado: 900, paso: 4,
    partidas: [partida({ realPV: "", realBR: "3", real: "3" })],
    _m: marcarCampo(null, "realBR", "p1")
  }), sello("beto@ejemplo.mx", 900));
  assert.equal(final.partidas[0].realPV, "7", "el PV de A se conserva");
  assert.equal(final.partidas[0].realBR, "3", "el BR de B se guarda");
  assert.equal(final.partidas[0].real, "10", "`real` suma PV+BR (no se queda con el parcial de B)");
});

test("BUG 2 · B corrige el BR con su reloj atrasado (después de A): su corrección gana", async () => {
  const { fusionar } = await cargar();
  const { marcarCampo } = await import("../fusion.js");
  /* A (reloj +10 min) escribe BR = 3. */
  const trasA = fusionar(null, doc({
    actualizadoEn: 1000, actualizado: 1000, paso: 4,
    partidas: [partida({ realPV: "", realBR: "3", real: "3" })],
    _m: marcarCampo(null, "realBR", "p1")
  }), sello("ana@ejemplo.mx", 1000));
  /* B (reloj −10 min) lo CORRIGE a 5 después; su reloj marca 900 (< 1000). */
  const final = fusionar(trasA, doc({
    actualizadoEn: 900, actualizado: 900, paso: 4,
    partidas: [partida({ realPV: "", realBR: "5", real: "5" })],
    _m: marcarCampo(null, "realBR", "p1")
  }), sello("beto@ejemplo.mx", 900));
  assert.equal(final.partidas[0].realBR, "5", "la corrección de B gana aunque su reloj vaya atrás");
  assert.equal(final.partidas[0].real, "5");
});

test("documentos sin partidas o con partidas nulas no rompen la fusión", async () => {
  const { fusionar } = await cargar();
  const out = fusionar(null, null, sello("ana@ejemplo.mx", 5));
  assert.equal(out.paso, 1);
  assert.deepEqual(out.partidas, []);
  assert.equal(out.rev, 1);
  const conNulas = fusionar(doc({ partidas: null }), doc({ partidas: [partida()] }), sello("ana@ejemplo.mx", 5));
  assert.equal(conNulas.partidas.length, 1);
});

/* ===== CRONÓMETRO: sesiones por dispositivo + unión de intervalos ===== */
const D1 = "dsp_d1_aaaaaaaa";
const D2 = "dsp_d2_bbbbbbbb";

/* Crono mínimo del formato nuevo con una sesión activa de `disp` abierta en
   `ancla`. */
const cronoAbierto = (disp, ancla, paso = 3) => ({
  iniciadoEn: ancla, finEn: null, p3Ms: 0, p4Ms: 0, tramo: null,
  baseP3Ms: 0, baseP4Ms: 0, p3Tramos: [], p4Tramos: [],
  activos: { [disp]: { ancla, paso } }, cierres: {}
});

test("crono: fusionar() conserva la sesión de cada dispositivo y no duplica el tiempo de dos abiertos", async () => {
  const { fusionar } = await cargar();
  const { msTotal } = await import("../crono.js");
  /* D1 abrió en 1000; D2 abre en 1000 y guarda (el remoto ya tiene la de D1). */
  const remoto = doc({ dispositivoId: D1, crono: cronoAbierto(D1, 1000) });
  const local = doc({ dispositivoId: D2, crono: cronoAbierto(D2, 1000) });
  const final = fusionar(remoto, local, { por: "ana@ejemplo.mx", en: 31000, dispositivo: D2, cronoAbierto: true });
  assert.deepEqual(Object.keys(final.crono.activos).sort(), [D1, D2].sort(), "las DOS sesiones quedan abiertas");
  assert.equal(final.crono.p3Ms, 0, "nadie cerró la suya todavía: acumulado 0");
  assert.equal(msTotal(final, 31000), 30000, "el tiempo cuenta UNA vez (30 s), no 60 s");
});

test("crono: fusionar() — un remoto viejo NO resucita la sesión que este dispositivo cerró", async () => {
  const { fusionar } = await cargar();
  const { msTotal, cerrarSesion, fusionarCrono } = await import("../crono.js");
  /* D1 cerró a los 60 s: su intervalo [1000, 61000] y sin sesión en activos. */
  const cerrado = cerrarSesion(cronoAbierto(D1, 1000), { dispositivo: D1, ahora: 61000 });
  /* El documento REMOTO (viejo) todavía tiene la sesión de D1 abierta. */
  const remoto = doc({ dispositivoId: D2, crono: JSON.parse(JSON.stringify(cronoAbierto(D1, 1000))) });
  const local = doc({ dispositivoId: D1, crono: cerrado });
  const final = fusionar(remoto, local, { por: "ana@ejemplo.mx", en: 61000, dispositivo: D1 });
  assert.ok(!final.crono.activos[D1], "la sesión vieja de D1 NO revive");
  assert.deepEqual(final.crono.p3Tramos, [[1000, 61000]], "quedó su intervalo cerrado");
  assert.equal(msTotal(final, 200000), 60000, "el total es 60 s (no inflado)");
  /* La fusión directa del crono también es determinista. */
  const directo = fusionarCrono(remoto.crono, cerrado, { dispositivo: D1, ahora: 61000 });
  assert.ok(!directo.activos[D1]);
});

test("crono: fusionar() con fin definitivo cierra TODAS las sesiones y no abre ninguna", async () => {
  const { fusionar } = await cargar();
  const { msTotal } = await import("../crono.js");
  /* D1 y D2 abiertos desde 1000; el folio se termina a los 90 s. */
  const remoto = doc({ dispositivoId: D1, crono: cronoAbierto(D1, 1000), paso: 5 });
  const local = doc({
    dispositivoId: D2, paso: 5,
    crono: Object.assign(cronoAbierto(D2, 1000), { activos: { D1: { ancla: 1000, paso: 3 }, D2: { ancla: 1000, paso: 3 } }, finEn: 90000 })
  });
  const final = fusionar(remoto, local, { por: "ana@ejemplo.mx", en: 95000, dispositivo: D2 });
  assert.equal(final.crono.finEn, 90000, "el fin más antiguo");
  assert.deepEqual(final.crono.activos, {}, "con fin no queda ninguna sesión activa");
  assert.equal(msTotal(final, 500000), 89000, "el tiempo total es el real (1000→90000 = 89 s)");
});

test("crono: fusionar() NO agrega `crono` a folios anteriores (sin crono en ambos lados)", async () => {
  const { fusionar } = await cargar();
  const final = fusionar(doc(), doc({ paso: 4 }), sello("ana@ejemplo.mx", 5));
  assert.ok(!("crono" in final), "un folio viejo sigue sin crono (mostrará 'Sin registro')");
});

test("crono: fusión desde el formato previo (p3Ms/tramo) migra sin perder ni duplicar tiempo", async () => {
  const { fusionar } = await cargar();
  const { msTotal, msPaso } = await import("../crono.js");
  /* Documento previo: p3Ms 60000 cerrado y tramo de Paso 4 abierto en 61000. */
  const remoto = doc({ dispositivoId: D1, paso: 4,
    crono: { iniciadoEn: 1000, finEn: null, p3Ms: 60000, p4Ms: 0, tramo: { ancla: 61000, paso: 4 } } });
  const local = doc({ dispositivoId: D1, paso: 4,
    crono: { iniciadoEn: 1000, finEn: null, p3Ms: 60000, p4Ms: 0, tramo: { ancla: 61000, paso: 4 } } });
  const final = fusionar(remoto, local, { por: "ana@ejemplo.mx", en: 91000, dispositivo: D1, cronoAbierto: true });
  assert.equal(msPaso(final, 3, 91000), 60000, "el p3Ms previo se conserva UNA vez");
  assert.equal(msTotal(final, 91000), 90000, "60 s + 30 s en vivo = 90 s (no 120 s por doble conteo)");
  assert.equal(final.crono.tramo, null, "el campo legado ya no se escribe");
  assert.deepEqual(final.crono.activos, { [D1]: { ancla: 61000, paso: 4 } });
});

test("crono: fusionarPantalla() refleja el crono del otro dispositivo sin tocar la sesión propia", async () => {
  const { fusionarPantalla } = await cargar();
  /* D2 (pantalla) está en Paso 3 desde 1000; llega el remoto de D1 que cerró su
     Paso 3 con 60 s y abrió el Paso 4 en 61000. */
  const remoto = doc({ dispositivoId: D1, paso: 4, crono: Object.assign(
    { iniciadoEn: 1000, finEn: null, baseP3Ms: 0, baseP4Ms: 0, p3Tramos: [[1000, 61000]], p4Tramos: [],
      activos: { [D1]: { ancla: 61000, paso: 4 } }, cierres: { [D1]: 61000 } }) });
  const pantalla = doc({ dispositivoId: D2, paso: 3, crono: cronoAbierto(D2, 1000, 3) });
  const base = doc({ paso: 3 });
  const out = fusionarPantalla(remoto, pantalla, base, { por: "ana@ejemplo.mx", en: 70000, dispositivo: D2 });
  assert.deepEqual(out.crono.p3Tramos, [[1000, 61000]], "la pantalla ve el intervalo del otro");
  assert.deepEqual(out.crono.activos[D2], { ancla: 1000, paso: 3 }, "la sesión propia (D2) sigue intacta");
  assert.deepEqual(out.crono.activos[D1], { ancla: 61000, paso: 4 }, "y la del otro, en su paso nuevo");
});

