/* ===========================================================================
 * tests/firestore.rules.test.js — Pruebas de firestore.rules con el emulador.
 * ---------------------------------------------------------------------------
 * Valida, en el EMULADOR de Firestore, qué operaciones permite y cuáles
 * deniega firestore.rules. No toca producción ni la nube.
 *
 * EJECUCIÓN (levanta el emulador, corre los tests y lo apaga):
 *   npm run test:rules
 *   # equivale a:
 *   firebase emulators:exec --only firestore "node --test tests/firestore.rules.test.cjs"
 *
 * DISEÑO: se prueban casos PERMITIDOS y DENEGADOS derivados de las funciones
 * autenticado() / correoVerificado() / activo() / esPropietario() /
 * contenidoValido() / identidadIntacta() de firestore.rules.
 * ======================================================================== */
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds
} = require("@firebase/rules-unit-testing");
const { doc, setDoc, updateDoc, deleteDoc, getDoc, serverTimestamp } = require("firebase/firestore");

/* El projectId solo etiqueta el entorno del emulador; cualquiera sirve. */
const PROJECT_ID = "microinventarios-rules-test";

/* Correos usados; GERENTE debe coincidir con la lista esDeLaLista() de
   firestore.rules. Si cambia la lista, actualiza aquí. */
const GERENTE = "c.moralesm1997@gmail.com";
const OPERADOR = "operador@ejemplo.com";

let entorno;

/* --- payload de una auditoría válida (según contenidoValido()) --- */
function auditoria(uid, email, over = {}) {
  return {
    id: "aud-1",
    uid,
    email,
    linea: "Volkswagen",
    folio: "F-001",
    proveedor: "Proveedor SA",
    encargado: "Ana",
    verificador: "Beto",
    paso: 3,
    fecha: "2026-06-10",
    creado: 1700000000000,
    partidas: [{ codigo: "A1", real: "5" }],
    ...over
  };
}

before(async () => {
  entorno = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: fs.readFileSync(path.join(__dirname, "..", "firestore.rules"), "utf8"),
      host: "127.0.0.1",
      port: 8080
    }
  });
});

after(async () => {
  if (entorno) await entorno.cleanup();
});

beforeEach(async () => {
  if (entorno) await entorno.clearFirestore();
});

/* Helper: contexto autenticado con token personalizable. */
function ctx(uid, email, token = {}) {
  return entorno.authenticatedContext(uid, { email, email_verified: true, ...token });
}
function anon() {
  return entorno.unauthenticatedContext();
}
function sembrar(id, datos) {
  return entorno.withSecurityRulesDisabled(async (c) => {
    await setDoc(doc(c.firestore(), "auditorias", id), datos);
  });
}

/* ===================== Casos PERMITIDOS ===================== */

test("dueño verificado CREA su auditoría válida (permitido)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", OPERADOR)));
});

test("dueño verificado CREA sin linea ni encargado (permitido: campos opcionales)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  const docSinCampos = auditoria("u1", OPERADOR);
  delete docSinCampos.linea;
  delete docSinCampos.encargado;
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-1"), docSinCampos));
});

test("dueño verificado CREA con linea y encargado vacíos (permitido: compatibilidad)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(
    setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", OPERADOR, { linea: "", encargado: "" }))
  );
});

test("documento VIEJO con linea y encargado válidos se actualiza (permitido)", async () => {
  await sembrar("aud-1", auditoria("u1", OPERADOR, { linea: "Chevrolet", encargado: "Luis" }));
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(updateDoc(doc(db, "auditorias", "aud-1"), { paso: 4 }));
});

test("usuario verificado LEE auditorías de otros (permitido)", async () => {
  await sembrar("aud-1", auditoria("u0", "otro@ejemplo.com"));
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(getDoc(doc(db, "auditorias", "aud-1")));
});

test("dueño ACTUALIZA su auditoría sin cambiar identidad (permitido)", async () => {
  await sembrar("aud-1", auditoria("u1", OPERADOR));
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(updateDoc(doc(db, "auditorias", "aud-1"), { paso: 4 }));
});

test("dueño BORRA su auditoría (permitido)", async () => {
  await sembrar("aud-1", auditoria("u1", OPERADOR));
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(deleteDoc(doc(db, "auditorias", "aud-1")));
});

test("GERENTE de la lista borra la auditoría de otro (permitido)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("ger", GERENTE).firestore();
  await assertSucceeds(deleteDoc(doc(db, "auditorias", "aud-1")));
});

