/* ===========================================================================
 * fusion.js — Fusión de folios para trabajo SIMULTÁNEO (módulo puro).
 * ---------------------------------------------------------------------------
 * Varios usuarios pueden capturar EL MISMO folio desde dispositivos distintos.
 * El problema original: app.js guardaba con setDoc(), que REEMPLAZA el documento
 * entero. Si dos personas editaban a la vez, la última en guardar borraba por
 * completo lo del otro (pérdida de datos silenciosa).
 *
 * Aquí vive la política de fusión, PURA y sin DOM ni Firestore: recibe el
 * documento REMOTO (lo que hay en Firestore) y el LOCAL (lo que se está
 * capturando) y devuelve el documento que debe quedar. app.js solo la aplica
 * dentro de una transacción (ver store.save()).
 *
 * Decisiones de diseño:
 *  · PARTIDAS POR `pid`: cada partida lleva un identificador estable `pid`. Así
 *    la fusión es PARTIDA A PARTIDA (no por índice): si un usuario borra la fila
 *    2, las demás no se desplazan ni se confunden entre sí. Las partidas viejas
 *    (sin pid) se migran al abrirlas (ver asignarPids()).
 *  · NADA SE PISA CON VACÍO: un valor capturado (no vacío) nunca se reemplaza por
 *    uno vacío. Evita que un cliente con una pantalla desactualizada borre el
 *    conteo que otro acaba de teclear.
 *  · VACIAR A PROPÓSITO (`_m`): la regla anterior también impedía borrar un dato
 *    uno mismo. Para distinguir "nunca lo capturé / mi pantalla está vieja" de
 *    "lo vacié yo a propósito" se lleva una MARCA por campo (`_m`) con la lista
 *    blanca de campos que ESTE cliente tocó de verdad (ver marcarCampo() en
 *    app.js). Un campo marcado GANA siempre, incluso en blanco; un campo que este
 *    cliente no tocó se queda con lo capturado del otro lado. `_m` es estado de
 *    fusión: app.js NUNCA lo escribe en Firestore (igual que `_t` y `_fb`).
 *  · EL PASO LO DECIDE QUIEN GUARDA, NO EL MÁXIMO: `paso` es SIEMPRE el del
 *    cliente local (el que tiene la pantalla delante). Antes se tomaba
 *    max(remoto, local) para que una pestaña vieja no retrocediera el folio; el
 *    efecto era que, desde el Paso 5, el botón "Anterior" y la barra de pasos
 *    parecían no hacer nada (el guardado devolvía el 5). Como ahora la app guarda
 *    el paso elegido de forma EXPLÍCITA al navegar, el máximo ya no protege nada:
 *    impide el retroceso legítimo. Un valor inválido (0, vacío, texto) cae al del
 *    remoto para no romper el esquema de las reglas.
 *  · CIERRE DEL CICLO: `finalizadoEn` se fija la PRIMERA vez que el folio llega
 *    al Paso 5 y NO se borra al retroceder (es la marca que usa la purga de
 *    folios a la semana; ver depuracion.js).
 *  · ALTAS Y BAJAS SIMULTÁNEAS:
 *      - Alta en cualquiera de los dos → se conserva (nadie pierde una partida
 *        recién agregada).
 *      - Baja (borrado) → se registra en `borradas` (pid + marca de tiempo) para
 *        que la partida NO reviva si el otro cliente la sigue teniendo en pantalla.
 *        Gana la acción más RECIENTE: si la edición es posterior al borrado, la
 *        partida se restaura con lo editado.
 *  · REVISIÓN Y SELLOS: `rev` se incrementa (máximo + 1) para detectar carreras, y
 *    `actualizadoPor`/`actualizadoEn` los fija SIEMPRE el cliente que guarda
 *    (nunca se copian del documento remoto: un sello viejo en un guardado nuevo
 *    es un error y las reglas lo rechazarían).
 *
 * Es un módulo ES sin imports, igual que busqueda.js: lo carga app.js y lo prueba
 * tests/fusion.test.cjs.
 * ======================================================================== */

/* CRONÓMETRO: fusionarCrono() vive en crono.js (módulo puro con pruebas). Aquí se
   importa para que fusionar() y fusionarPantalla() NO dupliquen el tiempo entre
   dos dispositivos abiertos. Antes este archivo no tenía imports; se agrega este
   único y los tests que cargan fusion.js en un vm (verificar-pasos.cjs / tests)
   inyectan crono.js junto a fusion.js. */
import { fusionarCrono, cronoADocumento } from "./crono.js";

