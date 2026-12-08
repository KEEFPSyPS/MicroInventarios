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