/* ===================== Casos DENEGADOS ===================== */

test("SIN AUTENTICAR: no lee (denegado)", async () => {
  const db = anon().firestore();
  await assertFails(getDoc(doc(db, "auditorias", "aud-1")));
});

test("SIN AUTENTICAR: no crea (denegado)", async () => {
  const db = anon().firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", OPERADOR)));
});

test("correo NO verificado: no lee (denegado)", async () => {
  const db = entorno
    .authenticatedContext("u1", { email: OPERADOR, email_verified: false })
    .firestore();
  await assertFails(getDoc(doc(db, "auditorias", "aud-1")));
});

test("cuenta DESHABILITADA (custom=disabled): no crea (denegado)", async () => {
  const db = entorno
    .authenticatedContext("u1", { email: OPERADOR, email_verified: true, custom: "disabled" })
    .firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", OPERADOR)));
});

test("crea con uid ajeno al token (denegado)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u2", OPERADOR)));
});

test("crea con email ajeno al token (denegado)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", "otro@ejemplo.com")));
});

test("crea con id distinto al de la ruta (denegado)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "ruta-distinta"), auditoria("u1", OPERADOR)));
});

test("esquema inválido: línea PRESENTE fuera de la lista (denegado)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(
    setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", OPERADOR, { linea: "Nissan" }))
  );
});

test("esquema inválido: encargado PRESENTE de otro tipo (denegado)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(
    setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", OPERADOR, { encargado: 123 }))
  );
});

test("update cambiando el email (identidad) sigue denegado", async () => {
  await sembrar("aud-1", auditoria("u1", OPERADOR));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { email: "otro@ejemplo.com" }));
});

test("update del dueño con email del token (permitido)", async () => {
  await sembrar("aud-1", auditoria("u1", OPERADOR));
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(updateDoc(doc(db, "auditorias", "aud-1"), { email: OPERADOR, paso: 4 }));
});

test("esquema inválido: paso fuera de rango (denegado)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", OPERADOR, { paso: 9 })));
});

test("esquema inválido: partidas vacías (denegado)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(
    setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", OPERADOR, { partidas: [] }))
  );
});

test("esquema inválido: fecha mal formada (denegado)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(
    setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", OPERADOR, { fecha: "10/06/2026" }))
  );
});

test("no-dueño actualiza auditoría ajena (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { paso: 4 }));
});

test("actualización que cambia la identidad uid/id (denegado)", async () => {
  await sembrar("aud-1", auditoria("u1", OPERADOR));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { id: "otro-id" }));
});

test("no-dueño y no-gerente borra auditoría ajena (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(deleteDoc(doc(db, "auditorias", "aud-1")));
});

test("colección no declarada queda denegada (denegado)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(setDoc(doc(db, "otra_coleccion", "x"), { hola: 1 }));
});

/* ===================== Trabajo simultáneo (update ajeno) =====================
   Reglas de la Fase 1: cualquier usuario ACTIVO puede actualizar el folio de otro,
   sin tocar la identidad (uid, email, id, creado) y declarando actualizadoPor
   igual al correo del token. El dueño sigue pudiendo actualizar SIN declararlo
   (compatibilidad con una app antigua aún en caché). */

/* Payload de un update hecho por OTRO usuario: identidad del creador intacta y
   los campos del cambio declarados. `over` permite forzar casos inválidos. */
function updateAjeno(over = {}) {
  return {
    uid: "u9",
    email: "otro@ejemplo.com",
    id: "aud-1",
    creado: 1700000000000,
    actualizadoPor: OPERADOR,
    ...over
  };
}

test("usuario verificado ACTUALIZA el folio de otro declarando actualizadoPor (permitido)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno()));
});

test("update ajeno con actualizadoEn serverTimestamp y rev (permitido)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(
    updateDoc(
      doc(db, "auditorias", "aud-1"),
      updateAjeno({ actualizadoEn: serverTimestamp(), rev: 2 })
    )
  );
});

test("update ajeno SIN actualizadoPor (denegado: debe declarar quién edita)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", OPERADOR).firestore();
  const sinDeclarar = updateAjeno();
  delete sinDeclarar.actualizadoPor;
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), sinDeclarar));
});

test("update ajeno con actualizadoPor de OTRO correo (denegado: suplantación)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(
    updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno({ actualizadoPor: "falso@ejemplo.com" }))
  );
});