/* Campos de una partida en el orden canónico en que se comparan/escriben.
   `motivo` (Paso 3: motivo de la incidencia) y `comentario` (Paso 4) son texto
   libre por partida; ver esquema.js (TEXTOS_PARTIDA) para sus topes. Se listan
   aquí porque los tres módulos (app.js, esquema.js y fusion.js) deben hablar del
   MISMO contrato. */
export const CAMPOS_PARTIDA = ["codigo", "desc", "fact", "recib", "realPV", "realBR", "motivo", "comentario"];

/* Campos de la CABECERA del folio (datos de la factura) que también se fusionan
   campo a campo, porque dos usuarios pueden estar en pasos distintos del mismo
   folio (uno en Datos de la factura y otro en Partidas). */
export const CAMPOS_CABECERA = [
  "fecha",
  "proveedor",
  "folio",
  "email",
  "verificador"
];

/* Campos que cada usuario puede marcar como "modificados" (ver `_m`). Es una
   LISTA BLANCA a propósito: `real` se deriva siempre de PV+BR y `pid` es la
   identidad de la fila; ninguno de los dos se marca ni se envía de vuelta.
   Cualquier nombre que no esté aquí se IGNORA: `_m` se copia del documento local
   (que en modo nube llega tal cual de Firestore para un folio reabierto), así que
   no se puede dejar entrar contenido ajeno a la fusión. */
export const CAMPOS_MARCA = {
  cabecera: CAMPOS_CABECERA,
  partida: ["codigo", "desc", "fact", "recib", "realPV", "realBR", "motivo", "comentario"]
};


/* Marcas de fusión: nunca se persisten (app.js las borra antes de escribir).
   `_dispositivo` es el identificador INTERNO del dispositivo que guarda: NO se
   persiste como tal (la app lo escribe en el campo normal `dispositivoId`), es
   solo el transporte entre app.js y fusionar() para saber de quién es el cambio. */
const CLAVES_ESTADO = ["_t", "_m", "_fb", "_dispositivo"];

/* Campo NORMAL del documento que dice qué dispositivo guardó al final. Los
   folios viejos no lo traen: por eso nunca se exige (ver contenidoValido() de
   firestore.rules — las reglas no lo limitan ni lo prohíben). Si llega algo raro
   (no texto), se normaliza a texto y se acota a 128 caracteres. */
export function dispositivoDe(doc) {
  const v = doc && doc.dispositivoId;
  if (typeof v !== "string") return "";
  return v.slice(0, 128);
}

/* Paso que cierra el ciclo de conteos (el último de la captura). Es el valor de
   ULTIMO_PASO en esquema.js: aquí se usa un nombre local para que fusion.js siga
   siendo autónomo (no importa nada). */
const PASO_ULTIMO = 5;


/* Lista normalizada de campos marcados de una partida, o null si no hay marcas.
   Acepta dos formas, y las mira AMBAS:
     · `partida._m` → marcas puestas en la PROPIA fila (por una fila editada
       antes de guardar; se limpian al persistir).
     · `doc._m.partidas[pid]` → marcas del folio, tal como quedaron guardadas en
       el documento (el `pid` es la identidad estable que sobrevive al guardado). */
function camposMarcados(partida, pid, doc){
  const enFila = partida && partida._m;
  const enDoc = doc && doc._m;
  const saca = (m) => m === true ? CAMPOS_MARCA.partida
                 : Array.isArray(m) ? m
                 : (m && m.partidas && Array.isArray(m.partidas[pid])) ? m.partidas[pid] : [];
  const lista = (enDoc ? saca(enDoc) : []).concat(enFila ? saca(enFila) : []);
  if (!enDoc && !enFila) return null;
  return lista.filter((c) => CAMPOS_MARCA.partida.includes(c));
}

/* Marcas de CABECERA de un documento (mismo formato `_m`, sin `partidas`). */
function cabeceraMarcada(doc){
  const m = doc && doc._m;
  if(!m || typeof m !== "object") return [];
  const lista = m === true ? CAMPOS_CABECERA
              : Array.isArray(m) ? m
              : (Array.isArray(m.cabecera) ? m.cabecera : []);
  return lista.filter((c) => CAMPOS_CABECERA.includes(c));
}

function vacio(v) {
  return v == null || (typeof v === "string" && v.trim() === "");
}

/* Paso válido para el esquema de las reglas (entero 1..PASO_ULTIMO). */
function pasoValido(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= PASO_ULTIMO;
}

/* --- Protección contra VACIADO DESTRUCTIVO (hallazgo B de la auditoría).
   El diseño quiere permitir vaciar un campo A PROPÓSITO (marcas `_m`), pero con
   `folio: ""` y `proveedor: ""` en el MISMO cambio el folio deja de ser
   identificable: ni aparece en el historial por su número ni se puede buscar por
   proveedor. Eso pasa de verdad cuando una pestaña vieja escribe su pantalla en
   blanco encima del trabajo de otro.
   Regla: en un UPDATE no se pueden dejar VACÍOS a la vez `folio` y `proveedor`.
   firestore.rules aplica la misma condición (cambioAuditable()), así que el
   cliente nunca envía algo que el servidor vaya a rechazar. */
