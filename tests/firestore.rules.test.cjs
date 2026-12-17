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

/* Correos usados en las pruebas.

   `AUTORIZADO` es el ÚNICO usuario habilitado en toda la plataforma y debe
   coincidir con `esUsuarioAutorizado()` de firestore.rules (y con
   `app.js:CORREO_AUTORIZADO`). Si cambia, actualiza aquí y en esos dos archivos.

   `LEGACY` y `AJENA` son cuentas que NO deben poder hacer nada: representan la
   cuenta antigua que se retiró (c.moralesm1997@gmail.com) y una cuenta cualquiera
   de Firebase Auth. Con la regla de usuario único, TODAS sus operaciones quedan
   denegadas aunque tengan el correo verificado. */
const AUTORIZADO = "refaccionariahepa@gmail.com";
const LEGACY = "c.moralesm1997@gmail.com";
const AJENA = "operador@ejemplo.com";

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
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO)));
});

test("dueño verificado CREA sin linea ni encargado (permitido: campos opcionales)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  const docSinCampos = auditoria("u1", AUTORIZADO);
  delete docSinCampos.linea;
  delete docSinCampos.encargado;
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-1"), docSinCampos));
});

test("dueño verificado CREA con linea y encargado vacíos (permitido: compatibilidad)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(
    setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO, { linea: "", encargado: "" }))
  );
});

test("documento VIEJO con linea y encargado válidos se actualiza (permitido)", async () => {
  await sembrar("aud-1", auditoria("u1", AUTORIZADO, { linea: "Chevrolet", encargado: "Luis" }));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(updateDoc(doc(db, "auditorias", "aud-1"), { paso: 4 }));
});

test("usuario verificado LEE auditorías de otros (permitido)", async () => {
  await sembrar("aud-1", auditoria("u0", "otro@ejemplo.com"));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(getDoc(doc(db, "auditorias", "aud-1")));
});

test("dueño ACTUALIZA su auditoría sin cambiar identidad (permitido)", async () => {
  await sembrar("aud-1", auditoria("u1", AUTORIZADO));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(updateDoc(doc(db, "auditorias", "aud-1"), { paso: 4 }));
});

test("dueño BORRA su auditoría (permitido)", async () => {
  await sembrar("aud-1", auditoria("u1", AUTORIZADO));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(deleteDoc(doc(db, "auditorias", "aud-1")));
});

test("el USUARIO AUTORIZADO BORRA un folio histórico de la cuenta antigua (permitido)", async () => {
  /* Requisito explícito: refaccionariahepa@gmail.com debe poder eliminar CUALQUIER
     folio, sin importar qué cuenta lo creó. Es el caso real de los registros
     heredados de c.moralesm1997@gmail.com (antes sólo podía hacerlo la lista de
     gerencia). */
  await sembrar("aud-1", auditoria("u-legacy", LEGACY));
  const db = ctx("u-aut", AUTORIZADO).firestore();
  await assertSucceeds(deleteDoc(doc(db, "auditorias", "aud-1")));
});

test("el USUARIO AUTORIZADO BORRA un folio creado por cualquier otra cuenta (permitido)", async () => {
  await sembrar("aud-2", auditoria("u-x", AJENA));
  const db = ctx("u-aut", AUTORIZADO).firestore();
  await assertSucceeds(deleteDoc(doc(db, "auditorias", "aud-2")));
});

test("el USUARIO AUTORIZADO LEE, CREA y ACTUALIZA sobre folios históricos ajenos (permitido)", async () => {
  /* La cuenta antigua sembró el folio; el usuario autorizado debe poder leerlo,
     crear uno propio y actualizar el histórico firmando el cambio. */
  await sembrar("aud-legacy", auditoria("u-legacy", LEGACY));
  const db = ctx("u-aut", AUTORIZADO).firestore();
  await assertSucceeds(getDoc(doc(db, "auditorias", "aud-legacy")));
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u-aut", AUTORIZADO)));
  await assertSucceeds(
    updateDoc(doc(db, "auditorias", "aud-legacy"), { paso: 4, actualizadoPor: AUTORIZADO })
  );
});

/* ===================== Casos DENEGADOS ===================== */

