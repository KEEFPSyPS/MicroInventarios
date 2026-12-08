/* ===========================================================================
 * scripts/purgar-folios.mjs
 * ---------------------------------------------------------------------------
 * PURGA AUTOMÁTICA de folios vencidos con Firebase Admin SDK (coste $0).
 *
 * QUÉ CAMPO MANDA (esto es lo que decide si un folio se borra o no)
 *   1) `paso`  → el folio debe estar FINALIZADO: paso >= 5 (PASO_FINAL).
 *   2) Fecha de referencia, por este orden:
 *        · `finalizadoEn` (epoch ms) si existe y es > 0  → es lo normal en los
 *          folios NUEVOS: la app lo sella al llegar al Paso 5.
 *        · `creado` (epoch ms) en cualquier otro caso    → cubre los folios
 *          ATRASADOS (cargas y migraciones previas) que están en el Paso 5 pero
 *          NO traen `finalizadoEn`. Un folio del Paso 5 SIN `finalizadoEn` NO
 *          queda fuera: se mide por `creado`, que está en todos los documentos.
 *        · Si no hay NINGUNA de las dos marcas, el documento NO se borra nunca
 *          (mejor conservar un registro dudoso que borrar evidencia).
 *   3) Han pasado >= 7 días (SEMANA_MS = 604800000 ms) desde esa referencia.
 *   `fecha` (el día de recepción, "YYYY-MM-DD") NO se usa para la purga: es un
 *   dato de negocio y puede ser ANTERIOR a `creado` (una factura de la semana
 *   pasada capturada hoy). Medir por `fecha` borraría folios recién capturados.
 *
 *   El criterio NO vive aquí: está en depuracion.js (esElegibleParaPurga) y
 *   firestore.rules lo replica (folioVencido()), así que la purga de la app al
 *   abrir, la del Historial y la de este script son LA MISMA.
 *
 * POR QUÉ ESTE SCRIPT Y NO CLOUD FUNCTIONS
 *   Las Cloud Functions requieren el plan Blaze (tarjeta de crédito). Un
 *   workflow programado de GitHub Actions con una cuenta de servicio del
 *   Admin SDK hace lo mismo a coste $0 y no depende de que alguien abra la app.
 *   La app, además, purga por su cuenta al arrancar (una vez al día por
 *   dispositivo) y al abrir el Historial, así que la limpieza ocurre aunque el
 *   workflow no esté configurado.
 *
 * QUÉ BORRA EXACTAMENTE
 *   Solo folios que existen, cumplen esElegibleParaPurga() y siguen cumpliéndolo
 *   al volver a leerlos, y de cada uno se borra el documento Y su subcolección
 *   `historial` con recursiveDelete (batch.delete dejaría el historial huérfano).
 *   NO toca el historial de folios ya eliminados a mano: esa es la evidencia del
 *   borrado manual (R2).
 *
 * USO
 *   node scripts/purgar-folios.mjs              # borra los folios vencidos
 *   node scripts/purgar-folios.mjs --seco       # solo informa (no borra)
 *   node scripts/purgar-folios.mjs --seco --proyecto=demo-x
 *
 * CREDENCIALES (una de las dos):
 *   · GOOGLE_APPLICATION_CREDENTIALS=/ruta/clave-servicio.json   (local)
 *   · FIREBASE_SERVICE_ACCOUNT  → JSON de la cuenta de servicio (GitHub Actions)
 *
 * La dependencia `firebase-admin` NO está en package.json a propósito: es
 * opcional y solo la necesita este script (y el workflow). Se instala con
 * `npm i --no-save firebase-admin` o la instala el propio workflow.
 * ======================================================================== */
import { esElegibleParaPurga, instanteFinalizacion, SEMANA_MS } from "../depuracion.js";

const args = process.argv.slice(2);
const SECO = args.includes("--seco");
const argProyecto = args.find((a) => a.startsWith("--proyecto="));
const PROYECTO =
  (argProyecto && argProyecto.slice("--proyecto=".length)) ||
  process.env.FIREBASE_PROYECTO ||
  process.env.GCLOUD_PROJECT ||
  "microinventarios-a7998";

/* Credenciales desde el secreto de GitHub Actions (JSON en una variable) o desde
   el archivo que indique GOOGLE_APPLICATION_CREDENTIALS (lo lee el SDK solo). */
function credencial() {
  const crudo = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!crudo) return null;
  return JSON.parse(crudo);
}

