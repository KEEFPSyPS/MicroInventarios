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
 *   · SESIONES POR DISPOSITIVO + UNIÓN DE INTERVALOS: cada dispositivo
 *     (`dispositivoId`) es dueño EXCLUSIVO de su sesión activa
 *     `crono.activos[miId] = { ancla, paso }`. Cuando ese dispositivo cierra su
 *     sesión (salir del folio, cambiar de paso, terminar) convierte SOLO su
 *     tramo `[ancla, ahora]` en un intervalo CERRADO del paso correspondiente
 *     (`p3Tramos` / `p4Tramos`, pares `[ini, fin]` compactados) y borra
 *     únicamente su entrada de `activos`; las sesiones de los demás dispositivos
 *     NO se tocan.
 *   · El tiempo de un paso es la DURACIÓN DE LA UNIÓN de los intervalos cerrados
 *     de ese paso MÁS las sesiones en curso `[ancla, ahora]` de todos los
 *     dispositivos que están en `activos` para ese paso. Si 2, 3 o 4
 *     dispositivos trabajan a la vez, el tiempo traslapado se cuenta UNA vez y
 *     cerrar/reabrir en uno de ellos NO infla ni duplica el tiempo del otro.
 *
 * CONTRATO DEL DOCUMENTO (todas opcionales: folios viejos no las traen):
 *   crono: {
 *     iniciadoEn: int>0 | null,     inicio (1er dato del Paso 3)
 *     finEn:      int>0 | null,     fin definitivo (folioTerminado)
 *     p3Ms:       int>=0,           LEGADO: acumulado Paso 3 del formato previo
 *     p4Ms:       int>=0,           LEGADO: acumulado Paso 4 del formato previo
 *     tramo:      null | { ancla, paso }, LEGADO: tramo compartido del formato previo
 *     baseP3Ms:   int>=0,           LEGADO plegado a base (p3Ms + tramo cerrado)
 *     baseP4Ms:   int>=0,           LEGADO plegado a base (p4Ms + tramo cerrado)
 *     p3Tramos:   [{i: ini, f: fin}, ...] intervalos CERRADOS del Paso 3 (compactados)
 *     p4Tramos:   [{i: ini, f: fin}, ...] intervalos CERRADOS del Paso 4 (compactados)
 *                 (Firestore no admite arrays anidados: en el documento son mapas
 *                 {i,f}; en memoria y en la API pública son pares [ini, fin])
 *     activos:    { [dispositivoId]: { ancla: int>0, paso: 3|4 } }  sesiones abiertas
 *     cierres:    { [dispositivoId]: int>0 }  último cierre por dispositivo
 *   }
 *
 * SIN BUILD: módulo ES sin imports (igual que esquema.js, fusion.js o busqueda.js).
 * ======================================================================== */

export const CRONO_PASOS = [3, 4];
export const SIN_REGISTRO = "Sin registro";
/* Tope de intervalos cerrados que se conservan por paso; si se rebasa, los más
   antiguos se pliegan a la base acumulada. DEBE coincidir con el tope de
   firestore.rules (cronoValido: tramos.size() <= 24). */
export const CRONO_MAX_TRAMOS_PASO = 24;
/* Longitud máxima del id de dispositivo dentro de `activos` / `cierres`
   (mismo tope que fusion.js:dispositivoDe: 128). */
export const CRONO_MAX_DISP_ID = 128;
/* Máximo de marcas de cierre que se conservan (las más recientes). */
export const CRONO_MAX_CIERRES_DISP = 32;

