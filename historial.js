/* ===========================================================================
 * historial.js — Render de la vista "Historial y reportes" (módulo puro).
 * ---------------------------------------------------------------------------
 * Extraído de app.js (auditoría 2026-10-17, R5, punto 3) para que el HTML del
 * historial tenga pruebas unitarias sin navegador. NO toca Firestore ni el DOM
 * compartido: recibe la lista, las piezas que viven en app.js (esc, completa,
 * resumen, ULTIMO, hoy, avance) y lo que debe pintar (texto del buscador,
 * aviso), y devuelve cadenas de HTML.
 *
 * Reglas de seguridad que se conservan de app.js:
 *   · TODO dato de Firestore pasa por `esc()` antes de entrar al HTML (los
 *     campos de la fila extra del buscador se construyen aparte, con
 *     createTextNode/<mark>, en app.js).
 *   · Las filas se arman en try/catch: un documento viejo con un campo
 *     faltante solo rompe su propia fila, nunca la tabla completa.
 * ======================================================================== */
import { barraAvanceHTML } from "./esquema.js";

/* Barra de progreso de una fila. Se inyecta desde app.js (`deps.avance`) para
   que el módulo siga siendo puro y probable sin navegador; si no se inyecta, se
   usa la implementación de esquema.js. El HTML NO lleva style="..." inline
   (CSP style-src 'self'): el color del semáforo va en la clase .sem-*. */
function barra(a, deps, terminada) {
  const fn = deps && typeof deps.avance === "function" ? deps.avance : barraAvanceHTML;
  try {
    return fn(a, { etiqueta: terminada ? "Avance del folio terminado" : "Avance del folio en captura" });
  } catch {
    /* Una fila rota no debe romper la tabla: sin barra, el resto se pinta. */
    return "";
  }
}

/* Filas de la tabla. `deps` trae las funciones de app.js:
     { esc, completa, resumen, ultimo, num, avance? }  */
export function filasHistorial(arr, deps, mapaPartidas) {
  const { esc, completa, resumen, ultimo, num } = deps;
  return (Array.isArray(arr) ? arr : [])
    .map((a) => {
      let html;
      try {
        const r = resumen([a]);
        const paso = Math.min(ultimo, Math.max(1, num(a.paso) || 1));
        const terminada = completa(a);
        /* La barra vive DENTRO de la celda de Folio/Estado —junto al folio y a la
           etiqueta de estado— para no agregar una columna nueva: así la tabla no
           se ensancha ni se rompe en móviles. */
        html =
          `<tr><td>${esc(a.fecha)}</td><td>${esc(a.email || a.encargado || "")}</td>` +
          `<td><div class="celda-folio">${esc(a.folio)}${terminada ? `<span class="avance avance-fin">Terminada</span>` : `<span class="avance">En captura · Paso ${paso}</span>`}${barra(a, deps, terminada)}</div></td>` +
          `<td>${esc(a.proveedor)}</td><td class="n">${terminada ? r.hall : "—"}</td>` +
          `<td class="row"><button class="btn ${terminada ? "sec" : ""}" data-open="${esc(a.id)}">${terminada ? "Abrir" : "Reanudar"}</button>` +
          `<button class="btn sec" data-pdf="${esc(a.id)}" ${terminada ? "" : "disabled"}>PDF</button>` +
          `<button class="btn sec" data-hist="${esc(a.id)}" title="Ver el historial de cambios de este folio">Cambios</button>` +
          `<button class="btn del" data-rm="${esc(a.id)}">Eliminar</button></td></tr>`;
      } catch {
        html =
          `<tr><td colspan="6">Registro con datos incompletos (id ${esc(a && a.id)}). ` +
          `Ábrelo para corregirlo o elimínalo.</td></tr>`;
      }
      const marcadas = mapaPartidas && mapaPartidas.get(a.id);
      if (marcadas && marcadas.length) {
        html += `<tr class="fila-coincidencia"><td colspan="6"><span class="coincidencia-et">Coincide en:</span>` +
          `<ul class="coincidencia-lista" data-match="${esc(a.id)}"></ul></td></tr>`;
      }
      return html;
    })
    .join("");
}

/* ¿Esta fila del historial se puede retomar (botón Reanudar)? Documentos con
   folio/proveedor/fecha y al menos una partida con datos de facturación. */
