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

/* Folio TERMINADO según la regla estricta (esquema.js:folioTerminado): pasos 1 a
   4 completos —incluido el motivo del Paso 3 cuando hay diferencia y AMBOS
   conteos del Paso 4— y `paso: 5`. Antes bastaba `recib` + `real`, y por eso un
   folio suspendido en el Paso 4 con solo `realPV` se colaba en el PDF. */
const folioCompleto = (over = {}) => ({
  folio: "A-1",
  proveedor: "ACME",
  email: "ana@ejemplo.mx",
  verificador: "beto@ejemplo.mx",
  fecha: "2026-10-20",
  paso: 5,
  partidas: [{ codigo: "C1", desc: "Pieza", fact: "10", recib: "8", realPV: "4", realBR: "4", real: "8", motivo: "Faltaron 2" }],
  ...over
});

/* Ayuda para las pruebas del Historial: un folio mínimo que SÍ está terminado
   (recepción conforme, con PV y BR, y en el Paso 5). `over` permite romper a
   propósito una condición y comprobar que el folio vuelve a «En captura». */
const terminado = (over = {}) => ({
  id: "t-ok",
  fecha: "2026-10-20",
  proveedor: "ACME",
  folio: "F-OK",
  paso: 5,
  partidas: [{ codigo: "C", desc: "Pieza", fact: "1", recib: "1", realPV: "1", realBR: "0", real: "1" }],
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

/* `completa` es AHORA la regla estricta real de esquema.js (folioTerminado), no
   una copia: las filas del Historial y las pruebas tienen que clasificar igual
   que la app. Antes el doble solo miraba `recib`/`real` y validaba un criterio
   que la app ya no usa.
   El módulo se carga con import() (es ESM) y este archivo es CommonJS, así que
   no hay `await` de nivel superior: `ESQ` se resuelve en la primera prueba y a
   partir de ahí queda disponible para todas (las pruebas de node:test corren en
   orden dentro del archivo). */
let ESQ = null;
async function esq() {
  if (!ESQ) ESQ = await cargar("esquema.js");
  return ESQ;
}
const deps = {
  esc: (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])),
  completa: (a) => ESQ.folioTerminado(a),
  avance: (a, o) => ESQ.barraAvanceHTML(a, o),
  resumen: () => ({ hall: 2 }),
  ultimo: 5,
  num: (v) => (v === "" || v == null ? null : Number(v))
};