test("SIN AUTENTICAR: no lee (denegado)", async () => {
  const db = anon().firestore();
  await assertFails(getDoc(doc(db, "auditorias", "aud-1")));
});

test("SIN AUTENTICAR: no crea (denegado)", async () => {
  const db = anon().firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO)));
});

test("correo NO verificado: no lee (denegado)", async () => {
  const db = entorno
    .authenticatedContext("u1", { email: AUTORIZADO, email_verified: false })
    .firestore();
  await assertFails(getDoc(doc(db, "auditorias", "aud-1")));
});

test("cuenta DESHABILITADA (custom=disabled): no crea (denegado)", async () => {
  const db = entorno
    .authenticatedContext("u1", { email: AUTORIZADO, email_verified: true, custom: "disabled" })
    .firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO)));
});

test("crea con uid ajeno al token (denegado)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u2", AUTORIZADO)));
});

test("crea con email ajeno al token (denegado)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", "otro@ejemplo.com")));
});

test("crea con id distinto al de la ruta (denegado)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "ruta-distinta"), auditoria("u1", AUTORIZADO)));
});

test("esquema inválido: línea PRESENTE fuera de la lista (denegado)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(
    setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO, { linea: "Nissan" }))
  );
});

test("esquema inválido: encargado PRESENTE de otro tipo (denegado)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(
    setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO, { encargado: 123 }))
  );
});

test("update cambiando el email (identidad) sigue denegado", async () => {
  await sembrar("aud-1", auditoria("u1", AUTORIZADO));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { email: "otro@ejemplo.com" }));
});

test("update del dueño con email del token (permitido)", async () => {
  await sembrar("aud-1", auditoria("u1", AUTORIZADO));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(updateDoc(doc(db, "auditorias", "aud-1"), { email: AUTORIZADO, paso: 4 }));
});

test("esquema inválido: paso fuera de rango (denegado)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO, { paso: 9 })));
});

test("esquema inválido: partidas vacías (denegado)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(
    setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO, { partidas: [] }))
  );
});

test("esquema inválido: fecha mal formada (denegado)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(
    setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO, { fecha: "10/06/2026" }))
  );
});

test("no-dueño actualiza auditoría ajena (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { paso: 4 }));
});

test("actualización que cambia la identidad uid/id (denegado)", async () => {
  await sembrar("aud-1", auditoria("u1", AUTORIZADO));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { id: "otro-id" }));
});

test("una cuenta NO autorizada no borra un folio ajeno (denegado)", async () => {
  /* Antes este caso lo resolvía la lista de gerencia; ahora toda cuenta que no sea
     refaccionariahepa@gmail.com queda fuera, incluida la antigua. */
  await sembrar("aud-1", auditoria("u9", AJENA));
  const db = ctx("u1", AJENA).firestore();
  await assertFails(deleteDoc(doc(db, "auditorias", "aud-1")));
});

/* ============ USUARIO ÚNICO: solo refaccionariahepa@gmail.com ============
   La plataforma tiene UN solo usuario habilitado. Cualquier otra cuenta de
   Firebase Auth —la antigua LEGACY o una cualquiera (AJENA)— debe quedar
   denegada en TODAS las operaciones, aunque tenga el correo verificado. */

test("LEGACY (cuenta antigua, correo verificado) NO puede LEER (denegado)", async () => {
  await sembrar("aud-1", auditoria("u-legacy", LEGACY));
  const db = ctx("u-legacy", LEGACY).firestore();
  await assertFails(getDoc(doc(db, "auditorias", "aud-1")));
});

test("LEGACY NO puede CREAR, ACTUALIZAR ni BORRAR, ni siquiera sus propios folios (denegado)", async () => {
  await sembrar("aud-1", auditoria("u-legacy", LEGACY));
  const db = ctx("u-legacy", LEGACY).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u-legacy", LEGACY)));
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { paso: 4 }));
  await assertFails(deleteDoc(doc(db, "auditorias", "aud-1")));
});