export const CAMPOS_ESENCIALES = ["folio", "proveedor"];

export function vaciadoDestructivo(doc) {
  if (!doc) return false;
  return CAMPOS_ESENCIALES.every((c) => vacio(doc[c]));
}

/* ¿El guardado conserva la firma del registro? Un cambio que deja `folio` y
   `proveedor` vacíos a la vez sobre un documento que SÍ los tenía se rechaza en
   el cliente (con un mensaje claro) antes de golpear la red, en lugar de llegar
   como un `permission-denied` que parecía un problema de cuentas. El override
   explícito (`por` no vacío + `rev` incrementado) permite vaciar en casos
   legítimos (un folio capturado por error), igual que la regla del servidor. */
export function requiereConfirmacionDeVaciado(remoto, final) {
  if (!remoto) return false;                       /* documento NUEVO: no hay nada que perder */
  if (!vaciadoDestructivo(final)) return false;
  const antesIdentificable = CAMPOS_ESENCIALES.some((c) => !vacio(remoto[c]));
  if (!antesIdentificable) return false;           /* ya estaba vacío: no hay cambio destructivo */
  return true;
}


/* Suma PV + BR para recalcular `real` de una partida (mismo criterio que
   sumarReal() en app.js: si NINGUNA división tiene captura, `real` queda ""). */
function recalcularReal(p) {
  const pv = p.realPV === "" || p.realPV == null ? null : Number(p.realPV);
  const br = p.realBR === "" || p.realBR == null ? null : Number(p.realBR);
  if (pv == null && br == null) return "";
  return String((pv || 0) + (br || 0));
}

/* Registra que ESTE usuario modificó un campo, para poder guardarlo tal cual
   (incluso vacío) y vencer el "nada se pisa con vacío". Devuelve `_m` NUEVO.
   Parámetros:
     m    : marcas actuales del documento (objeto `_m`, o falsy).
     campo: nombre del campo tocado.
     pid  : partida a la que pertenece, o falsy si es un campo de CABECERA.
   Acepta basura sin fallar (un `_m` raro se degrada a unas marcas válidas). El
   resultado es un objeto NUEVO, así que quien lo use conserva la referencia. */
export function marcarCampo(m, campo, pid) {
  const base = (m && typeof m === "object" && !Array.isArray(m)) ? m : {};
  const cabecera = Array.isArray(base.cabecera) ? base.cabecera.slice() : [];
  const partidas = Object.assign({}, base.partidas);
  if (pid) {
    const previos = Array.isArray(partidas[pid]) ? partidas[pid] : [];
    partidas[pid] = previos.concat(campo);
  } else {
    cabecera.push(campo);
  }
  return {
    cabecera: cabecera.filter((c) => CAMPOS_CABECERA.includes(c)),
    partidas
  };
}

/* Borra las marcas de fusión (`_t`, `_m`, `_fb`) de TODO el documento, sobre una
   copia: las de cada partida y el mapa `_m` de la cabecera. Devuelve el documento
   listo para Firestore y, sin efectos secundarios, el usado por el modo local
   (localStorage). Es el ÚNICO punto que conoce las claves internas. */
export function firmar(doc) {
  const d = Object.assign({}, doc || {});
  d.partidas = asignarPids(d.partidas).map((p) => {
    const copia = Object.assign({}, p);
    CLAVES_ESTADO.forEach((k) => { delete copia[k]; });
    return copia;
  });
  CLAVES_ESTADO.forEach((k) => { delete d[k]; });
  /* `dispositivoId` debe ser texto corto (o no existir): un valor raro nunca
     debe llegar a Firestore (las reglas no lo validan y quedaría basura). */
  const disp = dispositivoDe(d);
  if (disp) d.dispositivoId = disp; else delete d.dispositivoId;
  /* Cronómetro: los intervalos cerrados viajan como mapas `{ i, f }` (Firestore
     no admite arrays anidados); memoria y fusión usan pares [ini, fin]. */
  if (d.crono != null) d.crono = cronoADocumento(d.crono);
  d._fb = firma(d);
  return d;
}

/* Marca de tiempo (número) del último cambio de un sello, para desempatar.
   Acepta números (epoch ms), objetos Date y los sentinelas de Firestore (que
   traen toMillis()); cualquier otra cosa cuenta como 0 (el más antiguo). */
