/* ===========================================================================
 * tests/version-pie.test.cjs — La versión visible en el pie de página.
 * ---------------------------------------------------------------------------
 * Ejecuta el pwa.js REAL en un sandbox mínimo (vm) con:
 *   - el input del pie tal como está en index.html (id="appVersion"),
 *   - un fetch simulado que devuelve el sw.js real del repo.
 * Comprueba que el pie muestra el VERSION del service worker, que un fallo de
 * red se muestra como "no disponible" (nunca una versión inventada) y que la
 * petición va a ./sw.js con ?v= y cache:"no-store" (sin caché intermedia).
 *
 * Corre con: node --test tests/version-pie.test.cjs  (o `npm test`).
 * ======================================================================== */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const RAIZ = path.resolve(__dirname, "..");
const CODIGO = fs.readFileSync(path.join(RAIZ, "pwa.js"), "utf8");
const SW = fs.readFileSync(path.join(RAIZ, "sw.js"), "utf8");
const HTML = fs.readFileSync(path.join(RAIZ, "index.html"), "utf8");
const VERSION_REAL = (SW.match(/const VERSION = "([^"]+)"/) || [])[1];

/* Sandbox con lo justo que toca pwa.js: document, window, navigator, fetch. */
function correr({ respuesta } = {}) {
  const nodos = new Map();
  function nodo(id) {
    if (!nodos.has(id)) {
      nodos.set(id, {
        id,
        textContent: "",
        getAttribute: () => "true",
        setAttribute(name, valor) {
          this[name] = valor;
        },
        addEventListener() {},
        close() {}
      });
    }
    return nodos.get(id);
  }

  const llamadas = [];
  const sandbox = {
    __nodos: nodos,
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    document: {
      getElementById: (id) => nodo(id),
      querySelector: () => nodo("app"),
      querySelectorAll: () => [],
      addEventListener() {},
      body: { classList: { add() {}, remove() {} } }
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {} },
    location: { protocol: "https:", hostname: "ejemplo.mx" },
    navigator: { userAgent: "Android Chrome", platform: "Linux", maxTouchPoints: 0 },
    fetch: (url, opciones) => {
      llamadas.push({ url, opciones });
      return respuesta();
    }
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  vm.createContext(sandbox);
  vm.runInContext(CODIGO, sandbox, { filename: "pwa.js" });
  return { nodos, llamadas, nodo };
}

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

test("el pie de versión existe en index.html, sin estilos ni on* inline", () => {
  assert.match(HTML, /id="appVersion"/);
  assert.match(HTML, /class="pie-version"/);
  const pie = HTML.slice(HTML.indexOf('class="pie-version"'), HTML.indexOf("</footer>"));
  assert.ok(!/\sstyle=/i.test(pie), "no debe usar style inline (CSP)");
  assert.ok(!/\son[a-z]+=/i.test(pie), "no debe usar on*= inline (CSP)");
});

test("pwa.js pinta el VERSION real del service worker", async () => {
  const { nodo, llamadas } = correr({
    respuesta: () => Promise.resolve({ ok: true, text: () => Promise.resolve(SW) })
  });
  await esperar(20);
  assert.equal(nodo("appVersion").textContent, VERSION_REAL);
  assert.equal(llamadas.length, 1);
  assert.match(llamadas[0].url, /^\.\/sw\.js\?v=\d+$/);
  assert.equal(llamadas[0].opciones.cache, "no-store");
});

test("un fallo de red muestra 'no disponible' y no inventa versión", async () => {
  const { nodo } = correr({ respuesta: () => Promise.reject(new Error("offline")) });
  await esperar(20);
  assert.equal(nodo("appVersion").textContent, "no disponible");
});

test("una respuesta HTTP distinta de 200 también se marca 'no disponible'", async () => {
  const { nodo } = correr({
    respuesta: () => Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve("") })
  });
  await esperar(20);
  assert.equal(nodo("appVersion").textContent, "no disponible");
});
