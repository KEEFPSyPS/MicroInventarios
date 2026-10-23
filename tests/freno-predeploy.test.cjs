/* ===========================================================================
 * tests/freno-predeploy.test.cjs — El freno de `firebase deploy`.
 * ---------------------------------------------------------------------------
 * Ejecuta scripts/freno-predeploy.mjs contra repositorios git TEMPORALES (en el
 * directorio de sistema), nunca contra el repo real, y comprueba:
 *   1. árbol limpio en la rama principal, sincronizado → deja desplegar (0);
 *   2. cambio sin commitear → aborta (1) y dice cuántos cambios hay;
 *   3. archivo sin seguimiento (untracked) → aborta;
 *   4. rama distinta de main → aborta;
 *   5. commits locales sin subir (main ≠ origin/main) → aborta;
 *   6. el escape FIREBASE_DEPLOY_SIN_FRENO=1 pasa y lo avisa;
 *   7. lo IGNORADO (informes/, *.log) no bloquea.
 *
 * Corre con: node --test tests/freno-predeploy.test.cjs  (o `npm test`).
 * ======================================================================== */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const SCRIPT = path.resolve(__dirname, "..", "scripts", "freno-predeploy.mjs");

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error("git " + args.join(" ") + ": " + (r.stderr || r.stdout));
  return r.stdout.trim();
}

/* Repo temporal con la misma forma que el real: rama main copiada en
   origin/main, un archivo versionado y un .gitignore con informes/. */
function repoLimpio() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freno-"));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "prueba@ejemplo.mx"]);
  git(dir, ["config", "user.name", "Prueba"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(dir, ".gitignore"), "informes/\n*.log\n");
  fs.writeFileSync(path.join(dir, "app.js"), "// shell\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "inicial"]);
  /* Pone origin/main en el mismo commit, como tras un push. */
  git(dir, ["update-ref", "refs/remotes/origin/main", git(dir, ["rev-parse", "HEAD"])]);
  return dir;
}

function correr(dir, env = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, "--raiz=" + dir], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, FIREBASE_DEPLOY_SIN_FRENO: "", GCLOUD_PROJECT: "", ...env }
  });
  return { code: r.status, salida: (r.stdout || "") + (r.stderr || "") };
}

test("freno: árbol limpio y main sincronizado deja desplegar", () => {
  const dir = repoLimpio();
  const r = correr(dir);
  assert.equal(r.code, 0, r.salida);
  assert.match(r.salida, /se puede desplegar/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("freno: un cambio sin commitear aborta el despliegue", () => {
  const dir = repoLimpio();
  fs.writeFileSync(path.join(dir, "app.js"), "// shell modificado\n");
  const r = correr(dir);
  assert.equal(r.code, 1, r.salida);
  assert.match(r.salida, /ABORTADO/);
  assert.match(r.salida, /1 cambio\(s\) sin commitear/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("freno: un archivo sin seguimiento aborta el despliegue", () => {
  const dir = repoLimpio();
  fs.writeFileSync(path.join(dir, "nuevo.js"), "// sin git add\n");
  const r = correr(dir);
  assert.equal(r.code, 1, r.salida);
  assert.match(r.salida, /nuevo\.js/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("freno: lo ignorado (informes/, *.log) NO bloquea", () => {
  const dir = repoLimpio();
  fs.mkdirSync(path.join(dir, "informes"));
  fs.writeFileSync(path.join(dir, "informes", "auditoria.md"), "correo@ejemplo.mx\n");
  fs.writeFileSync(path.join(dir, "firestore-debug.log"), "ruido\n");
  const r = correr(dir);
  assert.equal(r.code, 0, r.salida);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("freno: una rama distinta de main aborta", () => {
  const dir = repoLimpio();
  git(dir, ["checkout", "-q", "-b", "prueba-rama"]);
  const r = correr(dir);
  assert.equal(r.code, 1, r.salida);
  assert.match(r.salida, /no en "main"/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("freno: commits locales sin subir (main ≠ origin/main) aborta", () => {
  const dir = repoLimpio();
  fs.writeFileSync(path.join(dir, "app.js"), "// otro cambio\n");
  git(dir, ["commit", "-q", "-am", "cambio sin push"]);
  const r = correr(dir);
  assert.equal(r.code, 1, r.salida);
  assert.match(r.salida, /no coincide con origin\/main/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("freno: el escape explícito por entorno deja pasar y lo avisa", () => {
  const dir = repoLimpio();
  fs.writeFileSync(path.join(dir, "app.js"), "// sucio a propósito\n");
  const r = correr(dir, { FIREBASE_DEPLOY_SIN_FRENO: "1" });
  assert.equal(r.code, 0, r.salida);
  assert.match(r.salida, /OMITIDO/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("freno: un proyecto de Firebase distinto aborta", () => {
  const dir = repoLimpio();
  const r = correr(dir, { GCLOUD_PROJECT: "otro-proyecto" });
  assert.equal(r.code, 1, r.salida);
  assert.match(r.salida, /≠ "microinventarios-a7998"/);
  fs.rmSync(dir, { recursive: true, force: true });
});
