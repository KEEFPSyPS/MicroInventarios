/* ===========================================================================
 * esquema.js — Contrato ÚNICO de datos (módulo puro, sin DOM ni Firestore).
 * ---------------------------------------------------------------------------
 * POR QUÉ EXISTE
 *   El mismo esquema se validaba en TRES sitios: app.js (guardable* y
 *   normalizar), firestore.rules y fusion.js. Cuando uno se adelantaba (una
 *   descripción recortada a 300, un `pid` nuevo, un campo de texto por partida)
 *   aparecían rechazos `permission-denied` imposibles de diagnosticar desde la
 *   pantalla. Aquí viven los TOPES y los VALORES por defecto, una sola vez.
 *
 *   firestore.rules no puede importar JavaScript, así que sus límites siguen
 *   escritos en el archivo de reglas; para que no se separen hay una prueba que
 *   los contrasta (tests/esquema.test.cjs) y falla si alguien cambia uno solo.
 *
 * SIN BUILD: es un módulo ES sin imports (igual que busqueda.js y fusion.js).
 * Lo carga app.js desde el navegador y lo importan las pruebas con import().
 * ======================================================================== */

/* Tope de partidas por folio. DEBE coincidir con partidasValidas() de
   firestore.rules (`ps.size() <= 70`). */
export const MAX_PARTIDAS = 70;

/* Longitudes máximas de los textos del folio. Replican contenidoValido() de
   firestore.rules. Una sola cifra por campo: si el cliente recorta distinto de
   lo que acepta el servidor, el documento entero se rechaza. */
export const TOPES = {
  id: 60,
  folio: 60,
  proveedor: 120,
  verificador: 120,
  email: 120,
  uid: 128,
  /* Por partida. */
  codigo: 60,
  desc: 300,
  /* Cantidades: las reglas las exigen como TEXTO de hasta 12 caracteres. */
  cantidad: 12,
  /* Campos de texto nuevos (Paso 3 y Paso 4 del conteo). */
  motivo: 300,
  comentario: 300
};

/* Pasos del flujo (el último es el cierre del ciclo: "Hallazgos y reporte"). */
export const ULTIMO_PASO = 5;

/* Campos de una partida en el orden canónico en que se escriben y comparan.
   `pid` es la identidad estable de la fila (ver fusion.js); `real` se deriva de
   `realPV + realBR` y nunca se captura a mano.
   NOTA: la lista que USA la fusión es fusion.js:CAMPOS_PARTIDA (sin `pid` ni
   `real`, que no se fusionan); esta es la del CONTRATO completo del documento y
   sirve para validar/normalizar y para la documentación. */
export const CAMPOS_DOC_PARTIDA = [
  "pid",
  "codigo",
  "desc",
  "fact",
  "recib",
  "realPV",
  "realBR",
  "real",
  "motivo",
  "comentario"
];

/* Campos de TEXTO LIBRE de una partida y su tope (Paso 3 = motivo de la
   diferencia; Paso 4 = comentario discreto por artículo). Se declaran aparte
   porque son los únicos que se pueden vaciar a propósito sin dejar la partida
   inconsistente, y fusion.js los trata igual que los demás. */
export const TEXTOS_PARTIDA = { motivo: TOPES.motivo, comentario: TOPES.comentario };

/* ¿La partida tiene diferencia entre lo facturado y lo recibido? Es la
   condición que exige el motivo en el Paso 3. Se usa `Number` con "" → NaN,
   que nunca es distinto de sí mismo: una partida sin capturar no tiene
   diferencia (todavía no se puede saber). */
export function hayDiferencia(p) {
  if (!p) return false;
  const fact = p.fact === "" || p.fact == null ? null : Number(p.fact);
  const recib = p.recib === "" || p.recib == null ? null : Number(p.recib);
  if (fact == null || recib == null) return false;
  if (!isFinite(fact) || !isFinite(recib)) return false;
  return fact !== recib;
}

/* ¿Hay que MOSTRAR el campo de MOTIVO de la partida? (Paso 3)
   El motivo solo tiene sentido cuando la recepción NO cuadra: mientras `recib`
   esté vacío (todavía no se captura) o `fact === recib`, la caja de texto
   permanece OCULTA. Se deja como función del contrato —y no como comparación
   suelta en app.js— para que la pantalla y las pruebas hablen del MISMO
   criterio que exige el paso (hayDiferencia). */
export function motivoVisible(p) {
  return hayDiferencia(p);
}

