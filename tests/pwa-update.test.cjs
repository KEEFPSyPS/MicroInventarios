/* ===========================================================================
 * tests/pwa-update.test.cjs — Empujón de actualización en pestañas viejas.
 * ---------------------------------------------------------------------------
 * Corre el pwa.js REAL en un sandbox vm con un service worker SIMULADO y
 * comprueba:
 *   - al volver a primer plano (visibilitychange → visible) se llama a
 *     registration.update();
 *   - cada pocos minutos con la pestaña visible se vuelve a llamar;
 *   - con la pestaña oculta se detiene el reloj (no gasta red ni batería);
 *   - al recuperar conexión ("online") y al enfocar ("focus") se revisa;
 *   - si update() encuentra un SW en espera se muestra el BANNER;
 *   - NUNCA se recarga sola: solo tras SKIP_WAITING (controllerchange), que
 *     dispara la persona desde el banner.
 *
 * Corre con: node --test tests/pwa-update.test.cjs  (o `npm test`).
 * ======================================================================== */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const RAIZ = path.resolve(__dirname, "..");
const CODIGO = fs.readFileSync(path.join(RAIZ, "pwa.js"), "utf8");
const SW = fs.readFileSync(path.join(RAIZ, "sw.js"), "utf8");

/* Sandbox con relojes simulados para poder disparar el intervalo a mano. */
function montar({ esperandoAhora = false } = {}) {
  const nodos = new Map();
  function nodo(id) {
    if (!nodos.has(id)) {
      nodos.set(id, {
        id,
        textContent: "",
        atributos: {},
        getAttribute(n) {
          return this.atributos[n] || "";
        },
        setAttribute(n, v) {
          this.atributos[n] = v;
        },
        addEventListener() {},
        close() {}
      });
    }
    return nodos.get(id);
  }

  const llamadas = { update: 0, reload: 0, intervaloActivo: 0 };
  const listenersSw = {};
  const reg = {
    waiting: esperandoAhora ? { postMessage() {} } : null,
    installing: null,
    update() {
      llamadas.update += 1;
      return Promise.resolve(reg);
    },
    addEventListener(ev, fn) {
      listenersSw[ev] = fn;
    }
  };

  const docs = {};
  const wins = {};
  const intervalos = new Set();

  const sandbox = {
    console,
    Promise,
    Date,
    setTimeout: (fn) => {
      fn();
      return 1;
    },
    clearTimeout() {},
    setInterval(fn) {
      const id = { fn };
      intervalos.add(id);
      llamadas.intervaloActivo = intervalos.size;
      return id;
    },
    clearInterval(id) {
      intervalos.delete(id);
      llamadas.intervaloActivo = intervalos.size;
    },
    document: {
      visibilityState: "visible",
      referrer: "",
      getElementById: (id) => nodo(id),
      querySelector: () => nodo("app"),
      querySelectorAll: () => [],
      addEventListener(ev, fn) {
        docs[ev] = fn;
      },
      body: { classList: { add() {}, remove() {} } }
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {} },
    location: { protocol: "https:", hostname: "ejemplo.mx", reload: () => (llamadas.reload += 1) },
    navigator: {
      userAgent: "Android Chrome",
      platform: "Linux",
      maxTouchPoints: 0,
      onLine: true,
      serviceWorker: {
        register: () => Promise.resolve(reg),
        controller: {},
        addEventListener(ev, fn) {
          listenersSw[ev] = fn;
        }
      }
    },
    fetch: () => Promise.resolve({ ok: true, text: () => Promise.resolve(SW) })
  };
  sandbox.window = sandbox;
  sandbox.window.matchMedia = () => ({ matches: false });
  sandbox.window.addEventListener = (ev, fn) => {
    wins[ev] = fn;
  };

  vm.createContext(sandbox);
  vm.runInContext(CODIGO, sandbox, { filename: "pwa.js" });
  return { sandbox, reg, docs, wins, listenersSw, llamadas, intervalos, nodo };
}

const tick = () => new Promise((r) => setImmediate(r));

/* pwa.js registra el SW dentro del evento "load". */
async function cargar(entorno) {
  entorno.wins.load();
  await tick();
  await tick();
}

test("se revisa la versión al volver a primer plano", async () => {
  const e = montar();
  await cargar(e);
  const antes = e.llamadas.update;
  e.sandbox.document.visibilityState = "visible";
  e.docs.visibilitychange();
  await tick();
  assert.equal(e.llamadas.update, antes + 1);
  assert.equal(e.llamadas.intervaloActivo, 1, "el reloj debe quedar activo");
});

test("con la pestaña oculta se detiene el reloj y no se gasta red", async () => {
  const e = montar();
  await cargar(e);
  const antes = e.llamadas.update;
  e.sandbox.document.visibilityState = "hidden";
  e.docs.visibilitychange();
  await tick();
  assert.equal(e.llamadas.update, antes, "oculto no debe llamar a update()");
  assert.equal(e.llamadas.intervaloActivo, 0, "el reloj debe quedar detenido");
});

test("el reloj dispara update() con la pestaña visible", async () => {
  const e = montar();
  await cargar(e);
  const antes = e.llamadas.update;
  for (const id of e.intervalos) id.fn();
  await tick();
  assert.equal(e.llamadas.update, antes + 1);
});

test("al recuperar conexión y al enfocar también se revisa", async () => {
  const e = montar();
  await cargar(e);
  const antes = e.llamadas.update;
  e.wins.online();
  await tick();
  e.wins.focus();
  await tick();
  assert.equal(e.llamadas.update, antes + 2);
});

test("si update() encuentra un SW en espera se muestra el banner y no se recarga", async () => {
  const e = montar();
  await cargar(e);
  /* La revisión encuentra una versión nueva esperando. */
  e.reg.update = () => {
    e.llamadas.update += 1;
    e.reg.waiting = { postMessage() {} };
    return Promise.resolve(e.reg);
  };
  e.docs.visibilitychange();
  await tick();
  assert.equal(e.nodo("pwaBanner").atributos["aria-hidden"], "false");
  assert.equal(e.llamadas.reload, 0, "no se recarga sola");
});

test("nunca se recarga sola: solo tras SKIP_WAITING (acción de la persona)", async () => {
  const e = montar({ esperandoAhora: true });
  await cargar(e);
  e.docs.visibilitychange();
  e.wins.online();
  await tick();
  assert.equal(e.llamadas.reload, 0);
  e.listenersSw.controllerchange();
  assert.equal(e.llamadas.reload, 1);
});

