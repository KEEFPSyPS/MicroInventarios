/* ===========================================================================
 * scripts/actualizar-version-sw.mjs
 * ---------------------------------------------------------------------------
 * Versiona automáticamente el Service Worker (sw.js).
 *
 * PROBLEMA: si se olvida subir `const VERSION` a mano, el navegador puede seguir
 * sirviendo el shell viejo (la caché `microinventarios-<VERSION>` no se
 * reemplaza). Este script deriva la versión del CONTENIDO real del shell, de
 * modo que cualquier cambio en app.js/styles.css/index.html (o en la config)
 * produce una versión nueva sin intervención humana.
 *
 * QUÉ HACE
 *   1. Lee los archivos que forman el "app shell".
 *   2. Calcula un SHA-256 sobre su contenido (nombre + bytes), más —si está
 *      disponible— el SHA del commit de git, para desempatar builds idénticos
 *      en contenido pero distintos en revisión.
 *   3. Reescribe en sw.js la línea `const VERSION = "..."` con `h<12hex>`.
 *      Ese hash se calcula sobre el texto con finales de línea LF (ver
 *      hashContenido()), así que es el MISMO en Windows y en CI.
 *
 * USO
 *   node scripts/actualizar-version-sw.mjs                 # versiona sw.js
 *   node scripts/actualizar-version-sw.mjs --check         # falla si quedaría distinto
 *                                                          # (incluye el commit de git)
 *   node scripts/actualizar-version-sw.mjs --check-content # solo el hash de contenido:
 *                                                          # reproducible en CI
 *
 * Se invoca como `predeploy` de Firebase Hosting (ver firebase.json) y desde
 * `npm run build:sw`.
 * ======================================================================== */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const RAIZ = dirname(dirname(fileURLToPath(import.meta.url)));
const SW = join(RAIZ, "sw.js");

/* Archivos cuyo cambio DEBE invalidar la caché del shell. firebase-config.js es
   opcional (no está versionado); si existe, entra en el hash. */
const ARCHIVOS = [
  "index.html",
  "styles.css",
  "app.js",
  "busqueda.js",
  "fusion.js",
  "esquema.js",
  "depuracion.js",
  "reporte.js",
  "historial.js",
  "crono.js",
  "manifest.webmanifest",
  "firebase-config.js"
];

/* Hash del CONTENIDO del shell. Se normalizan los finales de línea a LF antes de
   hashear: en Windows el árbol de trabajo puede tener CRLF y en CI/macOS LF, y
   sin esto el MISMO contenido daba versiones distintas (y `--check` fallaba en
   CI aunque nadie hubiera cambiado la app). Ver también .gitattributes
   (`* text=auto eol=lf`). */
function hashContenido() {
  const h = createHash("sha256");
  for (const rel of ARCHIVOS) {
    const abs = join(RAIZ, rel);
    h.update(rel + "\0");
    if (existsSync(abs)) {
      const bytes = readFileSync(abs);
      /* Solo se normaliza texto: un binario se hashea tal cual. */
      h.update(esTexto(rel) ? Buffer.from(bytes.toString("utf8").replace(/\r\n/g, "\n")) : bytes);
    } else {
      h.update("<ausente>");
    }
    h.update("\0");
  }
  return h.digest("hex");
}

/* ¿Es un archivo de texto? Todo lo que entra en el hash del shell lo es hoy;
   se deja explícito para que un binario futuro no se corrompa al decodificarlo. */
function esTexto(rel) {
  return !/\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pdf)$/i.test(rel);
}

/* Hash SOLO del contenido (12 hex), sin el commit de git. Es lo que se compara
   en CI con `--check-content`: no depende de la revisión HEAD (que en un push
   cambia solo, sin tocar la app) ni de los finales de línea de la plataforma. */
function hashSoloContenido() {
  return hashContenido().slice(0, 12);
}

function shaCommit() {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: RAIZ,
      stdio: ["ignore", "pipe", "ignore"]
    })
      .toString()
      .trim();
  } catch {
    return "";
  }
}

/* Versión legible: h<12 del hash de contenido>. El commit se añade solo si
   existe, para dejar rastro de la revisión (no afecta a builds sin git). */
function versionNueva() {
  const contenido = hashSoloContenido();
  const commit = shaCommit();
  return "h" + contenido + (commit ? "-" + commit : "");
}

const sw = readFileSync(SW, "utf8");
const match = sw.match(/^const VERSION = ".*?";/m);
if (!match) {
  console.error('No se encontró `const VERSION = "...";` en sw.js');
  process.exit(1);
}

const nueva = `const VERSION = "${versionNueva()}";`;
const actualizada = sw.replace(/^const VERSION = ".*?";/m, nueva);

/* En sw.js la VERSION contiene el commit, pero el HASH DE CONTENIDO es la parte
   que debe cuadrar con el shell: si la versión ya empieza por el hash actual, el
   archivo está al día aunque el sufijo del commit sea de otra revisión (caso
   normal al versionar antes de commitear: `predeploy` corre en HEAD). */
const versionActual = (sw.match(/^const VERSION = "(.*?)";/m) || [])[1] || "";
const alDia = versionActual.replace(/^h/, "").split("-")[0] === hashSoloContenido();

const soloCheck = process.argv.includes("--check");
/* `--check-content`: compara SOLO el hash de contenido (12 hex), sin el commit.
   Es el modo reproducible para CI (el commit cambia en cada push sin tocar la app). */
const soloCheckContenido = process.argv.includes("--check-content");

if (soloCheckContenido) {
  if (alDia) {
    console.log(`sw.js al día (contenido h${hashSoloContenido()}).`);
    process.exit(0);
  }
  console.error(
    `sw.js DESACTUALIZADO respecto al contenido (${versionActual || "sin VERSION"} ≠ h${hashSoloContenido()}). ` +
      "Ejecuta: node scripts/actualizar-version-sw.mjs"
  );
  process.exit(1);
}

if (soloCheck) {
  if (actualizada === sw) {
    console.log("sw.js ya está versionado con el contenido actual.");
    process.exit(0);
  }
  console.error("sw.js está DESACTUALIZADO. Ejecuta: node scripts/actualizar-version-sw.mjs");
  process.exit(1);
}

if (alDia) {
  console.log("sw.js ya está al día (contenido):", versionActual);
} else {
  writeFileSync(SW, actualizada, "utf8");
  console.log("sw.js versionado →", nueva.match(/"(.*?)"/)[1]);
}