/* Texto de motivo que se debe CONSERVAR y MOSTRAR.
   Problema real: si el usuario ya no tiene diferencia (corrigió `recib` y la
   partida cuadra), un motivo escrito antes NO debe seguir saliendo en el PDF,
   en el resumen del Paso 5 ni en el Historial: describiría una incidencia que
   ya no existe. Con diferencia se conserva lo escrito; sin diferencia el
   motivo visible queda vacío (el dato tecleado no se destruye en memoria: la
   pantalla simplemente deja de mostrarlo y normalizar() lo descarta al
   guardar). */
export function motivoVigente(p) {
  if (!p || !hayDiferencia(p)) return "";
  return String(p.motivo == null ? "" : p.motivo);
}

/* ¿El comentario del artículo (Paso 4) tiene texto? El comentario NO depende de
   ninguna diferencia: es una nota libre del verificador. */
export function tieneComentario(p) {
  return String((p && p.comentario) || "").trim().length > 0;
}

/* ===== ¿El folio está 100 % terminado? (clasificación En captura / Terminadas)
   PROBLEMA QUE RESUELVE
   La clasificación vivía en app.js:completa(), que solo miraba dos campos de la
   partida (`recib` y `real`). Como `real` se calcula con sumarReal() en cuanto
   se captura UNA de las dos divisiones del conteo, un folio suspendido en el
   Paso 4 con `realPV` lleno y `realBR` vacío «parecía» terminado y brincaba a
   Terminadas (con su botón PDF habilitado y entrando al PDF del día) sin haber
   llegado nunca al Paso 5.
   Aquí el criterio es ÚNICO, estricto y compartido por app.js (pantalla de
   captura, PDF, Historial) y por las pruebas:

     1. Paso 1: `fecha` válida (AAAA-MM-DD), `proveedor` y `folio` no vacíos.
     2. Paso 2: al menos 1 partida y todas con `codigo`, `desc` y `fact > 0`.
     3. Paso 3: todas con `recib` capturado y con `motivo` cuando hay diferencia.
     4. Paso 4: todas con AMBOS conteos (`realPV` y `realBR`); `real` NO basta.
     5. Haber llegado al Paso 5 (`paso >= ULTIMO_PASO`).

   El punto 5 produce el «retroceso temporal»: si el usuario reabre un folio
   terminado y vuelve al Paso 4 (o al 1) para corregir algo, el folio vuelve a
   contar como En captura mientras `paso < 5`, y regresa a Terminadas en cuanto
   vuelve al Paso 5 con todo completo. */

const recortado = (v) => (v == null ? "" : String(v).trim());

/* Cantidad capturada: "" / null / NaN / Infinity cuentan como NO capturado. */
function numeroCapturado(v) {
  if (v === "" || v == null) return null;
  const n = Number(v);
  return isFinite(n) ? n : null;
}

/* ¿La fecha es una fecha real en formato AAAA-MM-DD? Se comprueba en UTC para
   que el resultado sea el mismo en cualquier zona horaria. */