test("LEGACY NO puede leer ni escribir el historial de cambios (denegado)", async () => {
  await sembrar("aud-1", auditoria("u-legacy", LEGACY));
  const db = ctx("u-legacy", LEGACY).firestore();
  const ruta = doc(db, "auditorias", "aud-1", "historial", "c1");
  await assertFails(getDoc(ruta));
  await assertFails(
    setDoc(ruta, { por: LEGACY, en: serverTimestamp(), detalle: "x", antes: {}, despues: {} })
  );
});

test("una cuenta VERIFICADA cualquiera (AJENA) queda denegada en TODO (denegado)", async () => {
  await sembrar("aud-1", auditoria("u-aut", AUTORIZADO));
  const db = ctx("u1", AJENA).firestore();
  await assertFails(getDoc(doc(db, "auditorias", "aud-1")));
  await assertFails(setDoc(doc(db, "auditorias", "aud-2"), auditoria("u1", AJENA, { id: "aud-2" })));
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { paso: 4, actualizadoPor: AJENA }));
  await assertFails(deleteDoc(doc(db, "auditorias", "aud-1")));
});

test("una cuenta cualquiera tampoco puede leer el historial (denegado)", async () => {
  await sembrar("aud-1", auditoria("u-aut", AUTORIZADO));
  const db = ctx("u1", AJENA).firestore();
  await assertFails(getDoc(doc(db, "auditorias", "aud-1", "historial", "c1")));
});

test("el correo autorizado SIN verificar sigue denegado (la verificación es obligatoria)", async () => {
  const db = entorno
    .authenticatedContext("u-aut", { email: AUTORIZADO, email_verified: false })
    .firestore();
  await assertFails(getDoc(doc(db, "auditorias", "aud-1")));
});

test("el correo autorizado DESHABILITADO desde la consola queda denegado", async () => {
  const db = entorno
    .authenticatedContext("u-aut", { email: AUTORIZADO, email_verified: true, custom: "disabled" })
    .firestore();
  await assertFails(getDoc(doc(db, "auditorias", "aud-1")));
});

test("colección no declarada queda denegada (denegado)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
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
    actualizadoPor: AUTORIZADO,
    ...over
  };
}

test("usuario verificado ACTUALIZA el folio de otro declarando actualizadoPor (permitido)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno()));
});

test("update ajeno con actualizadoEn serverTimestamp y rev (permitido)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(
    updateDoc(
      doc(db, "auditorias", "aud-1"),
      updateAjeno({ actualizadoEn: serverTimestamp(), rev: 2 })
    )
  );
});

test("update ajeno SIN actualizadoPor (denegado: debe declarar quién edita)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", AUTORIZADO).firestore();
  const sinDeclarar = updateAjeno();
  delete sinDeclarar.actualizadoPor;
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), sinDeclarar));
});

test("update ajeno con actualizadoPor de OTRO correo (denegado: suplantación)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(
    updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno({ actualizadoPor: "falso@ejemplo.com" }))
  );
});

test("update ajeno que cambia uid (denegado: identidad inmutable)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno({ uid: "u1" })));
});

test("update ajeno que cambia email del creador (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno({ email: AUTORIZADO })));
});

test("update ajeno que cambia id (denegado: inmutable)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno({ id: "otro-id" })));
});

test("update ajeno que cambia creado (denegado: inmutable)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(
    updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno({ creado: 1800000000000 }))
  );
});

test("update ajeno con esquema inválido: paso fuera de rango (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno({ paso: 9 })));
});

test("update ajeno con rev de tipo incorrecto (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno({ rev: "2" })));
});

test("update ajeno con actualizadoPor de otro tipo (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), updateAjeno({ actualizadoPor: 123 })));
});

test("SIN AUTENTICAR: no actualiza el folio ajeno (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = anon().firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { actualizadoPor: AUTORIZADO }));
});

test("correo NO verificado: no actualiza el folio ajeno (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = entorno
    .authenticatedContext("u1", { email: AUTORIZADO, email_verified: false })
    .firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { actualizadoPor: AUTORIZADO }));
});

test("cuenta DESHABILITADA: no actualiza el folio ajeno (denegado)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = entorno
    .authenticatedContext("u1", { email: AUTORIZADO, email_verified: true, custom: "disabled" })
    .firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { actualizadoPor: AUTORIZADO }));
});

