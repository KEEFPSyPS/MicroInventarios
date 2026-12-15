/* ===========================================================================
 * crono.js — Cronómetro de conteo por folio (módulo puro, sin DOM ni Firestore).
 * ---------------------------------------------------------------------------
 * QUÉ MIDE
 *   · Tiempo acumulado en el Paso 3 (recepción física) y en el Paso 4 (conteo
 *     en anaquel), y el TOTAL del folio = p3 + p4 (suma exacta).
 *   · Empieza automáticamente al capturar el PRIMER dato del Paso 3 (`recib` o
 *     `motivo`) y se DETIENE la PRIMERA vez que el folio llega al 100 %
 *     (esquema.js:folioTerminado(a) === true); el fin es definitivo.
 *
 * CÓMO SE CUENTA (reglas críticas)
 *   · Por MARCAS DE TIEMPO REALES, no por contadores incrementados con
 *     setInterval: el navegador pausa los timers al apagar la pantalla, pero el
 *     delta por Date.now() sigue siendo correcto.
 *   · Solo corre mientras el folio está ABIERTO en captura (paso 3 o paso 4).
 *   · UN ÚNICO TRAMO ACTIVO COMPARTIDO: `crono.tramo = { ancla, paso }` es el
 *     ancla del tramo que está corriendo y vive en el documento. Si dos
 *     dispositivos tienen el folio abierto a la vez, ambos ven el MISMO ancla y
 *     al guardar (fusionarCrono) se suma una sola vez el mismo intervalo: el
 *     tiempo NO se duplica ni se cuenta doble.
 *
 * CONTRATO DEL DOCUMENTO (todas opcionales: folios viejos no las traen):
 *   crono: {
 *     iniciadoEn: int>0 | null,     inicio (1er dato del Paso 3)
 *     finEn:      int>0 | null,     fin definitivo (folioTerminado)
 *     p3Ms:       int>=0,           acumulado Paso 3
 *     p4Ms:       int>=0,           acumulado Paso 4
 *     tramo:      null | { ancla: int>0, paso: 3|4 }
 *   }
 *
 * SIN BUILD: módulo ES sin imports (igual que esquema.js, fusion.js o busqueda.js).
 * ======================================================================== */

export const CRONO_PASOS = [3, 4];
export const SIN_REGISTRO = "Sin registro";