test("historial.js: escapa los datos y pinta los botones por fila", async () => {
  await esq();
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
  await esq();
  const { cuerpoHistorial, cuentaBuscador, reabrible } = await cargar("historial.js");
  const enCaptura = [{ id: "c1", fecha: "2026-10-20", folio: "F1", proveedor: "P", paso: 2, partidas: [{ codigo: "C", recib: "", real: "" }] }];
  const terminadas = [terminado({ id: "t1", fecha: "2026-10-19", folio: "F2", proveedor: "P" })];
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

/* ============ Regla estricta: En captura vs Terminadas ============
   Reporte real: al suspender un conteo en el Paso 4 con solo `realPV` capturado
   (o sin avanzar al Paso 5), el folio brincaba a «Terminadas» y su botón PDF se
   habilitaba. La causa era `completa(a)`, que miraba `p.recib !== "" &&
   p.real !== ""` y `real` se calcula con UNA sola división. */

test("folioTerminado(): un folio en Paso 4 con realPV lleno y realBR vacío sigue En captura", async () => {
  const { folioTerminado } = await esq();
  const a = {
    fecha: "2026-10-20", proveedor: "ACME", folio: "F-4", paso: 4,
    partidas: [{ codigo: "C1", desc: "Pieza", fact: "10", recib: "8", motivo: "Faltaron 2",
      realPV: "4", realBR: "", real: "4" }]
  };
  assert.equal(folioTerminado(a), false,
    "con realBR vacío el Paso 4 está incompleto: el folio NO está terminado aunque `real` tenga valor");
  /* Con los DOS conteos pero sin llegar al Paso 5, tampoco: es el «retroceso
     temporal» de un folio que se reabre para corregir algo. */
  a.partidas[0].realBR = "6";
  a.partidas[0].real = "10";
  assert.equal(folioTerminado(a), false, "todo capturado pero en el Paso 4 → En captura");
  a.paso = 5;
  assert.equal(folioTerminado(a), true, "con todo completo y en el Paso 5 → Terminada");
});

test("folioTerminado(): exige el motivo del Paso 3 cuando hay diferencia", async () => {
  const { folioTerminado } = await esq();
  const base = { fecha: "2026-10-20", proveedor: "ACME", folio: "F-3", paso: 5 };
  const sinMotivo = { ...base, partidas: [{ codigo: "C1", desc: "P", fact: "10", recib: "8", realPV: "4", realBR: "4", real: "8" }] };
  assert.equal(folioTerminado(sinMotivo), false, "faltante sin motivo → sigue En captura");
  const conMotivo = { ...base, partidas: [{ ...sinMotivo.partidas[0], motivo: "Faltaron 2" }] };
  assert.equal(folioTerminado(conMotivo), true, "con el motivo capturado sí está terminada");
  /* Si la partida cuadra, el motivo no hace falta. */
  const cuadra = { ...base, partidas: [{ codigo: "C1", desc: "P", fact: "10", recib: "10", realPV: "5", realBR: "5", real: "10" }] };
  assert.equal(folioTerminado(cuadra), true, "una partida conforme no pide motivo");
});

test("folioTerminado(): la cabecera y las partidas del Paso 1 y 2 también cuentan", async () => {
  const { folioTerminado } = await esq();
  const bueno = terminado();
  assert.equal(folioTerminado(bueno), true, "el fixture base está terminado");
  assert.equal(folioTerminado({ ...bueno, folio: "" }), false, "sin folio no está terminado (Paso 1)");
  assert.equal(folioTerminado({ ...bueno, proveedor: "  " }), false, "sin proveedor no está terminado (Paso 1)");
  assert.equal(folioTerminado({ ...bueno, fecha: "2026-13-45" }), false, "con fecha inválida no está terminado");
  assert.equal(folioTerminado({ ...bueno, partidas: [] }), false, "sin partidas no está terminado (Paso 2)");
  assert.equal(folioTerminado({ ...bueno, partidas: [{ ...bueno.partidas[0], fact: "0" }] }), false,
    "con cantidad facturada 0 no está terminado (Paso 2)");
  assert.equal(folioTerminado({ ...bueno, partidas: [{ ...bueno.partidas[0], recib: "" }] }), false,
    "sin lo recibido no está terminado (Paso 3)");
  assert.equal(folioTerminado(null), false, "un documento nulo no está terminado");
});

test("avanceFolio(): nunca llega al 100 % mientras falte algo (tope 99)", async () => {
  const { avanceFolio } = await esq();
  /* Casi todo capturado: cabecera completa, partida con código/desc/fact, recib
     y PV… solo falta BR y el Paso 5. El redondeo podría dar 100, pero el candado
     lo topa en 99. */
  const casi = {
    fecha: "2026-10-20", proveedor: "ACME", folio: "F-9", paso: 4,
    partidas: [{ codigo: "C1", desc: "Pieza", fact: "1", recib: "1", realPV: "1", realBR: "", real: "1" }]
  };
  const av = avanceFolio(casi);
  assert.equal(av.terminado, false);
  assert.ok(av.porcentaje <= 99, "sin realBR el porcentaje se topa en 99: " + av.porcentaje);
  assert.notEqual(av.porcentaje, 100, "el candado anti-falsos 100 % impide llegar a 100");
  assert.notEqual(av.color, "verde", "el verde está reservado al 100 % real: " + av.color);

  /* Con BR pero sin llegar al Paso 5 tampoco hay 100. */
  casi.partidas[0].realBR = "0";
  casi.partidas[0].real = "1";
  assert.ok(avanceFolio(casi).porcentaje <= 99, "todo capturado pero en el Paso 4 → tope 99");
  /* Al llegar al Paso 5 con todo completo, sí: 100 y verde. */
  casi.paso = 5;
  const fin = avanceFolio(casi);
  assert.equal(fin.porcentaje, 100, "terminado y en el Paso 5 → 100 %");
  assert.equal(fin.color, "verde");
  assert.equal(fin.terminado, true);
});

test("avanceFolio(): el avance es granular por campo y por división (PV y BR)", async () => {
  const { avanceFolio } = await esq();
  const vacio = { fecha: "", proveedor: "", folio: "", paso: 1, partidas: [{ codigo: "", desc: "", fact: "", recib: "", realPV: "", realBR: "" }] };
  const p0 = avanceFolio(vacio).porcentaje;
  /* Capturar SOLO el PV (sin BR) tiene que mover la barra, pero mucho menos que
     capturar las dos divisiones: así se ve el avance real sin saltar al 100 %. */
  const soloPV = { ...vacio, fecha: "2026-10-20", proveedor: "ACME", folio: "F-1", paso: 4,
    partidas: [{ codigo: "C1", desc: "Pieza", fact: "10", recib: "10", realPV: "7", realBR: "", real: "7" }] };
  const conBR = { ...soloPV, partidas: [{ ...soloPV.partidas[0], realBR: "3", real: "10" }] };
  const a = avanceFolio(soloPV).porcentaje;
  const b = avanceFolio(conBR).porcentaje;
  assert.ok(a > p0, "capturar datos sube el porcentaje (" + p0 + " → " + a + ")");
  assert.ok(b > a, "capturar BR sube el porcentaje (" + a + " → " + b + ")");
  assert.ok(a < 100 && b < 100, "ninguno llega al 100 % antes del Paso 5 (" + a + ", " + b + ")");
  /* El denominador no cambia al capturar: el avance es continuo y monótono. */
  assert.equal(avanceFolio(soloPV).total, avanceFolio(conBR).total,
    "el total de casillas no cambia al capturar (el avance es monótono)");
});
test("avanceFolio(): con los pasos 1–4 al 100 % y en el Paso 4 el avance es alto (≥ 90) pero no 100", async () => {
  /* Reporte real: el denominador sumaba 8 casillas por partida cuando solo hay 6
     exigibles (7 con diferencia). Un folio con TODO capturado en el Paso 4 se
     quedaba en 75–83 % y saltaba de golpe al 100 % al llegar al Paso 5. Ahora la
     correspondencia es 1 a 1: solo falta la casilla del cierre del ciclo. */
  const { avanceFolio, casillasPartida } = await esq();

  /* (a) 1 partida CUADRADA (sin diferencia): 6 casillas + cabecera + cierre. */
  const cuadrado = {
    fecha: "2026-10-20", proveedor: "ACME", folio: "F-1", paso: 4,
    partidas: [{ codigo: "C1", desc: "Pieza", fact: "10", recib: "10", realPV: "7", realBR: "3", real: "10" }]
  };
  const a = avanceFolio(cuadrado);
  assert.equal(casillasPartida(cuadrado.partidas[0]), 6, "una partida que cuadra exige 6 casillas");
  assert.equal(a.terminado, false, "sigue en el Paso 4: no está terminada");
  assert.ok(a.porcentaje >= 90 && a.porcentaje <= 99,
    "el avance real es alto (≥ 90 % y ≤ 99 %), no 75–83 %: " + a.porcentaje + " %");
  assert.equal(a.color, "amarillo", "con el candado anti-100 % se queda en ámbar: " + a.color);
  /* Correspondencia 1 a 1: solo falta la casilla del cierre del ciclo. */
  assert.equal(a.total - a.hechos, 1, "solo falta la casilla del cierre (Paso 5): " + a.hechos + "/" + a.total);

  /* (b) Varias partidas cuadradas: mismas cuentas, mismo comportamiento. */
  const varias = {
    fecha: "2026-10-20", proveedor: "ACME", folio: "F-3", paso: 4,
    partidas: [
      { codigo: "A", desc: "a", fact: "5", recib: "5", realPV: "3", realBR: "2", real: "5" },
      { codigo: "B", desc: "b", fact: "7", recib: "7", realPV: "4", realBR: "3", real: "7" },
      { codigo: "C", desc: "c", fact: "9", recib: "9", realPV: "5", realBR: "4", real: "9" }
    ]
  };
  const b = avanceFolio(varias);
  assert.ok(b.porcentaje >= 90 && b.porcentaje <= 99,
    "con 3 partidas cuadradas también ≥ 90 % y ≤ 99 %: " + b.porcentaje + " %");
  assert.equal(b.color, "amarillo");
  assert.equal(b.total - b.hechos, 1, "solo falta el cierre: " + b.hechos + "/" + b.total);

  /* (c) Con diferencia se exige el motivo: 7 casillas, y el 100 % de los pasos
     1–4 tampoco toca el 100 %. */
  const conDif = {
    fecha: "2026-10-20", proveedor: "ACME", folio: "F-2", paso: 4,
    partidas: [{ codigo: "C1", desc: "Pieza", fact: "10", recib: "8", motivo: "Faltaron 2", realPV: "4", realBR: "4", real: "8" }]
  };
  assert.equal(casillasPartida(conDif.partidas[0]), 7, "con diferencia exige 7 casillas (incluye el motivo)");
  const c = avanceFolio(conDif);
  assert.ok(c.porcentaje >= 90 && c.porcentaje <= 99,
    "con diferencia también ≥ 90 % y ≤ 99 %: " + c.porcentaje + " %");
  assert.equal(c.color, "amarillo");
  assert.equal(c.total - c.hechos, 1, "solo falta el cierre: " + c.hechos + "/" + c.total);

  /* (d) Y el 100 % verde llega SOLO al cerrar el Paso 5. */
  for (const d of [cuadrado, varias, conDif]) {
    const fin = avanceFolio({ ...d, paso: 5 });
    assert.equal(fin.porcentaje, 100, "en el Paso 5 con todo capturado → 100 %");
    assert.equal(fin.color, "verde", "y el verde es exclusivo del 100 %");
    assert.equal(fin.terminado, true);
  }
});



test("avanceFolio(): semáforo rojo 0–49, amarillo 50–99 y verde SOLO en 100", async () => {
  const { colorAvance, avanceFolio } = await esq();
  for (let p = 0; p <= 49; p++) assert.equal(colorAvance(p), "rojo", p + " % debe ser rojo");
  for (let p = 50; p <= 99; p++) assert.equal(colorAvance(p), "amarillo", p + " % debe ser amarillo");
  assert.equal(colorAvance(100), "verde", "100 % es el único valor verde");
  assert.equal(colorAvance(NaN), "rojo", "un valor no numérico no puede salir verde");
  /* Y el porcentaje que devuelve avanceFolio() nunca es verde si no terminó. */
  const enCurso = { fecha: "2026-10-20", proveedor: "ACME", folio: "F-1", paso: 3,
    partidas: [{ codigo: "C1", desc: "P", fact: "1", recib: "1", realPV: "", realBR: "", real: "" }] };
  assert.notEqual(avanceFolio(enCurso).color, "verde", "un folio en curso no puede salir en verde");
});

test("barraAvanceHTML(): <progress> con semáforo, sin style=\"...\" inline (CSP)", async () => {
  const { barraAvanceHTML, avanceFolio } = await esq();
  const enCurso = { fecha: "2026-10-20", proveedor: "ACME", folio: "F-1", paso: 2,
    partidas: [{ codigo: "C1", desc: "P", fact: "5", recib: "", realPV: "", realBR: "", real: "" }] };
  const html = barraAvanceHTML(enCurso, { etiqueta: "Avance del folio" });
  assert.ok(!/\sstyle=/i.test(html), "la CSP prohíbe style=\"...\" inline: " + html);
  assert.match(html, /<progress class="barra-avance sem-(rojo|amarillo)"/, "usa <progress> con la clase del semáforo");
  assert.match(html, /max="100"/, "el máximo es 100");
  assert.match(html, new RegExp('value="' + avanceFolio(enCurso).porcentaje + '"'), "el value es el porcentaje calculado");
  assert.match(html, /aria-label="Avance del folio: \d+ %"/, "lleva aria-label con el porcentaje");
  assert.match(html, /\d+ %<\/span>/, "muestra el porcentaje como texto visible");
  /* Terminado: value 100 y clase verde. */
  const fin = barraAvanceHTML(terminado(), { etiqueta: "Avance del folio terminado" });
  assert.match(fin, /<progress class="barra-avance sem-verde" max="100" value="100"/);
  assert.match(fin, /100 %/);
});

test("historial.js: la barra de avance va en la celda de Folio, en captura y terminadas", async () => {
  await esq();
  const { filasHistorial } = await cargar("historial.js");
  const enCaptura = { id: "c1", fecha: "2026-10-20", folio: "F1", proveedor: "P", paso: 4,
    partidas: [{ codigo: "C", desc: "P", fact: "10", recib: "8", motivo: "x", realPV: "4", realBR: "", real: "4" }] };
  const fin = terminado({ id: "t1", folio: "F2" });
  const html = filasHistorial([enCaptura, fin], deps);
  /* Dos barras: una por fila (la sección En captura y la de Terminadas). */
  const barras = [...html.matchAll(/<progress class="barra-avance sem-(\w+)"[^>]*value="(\d+)"/g)];
  assert.equal(barras.length, 2, "hay una barra por fila: " + barras.length);
  assert.notEqual(barras[0][2], "100", "el folio en captura no muestra 100 %: " + barras[0][2]);
  assert.equal(barras[0][1], "amarillo", "el folio en captura (tope 99) va en ámbar");
  assert.equal(barras[1][2], "100", "el folio terminado muestra 100 %");
  assert.equal(barras[1][1], "verde", "el folio terminado va en verde");
  /* La barra vive DENTRO de la celda de Folio (sin columna nueva). */
  assert.match(html, /<td><div class="celda-folio">F1<span class="avance">En captura · Paso 4<\/span><span class="prog"/);
  assert.match(html, /<td><div class="celda-folio">F2<span class="avance avance-fin">Terminada<\/span><span class="prog"/);
  /* No se agregó ninguna columna: siguen los 6 <td> de siempre por fila. */
  const primeraFila = html.slice(0, html.indexOf("</tr>"));
  assert.equal((primeraFila.match(/<td/g) || []).length, 6, "la fila mantiene sus 6 celdas");
  assert.ok(!/\sstyle=/i.test(html), "la tabla no usa style=\"...\" inline (CSP)");
});

test("historial.js: el PDF de un folio en captura sigue deshabilitado y no entra al reporte", async () => {
  await esq();
  const { filasHistorial } = await cargar("historial.js");
  const { generarReporte, completaParaReporte } = await cargar("reporte.js");
  /* Folio suspendido en el Paso 4 con solo PV: NO está terminado. */
  const suspendido = { id: "s1", fecha: "2026-10-20", folio: "F-SUSP", proveedor: "P", paso: 4,
    partidas: [{ codigo: "C", desc: "P", fact: "10", recib: "8", motivo: "faltó", realPV: "4", realBR: "", real: "4" }] };
  const html = filasHistorial([suspendido], deps);
  assert.match(html, /data-pdf="s1" disabled/, "su botón PDF sigue deshabilitado");
  assert.match(html, /En captura · Paso 4/, "la etiqueta lo marca como En captura");
  assert.match(html, /data-open="s1">Reanudar<\/button>/, "se ofrece Reanudar, no Abrir");
  /* Y no entra al PDF del día: generarReporte lo filtra y, si es el único, lanza. */
  assert.equal(completaParaReporte(suspendido), false);
  assert.throws(() => generarReporte([suspendido], "Reporte del día", () => ({})),
    /No hay auditorías completas/, "un folio en captura no entra al PDF del día");
  /* En cambio, junto a un folio terminado, el PDF sí se genera (solo con el útil). */
  const ok = terminado({ id: "t1", folio: "F-OK" });
  const { doc } = generarReporte([suspendido, ok], "Reporte del día", () => ({ save() {}, output: () => null }));
  assert.ok(doc, "el folio terminado sí produce el PDF");
});

test("retroceso temporal: un folio terminado que vuelve al Paso 4 regresa a En captura", async () => {
  const { filasHistorial } = await cargar("historial.js");
  const { folioTerminado, avanceFolio } = await esq();
  const final = terminado({ id: "r1", folio: "F-RETRO" });
  assert.equal(folioTerminado(final), true, "en el Paso 5 con todo completo está terminada");
  const htmlFin = filasHistorial([final], deps);
  assert.match(htmlFin, /Terminada/, "la etiqueta dice Terminada");
  assert.ok(!/data-pdf="r1" disabled/.test(htmlFin), "su botón PDF está habilitado");
  /* El usuario la abre y regresa al Paso 4 (o al 3, 2 o 1) para corregir algo. */
  for (const paso of [4, 3, 2, 1]) {
    const editando = { ...final, paso };
    assert.equal(folioTerminado(editando), false, "en el Paso " + paso + " vuelve a contar como En captura");
    const htmlEdit = filasHistorial([editando], deps);
    assert.match(htmlEdit, new RegExp("En captura · Paso " + paso), "la etiqueta vuelve a En captura · Paso " + paso);
    assert.match(htmlEdit, /data-pdf="r1" disabled/, "y su botón PDF se deshabilita mientras edita");
    assert.ok(avanceFolio(editando).porcentaje < 100, "la barra deja de estar al 100 %: " + avanceFolio(editando).porcentaje);
  }
  /* Al volver al Paso 5 con todo completo, regresa a Terminadas. */
  const otraVez = { ...final, paso: 5 };
  assert.equal(folioTerminado(otraVez), true, "de vuelta en el Paso 5 vuelve a estar terminada");
  assert.match(filasHistorial([otraVez], deps), /Terminada/);
  assert.equal(avanceFolio(otraVez).porcentaje, 100);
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
  /* ACTUALIZADO (usuario único): el borrado ya NO distingue autor ni lista de
     gerencia. El usuario autorizado (refaccionariahepa@gmail.com) puede borrar
     CUALQUIER folio, y `activo()` ya exige ese correo, así que la regla es
     simplemente `if activo()`. */
  assert.match(reglas, /allow delete: if activo\(\);/,
    "el usuario autorizado debe poder borrar cualquier folio");
  assert.ok(!/esDeLaLista/.test(reglas), "la lista de gerencia ya no debe existir en las reglas");
  /* El correo antiguo puede mencionarse en los COMENTARIOS (explican por qué se
     retiró y qué se debe limpiar en Firebase Console), pero NO en una regla: se
     comprueba sobre el texto sin comentarios. */
  const sinComentarios = REGLAS.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
  assert.ok(!/c\.moralesm1997@gmail\.com/.test(sinComentarios),
    "la cuenta antigua no debe aparecer en ninguna regla activa");
  assert.ok(!/moralesm1997/.test(sinComentarios),
    "ninguna variante de la cuenta antigua debe quedar autorizada en las reglas");
});

test("el correo autorizado coincide en firestore.rules y app.js (usuario único)", async () => {
  /* Las reglas no pueden importar JavaScript: el correo vive escrito en los dos
     archivos y esta prueba impide que se separen (si uno cambia sin el otro, la
     interfaz avisaría de un acceso que el servidor permite, o al contrario). */
  const reglas = REGLAS.replace(/\s+/g, " ");
  const correoReglas = (reglas.match(/request\.auth\.token\.email == '([^']+)'/) || [])[1];
  assert.ok(correoReglas, "firestore.rules debe declarar el correo autorizado en esUsuarioAutorizado()");

  const app = fs.readFileSync(path.join(RAIZ, "app.js"), "utf8");
  const correoApp = (app.match(/const CORREO_AUTORIZADO = "([^"]+)"/) || [])[1];
  assert.ok(correoApp, "app.js debe declarar CORREO_AUTORIZADO");

  assert.equal(correoReglas, correoApp,
    "el correo autorizado debe ser el MISMO en firestore.rules y app.js: " + correoReglas + " ≠ " + correoApp);
  assert.equal(correoReglas, "refaccionariahepa@gmail.com", "el único usuario habilitado es refaccionariahepa@gmail.com");

  /* El correo se exige DENTRO de activo(), que es la puerta de read/create/update
     y del borrado: así ninguna operación se libra de la comprobación. */
  assert.match(reglas, /function activo\(\) \{ return correoVerificado\(\) && esUsuarioAutorizado\(\)/,
    "activo() debe exigir el correo autorizado");
  /* El historial usa activo() en read y create, y su update/delete queda cerrado. */
  assert.match(reglas, /allow update, delete: if false;/,
    "el historial no se puede modificar ni borrar");
});

