/* ===========================================================================
 * tests/esquema.test.cjs — Contrato de datos y módulos puros relacionados.
 * ---------------------------------------------------------------------------
 * Comprueba, sin navegador ni emulador:
 *   1) Los TOPES de esquema.js coinciden con los que aplica firestore.rules
 *      (una sola fuente de verdad para cliente y servidor).
 *   2) hayDiferencia() (Paso 3: cuándo se exige el motivo) y el tope de 300 de
 *      motivo/comentario (Paso 4).
 *   3) depuracion.js: qué folio se elimina a la semana (Fase 4), incluido que
 *      firestore.rules use el MISMO criterio (7 días = 604800000 ms, paso 5).
 *   4) reporte.js: columnas del PDF, motivo/comentario en la columna de
 *      incidencia, filtrado de auditorías incompletas y nombre de archivo.
 *   5) historial.js: filas del historial escapadas, botones y contador.
 *
 * Corre con: node --test tests/esquema.test.cjs  (o `npm test`).
 * ======================================================================== */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const RAIZ = path.resolve(__dirname, "..");
const REGLAS = fs.readFileSync(path.join(RAIZ, "firestore.rules"), "utf8");

const cargar = (f) => import("../" + f);

/* ===================== 1) Topes alineados con las reglas ===================== */

test("los topes de esquema.js son los mismos que valida firestore.rules", async () => {
  const { MAX_PARTIDAS, TOPES } = await cargar("esquema.js");
  const reglas = REGLAS.replace(/\s+/g, " ");
  assert.match(reglas, new RegExp("ps\\.size\\(\\) <= " + MAX_PARTIDAS), "partidasValidas() debe usar MAX_PARTIDAS");
  assert.match(reglas, new RegExp("d\\.folio is string && d\\.folio\\.size\\(\\) <= " + TOPES.folio));
  assert.match(reglas, new RegExp("d\\.proveedor is string && d\\.proveedor\\.size\\(\\) <= " + TOPES.proveedor));
  assert.match(reglas, new RegExp("d\\.verificador is string && d\\.verificador\\.size\\(\\) <= " + TOPES.verificador));
  assert.match(reglas, new RegExp("d\\.id is string && d\\.id\\.size\\(\\) <= " + TOPES.id));
  assert.match(reglas, new RegExp("d\\.uid is string && d\\.uid\\.size\\(\\) <= " + TOPES.uid));
  assert.match(reglas, new RegExp("d\\.email is string && d\\.email\\.size\\(\\) <= " + TOPES.email));
});

test("los topes por partida (codigo 60, desc 300, motivo y comentario 300)", async () => {
  const { TOPES, TEXTOS_PARTIDA } = await cargar("esquema.js");
  assert.equal(TOPES.codigo, 60);
  assert.equal(TOPES.desc, 300);
  assert.equal(TOPES.cantidad, 12, "las cantidades deben ser texto de hasta 12 caracteres");
  assert.deepEqual(TEXTOS_PARTIDA, { motivo: 300, comentario: 300 });
});

/* ===================== 2) Paso 3 y Paso 4 ===================== */

test("hayDiferencia() decide cuándo se exige el motivo (Paso 3)", async () => {
  const { hayDiferencia } = await cargar("esquema.js");
  assert.equal(hayDiferencia({ fact: "10", recib: "10" }), false, "si cuadra, no hay diferencia");
  assert.equal(hayDiferencia({ fact: "10", recib: "8" }), true, "faltante");
  assert.equal(hayDiferencia({ fact: "10", recib: "12" }), true, "sobrante");
  assert.equal(hayDiferencia({ fact: "10", recib: "" }), false, "sin capturar lo recibido no se sabe");
  assert.equal(hayDiferencia({ fact: "10" }), false);
  assert.equal(hayDiferencia(null), false);
});

