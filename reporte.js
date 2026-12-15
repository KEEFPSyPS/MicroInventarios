/* ===========================================================================
 * reporte.js — Generación del PDF de hallazgos (módulo SIN DOM ni red directa).
 * ---------------------------------------------------------------------------
 * Extraído de app.js (auditoría 2026-10-17, R5) para poder probarlo sin
 * navegador: recibe las auditorías, una función de dibujo que inyecta app.js y
 * devuelve el documento jsPDF junto con el nombre de archivo sugerido.
 *
 * Si se omite `dibujar`, el módulo crea su propio jsPDF con `window.jspdf` y
 * `window.jspdf.jsPDF.API.autoTable` (los scripts de cdnjs de index.html). Los
 * tests le pasan un doble, así que NO necesitan cargar las librerías reales.
 *
 * Estructura del reporte (sin tablas resumen, decisión del 2026-10):
 *   encabezado oscuro + título · por folio: línea de identificación, tabla de
 *   artículos (con el motivo de la incidencia y el comentario cuando existen) y
 *   líneas de firma · numeración de páginas al pie.
 * ======================================================================== */

/* El criterio de «folio terminado» (pasos 1–4 + haber llegado al Paso 5) vive en
   esquema.js y lo comparten app.js, el Historial, el PDF y las pruebas. */
import { folioTerminado } from "./esquema.js";
/* Cronómetro de conteo (Fase 2): texto de los tiempos por folio (Paso 3, Paso 4
   y total) o "Sin registro" en folios anteriores. Ver crono.js. */
import { tieneCrono, formatearMs, msPaso, msTotal } from "./crono.js";

/* Estilos de jsPDF para no repetir números mágicos en cada llamada. */
const M = 40;                      /* margen */
const COLOR_TINTA = [27, 36, 48];
const COLOR_CABECERA_TABLA = [31, 92, 122];
const COLOR_HALLAZGO = [251, 234, 229];
const COLOR_PIE = [93, 107, 120];

/* ¿La auditoría se puede reportar? Solo las TERMINADAS: un documento a medias
   produciría un PDF con cifras engañosas.
   El criterio es el MISMO que el resto de la app (`folioTerminado` de
   esquema.js): pasos 1–4 completos y haber llegado al Paso 5. Antes se replicaba
   aquí `completa()` mirando solo `recib` y `real`, y como `real` se calcula con
   una sola de las dos divisiones del conteo, un folio suspendido en el Paso 4
   con `realPV` y sin `realBR` se colaba en el PDF del día. */
export function completaParaReporte(a) {
  return folioTerminado(a);
}

/* Signo explícito para las diferencias (+2 / -1 / 0). */
const fmtDif = (n) => (n > 0 ? "+" + n : String(n));

/* Diferencia de recepción: recibido − facturado. */
function dRPartida(p) {
  const num = (v) => (v === "" || v == null ? null : Number(v));
  return num(p.recib) - num(p.fact);
}

/* Texto de resultado de una partida (Conforme / Faltante / Sobrante). */
function resultadoPartida(p) {
  const r = dRPartida(p);
  const t = [];
  if (r < 0) t.push("Faltante en recepción");
  if (r > 0) t.push("Sobrante en recepción");
  return t.length ? t.join(" / ") : "Conforme";
}

/* Motivo y comentario del artículo en una sola celda legible. Devuelve "" si la
   partida no tiene ninguno (documentos viejos), para no ensuciar la tabla.
   El MOTIVO solo se imprime si la partida de verdad NO cuadra: si el usuario
   corrigió lo recibido y quedó igual a lo facturado, el motivo viejo ya no
   describe ninguna incidencia y no debe salir en el PDF (mismo criterio que
   esquema.js:motivoVigente y que la pantalla del Paso 5). */
export function notaDePartida(p) {
  const cuadra = (() => {
    const num = (v) => (v === "" || v == null ? null : Number(v));
    const fact = num(p && p.fact);
    const recib = num(p && p.recib);
    if (fact == null || recib == null) return true;   /* sin capturar: no hay incidencia */
    return fact === recib;
  })();
  const motivo = cuadra ? "" : String((p && p.motivo) || "").trim();
  const comentario = String((p && p.comentario) || "").trim();
  if (!motivo && !comentario) return "";
  const partes = [];
  if (motivo) partes.push("Motivo: " + motivo);
  if (comentario) partes.push("Comentario: " + comentario);
  return partes.join("\n");
}

/* Texto del cronómetro para un folio (arriba de la tabla de artículos en el PDF):
   "Tiempo: Paso 3 X · Paso 4 Y · Total Z", o "Tiempo: Sin registro" en folios
   anteriores que no tienen datos de cronómetro. Se congela el tramo activo (si
   lo hay) con `ahora` para que el PDF muestre un valor estable. */
export function textoTiempoFolio(a, ahora) {
  if (!tieneCrono(a)) return "Tiempo: Sin registro";
  const t = ahora == null ? Date.now() : ahora;
  return "Tiempo: Paso 3 " + formatearMs(msPaso(a, 3, t)) +
    " · Paso 4 " + formatearMs(msPaso(a, 4, t)) +
    " · Total " + formatearMs(msTotal(a, t));
}

/* Nombre del archivo: un folio concreto o el reporte del día. */
export function nombreArchivo(list) {
  const a = list[0] || {};
  const sufijo = list.length === 1 ? "folio_" + (a.folio || "") : "dia";
  return `hallazgos_${sufijo}_${a.fecha || ""}.pdf`;
}