test("el DUEÑO actualiza SIN actualizadoPor (permitido: app antigua en caché)", async () => {
  await sembrar("aud-1", auditoria("u1", AUTORIZADO));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(updateDoc(doc(db, "auditorias", "aud-1"), { paso: 4 }));
});

test("el DUEÑO con SU PROPIO correo en actualizadoPor (permitido)", async () => {
  await sembrar("aud-1", auditoria("u1", AUTORIZADO));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(
    updateDoc(
      doc(db, "auditorias", "aud-1"),
      { actualizadoPor: AUTORIZADO, actualizadoEn: serverTimestamp(), rev: 2 }
    )
  );
});

test("el DUEÑO con actualizadoPor AJENO (denegado: no firma a nombre de otro)", async () => {
  await sembrar("aud-1", auditoria("u1", AUTORIZADO));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(
    updateDoc(doc(db, "auditorias", "aud-1"), { actualizadoPor: "otro@ejemplo.com" })
  );
});

test("el DUEÑO actualiza con rev, actualizadoPor y pid en partidas (permitido)", async () => {
  await sembrar("aud-1", auditoria("u1", AUTORIZADO));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(
    updateDoc(doc(db, "auditorias", "aud-1"), {
      rev: 2,
      actualizadoPor: AUTORIZADO,
      actualizadoEn: serverTimestamp(),
      partidas: [{ pid: "p1abc", codigo: "A1", real: "5" }]
    })
  );
});

test("partida con pid se CREA sin problema (permitido)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(
    setDoc(
      doc(db, "auditorias", "aud-1"),
      auditoria("u1", AUTORIZADO, { partidas: [{ pid: "p1abc", codigo: "A1", real: "5" }] })
    )
  );
});

test("una cuenta NO autorizada no puede borrar el folio de otro (denegado)", async () => {
  /* Antes esta prueba decía «sigue denegado para no-gerente»; la lista de gerencia
     ya no existe. Ahora lo que la deniega es la regla de USUARIO ÚNICO. */
  await sembrar("aud-1", auditoria("u9", AJENA));
  const db = ctx("u1", AJENA).firestore();
  await assertFails(deleteDoc(doc(db, "auditorias", "aud-1")));
});

/* ===================== Fecha REAL, no solo formato (R6/L) ===================== */

test("fecha con mes imposible (2026-99-99) se DENIEGA", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO, { fecha: "2026-99-99" })));
});

test("fecha con día 31 en un mes de 30 días (2026-04-31) se DENIEGA", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO, { fecha: "2026-04-31" })));
});

test("30 de febrero se DENIEGA y 29 de febrero bisiesto se PERMITE", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-2"), auditoria("u1", AUTORIZADO, { id: "aud-2", fecha: "2026-02-30" })));
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-3"), auditoria("u1", AUTORIZADO, { id: "aud-3", fecha: "2028-02-29" })));
});

test("29 de febrero de un año NO bisiesto se DENIEGA", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO, { fecha: "2026-02-29" })));
});

test("31 de un mes de 31 días se PERMITE", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO, { fecha: "2026-07-31" })));
});

/* ===================== Cambio de paso libre (Paso 5 → anterior) ================ */

test("el DUEÑO puede RETROCEDER el paso desde el 5 a cualquier anterior (permitido)", async () => {
  await sembrar("aud-1", auditoria("u1", AUTORIZADO, { paso: 5, rev: 5 }));
  const db = ctx("u1", AUTORIZADO).firestore();
  for (const paso of [4, 3, 2, 1]) {
    await assertSucceeds(updateDoc(doc(db, "auditorias", "aud-1"), { paso }));
  }
});

/* ===================== Protección contra vaciado destructivo (R2/B) ============ */

test("vaciar folio Y proveedor a la vez SIN rev (denegado: vaciado no auditado)", async () => {
  await sembrar("aud-1", auditoria("u1", AUTORIZADO, { rev: 3 }));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { folio: "", proveedor: "" }));
});

test("vaciar folio Y proveedor a la vez CON rev que avanza y firma (permitido)", async () => {
  await sembrar("aud-1", auditoria("u1", AUTORIZADO, { rev: 3 }));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(
    updateDoc(doc(db, "auditorias", "aud-1"), {
      folio: "",
      proveedor: "",
      rev: 4,
      actualizadoPor: AUTORIZADO,
      actualizadoEn: serverTimestamp()
    })
  );
});