test("update ajeno que cambia uid (denegado: identidad inmutable)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno({ uid: "u1" })));
});

test("update ajeno que cambia email del creador (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno({ email: OPERADOR })));
});

test("update ajeno que cambia id (denegado: inmutable)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno({ id: "otro-id" })));
});

test("update ajeno que cambia creado (denegado: inmutable)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(
    updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno({ creado: 1800000000000 }))
  );
});

test("update ajeno con esquema inválido: paso fuera de rango (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno({ paso: 9 })));
});

test("update ajeno con rev de tipo incorrecto (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno({ rev: "2" })));
});

test("update ajeno con actualizadoPor de otro tipo (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno({ actualizadoPor: 123 })));
});

test("SIN AUTENTICAR: no actualiza el folio ajeno (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = anon().firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { actualizadoPor: OPERADOR }));
});

test("correo NO verificado: no actualiza el folio ajeno (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = entorno
    .authenticatedContext("u1", { email: OPERADOR, email_verified: false })
    .firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { actualizadoPor: OPERADOR }));
});

test("cuenta DESHABILITADA: no actualiza el folio ajeno (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = entorno
    .authenticatedContext("u1", { email: OPERADOR, email_verified: true, custom: "disabled" })
    .firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { actualizadoPor: OPERADOR }));
});

test("el DUEÑO actualiza SIN actualizadoPor (permitido: app antigua en caché)", async () => {
  await sembrar("aud-1", auditoria("u1", OPERADOR));
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(updateDoc(doc(db, "auditorias", "aud-1"), { paso: 4 }));
});

test("el DUEÑO con SU PROPIO correo en actualizadoPor (permitido)", async () => {
  await sembrar("aud-1", auditoria("u1", OPERADOR));
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(
    updateDoc(
      doc(db, "auditorias", "aud-1"),
      { actualizadoPor: OPERADOR, actualizadoEn: serverTimestamp(), rev: 2 }
    )
  );
});

test("el DUEÑO con actualizadoPor AJENO (denegado: no firma a nombre de otro)", async () => {
  await sembrar("aud-1", auditoria("u1", OPERADOR));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(
    updateDoc(doc(db, "auditorias", "aud-1"), { actualizadoPor: "otro@ejemplo.com" })
  );
});

test("el DUEÑO actualiza con rev, actualizadoPor y pid en partidas (permitido)", async () => {
  await sembrar("aud-1", auditoria("u1", OPERADOR));
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(
    updateDoc(doc(db, "auditorias", "aud-1"), {
      rev: 2,
      actualizadoPor: OPERADOR,
      actualizadoEn: serverTimestamp(),
      partidas: [{ pid: "p1abc", codigo: "A1", real: "5" }]
    })
  );
});

test("partida con pid se CREA sin problema (permitido)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(
    setDoc(
      doc(db, "auditorias", "aud-1"),
      auditoria("u1", OPERADOR, { partidas: [{ pid: "p1abc", codigo: "A1", real: "5" }] })
    )
  );
});

test("update ajeno NO cambia el borrado, que sigue denegado para no-gerente (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(deleteDoc(doc(db, "auditorias", "aud-1")));
});

/* ===================== Fecha REAL, no solo formato (R6/L) ===================== */

test("fecha con mes imposible (2026-99-99) se DENIEGA", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", OPERADOR, { fecha: "2026-99-99" })));
});

test("fecha con día 31 en un mes de 30 días (2026-04-31) se DENIEGA", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", OPERADOR, { fecha: "2026-04-31" })));
});

test("30 de febrero se DENIEGA y 29 de febrero bisiesto se PERMITE", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-2"), auditoria("u1", OPERADOR, { id: "aud-2", fecha: "2026-02-30" })));
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-3"), auditoria("u1", OPERADOR, { id: "aud-3", fecha: "2028-02-29" })));
});

test("29 de febrero de un año NO bisiesto se DENIEGA", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", OPERADOR, { fecha: "2026-02-29" })));
});

test("31 de un mes de 31 días se PERMITE", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", OPERADOR, { fecha: "2026-07-31" })));
});

/* ===================== Cambio de paso libre (Paso 5 → anterior) ================ */

