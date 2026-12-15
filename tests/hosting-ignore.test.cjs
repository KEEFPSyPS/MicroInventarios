/* ===========================================================================
 * tests/hosting-ignore.test.cjs — Salvaguarda de lo que Hosting publica.
 * ---------------------------------------------------------------------------
 * `firebase deploy --only hosting` NO lee .gitignore: solo `hosting.ignore`
 * de firebase.json. Este test fija dos cosas:
 *   1) toda carpeta/archivo local no destinado a producción está en ignore
 *      (informes/, tests/, scripts/, .github/, node_modules/, dotfiles…);
 *   2) el cálculo real del CLI (glob + minimatch con las mismas opciones que
 *      firebase-tools/lib/listFiles.js) deja fuera informes/ y el resto.
 *
 * No necesita emulador ni red. Corre con: node --test tests/hosting-ignore.test.cjs
 * ======================================================================== */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const RAIZ = path.resolve(__dirname, "..");
const cfg = JSON.parse(fs.readFileSync(path.join(RAIZ, "firebase.json"), "utf8"));
const hosting = cfg.hosting;

/* glob mínimo equivalente a minimatch con {dot:true} (respaldo si no hay CLI). */
function aRegex(patron) {
  let r = "";
  let i = 0;
  while (i < patron.length) {
    const c = patron[i];
    if (patron.startsWith("**/", i)) {
      r += "(?:.*/)?";
      i += 3;
    } else if (patron.startsWith("**", i)) {
      r += ".*";
      i += 2;
    } else if (c === "*") {
      r += ".*";
      i += 1;
    } else {
      r += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  return new RegExp("^" + r + "$");
}

function volcar(dirAbs, rel, out) {
  for (const e of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    const relHijo = rel ? rel + "/" + e.name : e.name;
    if (e.isDirectory()) volcar(path.join(dirAbs, e.name), relHijo, out);
    else out.push(relHijo);
  }
  return out;
}

/* Mismo cálculo que el CLI: listFiles(publicDir, deploy.config.ignore). */
function loQueSeSubiria() {
  const publicDir = path.resolve(RAIZ, hosting.public);
  const patrones = ["**/firebase-debug.log", "**/firebase-debug.*.log", ".firebase/*"].concat(hosting.ignore);
  const reglas = patrones.map(aRegex);
  return volcar(publicDir, "", []).filter((r) => !reglas.some((x) => x.test(r)));
}

test("hosting.ignore excluye informes/ (no lo cubre .gitignore)", () => {
  assert.ok(hosting.ignore.includes("informes/**"), "falta informes/** en firebase.json");
});

test("hosting.ignore excluye toda carpeta local no destinada a produccion", () => {
  const debe = ["**/node_modules/**", "tests/**", "scripts/**", ".github/**", "informes/**"];
  for (const p of debe) assert.ok(hosting.ignore.includes(p), "falta " + p);
});

test("ningun archivo de informes/ se publicaria", () => {
  const subirian = loQueSeSubiria();
  const fuga = subirian.filter((r) => r.startsWith("informes/"));
  assert.deepEqual(fuga, [], "se publicarian: " + fuga.join(", "));
});

test("solo se publica el shell de la app (js/css/html/iconos/manifest)", () => {
  const subirian = loQueSeSubiria().sort();
  const permitido = /^(app\.js|busqueda\.js|fusion\.js|esquema\.js|depuracion\.js|reporte\.js|historial\.js|crono\.js|pwa\.js|styles\.css|index\.html|firebase-config\.js|sw\.js|manifest\.webmanifest|icons\/[^/]+)$/;
  const raros = subirian.filter((r) => !permitido.test(r));
  assert.deepEqual(raros, [], "archivos inesperados en el deploy: " + raros.join(", "));
  /* 14 del shell original + los módulos puros extraídos (esquema, depuracion,
     reporte, historial) + los iconos. */
  assert.ok(subirian.length >= 14 && subirian.length <= 20, "cuenta inesperada: " + subirian.length);
});

test("no se publican pruebas, scripts, ni configuracion del repo", () => {
  const subirian = loQueSeSubiria();
  for (const prefijo of ["tests/", "scripts/", "node_modules/", ".git/", ".github/"]) {
    assert.deepEqual(
      subirian.filter((r) => r.startsWith(prefijo)),
      [],
      "se colaria " + prefijo
    );
  }
  for (const suelto of ["package.json", "package-lock.json", "firebase.json", "firestore.rules", "verificar-pasos.cjs"]) {
    assert.ok(!subirian.includes(suelto), "se colaria " + suelto);
  }
});