test("motivoVisible()/motivoVigente(): el motivo solo existe si HAY diferencia", async () => {
  const { motivoVisible, motivoVigente } = await cargar("esquema.js");
  /* La caja del motivo del Paso 3 se muestra SOLO con diferencia: mientras `recib`
     esté vacío o `fact === recib`, no aparece. */
  assert.equal(motivoVisible({ fact: "10", recib: "" }), false, "sin recibir → oculto");
  assert.equal(motivoVisible({ fact: "10", recib: "10" }), false, "cuadra → oculto");
  assert.equal(motivoVisible({ fact: "10", recib: "8" }), true, "faltante → visible");
  assert.equal(motivoVisible({ fact: "10", recib: "12" }), true, "sobrante → visible");
  assert.equal(motivoVisible(null), false);

  /* `motivoVigente` decide qué texto se conserva: con la partida ya cuadrada, un
     motivo escrito antes NO debe salir en el resumen ni en el PDF. */
  assert.equal(motivoVigente({ fact: "10", recib: "8", motivo: "Faltaron 2" }), "Faltaron 2",
    "con diferencia se conserva lo escrito");
  assert.equal(motivoVigente({ fact: "10", recib: "10", motivo: "Faltaron 2" }), "",
    "sin diferencia el motivo residual desaparece (ni PDF ni resumen)");
  assert.equal(motivoVigente({ fact: "10", recib: "", motivo: "x" }), "",
    "sin `recib` tampoco se muestra un motivo");
  assert.equal(motivoVigente(null), "");
});

test("tieneComentario() no depende de ninguna diferencia (Paso 4)", async () => {
  const { tieneComentario } = await cargar("esquema.js");
  assert.equal(tieneComentario({ comentario: "Revisar" }), true);
  assert.equal(tieneComentario({ comentario: "   " }), false, "solo espacios = sin comentario");
  assert.equal(tieneComentario({ comentario: "" }), false);
  assert.equal(tieneComentario({}), false);
  assert.equal(tieneComentario(null), false);
});

test("textoLimitado() recorta a 300 y no toca lo que cabe", async () => {
  const { textoLimitado } = await cargar("esquema.js");
  assert.equal(textoLimitado("x".repeat(400), 300).length, 300);
  assert.equal(textoLimitado("motivo corto", 300), "motivo corto");
  assert.equal(textoLimitado(null, 300), "");
});

test("textosPartidaValidos() acepta documentos viejos y rechaza textos largos", async () => {
  const { textosPartidaValidos } = await cargar("esquema.js");
  assert.equal(textosPartidaValidos({ codigo: "A1" }), true, "sin motivo/comentario es válido (documento viejo)");
  assert.equal(textosPartidaValidos({ motivo: "", comentario: "" }), true);
  assert.equal(textosPartidaValidos({ motivo: "x".repeat(301) }), false);
  assert.equal(textosPartidaValidos({ comentario: "y".repeat(301) }), false);
  assert.equal(textosPartidaValidos({ motivo: 12 }), false, "debe ser texto");
});

/* ===================== 4) Reporte PDF ===================== */

/* Un día en ms (lo usan las pruebas de purga, más abajo). */
const DIA = 24 * 60 * 60 * 1000;

/* jsPDF falso mínimo: registra tablas. */
function jsPdfFalso() {
  const spy = { tablas: [], paginas: 1 };
  const JsPDF = function () {
    return {
      internal: { pageSize: { getWidth: () => 612, getHeight: () => 792 } },
      lastAutoTable: { finalY: 100 },
      setFillColor() {}, rect() {}, setTextColor() {}, setFont() {}, setFontSize() {},
      setDrawColor() {}, line() {}, setPage() {}, text() {},
      addPage() { spy.paginas++; },
      getNumberOfPages: () => spy.paginas,
      autoTable: (o) => { spy.tablas.push({ head: o.head[0], body: o.body }); },
      save() {},
      output: () => new Uint8Array(0)
    };
  };
  JsPDF.API = { autoTable: true };
  return { jsPDF: JsPDF, spy };
}

const folioCompleto = (over = {}) => ({
  folio: "A-1",
  proveedor: "ACME",
  email: "ana@ejemplo.mx",
  verificador: "beto@ejemplo.mx",
  fecha: "2026-10-20",
  partidas: [{ codigo: "C1", desc: "Pieza", fact: "10", recib: "8", realPV: "4", realBR: "4", real: "8" }],
  ...over
});

test("reporte.js: la tabla incluye la columna de incidencia con motivo y comentario", async () => {
  const { generarReporte, dibujarReporte } = await cargar("reporte.js");
  const { jsPDF, spy } = jsPdfFalso();
  const folio = folioCompleto({
    partidas: [{
      codigo: "C1", desc: "Pieza", fact: "10", recib: "8", realPV: "4", realBR: "4", real: "8",
      motivo: "Faltó una caja", comentario: "Avisar al proveedor"
    }]
  });
  const { doc, nombre } = generarReporte([folio], "Prueba", (utiles, tit, d) => {
    const pdf = d || new jsPDF({ unit: "pt", format: "letter" });
    dibujarReporte(utiles, tit, pdf);
    return pdf;
  });
  assert.ok(doc, "devuelve el documento jsPDF");
  assert.equal(nombre, "hallazgos_folio_A-1_2026-10-20.pdf");
  const tabla = spy.tablas[0];
  assert.equal(tabla.head.length, 10);
  assert.equal(tabla.head[9], "Incidencia / comentario");
  assert.match(tabla.body[0][9], /Motivo: Faltó una caja/);
  assert.match(tabla.body[0][9], /Comentario: Avisar al proveedor/);
});