test("el DUEÑO puede RETROCEDER el paso desde el 5 a cualquier anterior (permitido)", async () => {
  await sembrar("aud-1", auditoria("u1", OPERADOR, { paso: 5, rev: 5 }));
  const db = ctx("u1", OPERADOR).firestore();
  for (const paso of [4, 3, 2, 1]) {
    await assertSucceeds(updateDoc(doc(db, "auditorias", "aud-1"), { paso }));
  }
});

/* ===================== Protección contra vaciado destructivo (R2/B) ============ */

test("vaciar folio Y proveedor a la vez SIN rev (denegado: vaciado no auditado)", async () => {
  await sembrar("aud-1", auditoria("u1", OPERADOR, { rev: 3 }));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { folio: "", proveedor: "" }));
});

test("vaciar folio Y proveedor a la vez CON rev que avanza y firma (permitido)", async () => {
  await sembrar("aud-1", auditoria("u1", OPERADOR, { rev: 3 }));
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(
    updateDoc(doc(db, "auditorias", "aud-1"), {
      folio: "",
      proveedor: "",
      rev: 4,
      actualizadoPor: OPERADOR,
      actualizadoEn: serverTimestamp()
    })
  );
});

test("vaciar folio Y proveedor con rev que NO avanza (denegado)", async () => {
  await sembrar("aud-1", auditoria("u1", OPERADOR, { rev: 3 }));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(
    updateDoc(doc(db, "auditorias", "aud-1"), { folio: "", proveedor: "", rev: 3, actualizadoPor: OPERADOR })
  );
});

test("vaciar SOLO el folio (dejando proveedor) sigue permitido sin rev (no es destructivo)", async () => {
  await sembrar("aud-1", auditoria("u1", OPERADOR, { rev: 3 }));
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(updateDoc(doc(db, "auditorias", "aud-1"), { folio: "" }));
});

test("rev que RETROCEDE (denegado: es el contador anti-carreras)", async () => {
  await sembrar("aud-1", auditoria("u1", OPERADOR, { rev: 5 }));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { rev: 4, actualizadoPor: OPERADOR }));
});

/* ===================== Historial de cambios (R2) ============================== */

/* Payload de un cambio del historial tal como lo escribe app.js. */
function cambioHist(over = {}) {
  return {
    por: OPERADOR,
    en: serverTimestamp(),
    detalle: "folio: 'F-001' → ''",
    antes: { folio: "F-001" },
    despues: { folio: "" },
    ...over
  };
}

function sembrarCambio(idCambio) {
  return entorno.withSecurityRulesDisabled(async (c) => {
    await setDoc(doc(c.firestore(), "auditorias", "aud-1", "historial", idCambio), {
      por: OPERADOR,
      en: new Date(),
      detalle: "x",
      antes: {},
      despues: {}
    });
  });
}

test("cualquier usuario activo CREA una entrada del historial (permitido)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-1", "historial", "c1"), cambioHist()));
});

test("el historial se LEE con sesión activa (permitido)", async () => {
  await sembrarCambio("c1");
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(getDoc(doc(db, "auditorias", "aud-1", "historial", "c1")));
});

test("historial SIN sesión (denegado)", async () => {
  const db = anon().firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1", "historial", "c1"), cambioHist()));
});

test("historial con `por` de OTRO correo (denegado: suplantación)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(
    setDoc(doc(db, "auditorias", "aud-1", "historial", "c1"), cambioHist({ por: "falso@ejemplo.com" }))
  );
});

test("historial con `en` que NO es la hora del servidor (denegado)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(
    setDoc(doc(db, "auditorias", "aud-1", "historial", "c1"), cambioHist({ en: new Date(0) }))
  );
});

test("historial con detalle demasiado largo (denegado)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(
    setDoc(doc(db, "auditorias", "aud-1", "historial", "c1"), cambioHist({ detalle: "x".repeat(1501) }))
  );
});

test("el historial NO se puede MODIFICAR ni BORRAR (denegado)", async () => {
  await sembrarCambio("c1");
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1", "historial", "c1"), { detalle: "otra cosa" }));
  await assertFails(deleteDoc(doc(db, "auditorias", "aud-1", "historial", "c1")));
});

/* ===================== Purga de folios vencidos (Fase 4) ===================== */

const DIA = 24 * 60 * 60 * 1000;

/* Folio ajeno (de u9) con una antigüedad concreta respecto de AHORA. */
function folioVencible(over = {}) {
  return auditoria("u9", "otro@ejemplo.com", {
    id: "aud-1",
    paso: 5,
    creado: Date.now() - 30 * DIA,
    ...over
  });
}