/* Genera el reporte completo y devuelve { doc, nombre }.
   Parámetros:
     list    : auditorías a reportar (se filtran a las COMPLETAS).
     titulo  : texto bajo el encabezado.
     dibujar : función opcional `(list, titulo, d) => doc` que app.js inyecta
               con la jsPDF que ya validó (pdfListo()). Si falta, se usa
               window.jspdf. Lanza un Error en español si algo no está listo. */
export function generarReporte(list, titulo, dibujar) {
  const utiles = (Array.isArray(list) ? list : []).filter((a) => a && completaParaReporte(a));
  if (!utiles.length) {
    throw new Error(
      "No hay auditorías completas que reportar. Termina la captura (pasos 1 a 5) antes de generar el PDF."
    );
  }
  let doc = null;
  if (typeof dibujar === "function") {
    doc = dibujar(utiles, titulo, null) || { save() {}, output() { return null; } };
  } else {
    /* `globalThis` en lugar de `window`: este módulo también corre en Node, donde
       window no existe y la referencia directa rompería la carga. */
    const api = typeof globalThis !== "undefined" && globalThis.jspdf ? globalThis.jspdf : null;
    if (!api || typeof api.jsPDF !== "function") {
      throw new Error(
        "No se pudieron cargar las librerías del PDF (jspdf desde cdnjs). " +
          "Revisa que el navegador o la red no estén bloqueando cdnjs.cloudflare.com, " +
          "o genera el reporte desde otra red. El resto de la aplicación sigue funcionando."
      );
    }
    doc = new api.jsPDF({ unit: "pt", format: "letter" });
    dibujarReporte(utiles, titulo, doc);
  }
  return { doc, nombre: nombreArchivo(utiles) };
}

/* Dibujo real sobre un jsPDF ya creado. Es la parte que vivía en crearPDF(). */
export function dibujarReporte(list, titulo, d) {
  const W = d.internal.pageSize.getWidth();
  const H = d.internal.pageSize.getHeight();
  d.setFillColor(COLOR_TINTA[0], COLOR_TINTA[1], COLOR_TINTA[2]);
  d.rect(0, 0, W, 70, "F");
  d.setTextColor(255);
  d.setFont("helvetica", "bold");
  d.setFontSize(17);
  d.text("Reporte de hallazgos: microinventario de recepción", M, 32);
  d.setFont("helvetica", "normal");
  d.setFontSize(10);
  d.text(titulo, M, 50);
  d.text("Emitido: " + new Date().toLocaleString("es-MX"), W - M, 50, { align: "right" });
  d.setTextColor(COLOR_TINTA[0], COLOR_TINTA[1], COLOR_TINTA[2]);

  let y = 90;
  list.forEach((a) => {
    if (y > H - 200) {
      d.addPage();
      y = 50;
    }
    d.setFont("helvetica", "bold");
    d.setFontSize(11);
    d.text(
      `Folio ${a.folio} | ${a.proveedor} | Responsable ${a.email || a.encargado || "—"} | ${a.fecha}`,
      M,
      y
    );
    d.setFont("helvetica", "normal");
    d.setFontSize(9);
    d.text(`Responsable: ${a.email || a.encargado || "—"}    Verificó: ${a.verificador || "—"}`, M, y + 13);
    /* CRONÓMETRO (Fase 2): por folio, ARRIBA de la tabla de artículos. Un folio
       anterior sin crono muestra "Sin registro". */
    d.text(textoTiempoFolio(a), M, y + 26);
    d.autoTable({
      startY: y + 34,
      margin: { left: M, right: M },
      theme: "grid",
      styles: { fontSize: 8, cellPadding: 4 },
      headStyles: { fillColor: COLOR_CABECERA_TABLA },
      head: [[
        "Código", "Descripción", "Fact.", "Recib.", "Dif. recep.",
        "Real PV", "Real BR", "Real total", "Resultado", "Incidencia / comentario"
      ]],
      body: a.partidas.map((p) => [
        p.codigo,
        p.desc,
        p.fact,
        p.recib,
        fmtDif(dRPartida(p)),
        p.realPV === "" ? "—" : p.realPV,
        p.realBR === "" ? "—" : p.realBR,
        p.real,
        resultadoPartida(p),
        notaDePartida(p)
      ]),
      columnStyles: {
        2: { halign: "right" },
        3: { halign: "right" },
        4: { halign: "right" },
        5: { halign: "right" },
        6: { halign: "right" },
        7: { halign: "right" },
        9: { cellWidth: 150, fontSize: 7 }
      },
      didParseCell: (h) => {
        if (h.section === "body" && h.row.raw[8] !== "Conforme") {
          h.cell.styles.fillColor = COLOR_HALLAZGO;
        }
      }
    });
    y = d.lastAutoTable.finalY + 26;
    if (y > H - 70) {
      d.addPage();
      y = 90;
    }
    d.setDrawColor(COLOR_TINTA[0], COLOR_TINTA[1], COLOR_TINTA[2]);
    d.setFontSize(8);
    [
      [a.email || a.encargado || "", "Responsable"],
      [a.verificador, "Verificador"],
      ["", "Gerencia"]
    ].forEach((s, i) => {
      const x = M + i * 175;
      d.line(x, y, x + 150, y);
      d.text(s[0] || " ", x, y + 11);
      d.text(s[1], x, y + 22);
    });
    y += 52;
  });

  const n = d.getNumberOfPages();
  for (let i = 1; i <= n; i++) {
    d.setPage(i);
    d.setFontSize(8);
    d.setTextColor(COLOR_PIE[0], COLOR_PIE[1], COLOR_PIE[2]);
    d.text(`Página ${i} de ${n}`, W - M, H - 20, { align: "right" });
  }
  return d;
}