async function main() {
  let admin;
  try {
    admin = await import("firebase-admin/app");
  } catch {
    console.error(
      "Falta firebase-admin. Instálalo con: npm i --no-save firebase-admin\n" +
        "(en GitHub Actions lo instala el propio workflow)"
    );
    process.exit(2);
  }
  const { initializeApp, cert, applicationDefault } = admin;
  const { getFirestore } = await import("firebase-admin/firestore");

  const cuenta = credencial();
  initializeApp({
    credential: cuenta ? cert(cuenta) : applicationDefault(),
    projectId: PROYECTO
  });
  const db = getFirestore();
  const ahora = Date.now();

  /* Se lee toda la colección: es pequeña (folios de una semana) y así el
     criterio se aplica con el MISMO código que la app y las pruebas. */
  const snap = await db.collection("auditorias").get();
  const vencidos = [];
  /* Folios del Paso 5 que NO se pueden medir (sin finalizadoEn ni creado): se
     informan para que un documento raro no pase inadvertido. */
  const sinMarca = [];
  snap.forEach((d) => {
    const datos = d.data();
    if (esElegibleParaPurga(datos, ahora)) {
      const fin = instanteFinalizacion(datos);
      vencidos.push({
        id: d.id,
        folio: datos.folio,
        paso: datos.paso,
        /* Campo que decidió la antigüedad: finalizadoEn (folio nuevo) o creado
           (folio atrasado, sin la marca del Paso 5). */
        por: datos && Number(datos.finalizadoEn) > 0 ? "finalizadoEn" : "creado",
        dias: Math.floor((ahora - fin) / (24 * 60 * 60 * 1000))
      });
    } else if ((Number(datos.paso) || 0) >= 5 && instanteFinalizacion(datos) <= 0) {
      sinMarca.push({ id: d.id, folio: datos.folio });
    }
  });

  console.log(`Purga de folios vencidos (proyecto ${PROYECTO}${SECO ? ", modo seco" : ""})`);
  console.log(`  criterio        : paso >= 5 y ${SEMANA_MS / 86400000} días desde finalizadoEn (o creado si no existe)`);
  console.log(`  folios revisados: ${snap.size}`);
  console.log(`  folios vencidos : ${vencidos.length}`);
  vencidos.forEach((v) =>
    console.log(`   - ${v.id} · folio "${v.folio || ""}" · paso ${v.paso} · ${v.dias} días por ${v.por}`)
  );
  if (sinMarca.length) {
    /* No se borran: sin ninguna marca de fecha no hay forma de saber su
       antigüedad y borrarlos perdería evidencia sin criterio. */
    console.log(`  sin marca de fecha (no se tocan): ${sinMarca.length}`);
    sinMarca.forEach((v) => console.log(`   - ${v.id} · folio "${v.folio || ""}" (Paso 5 sin finalizadoEn ni creado)`));
  }
  if (SECO || !vencidos.length) return;

  /* Borrado en el SERVIDOR con recursiveDelete: `batch.delete(doc)` deja las
     SUBCOLECCIONES del documento huérfanas para siempre (los documentos de
     `auditorias/{id}/historial` sobreviven al padre y nadie los vuelve a mirar).
     recursiveDelete borra el folio y su historial en una sola operación segura
     (Admin SDK, sin límite de 500 escrituras por lote).

     IMPORTANTE (R2): se aplica ÚNICAMENTE a los folios que se acaban de leer y
     que cumplen esElegibleParaPurga(). No se barre el historial de la colección
     por patrón: el historial de un folio YA eliminado a mano debe conservarse,
     porque esa es justamente la evidencia del borrado manual.
     En `--seco` esta sección no se ejecuta: no se borra nada. */
  let borrados = 0;
  const fallos = [];
  for (const v of vencidos) {
    const ref = db.collection("auditorias").doc(v.id);
    try {
      /* Doble comprobación con el documento recién leído: si entre la lectura y
         ahora alguien editó el folio (p. ej. lo reabrió y cambió el paso), deja de
         ser elegible y NO se borra. */
      const actual = await ref.get();
      if (!actual.exists) continue;                    /* ya no está: nada que borrar */
      if (!esElegibleParaPurga(actual.data(), Date.now())) {
        console.log(`   - ${v.id} cambió desde la lectura: se conserva`);
        continue;
      }
      await db.recursiveDelete(ref);
      borrados++;
    } catch (err) {
      fallos.push(`${v.id}: ${(err && err.message) || err}`);
    }
  }
  console.log(`  folios borrados : ${borrados}`);
  if (fallos.length) {
    console.error(`  fallos (${fallos.length}):`);
    fallos.forEach((f) => console.error("   - " + f));
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("La purga falló:", (err && err.message) || err);
  process.exit(1);
});