function marcaTiempo(v) {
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

/* Genera un `pid` estable a partir del índice y el contenido de una partida.
   Se usa SOLO para migrar documentos viejos que no traen pid: el resultado es
   determinista (mismo contenido → mismo pid), de modo que dos clientes que abran
   el mismo documento viejo derivan el MISMO pid y la fusión los empareja. */
export function pidDe(p, i) {
  if (p && typeof p.pid === "string" && p.pid) return p.pid;
  const semilla = [i, p && p.codigo, p && p.desc, p && p.fact, p && p.recib]
    .map((x) => String(x == null ? "" : x))
    .join("\u0001");
  let h = 2166136261;
  for (let k = 0; k < semilla.length; k++) {
    h ^= semilla.charCodeAt(k);
    h = Math.imul(h, 16777619);
  }
  return "p" + (h >>> 0).toString(36);
}

/* Garantiza que TODA partida tenga un `pid` único. Los documentos de partidas
   viejas no lo traen: al abrirlos en el cliente se les asigna (migración en el
   aire). Si dos pids colisionaran (contenido idéntico en dos filas), se
   desambigua con el índice. Devuelve una copia nueva (no muta la entrada). */
export function asignarPids(partidas) {
  const lista = Array.isArray(partidas) ? partidas : [];
  const usados = new Set();
  return lista.map((p, i) => {
    const copia = Object.assign({}, p);
    let pid = pidDe(copia, i);
    while (usados.has(pid)) pid = pid + "-" + i.toString(36);
    usados.add(pid);
    copia.pid = pid;
    return copia;
  });
}

/* Fusiona UNA partida editada por ambos lados. Reglas:
   · Se toman los campos del lado MÁS RECIENTE (según `_t`), pero un valor
     capturado del lado más viejo NUNCA se pierde si el más nuevo lo trae vacío.
   · EXCEPCIÓN: un campo que este cliente MARCA como modificado (`_m`) gana tal
     cual, aunque venga vacío: es un vaciado DELIBERADO, no una pantalla vieja.
   · `real` se recalcula de PV+BR (nunca se queda desincronizado).
   · `motivo` y `comentario` siguen la misma regla: se fusionan campo a campo y
     solo un vaciado marcado (`_m`) los borra. Un documento viejo sin ellos los
     recibe como "" (las reglas los aceptan vacíos). */
function fusionarPartida(remota, local, localEsMasNueva, localDoc) {
  const nueva = localEsMasNueva ? local : remota;
  const vieja = localEsMasNueva ? remota : local;
  const out = { pid: nueva.pid };
  const marcados = camposMarcados(local, nueva.pid, localDoc);
  for (const c of CAMPOS_PARTIDA) {
    let v;
    if (marcados && marcados.includes(c)) {
      /* Decisión explícita del usuario en ESTA sesión: gana, incluso en blanco. */
      v = local[c];
    } else {
      v = vacio(nueva[c]) ? vieja[c] : nueva[c];
    }
    out[c] = v == null ? "" : v;
  }
  out.real = recalcularReal(out);
  /* La marca de tiempo de la partida sobrevive para futuras fusiones. */
  const t = Math.max(marcaTiempo(remota && remota._t), marcaTiempo(local && local._t));
  if (t) out._t = t;
  return out;
}

/* Fusiona el documento COMPLETO. Devuelve un documento NUEVO que el cliente debe
   escribir. Parámetros:
     remoto : lo que hay en Firestore (o null si aún no existe).
     local  : lo que el usuario tiene en pantalla.
     sello  : { por, en } → quién y cuándo guarda (se fijan aquí, SIEMPRE). */
export function fusionar(remoto, local, sello) {
  const s = sello || {};
  const r = remoto || {};
  const l = local || {};
  const tRemoto = marcaTiempo(r.actualizadoEn) || marcaTiempo(r.actualizado);
  const tLocal = marcaTiempo(l.actualizadoEn) || marcaTiempo(l.actualizado);
  const localEsMasNueva = tLocal >= tRemoto;

  /* --- Bajas: se acumulan ambas listas, quedándose con la marca más reciente
     por pid. De aquí sale el conjunto de pids que deben respetarse como
     borrados. --- */
  const borradas = new Map();
  const acumular = (lista) => {
    (Array.isArray(lista) ? lista : []).forEach((b) => {
      const pid = b && (b.pid || (typeof b === "string" ? b : ""));
      if (!pid) return;
      const t = marcaTiempo(b && b.t);
      if (!borradas.has(pid) || t > borradas.get(pid).t) borradas.set(pid, { pid, t });
    });
  };
  acumular(r.borradas);
  acumular(l.borradas);

  /* --- Partidas: se indexan por pid para fusionarlas una a una. --- */
  const mapRemoto = new Map(asignarPids(r.partidas).map((p) => [p.pid, p]));
  const mapLocal = new Map(asignarPids(l.partidas).map((p) => [p.pid, p]));

  const pids = [];
  const vistos = new Set();
  /* Se respeta el ORDEN del lado local (lo que el usuario ve ahora mismo) y se
     agregan al final las partidas que solo existen en el remoto. */
  for (const p of mapLocal.values()) {
    if (!vistos.has(p.pid)) { pids.push(p.pid); vistos.add(p.pid); }
  }
  for (const p of mapRemoto.values()) {
    if (!vistos.has(p.pid)) { pids.push(p.pid); vistos.add(p.pid); }
  }

  const partidas = [];
  for (const pid of pids) {
    const pr = mapRemoto.get(pid);
    const pl = mapLocal.get(pid);
    const baja = borradas.get(pid);
    const tEdicion = Math.max(marcaTiempo(pr && pr._t), marcaTiempo(pl && pl._t));

    if (baja && tEdicion <= baja.t) continue;             /* borrada y sin edición posterior: no revive */
    if (baja && tEdicion > baja.t) borradas.delete(pid);  /* editada DESPUÉS del borrado: se restaura */
    if (pr && pl) partidas.push(fusionarPartida(pr, pl, localEsMasNueva, l));
    else partidas.push(Object.assign({}, pr || pl));
  }

  /* --- Cabecera: campo a campo (no pisa con vacío) y `paso` que NO retrocede.
     Un campo marcado por este cliente (`_m`) gana tal cual, aunque vaya vacío:
     vaciar el folio a propósito es una decisión, no una pantalla desactualizada. --- */
  const out = {};
  const marcadosCab = cabeceraMarcada(l);
  for (const c of CAMPOS_CABECERA) {
    if (marcadosCab.includes(c)) { out[c] = l[c] == null ? "" : l[c]; continue; }
    const nueva = localEsMasNueva ? l[c] : r[c];
    const vieja = localEsMasNueva ? r[c] : l[c];
    out[c] = vacio(nueva) ? (vieja == null ? "" : vieja) : nueva;
  }
  out.id = r.id || l.id;
  out.uid = r.uid || l.uid;
  out.creado = marcaTiempo(r.creado) || l.creado;
  /* --- Paso: lo decide QUIEN GUARDA (ver la nota de cabecera). Se acepta el
     valor local si es un entero de 1..PASO_FINAL; si no, se conserva el remoto.
     El retroceso es una decisión del usuario (botón Anterior / barra de pasos) y
     se guarda explícitamente, así que ya no se toma el máximo: hacerlo impedía
     volver del Paso 5 a los anteriores. --- */
  out.paso = pasoValido(l.paso) ? Math.trunc(Number(l.paso)) : pasoValido(r.paso) ? Math.trunc(Number(r.paso)) : 1;
  /* --- Cierre del ciclo: la marca `finalizadoEn` se pone la PRIMERA vez que el
     folio llega al Paso 5 y NO se pierde al retroceder (es la referencia de la
     purga semanal; ver depuracion.js). --- */
  const fin = marcaTiempo(r.finalizadoEn) || marcaTiempo(l.finalizadoEn);
  if (fin > 0) out.finalizadoEn = fin;
  else if (out.paso >= PASO_ULTIMO) out.finalizadoEn = marcaTiempo(s.en) || marcaTiempo(l.actualizado) || 0;

  /* --- Sellos y revisión: SIEMPRE del cliente que guarda. --- */
  out.rev = Math.max(Number(r.rev) || 0, Number(l.rev) || 0) + 1;
  out.actualizadoPor = s.por;
  out.actualizadoEn = s.en;
  out.actualizado = marcaTiempo(s.en);
  /* --- Dispositivo que guarda: el ID INTERNO de quien escribe, NUNCA el del
     documento remoto (heredarlo haría creer a los demás que el cambio es suyo).
     Si no se pasa (`s.dispositivo`), se conserva el remoto para no perder el
     dato de los documentos que ya lo traían. --- */
  const disp = s.dispositivo != null ? String(s.dispositivo).slice(0, 128) : dispositivoDe(r);
  if (disp) out.dispositivoId = disp; else delete out.dispositivoId;

  /* --- CRONÓMETRO (crono.js): sesiones POR DISPOSITIVO + unión de intervalos.
     Se fusiona con fusionarCrono() pasando el dispositivo de QUIEN GUARDA:
       · su propia entrada en `activos` la decide su local (si cerró, se borra;
         un remoto viejo NO la resucita) y las de los demás se conservan;
       · los intervalos cerrados se unen y se compactan (sin doble conteo).
     · `s.cronoAbierto === true` indica que este dispositivo sigue en captura
       (aunque su sesión local aún no haya arrancado): solo entonces puede
       adoptar la sesión remota de SU dispositivo si no la cerró ya.
     Es OPCIONAL: un documento viejo sin `crono` sigue sin él (fusionarCrono con
     ambos vacíos devuelve el vacío → no se escribe). --- */
  const dispSello = s.dispositivo != null ? String(s.dispositivo).slice(0, 128) : dispositivoDe(l) || dispositivoDe(r);
  const cronoF = fusionarCrono(r.crono, l.crono, {
    dispositivo: dispSello,
    ahora: marcaTiempo(s.en) || Number(s.en) || Date.now(),
    abierto: s.cronoAbierto === true
  });
  const cronoTiene = !!(cronoF.iniciadoEn || cronoF.finEn || cronoF.p3Ms > 0 || cronoF.p4Ms > 0 ||
    (cronoF.p3Tramos && cronoF.p3Tramos.length) || (cronoF.p4Tramos && cronoF.p4Tramos.length) ||
    (cronoF.activos && Object.keys(cronoF.activos).length) || cronoF.tramo);
  if (cronoTiene) out.crono = cronoF;

  /* --- Campos opcionales heredados de documentos viejos: solo si siguen válidos. --- */
  const linea = r.linea != null ? r.linea : l.linea;
  if (linea === "Volkswagen" || linea === "Chevrolet") out.linea = linea;
  const encargado = vacio(l.encargado) ? r.encargado : l.encargado;
  if (typeof encargado === "string" && encargado.trim()) out.encargado = encargado;

  out.partidas = partidas;
  const listaBorradas = [...borradas.values()].sort((a, b) => (a.pid < b.pid ? -1 : 1));
  if (listaBorradas.length) out.borradas = listaBorradas;
  return out;
}

/* ===== Fusión de PANTALLA (cambio remoto mientras se captura) =====
   `fusionarPantalla(remoto, pantalla, base, sello)`: lo que debe verse EN PANTALLA
   cuando llega un documento del servidor que NO es un eco propio.
   Antes, con un campo enfocado (o con cambios sin guardar), el documento remoto
   solo se anotaba en `folioRemoto` y no se mostraba hasta recargar. Ahora:
     1) Se parte del REMOTO fusionado con la BASE (lo último confirmado por este
        dispositivo): se aplica EXACTAMENTE lo que cambió el otro, también un
        vaciado deliberado suyo.
     2) Encima se re-aplican los campos que ESTE dispositivo tiene pendientes de
        confirmar (`marcasPendientes`): lo tecleado aquí no se pierde aunque no
        esté guardado; al salvar, fusionar() decide y escribe.
     3) El `paso` de la pantalla se respeta (el paso lo decide quien guarda).
     4) `actualizadoEn`/`actualizado` son los del REMOTO (sello del SERVIDOR): al
        guardar este dispositivo, fusionar() verá el remoto como MÁS NUEVO y no
        pisará con valores viejos.
   `base` puede ser null (folio aún sin confirmar): todo lo de la pantalla cuenta
   como pendiente. */
export function fusionarPantalla(remoto, pantalla, base, sello) {
  const r = remoto || {};
  const l = pantalla || {};
  const s = sello || {};
  /* `pasoFijo`: el paso de la pantalla que NO se debe mover aunque el otro
     dispositivo haya cambiado de paso (p. ej. hay un campo con el cursor: cambiar
     de paso cerraría la pantalla que se está usando). */
  const pasoFijo = sello && sello.pasoFijo != null ? Math.trunc(Number(sello.pasoFijo)) : null;
  /* El documento que ACABA DE LLEGAR es, por definición, más nuevo que la base
     confirmada: se le da un sello mayor que el de la base para que `fusionar()`
     aplique TODO lo suyo (también cuando los sellos vienen en texto o coinciden
     por llegar en el mismo milisegundo). Los sellos buenos se restauran después. */
  const tBase = marcaTiempo(base && base.actualizadoEn) || marcaTiempo(base && base.actualizado) || 0;
  const tRem = marcaTiempo(r.actualizadoEn) || marcaTiempo(r.actualizado) || 0;
  const tFijo = Math.max(tBase, tRem) + 1;
  const remRem = Object.assign({}, r, { actualizadoEn: tFijo, actualizado: tFijo });
  const baseRem = base ? Object.assign({}, base, { actualizadoEn: 0, actualizado: 0 }) : null;
  const out = fusionar(remRem, baseRem || l, s);
  out.actualizadoEn = r.actualizadoEn;
  out.actualizado = r.actualizado;
  /* El contador real es el del remoto: `fusionar` pudo tomar `rev` de la base. */
  out.rev = Math.max(Number(r.rev) || 0, Number(l.rev) || 0);
  /* LO QUE EL OTRO CAMBIÓ, TAL CUAL (también si lo VACIÓ a propósito): `fusionar()`
     no pisa un valor capturado con un vacío porque no puede distinguir un vaciado
     deliberado de una pantalla vieja. Aquí SÍ se sabe: si el remoto difiere de la
     base confirmada, ese es un cambio real del otro dispositivo y se muestra. */
  if (base) {
    for (const c of CAMPOS_CABECERA) {
      const vr = r[c] == null ? "" : String(r[c]);
      const vb = base[c] == null ? "" : String(base[c]);
      if (vr !== vb) out[c] = r[c] == null ? "" : r[c];
    }
  }
  const pend = marcasPendientes(l, base);
  const ca = Array.isArray(pend.cabecera) ? pend.cabecera : [];
  for (const c of CAMPOS_CABECERA) {
    if (ca.includes(c)) out[c] = l[c] == null ? "" : l[c];
  }
  /* `paso`: el de la PANTALLA solo si el usuario lo movió de lo confirmado
     (`base`); si no lo tocó, manda el remoto (así el paso del otro dispositivo se
     ve al instante). La decisión al GUARDAR sigue siendo del que guarda: `fusionar()`
     ya toma el paso local. `finalizadoEn`: se conserva la marca más antigua (la
     primera vez que llegó al Paso 5 no se pierde). */
  const pasoBase = base && pasoValido(base.paso) ? Math.trunc(Number(base.paso)) : null;
  const pasoPant = pasoValido(l.paso) ? Math.trunc(Number(l.paso)) : null;
  const pasoRem = pasoValido(r.paso) ? Math.trunc(Number(r.paso)) : null;
  if (pasoFijo != null && pasoValido(pasoFijo)) out.paso = pasoFijo;                       /* hay un campo en uso: no se cambia de paso */
  else if (pasoPant != null && pasoBase != null && pasoPant !== pasoBase) out.paso = pasoPant;  /* el usuario movió el paso aquí */
  else if (pasoRem != null && base) out.paso = pasoRem;                                    /* no lo tocó: manda el remoto */
  else if (pasoPant != null) out.paso = pasoPant;
  const finPant = marcaTiempo(l.finalizadoEn);
  const finBase = marcaTiempo(base && base.finalizadoEn);
  const finOut = marcaTiempo(out.finalizadoEn);
  const fin = Math.max(finPant, finBase, finOut);
  if (fin > 0) out.finalizadoEn = fin;

  /* CRONÓMETRO en pantalla: lo que el otro dispositivo registró (inicio/fin,
     intervalos cerrados y sesiones activas) se VE al instante, fusionado con lo
     local por fusionarCrono() SIN tocar la sesión propia ni duplicar el tramo:
     el dispositivo que mira conserva su propia entrada en `activos` y ve las de
     los demás (así ambos ven el tiempo unido exacto). Si ninguno tiene crono,
     no se agrega la clave. */
  const dispPant = s.dispositivo != null ? String(s.dispositivo).slice(0, 128) : dispositivoDe(l) || dispositivoDe(r);
  const cronoPant = fusionarCrono(r.crono, l.crono, {
    dispositivo: dispPant,
    ahora: marcaTiempo(s.en) || Number(s.en) || Date.now(),
    abierto: true
  });
  if (cronoPant.iniciadoEn || cronoPant.finEn || cronoPant.p3Ms > 0 || cronoPant.p4Ms > 0 ||
      (cronoPant.p3Tramos && cronoPant.p3Tramos.length) || (cronoPant.p4Tramos && cronoPant.p4Tramos.length) ||
      (cronoPant.activos && Object.keys(cronoPant.activos).length) || cronoPant.tramo) {
    out.crono = cronoPant;
  }

  /* Partidas: orden de la pantalla (el usuario puede estar viendo una fila), sin
     perder las filas que solo existen en el remoto; y a cada fila se le aplican
     los campos pendientes de ESTE dispositivo. */
  const enOut = new Map(asignarPids(out.partidas).map((p) => [p.pid, p]));
  const enPant = new Map(asignarPids(l.partidas).map((p) => [p.pid, p]));
  const orden = [];
  const vistos = new Set();
  for (const p of asignarPids(l.partidas)) if (!vistos.has(p.pid)) { orden.push(p.pid); vistos.add(p.pid); }
  for (const p of asignarPids(out.partidas)) if (!vistos.has(p.pid)) { orden.push(p.pid); vistos.add(p.pid); }
  const partidas = [];
  const enRem = new Map(asignarPids(r.partidas).map((p) => [p.pid, p]));
  const enBase = new Map(asignarPids(base && base.partidas).map((p) => [p.pid, p]));
  for (const pid of orden) {
    const po = enOut.get(pid);
    const pp = enPant.get(pid);
    if (!po) { if (pp) partidas.push(Object.assign({}, pp)); continue; }
    if (!pp) { partidas.push(Object.assign({}, po)); continue; }
    const mezcla = Object.assign({}, po);
    /* Lo que el otro cambió en esta fila (incluido un vaciado deliberado) se ve. */
    const pr = enRem.get(pid);
    const pb = enBase.get(pid);
    if (base && pr && pb) {
      for (const c of CAMPOS_PARTIDA) {
        const vr = pr[c] == null ? "" : String(pr[c]);
        const vb = pb[c] == null ? "" : String(pb[c]);
        if (vr !== vb) mezcla[c] = pr[c] == null ? "" : pr[c];
      }
    }
    const pendCampos = Array.isArray(pend.partidas[pid]) ? pend.partidas[pid] : [];
    for (const c of pendCampos) if (CAMPOS_PARTIDA.includes(c)) mezcla[c] = pp[c] == null ? "" : pp[c];
    mezcla.real = recalcularReal(mezcla);
    partidas.push(mezcla);
  }
  out.partidas = partidas;
  return out;
}

/* ¿Qué campos tiene PENDIENTES este dispositivo (tocados aquí y todavía distintos
   de lo último confirmado en el servidor)? Devuelve `{ cabecera: [...], partidas:
   { pid: [...campos] } }`. Una marca `_m` deja de contar cuando el valor ya
   coincide con el confirmado (`base`): así el eco propio del autoguardado no se
   confunde con un cambio pendiente que deba re-aplicarse. */
export function marcasPendientes(pantalla, base) {
  const l = pantalla || {};
  const b = base || {};
  const cabecera = [];
  const marcCab = cabeceraMarcada(l);
  for (const c of CAMPOS_CABECERA) {
    if (!marcCab.includes(c)) continue;
    const vl = l[c] == null ? "" : String(l[c]);
    const vb = b[c] == null ? "" : String(b[c]);
    /* Pendiente = marcado aquí Y con un valor DISTINTO del confirmado. Cuando el
       valor vuelve a coincidir con lo confirmado (p. ej. el eco del propio
       autoguardado), ya no hay nada pendiente y no se re-aplica sobre el remoto. */
    if (vl !== vb) cabecera.push(c);
  }
  const partidas = {};
  const basePorPid = new Map(asignarPids(b.partidas).map((p) => [p.pid, p]));
  for (const p of asignarPids(l.partidas)) {
    const bp = basePorPid.get(p.pid);
    const lista = camposMarcados(p, p.pid, l) || [];
    const pend = [];
    for (const c of CAMPOS_PARTIDA) {
      if (!lista.includes(c)) continue;
      const vl = p[c] == null ? "" : String(p[c]);
      const vb = bp && bp[c] != null ? String(bp[c]) : "";
      if (vl !== vb) pend.push(c);
    }
    if (pend.length) partidas[p.pid] = pend;
  }
  return { cabecera, partidas };
}

/* Marca una partida como borrada: devuelve la lista de bajas actualizada.
   `cuando` es el instante (ms) del borrado; si no se pasa, no se fecha (queda 0,
   de modo que cualquier edición posterior la restaura). */
export function marcarBorrada(borradas, pid, cuando) {
  const lista = (Array.isArray(borradas) ? borradas : []).filter((b) => b && b.pid !== pid);
  lista.push({ pid, t: marcaTiempo(cuando) });
  return lista;
}

/* Firma ligera del documento para detectar cambios (usada para decidir si hay
   algo que guardar). No pretende ser un hash criptográfico. Incluye `motivo` y
   `comentario` de cada partida: si se dejaran fuera, escribir un motivo no
   cambiaría la huella y el autoguardado no lo subiría (se perdería al cerrar).
   `dispositivoId` NO entra: es la firma de quién guardó, no un cambio de datos
   (si entrara, cada eco remoto o cada guardado ajeno parecería "cambio propio
   sin guardar" y dispararía autoguardados inútiles). */
export function firma(doc) {
  const d = doc || {};
  const ps = asignarPids(d.partidas)
    .map((p) =>
      [p.pid, p.codigo, p.desc, p.fact, p.recib, p.realPV, p.realBR, p.motivo, p.comentario].join("\u0001")
    )
    .join("\u0002");
  return [
    d.id, d.folio, d.fecha, d.proveedor, d.email, d.verificador, d.paso,
    (d.borradas || []).map((b) => b.pid + ":" + b.t).join(","),
    ps
  ].join("\u0000");
}