/* Número entero > 0 (sellos/instantes) o 0. */
function ms(v) {
  const n = Number(v);
  return isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/* Número entero >= 0 (duraciones). */
function dur(v) {
  const n = Number(v);
  return isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function esPasoDeCrono(p) {
  return CRONO_PASOS.includes(Math.trunc(Number(p)));
}

/* Clave de dispositivo válida: texto no vacío, acotado a CRONO_MAX_DISP_ID.
   Devuelve "" si no sirve (así las entradas basura se descartan). */
function claveDisp(k) {
  if (typeof k !== "string") return "";
  const s = k.trim();
  if (!s || s.length > CRONO_MAX_DISP_ID) return "";
  return s;
}


/* ==== UNIÓN DE INTERVALOS (núcleo del conteo sin doble conteo) ====

   FORMATO EN EL DOCUMENTO: Firestore no admite arrays anidados (`[[a, b]]`), así
   que cada intervalo CERRADO se guarda como un par en un mapa `{ i: ini, f: fin }`
   (lista de mapas). Internamente y en la API pública (unirIntervalos) los
   intervalos son pares `[ini, fin]`; normalizarTramos acepta AMBOS formatos. */

/* Normaliza UN intervalo: [ini, fin] o { i, f }; ambos enteros > 0 con fin >= ini.
   Un intervalo invertido se descarta (no se puede "restar" tiempo). */
function intervaloValido(iv) {
  let a, b;
  if (Array.isArray(iv) && iv.length === 2) { a = iv[0]; b = iv[1]; }
  else if (iv && typeof iv === "object" && !Array.isArray(iv)) { a = iv.i; b = iv.f; }
  else return null;
  const ini = Number(a), fin = Number(b);
  if (!Number.isInteger(ini) || !Number.isInteger(fin)) return null;
  if (ini <= 0 || fin < ini) return null;
  return [ini, fin];
}

/* Convierte un par [ini, fin] al formato del DOCUMENTO (mapa { i, f }). */
function parADoc(par) { return { i: par[0], f: par[1] }; }

/* Copia de un crono lista para FIRESTORE: los tramos cerrados van como mapas
   `{ i, f }` (Firestore no admite arrays anidados). Si `crono` no es un objeto,
   se devuelve tal cual. No muta la entrada. */
export function cronoADocumento(crono) {
  if (!crono || typeof crono !== "object" || Array.isArray(crono)) return crono;
  const out = Object.assign({}, crono);
  for (const k of ["p3Tramos", "p4Tramos"]) {
    if (Array.isArray(out[k])) {
      out[k] = out[k].map((iv) => {
        const v = intervaloValido(iv);
        return v ? parADoc(v) : iv;
      });
    }
  }
  return out;
}

/* Pura: ordena y FUNDE los intervalos traslapados o contiguos. Devuelve una
   lista nueva de pares [ini, fin] en orden creciente y sin traslapes, de modo
   que sumar su duración es exactamente la duración de la UNIÓN (el tiempo que
   estuvieron abiertos uno o más dispositivos). Ignora valores inválidos. */
export function unirIntervalos(lista) {
  const validos = [];
  for (const iv of Array.isArray(lista) ? lista : []) {
    const v = intervaloValido(iv);
    if (v) validos.push(v);
  }
  if (!validos.length) return [];
  validos.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const out = [];
  for (const par of validos) {
    const ultimo = out[out.length - 1];
    if (ultimo && par[0] <= ultimo[1]) {
      if (par[1] > ultimo[1]) ultimo[1] = par[1];   /* traslapa o es contiguo: se funde */
    } else {
      out.push([par[0], par[1]]);
    }
  }
  return out;
}

/* Duración TOTAL de la unión, en ms. */
export function duracionUnion(lista) {
  let total = 0;
  for (const par of unirIntervalos(lista)) total += par[1] - par[0];
  return total;
}

/* Lista de pares [ini, fin] crudos normalizada (sin fusionar), acotada: si
   llegara una lista absurda solo se consideran los primeros CRONO_MAX_TRAMOS_PASO*4
   (compactarCrono la acota de verdad a CRONO_MAX_TRAMOS_PASO). */
function normalizarTramos(lista) {
  const out = [];
  if (!Array.isArray(lista)) return out;
  for (const iv of lista) {
    const v = intervaloValido(iv);
    if (v) { out.push(v); if (out.length >= CRONO_MAX_TRAMOS_PASO * 4) break; }
  }
  return out;
}

/* Cronómetro VACÍO (sin registro): un folio viejo o sin capturar. */
export function cronoVacio() {
  return {
    iniciadoEn: null,
    finEn: null,
    p3Ms: 0,
    p4Ms: 0,
    tramo: null,
    baseP3Ms: 0,
    baseP4Ms: 0,
    p3Tramos: [],
    p4Tramos: [],
    activos: {},
    cierres: {}
  };
}

/* Normaliza `activos` (mapa dispositivo→{ancla, paso}). Descarta entradas con
   clave o valores inválidos. Devuelve un objeto NUEVO. */
function normalizarActivos(a) {
  const out = {};
  if (!a || typeof a !== "object" || Array.isArray(a)) return out;
  for (const k of Object.keys(a)) {
    const disp = claveDisp(k);
    if (!disp) continue;
    const v = a[k];
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const ancla = ms(v.ancla);
    const paso = Math.trunc(Number(v.paso));
    if (ancla > 0 && esPasoDeCrono(paso)) out[disp] = { ancla, paso };
  }
  return out;
}

/* Normaliza `cierres` (mapa dispositivo→sello de último cierre). Conserva solo
   las marcas más recientes (tope del esquema). */
function normalizarCierres(c) {
  const out = {};
  if (!c || typeof c !== "object" || Array.isArray(c)) return out;
  const pares = [];
  for (const k of Object.keys(c)) {
    const disp = claveDisp(k);
    if (!disp) continue;
    const t = ms(c[k]);
    if (t > 0) pares.push([disp, t]);
  }
  pares.sort((x, y) => (x[1] - y[1]) || (x[0] < y[0] ? -1 : 1));
  for (const par of pares.slice(Math.max(0, pares.length - CRONO_MAX_CIERRES_DISP))) out[par[0]] = par[1];
  return out;
}

/* ¿El crono trae el formato NUEVO (tramos/activos/base) o el legado? */
function hayFormatoNuevo(c) {
  if (!c || typeof c !== "object") return false;
  return ("p3Tramos" in c) || ("p4Tramos" in c) || ("activos" in c) || ("cierres" in c) ||
    ("baseP3Ms" in c) || ("baseP4Ms" in c);
}


/* Clave interna para llamadas SIN dispositivo (compatibilidad con pruebas
   viejas que llaman las funciones sin contexto). NUNCA debería guardarse en
   Firestore: la app siempre pasa idDispositivo(). */
const DISPOSITIVO_LOCAL = "__local__";

/* Dispositivo del contexto (string o {dispositivo|dispositivoId}). */
function dispDe(contexto) {
  if (typeof contexto === "string") return claveDisp(contexto) || DISPOSITIVO_LOCAL;
  if (contexto && typeof contexto === "object") {
    const d = claveDisp(contexto.dispositivo) || claveDisp(contexto.dispositivoId);
    if (d) return d;
  }
  return DISPOSITIVO_LOCAL;
}

/* COMPACTA un crono: une los intervalos cerrados traslapados/contiguos y, si se
   rebasa CRONO_MAX_TRAMOS_PASO, pliega los más antiguos a la base acumulada
   (duración de su unión) para mantener la lista acotada. Devuelve un crono NUEVO
   con `p3Ms`/`p4Ms` sincronizados (base + duración de los tramos cerrados). */
export function compactarCrono(c) {
  const out = cronoVacio();
  const base = (c && typeof c === "object") ? c : {};
  out.iniciadoEn = ms(base.iniciadoEn) || null;
  out.finEn = ms(base.finEn) || null;
  out.baseP3Ms = dur(base.baseP3Ms);
  out.baseP4Ms = dur(base.baseP4Ms);
  out.cierres = normalizarCierres(base.cierres);
  for (const paso of CRONO_PASOS) {
    const clave = paso === 3 ? "p3Tramos" : "p4Tramos";
    let lista = unirIntervalos(base[clave]);
    if (lista.length > CRONO_MAX_TRAMOS_PASO) {
      const sobra = lista.slice(0, lista.length - CRONO_MAX_TRAMOS_PASO);
      lista = lista.slice(lista.length - CRONO_MAX_TRAMOS_PASO);
      let pliega = 0;
      for (const par of sobra) pliega += par[1] - par[0];
      if (paso === 3) out.baseP3Ms += pliega; else out.baseP4Ms += pliega;
    }
    out[clave] = lista;
  }
  out.activos = normalizarActivos(base.activos);
  if (out.finEn) out.activos = {};
  /* Acumulados "de pantalla": base + intervalos cerrados (SIN el tiempo en vivo
     de las sesiones abiertas, que se suma en msPaso()). */
  out.p3Ms = out.baseP3Ms + duracionUnion(out.p3Tramos);
  out.p4Ms = out.baseP4Ms + duracionUnion(out.p4Tramos);
  return out;
}

/* Normaliza cualquier valor (basura, undefined, doc viejo, formato previo) a un
   crono válido del formato NUEVO. Devuelve SIEMPRE un objeto nuevo con todas
   las claves y los tramos cerrados COMPACTADOS.

   MIGRACIÓN DEL FORMATO PREVIO (p3Ms/p4Ms/tramo sin tramos/activos):
     · `p3Ms`/`p4Ms` son tiempo ya cerrado: se pliegan a `baseP3Ms`/`baseP4Ms`.
     · El `tramo` compartido se convierte en la sesión activa del dispositivo
       del contexto (`contexto.dispositivo`) si ese dispositivo NO lo ha cerrado
       ya (su marca en `cierres` es anterior al ancla). Sin dueño conocido y con
       `contexto.ahora`, el tramo se cierra en `ahora`; sin reloj, se conserva
       su ancla como intervalo de duración 0 (no se pierde).
     · Las claves legadas se eliminan del resultado para no volver a sumarlas.
   `contexto`: { dispositivo, ahora } (ambos opcionales). */
export function normalizarCrono(c, contexto) {
  const out = cronoVacio();
  if (!c || typeof c !== "object" || Array.isArray(c)) return out;
  const ctx = (contexto && typeof contexto === "object") ? contexto : {};
  const ahora = ctx.ahora != null && isFinite(Number(ctx.ahora)) ? Math.trunc(Number(ctx.ahora)) : null;
  const ini = ms(c.iniciadoEn);
  if (ini > 0) out.iniciadoEn = ini;
  const fin = ms(c.finEn);
  if (fin > 0) out.finEn = fin;
  const nuevo = hayFormatoNuevo(c);

  /* `p3Ms`/`p4Ms` son la suma derivada (base + tramos cerrados) del formato
     nuevo; solo cuentan como TIEMPO BASE en el formato LEGADO (sin base ni
     tramos). Así renormalizar no vuelve a sumar lo mismo. */
  const p3Legado = nuevo ? 0 : dur(c.p3Ms);
  const p4Legado = nuevo ? 0 : dur(c.p4Ms);
  out.baseP3Ms = dur(c.baseP3Ms) + p3Legado;
  out.baseP4Ms = dur(c.baseP4Ms) + p4Legado;
  out.p3Tramos = normalizarTramos(c.p3Tramos);
  out.p4Tramos = normalizarTramos(c.p4Tramos);
  out.activos = normalizarActivos(c.activos);
  out.cierres = normalizarCierres(c.cierres);

  let tramoLegado = null;
  const t = c.tramo;
  if (t && typeof t === "object" && !Array.isArray(t)) {
    const ancla = ms(t.ancla);
    const paso = Math.trunc(Number(t.paso));
    if (ancla > 0 && esPasoDeCrono(paso)) tramoLegado = { ancla, paso };
  }
  if (!nuevo && tramoLegado && !out.finEn) {
    const dueno = claveDisp(ctx.dispositivo) || claveDisp(ctx.dispositivoId);
    if (dueno) {
      /* Si ese dispositivo ya cerró DESPUÉS del ancla, el tramo viejo no revive. */
      const cierre = out.cierres[dueno] || 0;
      if (!(cierre >= tramoLegado.ancla)) {
        const prev = out.activos[dueno];
        if (!prev) out.activos[dueno] = { ancla: tramoLegado.ancla, paso: tramoLegado.paso };
        else if (prev.paso === tramoLegado.paso && tramoLegado.ancla < prev.ancla)
          out.activos[dueno] = { ancla: tramoLegado.ancla, paso: prev.paso };
      }
    } else if (ahora != null) {
      /* Sin dueño conocido y con reloj: se cierra en `ahora` para no dejarlo
         corriendo indefinidamente. */
      const finTramo = Math.max(tramoLegado.ancla, ahora);
      if (tramoLegado.paso === 3) out.p3Tramos.push([tramoLegado.ancla, finTramo]);
      else out.p4Tramos.push([tramoLegado.ancla, finTramo]);
    } else {
      /* Sin dueño ni reloj: se conserva el ancla como intervalo de duración 0
         (el tiempo ya corrido no se pierde). */
      if (tramoLegado.paso === 3) out.p3Tramos.push([tramoLegado.ancla, tramoLegado.ancla]);
      else out.p4Tramos.push([tramoLegado.ancla, tramoLegado.ancla]);
    }
  }
  return compactarCrono(out);
}

/* ¿Hay algún registro de cronómetro en el documento? Un folio viejo (sin campo
   `crono` o con todo en cero y sin tramos/activos) no tiene registro → "Sin
   registro". */
export function tieneCrono(a) {
  const c = normalizarCrono(a && a.crono);
  return !!(c.iniciadoEn || c.finEn || c.p3Ms > 0 || c.p4Ms > 0 ||
    c.p3Tramos.length || c.p4Tramos.length || Object.keys(c.activos).length);
}

/* ¿El folio está en un paso donde el cronómetro corre? Solo Paso 3 o Paso 4. */
export function pasoDeCrono(paso) {
  return esPasoDeCrono(paso);
}

/* Intervalos EN VIVO de un paso en el instante `ahora`: los cerrados del paso
   MÁS `[ancla, ahora]` de cada dispositivo activo en ese paso. */
function intervalosVivos(c, paso, ahora) {
  const lista = (paso === 3 ? c.p3Tramos : c.p4Tramos).slice();
  const t = ahora == null ? Date.now() : Number(ahora);
  for (const disp of Object.keys(c.activos)) {
    const act = c.activos[disp];
    if (!act || act.paso !== paso) continue;
    const fin = Math.max(act.ancla, Math.trunc(t) || 0);
    lista.push([act.ancla, fin]);
  }
  return lista;
}

/* Delta en vivo que aportan TODAS las sesiones activas (de cualquier paso).
   Compatibilidad: el tiempo abierto ahora mismo (sin doble conteo). */
export function deltaTramo(a, ahora) {
  const c = normalizarCrono(a && a.crono);
  let total = 0;
  for (const paso of CRONO_PASOS) {
    const cerrados = duracionUnion(paso === 3 ? c.p3Tramos : c.p4Tramos);
    total += Math.max(0, duracionUnion(intervalosVivos(c, paso, ahora)) - cerrados);
  }
  return total;
}

/* Milisegundos EN VIVO de un paso en el instante `ahora`: base legada + duración
   de la UNIÓN de los intervalos cerrados del paso + las sesiones activas de ese
   paso (uno o varios dispositivos a la vez cuentan UNA sola vez el traslape).
   Nunca es menor que los acumulados cerrados. */
export function msPaso(a, paso, ahora) {
  const c = normalizarCrono(a && a.crono);
  const p = Math.trunc(Number(paso));
  if (p !== 3 && p !== 4) return 0;
  const base = p === 3 ? c.baseP3Ms : c.baseP4Ms;
  return base + duracionUnion(intervalosVivos(c, p, ahora));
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
   tiene datos de cronómetro; si no, el tiempo formateado (con el tiempo de las
   sesiones activas sumado en vivo, sin doble conteo). */
export function textoCrono(a, ahora) {
  if (!tieneCrono(a)) return SIN_REGISTRO;
  return formatearMs(msTotal(a, ahora));
}

/* CIERRA LA SESIÓN ACTIVA DEL DISPOSITIVO (si la tiene): convierte SOLO su
   tramo `[ancla, ahora]` en un intervalo CERRADO del paso correspondiente,
   borra únicamente `activos[dispositivoId]` y anota su marca de cierre
   (`cierres[dispositivoId] = ahora`). NO toca las sesiones de otros
   dispositivos. Devuelve un crono NUEVO (compactado).

   Firma: cerrarSesion(crono, { dispositivoId|dispositivo, ahora })
       o: cerrarSesion(crono, dispositivoId, ahora). */
export function cerrarSesion(crono, contexto, ahora) {
  let disp, t;
  if (contexto && typeof contexto === "object") {
    disp = dispDe(contexto);
    t = (contexto.ahora != null) ? Number(contexto.ahora) : (ahora == null ? Date.now() : Number(ahora));
  } else if (typeof contexto === "string") {
    disp = dispDe(contexto);
    t = ahora == null ? Date.now() : Number(ahora);
  } else {
    disp = DISPOSITIVO_LOCAL;
    t = ahora == null ? Date.now() : Number(ahora);
  }
  if (!isFinite(t) || t <= 0) t = Date.now();
  const c = normalizarCrono(crono, { dispositivo: disp, ahora: t });
  if (!c.activos[disp]) return c;
  const act = c.activos[disp];
  const fin = Math.max(act.ancla, Math.trunc(t));
  const clave = act.paso === 3 ? "p3Tramos" : "p4Tramos";
  c[clave].push([act.ancla, fin]);
  delete c.activos[disp];
  c.cierres[disp] = Math.max(c.cierres[disp] || 0, fin);
  return compactarCrono(c);
}

/* Cierra TODAS las sesiones activas en `ahora` (p. ej. al fijar el fin
   definitivo del folio): cada `[ancla, ahora]` pasa a su paso como intervalo
   cerrado y `activos` queda vacío. Devuelve un crono NUEVO. */
export function cerrarTodasLasSesiones(crono, ahora) {
  const t = ahora == null ? Date.now() : Number(ahora);
  const c = normalizarCrono(crono, { ahora: t });
  for (const disp of Object.keys(c.activos)) {
    const act = c.activos[disp];
    const fin = Math.max(act.ancla, Math.trunc(t));
    if (act.paso === 3) c.p3Tramos.push([act.ancla, fin]);
    else c.p4Tramos.push([act.ancla, fin]);
    c.cierres[disp] = Math.max(c.cierres[disp] || 0, fin);
  }
  c.activos = {};
  return compactarCrono(c);
}

/* COMPATIBILIDAD: cierra la sesión activa del dispositivo del contexto. Si no
   se pasa contexto y hay sesiones activas, las cierra TODAS (comportamiento
   previo del tramo único). `ahora` en ms. */
export function cerrarTramo(crono, ahora, contexto) {
  const t = ahora == null ? Date.now() : Number(ahora);
  if (contexto != null) return cerrarSesion(crono, { dispositivo: dispDe(contexto), ahora: t });
  const c = normalizarCrono(crono, { ahora: t });
  if (c.activos[DISPOSITIVO_LOCAL]) return cerrarSesion(c, { dispositivo: DISPOSITIVO_LOCAL, ahora: t });
  if (!Object.keys(c.activos).length) return c;
  return cerrarTodasLasSesiones(c, t);
}

/* ABRE LA SESIÓN DEL DISPOSITIVO en `paso`. Devuelve un crono NUEVO.
   · Si el dispositivo YA tiene una sesión activa en el MISMO paso, se CONSERVA
     su ancla (no se reinicia: reiniciarla perdería el tiempo ya corrido).
   · Si su sesión activa es de OTRO paso, primero se CIERRA (su tiempo queda en
     el paso anterior) y se abre la del paso nuevo.
   · No toca las sesiones de los demás dispositivos.
   Contexto: { dispositivo|dispositivoId, ahora } o el id; `ahora` opcional. */
export function abrirSesion(crono, paso, contexto, ahora) {
  const p = Math.trunc(Number(paso));
  let disp, t;
  if (contexto && typeof contexto === "object") {
    disp = dispDe(contexto);
    t = (contexto.ahora != null) ? Number(contexto.ahora) : (ahora == null ? Date.now() : Number(ahora));
  } else if (contexto != null) {
    disp = dispDe(contexto);
    t = ahora == null ? Date.now() : Number(ahora);
  } else {
    disp = DISPOSITIVO_LOCAL;
    t = ahora == null ? Date.now() : Number(ahora);
  }
  if (!isFinite(t) || t <= 0) t = Date.now();
  const c = normalizarCrono(crono, { dispositivo: disp, ahora: t });
  if (!esPasoDeCrono(p)) return c;
  if (c.finEn) return c;                            /* terminado: nunca más cuenta */
  const actual = c.activos[disp];
  if (actual && actual.paso === p) return c;        /* ya corre en este paso: conserva ancla */
  let base = c;
  if (actual) base = cerrarSesion(c, { dispositivo: disp, ahora: t });  /* cierra el paso anterior */
  base.activos = base.activos || {};
  base.activos[disp] = { ancla: Math.trunc(t), paso: p };
  return compactarCrono(base);
}

/* COMPATIBILIDAD: abre un tramo en `paso` para el dispositivo del contexto (o
   el local si no se pasa). Devuelve un crono NUEVO. */
export function abrirTramo(crono, paso, ahora, contexto) {
  const t = ahora == null ? Date.now() : Number(ahora);
  return abrirSesion(crono, paso, { dispositivo: dispDe(contexto), ahora: t });
}

/* Punto de entrada del cronómetro: qué `crono` corresponde AHORA para ESTE
   dispositivo. Recibe el documento (a), el instante `ahora`, si el folio está
   terminado y el contexto `{ dispositivo|dispositivoId }` (la app pasa
   idDispositivo()). Comportamiento:
     · Terminado (folioTerminado) → CIERRA TODAS las sesiones activas en
       `ahora`, fija `finEn` la PRIMERA vez y no abre nada más (fin definitivo).
     · Ya tenía `finEn` (p. ej. retroceso tras terminar) → no cambia nada.
     · En Paso 3 o 4 y con el 1er dato del Paso 3 → abre la sesión de ESTE
       dispositivo en el paso actual (o conserva la suya si ya corre ahí).
     · En cualquier otro caso → cierra SOLO la sesión de ESTE dispositivo.
   NO modifica el documento; devuelve `{ crono, cambio }`. */
export function aplicarReglasCrono(a, ahora, terminado, contexto) {
  const t = ahora == null ? Date.now() : Number(ahora);
  const disp = dispDe(contexto);
  const c = normalizarCrono(a && a.crono, { dispositivo: disp, ahora: t });
  if (terminado === true) {
    const cerrado = cerrarTodasLasSesiones(c, t);
    if (!cerrado.finEn) cerrado.finEn = t;
    const outFin = compactarCrono(cerrado);
    outFin.activos = {};
    return { crono: outFin, cambio: JSON.stringify(outFin) !== JSON.stringify(c) };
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
    out = abrirSesion(out, paso, { dispositivo: disp, ahora: t });
  } else {
    out = cerrarSesion(c, { dispositivo: disp, ahora: t });
  }
  return { crono: out, cambio: JSON.stringify(out) !== JSON.stringify(c) };
}

/* ===== Reglas del cronómetro al CAPTURAR (puras sobre `crono`) ===== */

/* ¿Hay ya algún dato del Paso 3? Es lo que "inicia" el cronómetro: el primer
   `recib` o `motivo` capturado en alguna partida. */
export function hayDatoPaso3(a) {
  const ps = Array.isArray(a && a.partidas) ? a.partidas : [];
  return ps.some((p) => p && (String(p.recib == null ? "" : p.recib).trim() !== "" ||
    String(p.motivo == null ? "" : p.motivo).trim() !== ""));
}

/* ===== Fusión del cronómetro entre dispositivos (la usa fusion.js) =====
   OBJETIVO: que varios dispositivos con el folio abierto a la vez puedan abrir,
   cerrar y reabrir sin alterar ni multiplicar el tiempo.

   Entradas: `remoto` (lo que hay en Firestore) y `local` (lo que trae ESTE
   dispositivo). `contexto` = { dispositivo, ahora, abierto? }:
     · `dispositivo`: el `dispositivoId` del cliente que guarda. Decide el
       estado de SU PROPIA entrada en `activos`: si el local ya la cerró (no
       está), se borra y queda su intervalo cerrado; un remoto viejo con la
       sesión vieja JAMÁS la resucita. El resto de entradas de `activos` (las de
       los otros dispositivos) se conservan intactas.
     · `abierto === true`: el cliente sigue abierto pero su sesión local aún no
       arrancó; se adopta la del remoto SOLO si ese dispositivo no la cerró ya
       (su marca en `cierres` es anterior al ancla).
     · Sin `dispositivo`: se cae al `dispositivoId` del documento (local y, si
       no, remoto). Con ambos ausentes se usa la clave interna local.
   Reglas:
     · Intervalos cerrados: se unen los de AMBOS lados por paso y se COMPACTAN
       con unirIntervalos() (el traslapado se cuenta una sola vez).
     · Sesiones activas: para cada dispositivo que no sea el que guarda, la
       entrada del remoto y la del local se combinan (la del mismo paso conserva
       la ancla más ANTIGUA). Las del documento remoto del formato previo
       (`tramo` compartido) solo aplican a la sesión de ESTE dispositivo.
     · Inicio: el más antiguo (>0). Fin: el más antiguo (>0) y definitivo: con
       fin se cierran todas las sesiones y no se abre ninguna. */
export function fusionarCrono(remoto, local, contexto) {
  const ctx = (contexto && typeof contexto === "object") ? contexto : {};
  const ahora = ctx.ahora != null && isFinite(Number(ctx.ahora)) ? Math.trunc(Number(ctx.ahora)) : Date.now();
  const dispGuardador = claveDisp(ctx.dispositivo) || claveDisp(ctx.dispositivoId) ||
    claveDisp(local && local.dispositivoId) || claveDisp(remoto && remoto.dispositivoId) ||
    DISPOSITIVO_LOCAL;
  const r = normalizarCrono(remoto, { dispositivo: dispGuardador, ahora });
  const l = normalizarCrono(local, { dispositivo: dispGuardador, ahora });
  const out = cronoVacio();

  const inicio = [r.iniciadoEn || 0, l.iniciadoEn || 0].filter((x) => x > 0);
  if (inicio.length) out.iniciadoEn = Math.min.apply(null, inicio);
  const fines = [r.finEn || 0, l.finEn || 0].filter((x) => x > 0);
  if (fines.length) out.finEn = Math.min.apply(null, fines);

  out.baseP3Ms = Math.max(r.baseP3Ms, l.baseP3Ms);
  out.baseP4Ms = Math.max(r.baseP4Ms, l.baseP4Ms);
  out.p3Tramos = r.p3Tramos.concat(l.p3Tramos);
  out.p4Tramos = r.p4Tramos.concat(l.p4Tramos);

  /* Cierres por dispositivo: el más reciente (impide que un remoto viejo
     resucite una sesión que ese dispositivo ya cerró). */
  out.cierres = Object.assign({}, r.cierres);
  for (const disp of Object.keys(l.cierres)) {
    out.cierres[disp] = Math.max(out.cierres[disp] || 0, l.cierres[disp]);
  }

  /* Sesiones activas:
       · Dispositivo que guarda: manda el LOCAL (su estado real ahora). Si el
         local no está (lo cerró), queda borrado aunque el remoto lo tenga.
       · Demás dispositivos: se conserva la sesión de ambos lados (ancla más
         antigua si ambos están en el mismo paso), SALVO que ese dispositivo ya
         tenga una marca de cierre POSTERIOR al ancla (su sesión vieja no
         revive). */
  const activos = {};
  const yaCerrado = (disp, act) => {
    /* Sesión válida si su ancla es igual o posterior al último cierre de ese
       dispositivo (cerrar en T y reabrir en T es legítimo). Solo una sesión
       ANTERIOR al último cierre (resucitada por un documento viejo) se descarta. */
    const cierre = out.cierres[disp] || 0;
    return cierre > act.ancla;
  };
  for (const disp of Object.keys(r.activos)) {
    if (disp === dispGuardador) continue;       /* ese lo decide su local (abajo) */
    const act = r.activos[disp];
    if (!yaCerrado(disp, act)) activos[disp] = Object.assign({}, act);
  }
  for (const disp of Object.keys(l.activos)) {
    if (disp === dispGuardador) continue;
    const act = l.activos[disp];
    if (yaCerrado(disp, act)) continue;
    const prev = activos[disp];
    if (!prev) activos[disp] = Object.assign({}, act);
    else if (prev.paso === act.paso) activos[disp] = { ancla: Math.min(prev.ancla, act.ancla), paso: prev.paso };
    else activos[disp] = Object.assign({}, act);
  }
  /* La entrada del dispositivo que guarda se decide SOLO por su local. */
  if (l.activos[dispGuardador]) activos[dispGuardador] = Object.assign({}, l.activos[dispGuardador]);
  else if (ctx.abierto === true) {
    /* Sigue abierto pero aún sin sesión local: se adopta la del remoto solo si
       ese dispositivo NO la cerró (su marca de cierre es anterior a su ancla). */
    const actR = r.activos[dispGuardador];
    const cierre = out.cierres[dispGuardador] || 0;
    if (actR && !(cierre >= actR.ancla)) activos[dispGuardador] = Object.assign({}, actR);
  }
  out.activos = activos;
  if (out.finEn) {
    /* Fin definitivo: las sesiones que quedaran abiertas se CIERRAN en `finEn`
       (su tiempo ya corrido cuenta UNA vez) y `activos` queda vacío. */
    const fin = out.finEn;
    for (const disp of Object.keys(out.activos)) {
      const act = out.activos[disp];
      const finAct = Math.max(act.ancla, fin);
      if (act.paso === 3) out.p3Tramos.push([act.ancla, finAct]);
      else out.p4Tramos.push([act.ancla, finAct]);
      out.cierres[disp] = Math.max(out.cierres[disp] || 0, finAct);
    }
    out.activos = {};
  }
  return compactarCrono(out);
}