test("reporte.js: no imprime un motivo residual si la partida ya cuadra", async () => {
  /* Si el usuario corrigió lo recibido y la partida quedó igual a lo facturado, el
     motivo escrito antes ya no describe ninguna incidencia: no debe salir en el PDF
     (mismo criterio que esquema.js:motivoVigente y la pantalla del Paso 5). */
  const { notaDePartida } = await cargar("reporte.js");
  assert.equal(
    notaDePartida({ fact: "10", recib: "8", motivo: "Faltaron 2" }),
    "Motivo: Faltaron 2",
    "con diferencia el motivo sí se imprime");
  assert.equal(
    notaDePartida({ fact: "10", recib: "10", motivo: "Faltaron 2" }),
    "",
    "con la partida cuadrada el motivo residual desaparece del PDF");
  assert.equal(
    notaDePartida({ fact: "10", recib: "10", motivo: "Faltaron 2", comentario: "Revisar" }),
    "Comentario: Revisar",
    "el comentario del artículo se conserva aunque la partida cuadre");
});

test("reporte.js: se niega a reportar auditorías incompletas", async () => {
  const { generarReporte } = await cargar("reporte.js");
  assert.throws(
    () => generarReporte([folioCompleto({ partidas: [{ codigo: "C1", fact: "1", recib: "", real: "" }] })], "x", () => ({})),
    /No hay auditorías completas/,
    "una auditoría en captura no debe producir un PDF con cifras engañosas"
  );
});

/* ===================== 5) Historial ===================== */

const deps = {
  esc: (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])),
  completa: (a) => Array.isArray(a.partidas) && a.partidas.length > 0 && a.partidas.every((p) => p.recib !== "" && p.real !== ""),
  resumen: () => ({ hall: 2 }),
  ultimo: 5,
  num: (v) => (v === "" || v == null ? null : Number(v))
};

test("historial.js: escapa los datos y pinta los botones por fila", async () => {
  const { filasHistorial } = await cargar("historial.js");
  const html = filasHistorial([{
    id: "a1", fecha: "2026-10-20", email: "ana@ejemplo.mx", folio: "<script>", proveedor: "ACME",
    paso: 3, partidas: [{ codigo: "C", recib: "", real: "" }]
  }], deps);
  assert.ok(!/<script>/.test(html), "el folio con HTML se escapa: " + html);
  assert.match(html, /En captura · Paso 3/);
  assert.match(html, /data-open="a1"/);
  assert.match(html, /data-pdf="a1" disabled/);
  assert.match(html, /data-hist="a1"/);
  assert.match(html, /data-rm="a1"/);
});

test("historial.js: cuerpoHistorial separa en captura y terminadas, y cuenta", async () => {
  const { cuerpoHistorial, cuentaBuscador, reabrible } = await cargar("historial.js");
  const enCaptura = [{ id: "c1", fecha: "2026-10-20", folio: "F1", proveedor: "P", paso: 2, partidas: [{ codigo: "C", recib: "", real: "" }] }];
  const terminadas = [{ id: "t1", fecha: "2026-10-19", folio: "F2", proveedor: "P", partidas: [{ codigo: "C", recib: "1", real: "1" }] }];
  const filtrado = [...enCaptura, ...terminadas].map((registro) => ({ registro, partidas: [] }));
  const { html, mapa } = cuerpoHistorial(filtrado, enCaptura, terminadas, deps);
  assert.match(html, /En captura — retómalas donde las dejaste \(1\)/);
  assert.match(html, /Terminadas \(1\)/);
  assert.equal(mapa.size, 0, "sin partidas coincidentes no hay fila extra");
  const vacio = cuerpoHistorial([], enCaptura, terminadas, deps);
  assert.match(vacio.html, /Ningún registro coincide/);
  assert.deepEqual(cuentaBuscador("acme", 2, 5), { texto: "2 de 5 registros", limpiarVisible: true });
  assert.deepEqual(cuentaBuscador("", 5, 5), { texto: "", limpiarVisible: false });
  assert.equal(reabrible(enCaptura[0], "otro", deps), true, "un folio en captura con datos se puede retomar");
  assert.equal(reabrible(terminadas[0], "otro", deps), false, "una auditoría terminada se Abre, no se Reanuda");
});