test("un USUARIO AJENO puede borrar un folio vencido (8 días desde finalizadoEn)", async () => {
  await sembrar("aud-1", folioVencible({ finalizadoEn: Date.now() - 8 * DIA }));
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(deleteDoc(doc(db, "auditorias", "aud-1")));
});

test("un folio atrasado SIN finalizadoEn se mide por `creado` (borrado permitido)", async () => {
  await sembrar("aud-1", folioVencible());
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(deleteDoc(doc(db, "auditorias", "aud-1")));
});

test("un folio finalizado HACE 3 DÍAS no se puede borrar por un ajeno (denegado)", async () => {
  await sembrar("aud-1", folioVencible({ finalizadoEn: Date.now() - 3 * DIA }));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(deleteDoc(doc(db, "auditorias", "aud-1")));
});

test("un folio VIEJO que aún NO llegó al Paso 5 no lo borra un ajeno (denegado)", async () => {
  await sembrar("aud-1", folioVencible({ paso: 4 }));
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(deleteDoc(doc(db, "auditorias", "aud-1")));
});

test("la purga NO exime al folio vencido de ser borrado por diferencias o comentarios", async () => {
  await sembrar(
    "aud-1",
    folioVencible({
      finalizadoEn: Date.now() - 30 * DIA,
      partidas: [
        { pid: "p1", codigo: "A1", desc: "Uno", fact: "10", recib: "8", real: "8", motivo: "Faltó", comentario: "Revisar" }
      ]
    })
  );
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(deleteDoc(doc(db, "auditorias", "aud-1")));
});

test("SIN sesión no se puede purgar un folio vencido (denegado)", async () => {
  await sembrar("aud-1", folioVencible());
  const db = anon().firestore();
  await assertFails(deleteDoc(doc(db, "auditorias", "aud-1")));
});

test("finalizadoEn en el FUTURO (denegado al escribir)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(
    setDoc(
      doc(db, "auditorias", "aud-1"),
      auditoria("u1", OPERADOR, { finalizadoEn: Date.now() + 10 * DIA })
    )
  );
});

test("finalizadoEn con 5 MINUTOS de adelanto de reloj (permitido: margen de 15 min)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(
    setDoc(
      doc(db, "auditorias", "aud-1"),
      auditoria("u1", OPERADOR, { finalizadoEn: Date.now() + 5 * 60 * 1000 })
    )
  );
});

test("finalizadoEn con 14 MINUTOS de adelanto de reloj (permitido: sigue dentro del margen)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(
    setDoc(
      doc(db, "auditorias", "aud-1"),
      auditoria("u1", OPERADOR, { finalizadoEn: Date.now() + 14 * 60 * 1000 })
    )
  );
});

test("finalizadoEn con 1 HORA de adelanto (denegado: es una fecha futura real)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertFails(
    setDoc(
      doc(db, "auditorias", "aud-1"),
      auditoria("u1", OPERADOR, { finalizadoEn: Date.now() + 60 * 60 * 1000 })
    )
  );
});

test("finalizadoEn del pasado (permitido al escribir)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(
    setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", OPERADOR, { finalizadoEn: Date.now() - 1000 }))
  );
});

/* ===================== Motivo (Paso 3) y comentario (Paso 4) ================= */
/* `motivo` y `comentario` viajan DENTRO de cada partida. Las reglas validan la
   forma de la lista (1..70); el tope de 300 de cada texto lo aplican app.js y
   fusion.js (probado en tests/esquema.test.cjs). Aquí se comprueba que el
   documento con esos campos se ACEPTA, porque es lo que la app escribe. */

test("partida con motivo y comentario de 300 caracteres se guarda (permitido)", async () => {
  const db = ctx("u1", OPERADOR).firestore();
  const p = { pid: "p1", codigo: "A1", real: "5", motivo: "x".repeat(300), comentario: "y".repeat(300) };
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", OPERADOR, { partidas: [p] })));
});

test("documento VIEJO sin motivo ni comentario se sigue actualizando (compatibilidad)", async () => {
  await sembrar("aud-1", auditoria("u1", OPERADOR, { partidas: [{ pid: "p1", codigo: "A1", real: "5" }] }));
  const db = ctx("u1", OPERADOR).firestore();
  await assertSucceeds(updateDoc(doc(db, "auditorias", "aud-1"), { paso: 4 }));
});