/* Número entero no negativo (ms) o 0. */
function ms(v) {
  const n = Number(v);
  return isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function esPasoDeCrono(p) {
  return CRONO_PASOS.includes(Math.trunc(Number(p)));
}

/* Cronómetro VACÍO (sin registro): un folio viejo o sin capturar. */
export function cronoVacio() {
  return { iniciadoEn: null, finEn: null, p3Ms: 0, p4Ms: 0, tramo: null };
}

/* Normaliza cualquier valor (basura, undefined, doc viejo) a un crono válido.
   Devuelve SIEMPRE un objeto nuevo con las cinco claves. */
export function normalizarCrono(c) {
  const out = cronoVacio();
  if (!c || typeof c !== "object") return out;
  const ini = ms(c.iniciadoEn);
  if (ini > 0) out.iniciadoEn = ini;
  const fin = ms(c.finEn);
  if (fin > 0) out.finEn = fin;
  out.p3Ms = ms(c.p3Ms);
  out.p4Ms = ms(c.p4Ms);
  const t = c.tramo;
  if (t && typeof t === "object") {
    const ancla = ms(t.ancla);
    const paso = Math.trunc(Number(t.paso));
    if (ancla > 0 && esPasoDeCrono(paso)) out.tramo = { ancla, paso };
  }
  /* El fin detiene todo: con fin fijado no puede quedar un tramo activo. */
  if (out.finEn) out.tramo = null;
  return out;
}

/* ¿Hay algún registro de cronómetro en el documento? Un folio viejo (sin campo
   `crono` o con todo en cero y sin tramo) no tiene registro → "Sin registro". */
export function tieneCrono(a) {
  const c = normalizarCrono(a && a.crono);
  return !!(c.iniciadoEn || c.finEn || c.p3Ms > 0 || c.p4Ms > 0 || c.tramo);
}

/* ¿El folio está en un paso donde el cronómetro corre? Solo Paso 3 o Paso 4. */
export function pasoDeCrono(paso) {
  return esPasoDeCrono(paso);
}

/* Delta del tramo activo en el instante `ahora` (ms). 0 si no hay tramo. */
export function deltaTramo(a, ahora) {
  const c = normalizarCrono(a && a.crono);
  if (!c.tramo) return 0;
  const t = ahora == null ? Date.now() : Number(ahora);
  return Math.max(0, Math.trunc((t - c.tramo.ancla) || 0));
}

/* Milisegundos EN VIVO de un paso en el instante `ahora` = acumulado + delta del
   tramo activo SI ese paso es el del tramo. Nunca es menor que el acumulado. */
export function msPaso(a, paso, ahora) {
  const c = normalizarCrono(a && a.crono);
  const p = Math.trunc(Number(paso));
  const base = p === 3 ? c.p3Ms : p === 4 ? c.p4Ms : 0;
  if (c.tramo && c.tramo.paso === p) return base + deltaTramo(a, ahora);
  return base;
}

/* Tiempo TOTAL del folio = paso 3 + paso 4 (suma EXACTA de los dos en vivo). */
export function msTotal(a, ahora) {
  return msPaso(a, 3, ahora) + msPaso(a, 4, ahora);
}

/* Formato legible: "m:ss" (o "h:mm:ss" si pasa de una hora). Se muestra en el
   Paso 5 y en el PDF. */
export function formatearMs(msValor) {
  let s = Math.floor(ms(msValor) / 1000);
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60); s -= m * 60;
  const dos = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${dos(m)}:${dos(s)}` : `${m}:${dos(s)}`;
}

/* Texto para mostrar en pantalla / PDF: "Sin registro" si el folio es viejo y no
   tiene datos de cronómetro; si no, el tiempo formateado (con el tramo activo
   sumado en vivo si lo hay). */
export function textoCrono(a, ahora) {
  if (!tieneCrono(a)) return SIN_REGISTRO;
  return formatearMs(msTotal(a, ahora));
}

/* ===== Reglas del cronómetro al CAPTURAR (puras sobre `crono`) ===== */

/* ¿Hay ya algún dato del Paso 3? Es lo que "inicia" el cronómetro: el primer
   `recib` o `motivo` capturado en alguna partida. */
export function hayDatoPaso3(a) {
  const ps = Array.isArray(a && a.partidas) ? a.partidas : [];
  return ps.some((p) => p && (String(p.recib == null ? "" : p.recib).trim() !== "" ||
    String(p.motivo == null ? "" : p.motivo).trim() !== ""));
}

/* Cierra el tramo activo (si lo hay) sumando su delta al acumulado de SU paso.
   Devuelve un crono NUEVO. `ahora` en ms. */
export function cerrarTramo(crono, ahora) {
  const c = normalizarCrono(crono);
  if (!c.tramo) return c;
  const t = ahora == null ? Date.now() : Number(ahora);
  const delta = Math.max(0, Math.trunc((t - c.tramo.ancla) || 0));
  if (c.tramo.paso === 3) c.p3Ms += delta;
  else if (c.tramo.paso === 4) c.p4Ms += delta;
  c.tramo = null;
  return c;
}

/* Abre un tramo en `paso` si no hay uno activo en ese mismo paso; si hay uno en
   OTRO paso, primero lo cierra (su tiempo cuenta en el paso anterior). Si ya hay
   un tramo en el mismo paso, se conserva su ancla (NO se reinicia: es el tramo
   compartido, y reiniciar el ancla perdería el tiempo ya corrido). */
export function abrirTramo(crono, paso, ahora) {
  const c = normalizarCrono(crono);
  const p = Math.trunc(Number(paso));
  if (!esPasoDeCrono(p)) return c;
  if (c.finEn) return c;                          /* terminado: nunca más cuenta */
  const t = ahora == null ? Date.now() : Number(ahora);
  if (c.tramo && c.tramo.paso === p) return c;    /* ya corre en este paso: conserva ancla */
  if (c.tramo) { const cerrado = cerrarTramo(c, t); return abrirTramo(cerrado, p, t); }
  c.tramo = { ancla: t, paso: p };
  return c;
}

/* Punto de entrada del cronómetro: qué `crono` corresponde AHORA.
   Recibe el documento (a), el instante `ahora` y si el folio está terminado:
     · Si está terminado (folioTerminado) → cierra el tramo y fija `finEn` la
       PRIMERA vez (si no estaba) y NO abre nada más.
     · Si está en Paso 3 o 4 y ya hay el 1er dato del Paso 3 → abre el tramo del
       paso actual (o conserva el del mismo paso).
     · En cualquier otro caso → no hay tramo activo (se cierra el que hubiera).
   NO modifica el documento; devuelve `{ crono, cambio }` (cambio = el crono
   resultante difiere del actual). */
export function aplicarReglasCrono(a, ahora, terminado) {
  const t = ahora == null ? Date.now() : Number(ahora);
  const c = normalizarCrono(a && a.crono);
  if (terminado === true) {
    const cerrado = cerrarTramo(c, t);
    if (!cerrado.finEn) cerrado.finEn = t;
    return { crono: cerrado, cambio: JSON.stringify(cerrado) !== JSON.stringify(c) };
  }
  /* Ya tenía fin definitivo (p. ej. se retrocede de paso tras terminar): el
     cronómetro NO vuelve a correr. */
  if (c.finEn) return { crono: c, cambio: false };
  const paso = Math.trunc(Number(a && a.paso));
  const activo = esPasoDeCrono(paso) && hayDatoPaso3(a);
  let out;
  if (activo) {
    out = Object.assign({}, c);
    if (!out.iniciadoEn) out.iniciadoEn = t;
    out = abrirTramo(out, paso, t);
  } else {
    out = cerrarTramo(c, t);
  }
  return { crono: out, cambio: JSON.stringify(out) !== JSON.stringify(c) };
}

/* ===== Fusión del cronómetro entre dispositivos (la usa fusion.js) =====
   OBJETIVO: que dos dispositivos con el folio abierto a la vez NO sumen dos
   veces el mismo intervalo. El tramo activo es UNO SOLO y compartido:
     · Acumulados: máximo por paso (solo se suman deltas ya cerrados; nunca hay
       dos dispositivos sumándolo a la vez).
     · Inicio: el más antiguo (>0). Fin: el más antiguo (>0); con fin no hay tramo.
     · Tramo activo: si ambos tienen tramo EN EL MISMO PASO, se conserva el ancla
       MÁS ANTIGUA (el tiempo ya corrido no se pierde ni se duplica). Si los pasos
       difieren, manda el del servidor (remoto); si uno no tiene tramo, se
       conserva el que sí lo tiene. */
export function fusionarCrono(remoto, local) {
  const r = normalizarCrono(remoto);
  const l = normalizarCrono(local);
  const out = cronoVacio();
  const inicio = [r.iniciadoEn || 0, l.iniciadoEn || 0].filter((x) => x > 0);
  if (inicio.length) out.iniciadoEn = Math.min.apply(null, inicio);
  const fines = [r.finEn || 0, l.finEn || 0].filter((x) => x > 0);
  if (fines.length) out.finEn = Math.min.apply(null, fines);
  out.p3Ms = Math.max(r.p3Ms, l.p3Ms);
  out.p4Ms = Math.max(r.p4Ms, l.p4Ms);
  if (out.finEn) { out.tramo = null; return out; }
  if (r.tramo && l.tramo) {
    if (r.tramo.paso === l.tramo.paso) {
      out.tramo = { ancla: Math.min(r.tramo.ancla, l.tramo.ancla), paso: r.tramo.paso };
    } else {
      out.tramo = { ancla: r.tramo.ancla, paso: r.tramo.paso };
    }
  } else if (r.tramo) {
    out.tramo = { ancla: r.tramo.ancla, paso: r.tramo.paso };
  } else if (l.tramo) {
    out.tramo = { ancla: l.tramo.ancla, paso: l.tramo.paso };
  }
  return out;
}
