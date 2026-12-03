/* ===========================================================================
 * depuracion.js — ¿Qué folios ya se pueden eliminar? (módulo PURO)
 * ---------------------------------------------------------------------------
 * REGLA DE NEGOCIO (Fase 4): un folio se elimina cuando han pasado **7 días**
 * (una semana) desde que se FINALIZÓ, es decir, desde que llegó al Paso 5
 * (cierre del ciclo de conteos).
 *
 *   · Folios NUEVOS: llevan la marca `finalizadoEn` (ms) que la app pone al
 *     alcanzar el Paso 5.
 *   · Folios ATRASADOS (ya existentes, sin `finalizadoEn`): se toma como
 *     referencia el campo `creado` (ms), que está en todos los documentos.
 *   · SIN EXCEPCIONES: se eliminan aunque tengan diferencias, incidencias o
 *     comentarios, y sea quien sea el que los creó.
 *
 * Este archivo es el ÚNICO lugar donde vive el criterio. Lo usan:
 *   · app.js           → purga automática al abrir la app (coste $0);
 *   · firestore.rules  → copia el MISMO criterio (no puede importar JS; la
 *                        prueba tests/esquema.test.cjs contrasta ambos);
 *   · scripts/purgar-folios.mjs → workflow programado con Admin SDK;
 *   · tests/esquema.test.cjs → pruebas del criterio (ventana de 7 días, folios
 *                        atrasados por `creado`, sin excepciones por contenido).
 *
 * Es un módulo ES sin imports, como busqueda.js, fusion.js y esquema.js.
 * ======================================================================== */

/* Una semana, en milisegundos. */
export const SEMANA_MS = 7 * 24 * 60 * 60 * 1000;

/* Paso que CIERRA el ciclo: llegar a él es haber finalizado el folio. */
export const PASO_FINAL = 5;

/* Convierte cualquier sello de tiempo a milisegundos. Acepta números (epoch
   ms), objetos Date, Timestamps de Firestore (tienen toMillis()) y el formato
   {seconds, nanoseconds}. Devuelve 0 cuando no hay dato utilizable. Es la
   MISMA función que usa fusion.js (marcaTiempo): un Timestamp que llega del
   servidor y un número escrito por la app deben ordenar igual. */
export function selloMs(v) {
  if (v == null) return 0;
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (v instanceof Date) return v.getTime();
  if (typeof v.toMillis === "function") {
    const t = v.toMillis();
    return Number.isFinite(t) ? t : 0;
  }
  if (typeof v.seconds === "number") return v.seconds * 1000;
  return 0;
}

/* ¿El folio llegó al Paso 5 (ciclo cerrado)? */
export function estaFinalizado(doc) {
  return !!doc && (Number(doc.paso) || 0) >= PASO_FINAL;
}

/* Instante de FINALIZACIÓN del folio: la marca `finalizadoEn` si existe; si no
   (folios atrasados), la fecha de creación (`creado`). Devuelve 0 si no hay
   ninguna de las dos: un documento sin marcas NO se elimina nunca (mejor
   conservar un registro dudoso que borrar evidencia). */
export function instanteFinalizacion(doc) {
  if (!doc) return 0;
  const fin = selloMs(doc.finalizadoEn);
  if (fin > 0) return fin;
  return selloMs(doc.creado);
}

/* ¿Se puede eliminar `doc` en el instante `ahora` (ms)? Verdadero solo si:
     1) el folio está FINALIZADO (paso >= 5), y
     2) han pasado al menos SEMANA_MS desde su finalización.
   `ahora` se recibe siempre como parámetro para que el criterio sea
   determinista y probable (nada de Date.now() escondido aquí). */
export function esElegibleParaPurga(doc, ahora) {
  if (!estaFinalizado(doc)) return false;
  const fin = instanteFinalizacion(doc);
  if (fin <= 0) return false;
  const t = selloMs(ahora);
  if (t <= 0) return false;
  return t - fin >= SEMANA_MS;
}

/* Separa una lista de folios en los que ya vencen y los que se quedan.
   Devuelve { vencidos: [...], vigentes: [...] }. Útil para la purga de app.js
   y para las pruebas. */
export function separarVencidos(lista, ahora) {
  const vencidos = [];
  const vigentes = [];
  (Array.isArray(lista) ? lista : []).forEach((doc) => {
    if (esElegibleParaPurga(doc, ahora)) vencidos.push(doc);
    else vigentes.push(doc);
  });
  return { vencidos, vigentes };
}
