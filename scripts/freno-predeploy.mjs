/* ===========================================================================
 * scripts/freno-predeploy.mjs
 * ---------------------------------------------------------------------------
 * FRENO de seguridad para `firebase deploy`. Corre como primer `predeploy`
 * (ver firebase.json) y ABORTA el despliegue si el árbol no está en un estado
 * que se pueda auditar y revertir.
 *
 * POR QUÉ
 *   Un deploy publica la copia del DISCO, no un commit: con cambios sin
 *   commitear, lo que llega a producción no está en el historial y no se puede
 *   revertir con `git revert`. Y cubrir sólo a medias (por ejemplo, con un
 *   archivo viejo de la otra rama) deja al cliente desalineado con las reglas.
 *
 * QUÉ COMPRUEBA (todas fallan => salida 1, sin desplegar)
 *   1. git disponible y dentro de un repositorio.
 *   2. Rama principal: HEAD está en la rama principal local y esa rama apunta
 *      al MISMO commit que su remoto (si existe el remoto). Así no se publica
 *      algo que nadie más tiene ni se publica desde una rama de trabajo.
 *   3. Árbol limpio: `git status --porcelain --untracked-files=normal` vacío
 *      (los archivos ignorados NO cuentan; informes/, logs y .env son locales).
 *   4. Si hay proyecto de Firebase resuelto, debe ser el de producción
 *      (FIREBASE_PROYECTO). Evita publicar en el proyecto equivocado.
 *
 * ESCAPE EXPLÍCITO (nunca por defecto)
 *   FIREBASE_DEPLOY_SIN_FRENO=1   omite todas las comprobaciones.
 *   Se documenta en README-VERIFICACION.md. Úsalo solo para:
 *     - desplegar desde CI con el checkout limpio y la rama ya verificada;
 *     - una urgencia real, dejando constancia en el mensaje del commit y en el
 *       registro del turno. Cualquier otro uso rompe la trazabilidad del pase.
 *
 * USO
 *   node scripts/freno-predeploy.mjs              # comprueba (lo corre el predeploy)
 *   FIREBASE_DEPLOY_SIN_FRENO=1 node ... --dry   # simula el escape sin desplegar
 *
 *   --raiz=<ruta>   comprobar OTRO árbol (pruebas automáticas; no es un escape).
 * ======================================================================== */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const argRaiz = process.argv.find((a) => a.startsWith("--raiz="));
const RAIZ = argRaiz
  ? resolve(argRaiz.slice("--raiz=".length))
  : dirname(dirname(fileURLToPath(import.meta.url)));

/* Rama principal y proyecto de producción del pase. */
const RAMA_PRINCIPAL = "main";
const PROYECTO = "microinventarios-a7998";

const ESCAPE = process.env.FIREBASE_DEPLOY_SIN_FRENO === "1";

function git(args) {
  return execFileSync("git", args, {
    cwd: RAIZ,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8"
  }).trim();
}

function gitSuave(args) {
  try {
    return { ok: true, salida: git(args) };
  } catch (err) {
    return { ok: false, salida: (err.stderr || err.message || "").toString().trim() };
  }
}

const problemas = [];
const notas = [];

/* 1) git disponible y dentro de un repositorio. */
const repo = gitSuave(["rev-parse", "--is-inside-work-tree"]);
if (!repo.ok || repo.salida !== "true") {
  problemas.push("no hay repositorio git utilizable en " + RAIZ + " (¿copia sin .git?)");
} else {
  /* 2) Rama principal local, con el mismo commit que su remoto. */
  const rama = gitSuave(["rev-parse", "--abbrev-ref", "HEAD"]);
  const head = gitSuave(["rev-parse", "--short", "HEAD"]);
  if (!rama.ok) problemas.push("no se pudo leer la rama actual");
  else if (rama.salida !== RAMA_PRINCIPAL) {
    problemas.push(`HEAD está en "${rama.salida}", no en "${RAMA_PRINCIPAL}"`);
  } else {
    const remoto = gitSuave(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${RAMA_PRINCIPAL}`]);
    if (remoto.ok && remoto.salida) {
      const local = gitSuave(["rev-parse", RAMA_PRINCIPAL]);
      if (local.ok && local.salida !== remoto.salida) {
        problemas.push(
          `"${RAMA_PRINCIPAL}" local (${local.salida.slice(0, 7)}) no coincide con origin/${RAMA_PRINCIPAL} ` +
            `(${remoto.salida.slice(0, 7)}): ¿faltan commits propios o por traer?`
        );
      }
    } else {
      notas.push(`sin origin/${RAMA_PRINCIPAL}: no se contrasta con el remoto`);
    }
  }

  /* 3) Árbol limpio (los ignorados no cuentan). */
  const estado = gitSuave(["status", "--porcelain", "--untracked-files=normal"]);
  if (!estado.ok) problemas.push("no se pudo leer git status");
  else if (estado.salida) {
    const lineas = estado.salida.split(/\r?\n/).filter(Boolean);
    const muestra = lineas.slice(0, 8).join(" | ");
    problemas.push(
      `hay ${lineas.length} cambio(s) sin commitear: ${muestra}` +
        (lineas.length > 8 ? " | …" : "") +
        ". Commitéalos (o guárdalos en otra rama) antes de desplegar."
    );
  } else {
    notas.push(`HEAD ${head.salida} en ${RAMA_PRINCIPAL} y árbol limpio`);
  }
}

/* 4) Proyecto de Firebase (si el CLI ya lo resolvió y lo expone). */
const proyecto = process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROYECTO || "";
if (proyecto && proyecto !== PROYECTO) {
  problemas.push(`proyecto Firebase "${proyecto}" ≠ "${PROYECTO}" (configuración de producción)`);
} else if (proyecto) {
  notas.push(`proyecto ${proyecto}`);
}

if (ESCAPE) {
  console.warn(
    "⚠️  FIREBASE_DEPLOY_SIN_FRENO=1: freno de predeploy OMITIDO a propósito." +
      (problemas.length ? "\n   Se ignoran: " + problemas.join("; ") : "")
  );
  process.exit(0);
}

for (const n of notas) console.log("freno: " + n);

if (problemas.length) {
  console.error("\n🛑 Despliegue ABORTADO por scripts/freno-predeploy.mjs:\n");
  for (const p of problemas) console.error("   - " + p);
  console.error(
    "\n   Qué hacer: ponte en " +
      RAMA_PRINCIPAL +
      " con todo commiteado y sincronizado (git status limpio).\n" +
      "   Escape deliberado (queda registrado en el log del turno):\n" +
      "     FIREBASE_DEPLOY_SIN_FRENO=1 firebase deploy ...\n"
  );
  process.exit(1);
}

console.log("freno: OK, se puede desplegar.");