test("vaciar folio Y proveedor con rev que NO avanza (denegado)", async () => {
  await sembrar("aud-1", auditoria("u1", AUTORIZADO, { rev: 3 }));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(
    updateDoc(doc(db, "auditorias", "aud-1"), { folio: "", proveedor: "", rev: 3, actualizadoPor: AUTORIZADO })
  );
});

test("vaciar SOLO el folio (dejando proveedor) sigue permitido sin rev (no es destructivo)", async () => {
  await sembrar("aud-1", auditoria("u1", AUTORIZADO, { rev: 3 }));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(updateDoc(doc(db, "auditorias", "aud-1"), { folio: "" }));
});

test("rev que RETROCEDE (denegado: es el contador anti-carreras)", async () => {
  await sembrar("aud-1", auditoria("u1", AUTORIZADO, { rev: 5 }));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(updateDoc(doc(db, "auditorias", "aud-1"), { rev: 4, actualizadoPor: AUTORIZADO }));
});

/* ===================== Historial de cambios (R2) ============================== */

/* Payload de un cambio del historial tal como lo escribe app.js. */
function cambioHist(over = {}) {
  return {
    por: AUTORIZADO,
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
      por: AUTORIZADO,
      en: new Date(),
      detalle: "x",
      antes: {},
      despues: {}
    });
  });
}

test("cualquier usuario activo CREA una entrada del historial (permitido)", async () => {
  await sembrar("aud-1", auditoria("u9", "otro@ejemplo.com"));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-1", "historial", "c1"), cambioHist()));
});

test("el historial se LEE con sesión activa (permitido)", async () => {
  await sembrarCambio("c1");
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(getDoc(doc(db, "auditorias", "aud-1", "historial", "c1")));
});

test("historial SIN sesión (denegado)", async () => {
  const db = anon().firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1", "historial", "c1"), cambioHist()));
});

test("historial con `por` de OTRO correo (denegado: suplantación)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(
    setDoc(doc(db, "auditorias", "aud-1", "historial", "c1"), cambioHist({ por: "falso@ejemplo.com" }))
  );
});

test("historial con `en` que NO es la hora del servidor (denegado)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(
    setDoc(doc(db, "auditorias", "aud-1", "historial", "c1"), cambioHist({ en: new Date(0) }))
  );
});

test("historial con detalle demasiado largo (denegado)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(
    setDoc(doc(db, "auditorias", "aud-1", "historial", "c1"), cambioHist({ detalle: "x".repeat(1501) }))
  );
});

test("el historial NO se puede MODIFICAR ni BORRAR (denegado)", async () => {
  await sembrarCambio("c1");
  const db = ctx("u1", AUTORIZADO).firestore();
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

test("el usuario autorizado puede borrar un folio vencido (8 días desde finalizadoEn)", async () => {
  await sembrar("aud-1", folioVencible({ finalizadoEn: Date.now() - 8 * DIA }));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(deleteDoc(doc(db, "auditorias", "aud-1")));
});

test("un folio atrasado SIN finalizadoEn se mide por `creado` (borrado permitido)", async () => {
  await sembrar("aud-1", folioVencible());
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(deleteDoc(doc(db, "auditorias", "aud-1")));
});

/* ACTUALIZADO (usuario único + borrado libre): las dos pruebas siguientes
   verificaban que un «ajeno» NO podía borrar un folio recién finalizado ni uno que
   no llegó al Paso 5. Esa restricción ya no existe por diseño: el usuario
   autorizado puede borrar CUALQUIER folio (es lo que permite limpiar registros
   históricos de cuentas anteriores). Lo que sí debe seguir cerrado es que otra
   CUENTA —que ya no es «ajena», es no autorizada— no pueda borrar nada, cosa que
   cubren las pruebas de LEGACY/AJENA. */
test("el usuario autorizado puede borrar un folio finalizado hace 3 días (antes lo impedía la regla de autor)", async () => {
  await sembrar("aud-1", folioVencible({ finalizadoEn: Date.now() - 3 * DIA }));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(deleteDoc(doc(db, "auditorias", "aud-1")));
});

test("el usuario autorizado puede borrar un folio viejo que aún NO llegó al Paso 5", async () => {
  await sembrar("aud-1", folioVencible({ paso: 4 }));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(deleteDoc(doc(db, "auditorias", "aud-1")));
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
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(deleteDoc(doc(db, "auditorias", "aud-1")));
});

test("SIN sesión no se puede purgar un folio vencido (denegado)", async () => {
  await sembrar("aud-1", folioVencible());
  const db = anon().firestore();
  await assertFails(deleteDoc(doc(db, "auditorias", "aud-1")));
});

test("finalizadoEn en el FUTURO (denegado al escribir)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(
    setDoc(
      doc(db, "auditorias", "aud-1"),
      auditoria("u1", AUTORIZADO, { finalizadoEn: Date.now() + 10 * DIA })
    )
  );
});