test("esElegibleParaPurga(): solo folios finalizados y con una semana cumplida", async () => {
  const { esElegibleParaPurga, SEMANA_MS } = await cargar("depuracion.js");
  assert.equal(SEMANA_MS, 7 * DIA, "una semana = 7 días");
  const ahora = 100 * DIA; /* instante de referencia determinista */
  const base = { id: "a", paso: 5, creado: ahora - 60 * DIA };

  assert.equal(esElegibleParaPurga({ ...base, finalizadoEn: ahora - 8 * DIA }, ahora), true,
    "8 días desde que finalizó → se elimina");
  assert.equal(esElegibleParaPurga({ ...base, finalizadoEn: ahora - 3 * DIA }, ahora), false,
    "3 días desde que finalizó → se conserva");
  assert.equal(esElegibleParaPurga(base, ahora), true,
    "folio ATRASADO sin finalizadoEn: se mide por `creado` (60 días) → se elimina");
  assert.equal(esElegibleParaPurga({ ...base, paso: 4 }, ahora), false,
    "un folio que no llegó al Paso 5 no se purga nunca");
  assert.equal(esElegibleParaPurga({ id: "x", paso: 5 }, ahora), false,
    "sin creado ni finalizadoEn no se borra (no se puede saber su antigüedad)");
  assert.equal(esElegibleParaPurga({ ...base, finalizadoEn: ahora + DIA }, ahora), false,
    "una finalización en el futuro no cuenta");
});

test("esElegibleParaPurga() ignora diferencias, comentarios o quién lo creó", async () => {
  const { esElegibleParaPurga } = await cargar("depuracion.js");
  const ahora = 100 * DIA;
  const conTodo = {
    id: "a", paso: 5, creado: ahora - 30 * DIA, finalizadoEn: ahora - 20 * DIA,
    uid: "otro-usuario", email: "otro@ejemplo.com",
    partidas: [{ codigo: "A1", fact: "10", recib: "8", motivo: "Faltó", comentario: "Revisar" }]
  };
  assert.equal(esElegibleParaPurga(conTodo, ahora), true,
    "sin excepciones: se purga aunque tenga diferencias, incidencias o comentarios");
});

test("separarVencidos() reparte la lista sin perder folios", async () => {
  const { separarVencidos } = await cargar("depuracion.js");
  const ahora = 100 * DIA;
  const lista = [
    { id: "viejo", paso: 5, finalizadoEn: ahora - 10 * DIA },
    { id: "nuevo", paso: 5, finalizadoEn: ahora - 1 * DIA },
    { id: "captura", paso: 3, creado: ahora - 40 * DIA }
  ];
  const { vencidos, vigentes } = separarVencidos(lista, ahora);
  assert.deepEqual(vencidos.map((a) => a.id), ["viejo"]);
  assert.deepEqual(vigentes.map((a) => a.id), ["nuevo", "captura"]);
  assert.equal(vencidos.length + vigentes.length, lista.length, "ningún folio se pierde en el reparto");
});

test("firestore.rules usa el MISMO criterio de purga que depuracion.js", async () => {
  const { PASO_FINAL, SEMANA_MS } = await cargar("depuracion.js");
  const reglas = REGLAS.replace(/\s+/g, " ");
  assert.match(reglas, new RegExp("request\\.time\\.toMillis\\(\\) - finDeCiclo\\(resource\\.data\\) >= " + SEMANA_MS),
    "la regla de borrado de folios vencidos debe usar la misma ventana (604800000 ms)");
  assert.match(reglas, new RegExp("d\\.paso is int && d\\.paso >= " + PASO_FINAL),
    "el criterio de finalización (paso 5) debe coincidir");
  assert.match(reglas, /'finalizadoEn' in d/, "finalizadoEn debe ser la referencia cuando existe");
  assert.match(reglas, /: d\.creado/, "los folios atrasados se miden por `creado`");
  assert.match(reglas, /allow delete: if activo\(\) && \(esPropietario\(\) \|\| esDeLaLista\(\) \|\| folioVencido\(\)\)/,
    "el borrado de un folio vencido debe permitirse a cualquier usuario activo");
});