export function reabrible(a, actualId, deps) {
  const { completa } = deps;
  const ps = Array.isArray(a && a.partidas) ? a.partidas : [];
  return !!a && a.id !== actualId && !completa(a) && !!(a.folio || a.proveedor || a.fecha) &&
    !!String(a.paso || "").trim() && ps.some((p) => p && (p.codigo || p.desc || p.fact));
}

/* Cuerpo de la tabla (con o sin filtro). `filtrado` es lo que devuelve
   buscarRegistros(): [{registro, partidas}]. Devuelve { html, mapa } donde
   `mapa` es id → [índices de partidas que coincidieron] (para la fila extra). */
export function cuerpoHistorial(filtrado, enCaptura, terminadas, deps) {
  const lista = Array.isArray(filtrado) ? filtrado : [];
  if (!lista.length) {
    return {
      html: `<tr><td colspan="6">Ningún registro coincide con la búsqueda. Prueba con otra palabra, otro día o borra el texto.</td></tr>`,
      mapa: new Map()
    };
  }
  const enFiltro = new Set(lista.map((x) => x.registro));
  const captura = enCaptura.filter((a) => enFiltro.has(a));
  const term = terminadas.filter((a) => enFiltro.has(a));
  const mapa = new Map();
  lista.forEach((x) => {
    if (x.partidas && x.partidas.length) mapa.set(x.registro.id, x.partidas);
  });
  const separador = (t) => `<tr><td colspan="6" class="fila-sep">${t}</td></tr>`;
  const html =
    (captura.length
      ? separador(`En captura — retómalas donde las dejaste (${captura.length})`) +
        filasHistorial(captura, deps, mapa)
      : "") +
    (term.length ? separador(`Terminadas (${term.length})`) + filasHistorial(term, deps, mapa) : "");
  return {
    html:
      html ||
      `<tr><td colspan="6">Aún no hay auditorías. Empieza una desde “Auditoría del día”.</td></tr>`,
    mapa
  };
}

/* Tarjeta completa del historial (encabezado, buscador, tabla y aviso). */
export function vistaHistorial(deps) {
  const { hoy, esc, aviso } = deps;
  return `<div class="card"><h2>Historial y reportes</h2>
    <p class="hint mb-10">Puedes trabajar en varios folios a la vez: deja uno a medias,
    empieza el siguiente y vuelve después con <strong>Reanudar</strong>. Cada avance de paso se guarda solo.</p>
    <div class="row row-h"><label>Reporte del día<input type="date" id="dia" value="${hoy()}"></label><button class="btn" id="pdfDia">Descargar PDF del día</button><button class="btn sec" id="nuevaDesdeHist">Empezar auditoría nueva</button></div>
    <div class="buscador">
      <label class="sr" for="buscarHist">Buscar en el historial</label>
      <input type="search" id="buscarHist" class="buscador-input" placeholder="Buscar por proveedor, folio, fecha o artículo…" autocomplete="off" aria-describedby="buscarCuenta">
      <button type="button" class="btn sec" id="limpiarHist" hidden>Limpiar</button>
      <span id="buscarCuenta" class="buscador-cuenta" role="status" aria-live="polite" aria-atomic="true"></span>
    </div>
    <p class="hint mb-10">Al abrir una auditoría puedes capturar el folio <strong>a mano</strong> o cargar el <strong>XML/PDF</strong> de la factura.</p>
    <div class="tw"><table><caption class="sr">Historial de auditorías</caption><thead><tr><th scope="col">Fecha</th><th scope="col">Responsable</th><th scope="col">Folio</th><th scope="col">Proveedor</th><th scope="col" class="n">Hallazgos</th><th scope="col"><span class="sr">Acciones</span></th></tr></thead>
    <tbody id="histCuerpo"></tbody>
    </table></div></div>${aviso ? `<div class="msg" role="status" aria-live="polite" aria-atomic="true">${esc(aviso)}</div>` : ""}`;
}

/* Contador del buscador ("3 de 12 registros") y visibilidad del botón Limpiar.
   Devuelve los valores en vez de tocar el DOM: app.js los aplica. */
export function cuentaBuscador(texto, coincidencias, total) {
  return {
    texto: texto ? `${coincidencias} de ${total} registro${total === 1 ? "" : "s"}` : "",
    limpiarVisible: !!texto
  };
}