test("finalizadoEn con 5 MINUTOS de adelanto de reloj (permitido: margen de 15 min)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(
    setDoc(
      doc(db, "auditorias", "aud-1"),
      auditoria("u1", AUTORIZADO, { finalizadoEn: Date.now() + 5 * 60 * 1000 })
    )
  );
});

test("finalizadoEn con 14 MINUTOS de adelanto de reloj (permitido: sigue dentro del margen)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(
    setDoc(
      doc(db, "auditorias", "aud-1"),
      auditoria("u1", AUTORIZADO, { finalizadoEn: Date.now() + 14 * 60 * 1000 })
    )
  );
});

test("finalizadoEn con 1 HORA de adelanto (denegado: es una fecha futura real)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(
    setDoc(
      doc(db, "auditorias", "aud-1"),
      auditoria("u1", AUTORIZADO, { finalizadoEn: Date.now() + 60 * 60 * 1000 })
    )
  );
});

test("finalizadoEn del pasado (permitido al escribir)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(
    setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO, { finalizadoEn: Date.now() - 1000 }))
  );
});

/* ===================== Motivo (Paso 3) y comentario (Paso 4) ================= */
/* `motivo` y `comentario` viajan DENTRO de cada partida. Las reglas validan la
   forma de la lista (1..70); el tope de 300 de cada texto lo aplican app.js y
   fusion.js (probado en tests/esquema.test.cjs). Aquí se comprueba que el
   documento con esos campos se ACEPTA, porque es lo que la app escribe. */

test("partida con motivo y comentario de 300 caracteres se guarda (permitido)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  const p = { pid: "p1", codigo: "A1", real: "5", motivo: "x".repeat(300), comentario: "y".repeat(300) };
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO, { partidas: [p] })));
});

test("documento VIEJO sin motivo ni comentario se sigue actualizando (compatibilidad)", async () => {
  await sembrar("aud-1", auditoria("u1", AUTORIZADO, { partidas: [{ pid: "p1", codigo: "A1", real: "5" }] }));
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(updateDoc(doc(db, "auditorias", "aud-1"), { paso: 4 }));
});

/* ===================== CRONÓMETRO (Fase 2): campo `crono` OPCIONAL ================= */
/* `crono` es OPCIONAL y se valida por tipo/rango en cronoValido() de
   firestore.rules (mismo contrato que esquema.js:cronoValido / crono.js). Los folios
   anteriores NO lo traen y deben seguir aceptándose; un valor mal formado se rechaza. */
const CRONO_OK = { iniciadoEn: 1000, finEn: null, p3Ms: 60000, p4Ms: 0, tramo: { ancla: 61000, paso: 4 } };

test("crono: documento con crono bien formado se guarda (permitido)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO, { crono: CRONO_OK })));
});

test("crono: documento con crono terminado (finEn, sin tramo) se guarda (permitido)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  const c = { iniciadoEn: 1000, finEn: 90000, p3Ms: 89000, p4Ms: 0, tramo: null };
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO, { crono: c })));
});

test("crono: documento anterior SIN crono se sigue creando y actualizando (compatibilidad)", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO)));
  await assertSucceeds(updateDoc(doc(db, "auditorias", "aud-1"), { paso: 4 }));
});