export function fechaValida(f) {
  const s = recortado(f);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/* Condición de cada paso (1..5). Son las MISMAS que usa la barra de pasos de
   app.js, para que pantalla, Historial y pruebas no puedan discrepar. */
export function pasoCompleto(a, n) {
  const ps = Array.isArray(a && a.partidas) ? a.partidas : [];
  switch (Math.trunc(Number(n) || 0)) {
    case 1:
      return !!(fechaValida(a && a.fecha) && recortado(a && a.proveedor) && recortado(a && a.folio));
    case 2:
      return ps.length > 0 && ps.every((p) => {
        const fact = numeroCapturado(p && p.fact);
        return !!(p && recortado(p.codigo) && recortado(p.desc) && fact != null && fact > 0);
      });
    case 3:
      return ps.length > 0 && ps.every(
        (p) => !!(p && p.recib !== "" && p.recib != null && (!hayDiferencia(p) || recortado(p.motivo)))
      );
    case 4:
      /* `real` NO cuenta: se deriva de PV + BR y basta una división capturada
         para que tenga valor. Se exigen LAS DOS. */
      return ps.length > 0 && ps.every((p) => !!(p && p.realPV !== "" && p.realPV != null && p.realBR !== "" && p.realBR != null));
    case ULTIMO_PASO:
      /* El cierre del ciclo no captura nada: solo hay que HABER LLEGADO. */
      return llegoAlUltimoPaso(a);
    default:
      return false;
  }
}

/* ¿El folio está en el Paso 5 (o más allá)? Un documento viejo guardado en el
   Paso 6 se degrada en normalizar(), pero aquí también se acepta. */
export function llegoAlUltimoPaso(a) {
  return (Math.trunc(Number(a && a.paso)) || 1) >= ULTIMO_PASO;
}

/* Regla ESTRICTA: el folio está terminado solo si cumple los pasos 1–4 y llegó
   al Paso 5. Decide si aparece en «En captura» o en «Terminadas», si su botón
   PDF se habilita y si entra al PDF del día. */
export function folioTerminado(a) {
  if (!a || typeof a !== "object") return false;
  return pasoCompleto(a, 1) && pasoCompleto(a, 2) && pasoCompleto(a, 3) && pasoCompleto(a, 4) && llegoAlUltimoPaso(a);
}

/* ¿Hay algo capturado en la partida? Una fila recién abierta (todo "") no es una
   partida: describe un folio vacío. */
export function partidaConDatos(p) {
  if (!p) return false;
  return ["codigo", "desc", "fact", "recib", "realPV", "realBR", "real", "motivo", "comentario"]
    .some((k) => recortado(p[k]) !== "");
}

/* ===== Avance del folio (0 % – 100 %) y semáforo =====
   Cálculo GRANULAR: cada casilla obligatoria (campo de la cabecera, campo de
   cada partida, `realPV` y `realBR` por separado) suma un punto, igual que el
   último paso («haber llegado al cierre»). Así teclear solo PV, o la mitad de
   las filas, mueve la barra de forma proporcional y nunca salta al 100 %.
   CANDADO ANTI-FALSOS 100 %: el valor 100 SOLO se devuelve cuando
   `terminado === true`; si falta cualquier casilla (o aún no se llegó al
   Paso 5), aunque el redondeo diera 100 se topa en 99.
   SEMÁFORO: rojo 0–49, ámbar 50–99, verde únicamente 100. */

/* Color del semáforo para un porcentaje ya calculado (0..100). */
export function colorAvance(porcentaje) {
  const p = Number(porcentaje);
  if (!isFinite(p) || p < 50) return "rojo";
  if (p < 100) return "amarillo";
  return "verde";
}

/* Casillas obligatorias de UNA partida. Se derivan de la MISMA condición que
   exige el flujo (hayDiferencia), para que el denominador no pueda desfasarse
   del numerador:
     · 6 siempre  → codigo, desc, fact, recib, realPV, realBR.
     · +1 (7)     → el motivo, que solo se exige cuando la recepción NO cuadra.
   El comentario del Paso 4 NO se cuenta: es opcional por diseño. */
export function casillasPartida(p) {
  return hayDiferencia(p) ? 7 : 6;
}

/* Avance del folio. Devuelve { porcentaje, color, terminado, hechos, total }. */
export function avanceFolio(a) {
  const doc = a && typeof a === "object" ? a : {};
  const ps = (Array.isArray(doc.partidas) ? doc.partidas : []).filter(partidaConDatos);

  /* Cabecera (Paso 1): fecha, proveedor, folio. */
  const cabecera = [fechaValida(doc.fecha), recortado(doc.proveedor) !== "", recortado(doc.folio) !== ""];
  let hechos = cabecera.filter(Boolean).length;
  let total = cabecera.length;

  /* Por partida: 3 casillas del Paso 2 (codigo, desc, fact), 1 del Paso 3
     (recib) más el motivo SOLO cuando hay diferencia, y 2 del Paso 4 (PV y BR
     por separado).
     IMPORTANTE: `total` cuenta EXACTAMENTE las casillas que se evalúan abajo
     (6 sin diferencia / 7 con diferencia). Antes se sumaba 8 fijo y sobraba una
     casilla fantasma: un folio con los pasos 1–4 capturados al 100 % se quedaba
     en 75–83 % y saltaba de golpe al 100 % al llegar al Paso 5. Se cuentan las
     casillas de TODAS las partidas, tengan o no captura, para que el
     denominador no cambie mientras se llena la última fila. */
  ps.forEach((p) => {
    const fact = numeroCapturado(p.fact);
    total += casillasPartida(p);
    if (recortado(p.codigo) !== "") hechos++;
    if (recortado(p.desc) !== "") hechos++;
    if (fact != null && fact > 0) hechos++;
    if (p.recib !== "" && p.recib != null) hechos++;
    if (hayDiferencia(p) && recortado(p.motivo) !== "") hechos++;
    if (p.realPV !== "" && p.realPV != null) hechos++;
    if (p.realBR !== "" && p.realBR != null) hechos++;
  });

  /* Cierre del ciclo: estar en el Paso 5. */
  total += 1;
  if (llegoAlUltimoPaso(doc)) hechos++;

  /* Sin partidas solo se puede avanzar la cabecera (3 casillas + cierre): el
     porcentaje no se «completa» con una fila vacía. */
  const terminado = folioTerminado(doc);
  const crudo = total > 0 ? Math.round((hechos * 100) / total) : 0;
  const porcentaje = terminado ? 100 : Math.min(99, Math.max(0, crudo));
  return { porcentaje, color: colorAvance(porcentaje), terminado, hechos, total };
}

/* Texto del porcentaje para la interfaz («64 %»). */
export function textoAvance(porcentaje) {
  return Math.max(0, Math.min(100, Math.trunc(Number(porcentaje) || 0))) + " %";
}

/* Escapado mínimo para los textos de la barra (la etiqueta la pone quien llama,
   nunca un dato de Firestore). historial.js tiene el suyo inyectado; este existe
   para que el módulo sea autosuficiente. */
function escBarra(s) {
  return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

/* Barra de progreso como HTML, SIN atributos style="..." inline (la CSP del
   Hosting usa `style-src 'self'` y bloquea los estilos en atributos). El color
   del semáforo se aplica con la clase .sem-rojo / .sem-amarillo / .sem-verde de
   styles.css; el porcentaje se ve como texto («64 %») y también en aria-label. */
export function barraAvanceHTML(a, opciones) {
  const etiqueta = (opciones && opciones.etiqueta) || "Avance del folio";
  const av = avanceFolio(a);
  const texto = textoAvance(av.porcentaje);
  const resumen = texto + (av.terminado ? " · terminado" : "");
  const descripcion = `${etiqueta}: ${resumen}`;
  return (
    `<span class="prog" data-pct="${av.porcentaje}">` +
    `<progress class="barra-avance sem-${av.color}" max="100" value="${av.porcentaje}" aria-label="${escBarra(descripcion)}">${texto}</progress>` +
    `<span class="barra-pct sem-${av.color}" aria-hidden="true">${texto}</span>` +
    `<span class="sr">${escBarra(descripcion)}</span>` +
    `</span>`
  );
}

/* ===== CRONÓMETRO DE CONTEO — contrato ÚNICO =====
   El documento puede llevar un campo opcional `crono` (ver crono.js y
   firestore.rules:cronoValido()). Modelo: SESIONES POR DISPOSITIVO + UNIÓN DE
   INTERVALOS (cada dispositivo es dueño de su sesión activa; al cerrarla su
   tramo pasa a un intervalo cerrado y los traslapados se cuentan UNA vez).
     crono = {
       iniciadoEn: int>0 | null,                  inicio (1er dato del Paso 3)
       finEn:      int>0 | null,                  fin definitivo (folioTerminado)
       p3Ms/p4Ms:  int>=0,                        LEGADO (o suma derivada)
       tramo:      null | { ancla, paso },        LEGADO (tramo compartido previo)
       baseP3Ms/baseP4Ms: int>=0,                 tiempo plegado (legado/migrado)
       p3Tramos/p4Tramos: [[ini, fin], ...],      intervalos CERRADOS (compactados)
       activos:    { [dispositivoId]: { ancla: int>0, paso: 3|4 } },
       cierres:    { [dispositivoId]: int>0 }
     }
   TODOS los campos son OPCIONALES a nivel documento (folios anteriores no lo
   traen y muestran «Sin registro»; folios del formato previo siguen valiendo).
   Aquí viven los TOPES que replica firestore.rules para que cliente y servidor no
   se separen. */
export const CRONO_TOPE_MS = 90 * 24 * 60 * 60 * 1000; /* tope de DURACIÓN (90 días en ms) */
export const CRONO_CAMPOS = ["iniciadoEn", "finEn", "p3Ms", "p4Ms", "tramo",
  "baseP3Ms", "baseP4Ms", "p3Tramos", "p4Tramos", "activos", "cierres"];
/* Tope de intervalos cerrados por paso (DEBE coincidir con crono.js:CRONO_MAX_TRAMOS
   y con firestore.rules: `tramos.size() <= 24`). */
export const CRONO_MAX_TRAMOS = 24;
/* Tope de dispositivos con sesión activa / marca de cierre en el documento. */
export const CRONO_MAX_ACTIVOS = 32;
export const CRONO_MAX_CIERRES = 32;
/* Longitud máxima del id de dispositivo dentro de `activos`/`cierres` (mismo
   tope que fusion.js:dispositivoDe y firestore.rules). */
export const CRONO_MAX_DISPOSITIVO = 128;

/* ¿El valor del cronómetro cabe en el esquema que validan las reglas? Se usa en
   guardable*() para no intentar escribir algo que el servidor rechazaría (y así
   explicar el problema antes que recibir un permission-denied confuso).
   SELLOS (iniciadoEn/finEn/ancla) = epoch ms (int > 0); DURACIONES
   (p3Ms/p4Ms/baseP3Ms/baseP4Ms) = int >= 0 con tope de 90 días; TRAMOS = pares
   [ini, fin] enteros con ini>0, fin>=ini y acotados; ACTIVOS = mapa de hasta
   CRONO_MAX_ACTIVOS dispositivos con {ancla, paso}; CIERRES = mapa de hasta
   CRONO_MAX_CIERRES sellos. Un valor PRESENTE pero inválido → false. */
export function cronoValido(c) {
  if (c == null) return true;                         /* opcional */
  if (typeof c !== "object" || Array.isArray(c)) return false;
  if (Object.keys(c).some((k) => !CRONO_CAMPOS.includes(k))) return false;
  const esSello = (v) => Number.isInteger(v) && v > 0;
  const esDuracion = (v) => Number.isInteger(v) && v >= 0 && v <= CRONO_TOPE_MS;
  const esPaso = (v) => v === 3 || v === 4;
  const esClave = (k) => typeof k === "string" && k.trim() !== "" && k.length <= CRONO_MAX_DISPOSITIVO;
  for (const k of ["iniciadoEn", "finEn"]) {
    if (k in c && c[k] !== null && !esSello(c[k])) return false;
  }
  for (const k of ["p3Ms", "p4Ms", "baseP3Ms", "baseP4Ms"]) {
    if (k in c && !esDuracion(c[k])) return false;
  }
  if ("tramo" in c && c.tramo !== null) {
    const t = c.tramo;
    if (typeof t !== "object" || Array.isArray(t)) return false;
    if (Object.keys(t).some((k) => k !== "ancla" && k !== "paso")) return false;
    if (!esSello(t.ancla)) return false;
    if (!esPaso(t.paso)) return false;
  }
  /* Cada intervalo CERRADO viaja como mapa { i, f } (Firestore no admite arrays
     anidados); en memoria/fusión son pares [ini, fin]. Aquí se aceptan ambos. */
  const esIntervalo = (iv) => {
    let ini, fin;
    if (Array.isArray(iv) && iv.length === 2) { ini = iv[0]; fin = iv[1]; }
    else if (iv && typeof iv === "object" && !Array.isArray(iv)) {
      if (Object.keys(iv).some((x) => x !== "i" && x !== "f")) return false;
      ini = iv.i; fin = iv.f;
    } else return false;
    return esSello(ini) && esSello(fin) && fin >= ini;
  };
  for (const k of ["p3Tramos", "p4Tramos"]) {
    if (!(k in c)) continue;
    const lista = c[k];
    if (!Array.isArray(lista) || lista.length > CRONO_MAX_TRAMOS) return false;
    if (!lista.every(esIntervalo)) return false;
  }
  if ("activos" in c) {
    const a = c.activos;
    if (!a || typeof a !== "object" || Array.isArray(a)) return false;
    const claves = Object.keys(a);
    if (claves.length > CRONO_MAX_ACTIVOS) return false;
    for (const k of claves) {
      if (!esClave(k)) return false;
      const v = a[k];
      if (!v || typeof v !== "object" || Array.isArray(v)) return false;
      if (Object.keys(v).some((x) => x !== "ancla" && x !== "paso")) return false;
      if (!esSello(v.ancla) || !esPaso(v.paso)) return false;
    }
  }
  if ("cierres" in c) {
    const m = c.cierres;
    if (!m || typeof m !== "object" || Array.isArray(m)) return false;
    const claves = Object.keys(m);
    if (claves.length > CRONO_MAX_CIERRES) return false;
    for (const k of claves) {
      if (!esClave(k)) return false;
      if (!esSello(m[k])) return false;
    }
  }
  return true;
}

/* Recorta un valor a texto de máximo `n` caracteres (sin recortar espacios
   interiores: son datos del usuario). Compartido por app.js y fusion.js para
   que el motivo/comentario que se guarda sea EXACTAMENTE el que validan las
   reglas. */
export function textoLimitado(v, n) {
  return String(v == null ? "" : v).slice(0, n);
}

/* ¿Los textos de la partida caben en el esquema? Motivo y comentario son
   OPCIONALES (documentos viejos no los traen), pero si vienen deben caber. */
export function textosPartidaValidos(p) {
  if (!p) return true;
  return Object.keys(TEXTOS_PARTIDA).every((k) => {
    const v = p[k];
    return v == null || (typeof v === "string" && v.length <= TEXTOS_PARTIDA[k]);
  });
}