test("crono: crono con paso inválido o ancla no entera se rechaza", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"),
    auditoria("u1", AUTORIZADO, { crono: Object.assign({}, CRONO_OK, { tramo: { ancla: 61000, paso: 5 } }) })));
  await assertFails(setDoc(doc(db, "auditorias", "aud-2"),
    auditoria("u1", AUTORIZADO, { id: "aud-2", crono: Object.assign({}, CRONO_OK, { tramo: { ancla: "x", paso: 3 } }) })));
});

test("crono: crono con acumulado negativo o campo desconocido se rechaza", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"),
    auditoria("u1", AUTORIZADO, { crono: Object.assign({}, CRONO_OK, { p3Ms: -1 }) })));
  await assertFails(setDoc(doc(db, "auditorias", "aud-2"),
    auditoria("u1", AUTORIZADO, { id: "aud-2", crono: Object.assign({}, CRONO_OK, { extra: 1 }) })));
});

/* ---- Sesiones por dispositivo + unión de intervalos (formato NUEVO) ---- */
const CRONO_NUEVO = {
  iniciadoEn: 1000, finEn: null, p3Ms: 60000, p4Ms: 0, tramo: null,
  baseP3Ms: 0, baseP4Ms: 0,
  p3Tramos: [{ i: 1000, f: 61000 }], p4Tramos: [],
  activos: { dsp_d1_aaaaaaaa: { ancla: 61000, paso: 4 } },
  cierres: { dsp_d1_aaaaaaaa: 61000 }
};

test("crono: sesiones por dispositivo (p3Tramos como {i,f}, activos, cierres) se guardan", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO, { crono: CRONO_NUEVO })));
});

test("crono: dos sesiones activas de dispositivos distintos conviven en el documento", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  const c = Object.assign({}, CRONO_NUEVO, {
    activos: {
      dsp_d1_aaaaaaaa: { ancla: 1000, paso: 3 },
      dsp_d2_bbbbbbbb: { ancla: 1000, paso: 3 }
    }
  });
  await assertSucceeds(setDoc(doc(db, "auditorias", "aud-1"), auditoria("u1", AUTORIZADO, { crono: c })));
});

test("crono: intervalo invertido, ancla inválida o paso fuera de 3|4 se rechazan", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"),
    auditoria("u1", AUTORIZADO, { crono: Object.assign({}, CRONO_NUEVO, { p3Tramos: [{ i: 61000, f: 1000 }] }) })));
  await assertFails(setDoc(doc(db, "auditorias", "aud-2"),
    auditoria("u1", AUTORIZADO, { id: "aud-2", crono: Object.assign({}, CRONO_NUEVO, { p3Tramos: [{ i: 0, f: 1000 }] }) })));
  await assertFails(setDoc(doc(db, "auditorias", "aud-3"),
    auditoria("u1", AUTORIZADO, { id: "aud-3", crono: Object.assign({}, CRONO_NUEVO, { activos: { d1: { ancla: 0, paso: 3 } } }) })));
  await assertFails(setDoc(doc(db, "auditorias", "aud-4"),
    auditoria("u1", AUTORIZADO, { id: "aud-4", crono: Object.assign({}, CRONO_NUEVO, { activos: { d1: { ancla: 10, paso: 5 } } }) })));
  await assertFails(setDoc(doc(db, "auditorias", "aud-5"),
    auditoria("u1", AUTORIZADO, { id: "aud-5", crono: Object.assign({}, CRONO_NUEVO, { p3Tramos: "no-lista" }) })));
});

test("crono: lista de tramos por encima del tope (24) o cierre no entero se rechazan", async () => {
  const db = ctx("u1", AUTORIZADO).firestore();
  const muchos = Array.from({ length: 25 }, (_, k) => ({ i: 1000 + k * 10, f: 1005 + k * 10 }));
  await assertFails(setDoc(doc(db, "auditorias", "aud-1"),
    auditoria("u1", AUTORIZADO, { crono: Object.assign({}, CRONO_NUEVO, { p3Tramos: muchos }) })));
  await assertFails(setDoc(doc(db, "auditorias", "aud-2"),
    auditoria("u1", AUTORIZADO, { id: "aud-2", crono: Object.assign({}, CRONO_NUEVO, { cierres: { d1: "x" } }) })));
});



