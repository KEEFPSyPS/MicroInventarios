/* ===========================================================================
 * app.js — lógica de Microinventarios (extraída de index.html).
 * Módulo ES: importa Firebase (CDN ESM) y la config de ./firebase-config.js.
 * Se sirve como archivo estático y lo carga <script type="module" src="./app.js">.
 * ======================================================================== */
import {initializeApp} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {getFirestore,collection,doc,getDocs,runTransaction,serverTimestamp,onSnapshot} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {getAuth,signInWithEmailAndPassword,signOut,onAuthStateChanged,setPersistence,browserLocalPersistence,browserSessionPersistence,sendEmailVerification} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";

/* La configuración vive en ./firebase-config.js (no versionada; ver
   firebase-config.example.js y el README). Si el archivo no existe, el build
   de despliegue falla al importarlo: es intencional para no publicar sin config. */
import {firebaseConfig} from "./firebase-config.js";
/* Súper buscador del Historial: módulo puro (sin DOM ni red) que filtra
   registros por proveedor, fecha y datos de artículo. Ver busqueda.js. */
import {buscarRegistros, normalizarTexto} from "./busqueda.js";
/* Política de FUSIÓN para el trabajo simultáneo: varios usuarios pueden capturar
   el MISMO folio y la escritura no debe pisar el trabajo del otro. Ver fusion.js. */
import {fusionar,fusionarPantalla,marcasPendientes,asignarPids,firmar,firma,marcarCampo,CAMPOS_CABECERA,CAMPOS_MARCA,requiereConfirmacionDeVaciado,dispositivoDe} from "./fusion.js";
/* Contrato ÚNICO de datos (topes, campos, motivo/comentario). Ver esquema.js.
   Antes los topes vivían duplicados en app.js, fusion.js y firestore.rules.
   Desde aquí también sale la REGLA de qué folio está terminado (folioTerminado)
   y el avance 0–100 % con semáforo (avanceFolio/barraAvanceHTML), para que la
   pantalla de captura, el Historial y el PDF hablen del MISMO criterio. */
import {MAX_PARTIDAS,TOPES,ULTIMO_PASO,textoLimitado,textosPartidaValidos,motivoVisible,motivoVigente,tieneComentario,
        pasoCompleto,folioTerminado,avanceFolio,barraAvanceHTML,textoAvance,cronoValido} from "./esquema.js";
/* Cronómetro de conteo: módulo puro con la política de SESIONES POR DISPOSITIVO.
   Ver crono.js. */
import {normalizarCrono,aplicarReglasCrono,tieneCrono,formatearMs,msPaso,msTotal,
        pasoDeCrono,cerrarSesion} from "./crono.js";
/* Purga automática de folios vencidos (7 días tras finalizar). Ver depuracion.js.
   `separarVencidos` se usa para purgar SIN lecturas extra cuando el Historial ya
   trajo la lista (una sola lectura de Firestore sirve para las dos cosas). */
import {esElegibleParaPurga,separarVencidos} from "./depuracion.js";
/* Reporte PDF (extraído de aquí para poder probarlo sin navegador). Ver reporte.js. */
import {generarReporte, dibujarReporte} from "./reporte.js";
/* Render del Historial (módulo puro, con pruebas). Ver historial.js. */
import {cuerpoHistorial, vistaHistorial, cuentaBuscador} from "./historial.js";


/* ===== Usuario ÚNICO autorizado de la plataforma =====
   La operación real la lleva una sola persona. Esta constante tiene que coincidir
   EXACTAMENTE con `esUsuarioAutorizado()` de firestore.rules (hay una prueba en
   tests/esquema.test.cjs que contrasta los dos archivos y falla si se separan).
   Se comprueba en la interfaz para dar un aviso claro ANTES de intentar
   operaciones que el servidor va a denegar; la seguridad real vive en las reglas,
   no aquí. */
const CORREO_AUTORIZADO = "refaccionariahepa@gmail.com";
/* ¿El correo de la sesión es el usuario autorizado? Comparación sin distinguir
   mayúsculas ni espacios: los correos de Firebase Auth llegan normalizados, pero
   un token manipulado a mano no debe colarse por un espacio. */
function esCorreoAutorizado(email){
  return String(email == null ? "" : email).trim().toLowerCase() === CORREO_AUTORIZADO;
}

/* Si projectId queda vacío, la página guarda en este navegador (modo local). */
const cloud = !!firebaseConfig.projectId && !!firebaseConfig.apiKey;
let db = null, auth = null, usuario = null;
if (cloud) {
  const app = initializeApp(firebaseConfig);
  db = getFirestore(app);
  auth = getAuth(app);
  /* La sesión se conserva en este equipo para no perder el acceso al recargar
     la página o reabrir el navegador. Antes se usaba browserSessionPersistence,
     que borra la sesión al cerrar la pestaña: al volver, el historial y los
     reportes aparecían vacíos porque la app no tenía sesión y parecía que no
     había nada guardado. Se usa localStorage y, si el navegador lo bloquea, se
     intenta el modo de sesión y se informa por consola. */
  setPersistence(auth, browserLocalPersistence)
    .catch(()=> setPersistence(auth, browserSessionPersistence).catch(()=>{}));
}
const COL = "auditorias";

/* Envuelve una promesa con un límite de tiempo. Necesario porque, cuando una
   extensión del navegador bloquea Firestore, el SDK reintenta para siempre y la
   espera no termina nunca: el usuario ve la pantalla trabada sin explicación. */
function conLimite(promesa, ms, accion){
  return Promise.race([
    promesa,
    new Promise((_,rechazar)=>setTimeout(
      ()=>rechazar({code:"timeout", message:`La operación de ${accion} excedió ${Math.round(ms/1000)} s. `+
        `Suele deberse a un bloqueador de anuncios o a una red restringida que impide llegar a Firestore.`}),
      ms))
  ]);
}

/* Detecta si el fallo se debe a que el navegador o la red no dejan llegar a
   Firestore. Es el caso de ERR_BLOCKED_BY_CLIENT que provocan los bloqueadores
   de anuncios y las extensiones: el SDK lo reporta como "unavailable" y, si el
   canal ya estaba abierto, a veces como "permission-denied". Distinguirlos es
   imprescindible porque el consejo a seguir es completamente distinto. */
function pareceBloqueo(err){
  const c = (err && err.code) || "";
  const m = ((err && err.message) || "") + " " + ((err && err.name) || "");
  if(c === "unavailable" || c === "deadline-exceeded" || c === "auth/network-request-failed") return true;
  if(/ERR_BLOCKED_BY_CLIENT|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_NETWORK|Failed to fetch|NetworkError|blocked|offline/i.test(m)) return true;
  /* Un bloqueo corta el canal de escritura; Firestore lo cierra con TERMINATE. */
  if(/TYPE=terminate|Write\/channel/i.test(m)) return true;
  return false;
}

/* ¿El fallo es un RECHAZO DE PERMISOS (las reglas no dejan escribir) y NO un
   problema de red? Confundirlos es lo que producía el aviso engañoso
   "Sin conexión: guardado local" al intentar guardar un folio de otra cuenta.
   Firestore devuelve `permission-denied` tanto cuando las reglas rechazan la
   escritura como, en raras ocasiones, cuando un bloqueador corta el canal; por
   eso se descarta primero un bloqueo/red real (pareceBloqueo) y solo después se
   acepta el código. Dentro de una transacción el código viaja envuelto en
   `err.cause`, así que también se mira ahí. */
function problemaDePermiso(err){
  if(pareceBloqueo(err)) return false;                 /* red/bloqueo: no es permisos */
  const c = (err && err.code) || (err && err.cause && err.cause.code) || "";
  return c === "permission-denied";
}

/* Aviso FIJO y claro cuando las reglas rechazan el guardado por permisos.
   Es deliberadamente distinto al de red: aquí la conexión funciona y lo que
   falla es el permiso, así que reintentar automáticamente no arregla nada. */
const AVISO_PERMISO = "No tienes permiso para guardar este folio con tu cuenta; los cambios quedan solo en este dispositivo.";
/* Código y aviso del folio ELIMINADO desde otro dispositivo. Es un caso distinto
   de los permisos y de la red: la escritura se ABORTA a propósito (ver store.save())
   para no resucitar un folio que el otro dispositivo borró. */
const CODIGO_FOLIO_BORRADO = "folio-eliminado";
const AVISO_FOLIO_BORRADO = "Este folio fue eliminado desde otro dispositivo; tus cambios quedan solo en este dispositivo.";
/* Aviso del VACIADO DESTRUCTIVO: un cambio que dejaría el folio sin folio y sin
   proveedor a la vez (se perdería su identidad en el historial). Las reglas lo
   rechazan; aquí se avisa antes de golpear la red, con lenguaje claro. */
const CODIGO_VACIADO = "vaciado-destructivo";
const AVISO_VACIADO = "No se guardó: el cambio dejaría el folio sin número y sin proveedor al mismo tiempo. " +
  "Escribe al menos uno de los dos (si de verdad quieres vaciar el folio, hazlo campo por campo).";
/* ¿Es el fallo de "folio eliminado desde otro dispositivo"? Se comprueba el código
   (que se conserva al envolver el error de la transacción) y, como red de
   seguridad, el propio texto del aviso. */
function esFolioBorrado(err){
  if(!err) return false;
  if((err.code || "") === CODIGO_FOLIO_BORRADO) return true;
  const detalle = (err.message || "") + " " + ((err.cause && err.cause.message) || "");
  return detalle.indexOf(AVISO_FOLIO_BORRADO) >= 0;
}
/* Mensaje de último recurso cuando el fallo no se puede clasificar. Es distinto
   al de permisos a propósito: aquí el consejo es revisar la conexión. */
const AVISO_RED = "No se pudo guardar en la nube: revisa tu conexión; los cambios quedan solo en este dispositivo.";
/* Aviso de TOPE DE PARTIDAS. Es distinto de permisos y de red: la conexión y el
   permiso funcionan, lo que no cabe es la cantidad de partidas. Sin este texto,
   el rechazo de las reglas (`partidas.size() <= MAX_PARTIDAS`) se mostraba como
   «No tienes permiso…» y llevaba a revisar cuentas y correos sin motivo. */
function avisoPartidas(partidas){
  return "Este folio tiene " + partidas.length + " partidas y el límite es " + MAX_PARTIDAS + " por auditoría: "
       + "no se guardó en la nube. Borra " + (partidas.length - MAX_PARTIDAS)
       + " partida(s) (o revisa el aviso de abajo) y vuelve a guardar; tu avance queda solo en este dispositivo.";
}
/* ¿El error que devolvió el servidor es el tope de partidas? Se detecta por la
   consulta que falló, que viaja en `err.cause` (store.save() envuelve el fallo
   original) y, en segundo lugar, en el propio mensaje. Nunca por el texto del aviso
   que se le muestra a la persona: ese ya viene traducido a español. */
function esPorTopeDePartidas(err, a){
  const causa = err && err.cause;
  const detalle = [(err && err.message) || "", (causa && causa.message) || ""].join(" ");
  if(/partidas\.size|partidasValidas|maxPartidas/i.test(detalle)) return true;
  /* Red de seguridad: si el documento que se intentó enviar ya supera el tope, el
     rechazo solo puede venir de ahí (el cliente no debería haberlo enviado). */
  const ps = Array.isArray(a && a.partidas) ? a.partidas : [];
  return ps.length > MAX_PARTIDAS;
}

/* Aviso cuando el servidor rechaza una escritura por permisos. Ya NO existe el
   caso «lo capturó otra cuenta»: con un único usuario autorizado, un
   permission-denied indica o bien que la sesión no es la del correo habilitado,
   o bien que la cuenta está deshabilitada / sin verificar. Se prefiere el mensaje
   que traiga el error (más específico) y, si no, el aviso fijo de permisos. */
function motivoPermiso(err){
  const detalle = (err && err.message) || (err && err.cause && err.cause.message) || "";
  /* Los mensajes propios (correo no autorizado, cuenta deshabilitada, correo sin
     verificar) ya explican la causa y el remedio: se muestran tal cual. */
  if(/solo está habilitada para|correo sin verificar|no está verificado|está deshabilitada/i.test(detalle)) return detalle;
  return AVISO_PERMISO;
}

/* Traduce los errores de Firestore a mensajes claros en español. */
function firebaseError(err){
  const c = (err && err.code) || "";
  /* El bloqueo se comprueba PRIMERO: es la causa más frecuente en este proyecto
     y el mensaje de "permission-denied" desviaba al usuario hacia las reglas y
     la verificación del correo, que no tienen nada que ver. */
  if(pareceBloqueo(err)){
    return "No se pudo conectar con Firestore: el navegador o la red están bloqueando la petición "
         + "(ERR_BLOCKED_BY_CLIENT). Suele ser un bloqueador de anuncios o una extensión. "
         + "Desactiva el bloqueador para este sitio, usa una ventana de incógnito o abre la app en otro equipo; "
         + "tus datos no se perdieron, solo no llegaron al servidor.";
  }
  if(c==="permission-denied"){
    /* Distinguimos la causa: es el error más común y el mensaje genérico confunde. */
    if(usuario && usuario.emailVerified === false){
      return "Firestore rechazó la operación porque tu correo ("+usuario.email+") aún no está verificado. "
           + "Pide a la gerencia que verifique la cuenta en Firebase → Authentication → Users.";
    }
    return "Firestore rechazó la operación (permission-denied). Las reglas no permiten esta acción con tu cuenta; "
         + "revisa que la auditoría te pertenezca y que tu correo esté verificado en Firebase → Authentication → Users.";
  }
  if(c==="unavailable")       return "Sin conexión con Firestore. Revisa tu red; los datos en la nube no se guardaron.";
  if(c==="failed-precondition") return "Firestore necesita un índice o la base de datos aún no está creada en la consola de Firebase.";
  if(c==="invalid-argument")  return "Datos inválidos al guardar en Firestore: "+err.message;
  if(c==="unauthenticated")   return "La sesión expiró. Vuelve a iniciar sesión.";
  if(c==="timeout")           return err.message + " Desactiva el bloqueador de anuncios para este sitio o abre la app en una ventana de incógnito.";
  return "Error de Firebase" + (c ? " ("+c+")" : "") + ": " + ((err && err.message) || String(err));
}

/* Traduce los errores de Firebase Authentication. No revelamos si el correo existe. */
function authError(err){
  const c = (err && err.code) || "";
  if(c==="auth/invalid-credential"||c==="auth/wrong-password"||c==="auth/user-not-found")
    return "Correo o contraseña incorrectos.";
  if(c==="auth/invalid-email")          return "El correo no tiene un formato válido.";
  if(c==="auth/missing-password")       return "Escribe tu contraseña.";
  if(c==="auth/too-many-requests")      return "Demasiados intentos fallidos. Espera unos minutos e inténtalo de nuevo.";
  if(c==="auth/user-disabled")          return "Esta cuenta está deshabilitada. Contacta a la gerencia.";
  if(c==="auth/network-request-failed") return "Sin conexión. Revisa tu red e inténtalo de nuevo.";
  if(c==="auth/operation-not-allowed")  return "El acceso con correo y contraseña no está habilitado en la consola de Firebase.";
  if(c==="auth/unauthorized-domain")    return "Este dominio no está autorizado en Firebase Authentication (Authentication → Settings → Dominios autorizados).";
  if(c==="auth/email-already-in-use")   return "Ese correo ya tiene una cuenta.";
  if(c==="auth/weak-password")          return "La contraseña es demasiado débil (mínimo 8 caracteres).";
  if(c==="auth/user-mismatch")          return "La sesión pertenece a otra cuenta. Vuelve a iniciar sesión.";
  if(c==="auth/missing-continue-uri")   return "Falta la URL de continuación al enviar el correo de verificación.";
  if(c==="auth/invalid-continue-uri")   return "La URL de continuación del correo de verificación no es válida.";
  if(c==="auth/unauthorized-continue-uri")
    return "El dominio de esta página no está autorizado para el enlace del correo. Agrégalo en Firebase → Authentication → Settings → Dominios autorizados.";
  return "No se pudo iniciar sesión" + (c ? " ("+c+")" : "") + ": " + ((err && err.message) || String(err));
}

/* ===== Trazabilidad (R2): historial de cambios =====
   `auditorias/{id}/historial/{cambioId}` guarda quién cambió qué. Es la evidencia
   que faltaba cuando un campo se vaciaba (hallazgo B) y cuando un folio se borraba
   (hallazgo B', ahora con soft delete). Las entradas son de SOLO creación: las
   reglas no permiten update ni delete, así que no se pueden «limpiar».
   El historial NUNCA rompe el guardado: si la escritura de una entrada falla (red,
   reglas atrasadas), el folio se guarda igual. Perder una entrada es menos grave
   que perder el conteo. */
const TOPE_DETALLE = 1500;

function recortarValor(v){
  const s = typeof v === "string" ? v : v == null ? "" : JSON.stringify(v);
  return s.length > 120 ? s.slice(0, 117) + "…" : s;
}

/* Texto legible de un cambio: qué campos cambiaron, con el valor anterior. Se
   guarda en `detalle` (acotado a 1 500 caracteres por las reglas). */
function detalleCambio(remoto, final){
  const partes = [];
  CAMPOS_MARCA.cabecera.forEach(k=>{
    const antes = recortarValor(remoto && remoto[k]);
    const ahora = recortarValor(final && final[k]);
    if(antes !== ahora) partes.push(`${k}: "${antes}" → "${ahora}"`);
  });
  const psAntes = new Map((Array.isArray(remoto && remoto.partidas) ? remoto.partidas : []).map(p=>[p && p.pid, p]));
  const psAhora = Array.isArray(final && final.partidas) ? final.partidas : [];
  psAhora.forEach(p=>{
    const antes = psAntes.get(p && p.pid);
    CAMPOS_MARCA.partida.forEach(k=>{
      const a = recortarValor(antes && antes[k]);
      const b = recortarValor(p && p[k]);
      if(a !== b) partes.push(`${(p && p.pid) || "?"}.${k}: "${a}" → "${b}"`);
    });
  });
  const borradas = Array.isArray(final && final.borradas) ? final.borradas.length : 0;
  if(borradas) partes.push(`partidas eliminadas: ${borradas}`);
  return partes.join("; ").slice(0, TOPE_DETALLE);
}

/* Escribe la entrada del historial DENTRO de la misma transacción que el folio.
   `por` es el correo del token y `en` la hora del SERVIDOR (serverTimestamp): las
   reglas exigen exactamente eso. Devuelve true si quedó algo que registrar. */
function registrarCambio(tx, refFolio, remoto, final, por){
  const antes = remoto || {};
  const detalle = detalleCambio(antes, final);
  if(!detalle) return false;                 /* nada cambió: no se escribe ruido */
  tx.set(doc(collection(refFolio, "historial")), {
    por,
    en: serverTimestamp(),
    detalle,
    antes: {
      folio: String(antes.folio || "").slice(0, TOPES.folio),
      proveedor: String(antes.proveedor || "").slice(0, TOPES.proveedor),
      paso: Number(antes.paso) || 1
    },
    despues: {
      folio: String(final.folio || "").slice(0, TOPES.folio),
      proveedor: String(final.proveedor || "").slice(0, TOPES.proveedor),
      paso: Number(final.paso) || 1
    }
  });
  return true;
}

/* Entradas del historial de un folio, para mostrarlas en el Historial. Solo
   lectura y, si falla (reglas viejas, red), devuelve [] sin romper la pantalla. */
async function leerHistorial(id){
  if(!cloud || !id) return [];
  try{
    const s = await conLimite(getDocs(collection(db, COL, id, "historial")), 15000, "leer el historial");
    return s.docs
      .map(d=>d.data())
      .sort((a,b)=>marcaSello(b) > marcaSello(a) ? 1 : -1)
      .slice(0, 8);
  }catch(err){
    return [];
  }
}

/* ===== Purga automática de folios vencidos (Fase 4) =====
   Un folio FINALIZADO (paso 5) al que le pasaron 7 días se elimina, siempre y sin
   excepciones. Sin plan de pago no hay Cloud Functions, así que la purga la hace la
   propia app al abrir (una vez al día por dispositivo), AL ABRIR EL HISTORIAL
   (aprovechando la lectura que ya hace) y, opcionalmente, un workflow programado
   de GitHub Actions con Admin SDK (ver scripts/purgar-folios.mjs). El criterio
   —qué folio es elegible— vive en depuracion.js y firestore.rules lo replica para
   permitir el borrado de folios AJENOS vencidos sin abrir una brecha de borrado
   arbitrario.

   Los borrados de la purga se ANOTAN en `_purgadosVista`: si el folio borrado es
   el que está abierto en pantalla, la copia en memoria ya no corresponde a nada en
   el servidor y hay que soltarla (ver soltarFolioPurgado()). */
const _purgadosVista = new Set();

/* Marca local (localStorage) de la última purga. Solo se escribe cuando la purga
   concluyó SIN errores: si se guardara también en los fallos, un rechazo de
   permisos bloquearía los reintentos 20 h y los folios vencidos se quedarían a la
   vista justo cuando el usuario ya desplegó las reglas y esperaba verlos
   desaparecer. */
const CLAVE_PURGA = "purga_vista";
const ESPERA_PURGA_MS = 20 * 60 * 60 * 1000;

function leerMarcaPurga(){
  try{ return JSON.parse(localStorage.getItem(CLAVE_PURGA) || "{}") || {}; }
  catch(err){ return {}; }
}
function escribirMarcaPurga(datos){
  try{ localStorage.setItem(CLAVE_PURGA, JSON.stringify(datos)); }catch(err){ /* modo privado */ }
}

/* Registra en consola el rechazo de un borrado con su causa REAL. Se lee el código
   del error normalizado (permission-denied, unavailable…) porque dentro de la
   transacción de store.remove() el código viaja envuelto en `cause`. */
function registrarFalloPurga(id, err){
  const codigo = (err && err.code) || (err && err.cause && err.cause.code) || "";
  const mensaje = (err && err.message) || (err && err.cause && err.cause.message) || String(err);
  const pista = codigo === "permission-denied"
    ? " (las reglas desplegadas aún no permiten folioVencido(): despliega firestore.rules antes de reintentar)"
    : "";
  console.warn(`[purga] no se pudo eliminar el folio ${id}: ${codigo || "sin código"} · ${mensaje}${pista}`);
}

/* Elimina en el servidor los folios YA vencidos de `lista` (la que acaba de traer
   store.all()). Se comparte entre la purga de arranque y la del Historial para que
   hagan EXACTAMENTE lo mismo y para no repetir código.
   Incluye el folio ABIERTO si venció: un folio del Paso 5 ya cumplió su ciclo y la
   purga no debe perdonarlo por estar en pantalla (antes se excluía con
   `a.id !== A.id` y ese folio NUNCA se purgaba, que es una de las causas de los
   folios viejos que seguían apareciendo). Lo que sí se hace es SOLTAR la copia en
   pantalla (soltarFolioPurgado) para que el autoguardado no la recree.
   Devuelve { borrados, fallos, ids }. */
async function borrarVencidos(lista, ahora){
  const objetivo = (Array.isArray(lista) ? lista : [])
    .filter(a=>a && a.id && esElegibleParaPurga(a, ahora));
  const ids = [];
  let fallos = 0;
  for(const a of objetivo){
    /* `sinHistorial: true`: la purga por VENCIMIENTO no deja rastro adicional. El
       borrado MANUAL del Historial sigue usando store.remove(id), que sí escribe
       la constancia en `auditorias/{id}/historial` (R2). */
    try{
      await store.remove(a.id, { sinHistorial: true });
      ids.push(a.id);
      _purgadosVista.add(a.id);
      soltarFolioPurgado(a.id);
    }catch(err){
      fallos++;
      registrarFalloPurga(a.id, err);
    }
  }
  return { borrados: ids.length, fallos, ids };
}

/* El folio que estaba abierto acaba de ser purgado (venció). La copia en memoria
   ya no representa nada del servidor —y el autoguardado intentaría RECREARLO—, así
   que se suelta: se corta la escucha, se deja el aviso y se abre un folio en blanco.
   Solo aplica a la vista de captura: en el Historial basta con refrescar la tabla. */
function soltarFolioPurgado(id){
  if(!id || vista !== "nueva" || !A || A.id !== id) return false;
  /* El folio elimidado ya no debe seguir contando: se cierra su tramo activo. */
  pausarCronoAlSalir();
  desuscribirFolio();
  A = blank();
  msg = "El folio que tenías abierto cumplió su semana de retención y se eliminó automáticamente. Se abrió uno nuevo.";
  return true;
}

async function purgarFoliosVencidos(){
  /* Solo en modo nube y con sesión: en modo local no hay «servidor» que limpiar y
     sin sesión las reglas rechazarían el borrado. */
  if(!cloud || !usuario) return 0;
  const ahora = Date.now();
  const previa = leerMarcaPurga();
  /* Una vez al día por dispositivo: purgar en cada arranque castigaría la red
     (una consulta y hasta N borrados) sin aportar nada. La marca SOLO se renueva
     con una purga completa (ver abajo): un fallo no debe bloquear el reintento. */
  if(typeof previa.en === "number" && ahora - previa.en < ESPERA_PURGA_MS) return 0;
  let lista;
  /* Si no se puede leer, NO se marca la purga: hay que reintentarlo en el
     siguiente arranque (antes se salía en silencio y el fallo se "olvidaba"). */
  try{ lista = await store.all(); }
  catch(err){
    console.warn("[purga] no se pudo leer el historial para purgar: " + ((err && err.message) || err));
    return 0;
  }
  const { borrados, fallos } = await borrarVencidos(lista, ahora);
  if(!fallos){
    escribirMarcaPurga({ en: ahora, borrados });
  }else{
    /* Con errores NO se renueva la marca: el siguiente arranque (o el Historial)
       vuelve a intentarlo. Se deja constancia de cuándo se intentó, pero sin la
       ventana de 20 h, para que un rechazo de permisos no oculte los folios. */
    escribirMarcaPurga(Object.assign({}, previa, { intento: ahora, fallos }));
  }
  return borrados;
}

/* ===== Historial de cambios de un folio (visor) =====
   Se abre desde el Historial ("Ver cambios"). Construye los nodos con
   createTextNode: nunca se inyecta con innerHTML texto que venga del servidor. */
async function verHistorial(id){
  const entradas = await leerHistorial(id);
  const d = document.createElement("dialog");
  d.className = "dlg";
  const h = document.createElement("h2");
  h.textContent = "Historial de cambios";
  d.appendChild(h);
  if(!entradas.length){
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = "Este folio no tiene cambios registrados (los cambios se empezaron a registrar con la versión actual).";
    d.appendChild(p);
  }else{
    const ul = document.createElement("ul");
    ul.className = "lista-historial";
    entradas.forEach(e=>{
      const li = document.createElement("li");
      const quien = document.createElement("strong");
      quien.textContent = (e && e.por) || "otra sesión";
      const cuando = document.createElement("span");
      cuando.className = "coincidencia-cant";
      const ms = marcaSello(e && e.en);
      cuando.textContent = " · " + (typeof ms === "number" && ms > 0 ? new Date(ms).toLocaleString("es-MX") : "");
      li.appendChild(quien);
      li.appendChild(cuando);
      const detalle = document.createElement("p");
      detalle.className = "hint mb-s";
      detalle.textContent = (e && e.detalle) || "";
      li.appendChild(detalle);
      ul.appendChild(li);
    });
    d.appendChild(ul);
  }
  const bar = document.createElement("div");
  bar.className = "bar";
  const cerrarBtn = document.createElement("button");
  cerrarBtn.className = "btn sec";
  cerrarBtn.textContent = "Cerrar";
  cerrarBtn.addEventListener("click", ()=>cerrar(d, "ok"));
  bar.appendChild(cerrarBtn);
  d.appendChild(bar);
  d.addEventListener("click", ev=>{ if(ev.target === d) cerrar(d, "ok"); });
  document.body.appendChild(d);
  d.showModal();
}

/* ===== Identificador INTERNO del dispositivo =====
   Todas las personas trabajan con la MISMA cuenta (refaccionariahepa@gmail.com),
   así que el correo NO sirve para distinguir quién cambió un folio: el correo de
   cualquier guardado es el mismo. Cada navegador/dispositivo tiene su propio ID
   interno, generado una vez y guardado en localStorage para que sobreviva recargas.
   Se escribe en el campo normal `dispositivoId` del documento (lo sella
   fusión/store.save) y NUNCA se usa para iniciar sesión ni cambia quién tiene
   acceso. Si localStorage está bloqueado, el ID vive solo en memoria (la sesión
   actual). */
const CLAVE_DISPOSITIVO = "dispositivo_id";
let _idDispositivoMemoria = "";
function idDispositivo(){
  if(_idDispositivoMemoria) return _idDispositivoMemoria;
  let v = "";
  try{ v = localStorage.getItem(CLAVE_DISPOSITIVO) || ""; }catch(err){ v = ""; }
  if(!/^dsp_[a-z0-9]{4,}$/.test(v)){
    v = "dsp_" + uid() + Math.random().toString(36).slice(2, 10);
    try{ localStorage.setItem(CLAVE_DISPOSITIVO, v); }catch(err){ /* modo privado: solo memoria */ }
  }
  _idDispositivoMemoria = v;
  return v;
}

const store = {
  async all(){
    if(!cloud) return JSON.parse(localStorage.getItem(COL)||"[]");
    try{
      const s = await conLimite(getDocs(collection(db,COL)), 15000, "leer"); return s.docs.map(d=>d.data());
    }catch(err){
      badgeError();
      throw new Error(firebaseError(err));
    }
  },
  /* Guarda el folio SIN pisar el trabajo de otro usuario.
     Antes se usaba setDoc(), que REEMPLAZA el documento entero: si dos personas
     capturaban el mismo folio a la vez, la última en guardar borraba lo del otro.
     Ahora se hace todo dentro de una TRANSACCIÓN de Firestore:
       1) se LEE lo que hay ahora en el documento,
       2) se FUSIONA con lo que está en pantalla (ver fusionar() en fusion.js:
          partida a partida por `pid`, sin pisar con vacío, el paso no retrocede),
       3) se ESCRIBE el resultado.
     La transacción reintenta sola si otro cliente escribe en medio, así que la
     fusión se recalcula SIEMPRE sobre el estado más reciente: no se pierde nada.
     OJO: `actualizadoEn` se envía como serverTimestamp() FRESCO y `rev` se calcula
     dentro de la transacción; NUNCA se copian los del documento leído (un sello
     viejo en un guardado nuevo es un error y las reglas lo rechazarían). */
  async save(a){
    /* Modo local (sin config de Firebase): no hay otro dispositivo con el que
       fusionar, así que se guarda tal cual… pero SIN las marcas de fusión
       (`_m`/`_fb`), igual que en modo nube: son estado interno, no datos. */
    if(!cloud){ const l=await this.all(); const doc0=limpiarMarcas(Object.assign({}, a, {dispositivoId: idDispositivo()})); const i=l.findIndex(x=>x.id===doc0.id); i<0?l.push(doc0):l[i]=doc0; localStorage.setItem(COL,JSON.stringify(l)); return; }
    const por = (usuario && usuario.email) || a.email || "";
    /* Vaciado destructivo (hallazgo B): si el cambio deja `folio` y `proveedor`
       vacíos sobre un folio que SÍ los tenía, se aborta con un mensaje claro en
       lugar de llegar como permission-denied. Es la MISMA condición que aplica
       firestore.rules (cambioAuditable), así que el servidor nunca lo rechaza
       por sorpresa. */
    if(requiereConfirmacionDeVaciado(a._remoto || null, a)) {
      const err = new Error(AVISO_VACIADO);
      err.code = CODIGO_VACIADO;
      throw err;
    }
    let escrito = null;
    try{
      const __r = await conLimite(runTransaction(db, async tx=>{
        const ref = doc(db,COL,a.id);
        const snap = await tx.get(ref);
        /* El fusor trabaja con objetos planos: se convierte el documento leído
           (puede traer Timestamps de Firestore, que marcaTiempo() entiende). */
        const remoto = snap.exists() ? snap.data() : null;
        /* El folio EXISTÍA (esto cliente lo vio en el servidor: ya se guardó o lo
           confirmó la escucha en vivo) y ahora no está: lo eliminaron desde otro
           dispositivo. Recrearlo borraría la decisión del otro y rompería la
           evidencia que Firestore ya no tiene. Se aborta SIN escribir; el trabajo
           local sigue a salvo en este dispositivo (ver guardar()). */
        if(!remoto && a._fb && typeof a._fb === "string"){
          const borrado = new Error(AVISO_FOLIO_BORRADO);
          borrado.code = CODIGO_FOLIO_BORRADO;
          throw borrado;
        }
        /* `_m` (qué campos tocó el usuario) es estado de FUSIÓN: se pasa a
           `fusionar()` y se descarta al escribir. Nunca debe llegar a Firestore. */
        /* `dispositivo: idDispositivo()` sella el campo normal `dispositivoId` con
           el ID interno de ESTE dispositivo (nunca el heredado del remoto). Es lo
           que permite a los demás saber que el cambio vino "de otro dispositivo"
           aunque todos usen el mismo correo. */
        /* `cronoAbierto`: este dispositivo está en captura (paso 3/4 con datos).
           Solo entonces puede adoptar la sesión remota de SU propio dispositivo
           si no la cerró; si ya cerró (p. ej. al salir) no revive. */
        const enCaptura = vista === "nueva" && a && A && a.id === A.id &&
          !folioTerminado(a) && (Math.trunc(Number(a.paso)) === 3 || Math.trunc(Number(a.paso)) === 4);
        const docFinal = fusionar(remoto, a, { por, en: Date.now(), dispositivo: idDispositivo(), cronoAbierto: enCaptura });
        /* El sello de tiempo se escribe como sentinela del SERVIDOR: no se puede
           falsificar ni reutilizar el de una lectura anterior. */
        docFinal.actualizadoEn = serverTimestamp();
        /* `firmar()` asigna pids, limpia las marcas de fusión de cada partida
           (`_t`, `_m`) y deja la firma del documento (`_fb`), que es estado
           interno de ESTE cliente y por eso NO se escribe en Firestore. */
        const limpio = firmar(docFinal);
        delete limpio._m;
        delete limpio._fb;
        /* Trazabilidad: la entrada del historial se escribe en la MISMA
           transacción que el folio, así que o quedan los dos o no queda ninguno.
           Si las reglas desplegadas aún no conocen la subcolección, la lectura del
           historial falla pero el folio se guarda igual: perder una entrada del
           historial nunca debe costar el conteo. Por eso va en su propio try. */
        try{ registrarCambio(tx, ref, remoto, limpio, por); }catch(errHist){ void errHist; }
        escrito = JSON.parse(JSON.stringify(limpio));
        tx.set(ref, limpio);
        return escrito;
      }), 15000, "guardar");
      /* El SDK devuelve lo que la transacción retornó; si no, se usa lo capturado. */
      if(__r) escrito = __r;


    }catch(err){
      badgeError();
      /* Dentro de una transacción, un permiso denegado llega envuelto: el código
         real está en la causa. Se normaliza para poder explicar la causa. */
      const codigo = (err && err.code) || (err && err.cause && err.cause.code) || "";
      const detalle = (err && err.message) || (err && err.cause && err.cause.message) || "";
      /* Las reglas exigen que la identidad del creador sea INMUTABLE
         (identidadIntacta: uid, email, id y creado no cambian) y que todo update
         AJENO se firme con el correo de la sesión (autorDelCambioValido). Con un
         solo usuario autorizado, un permission-denied aquí ya NO significa «lo
         capturó otra cuenta» —esa restricción desapareció— sino una identidad
         manipulada o una firma ausente. El permiso denegado genérico despista, así
         que se explica la causa real; si la consulta del registro previo falla
         (red bloqueada), se conserva el error original. */
      if(codigo === "permission-denied" && !esCorreoAutorizado((usuario && usuario.email) || "")){
        /* Red de seguridad: si la sesión NO es la del usuario autorizado (p. ej.
           una pestaña vieja con otra cuenta aún abierta), ese es el motivo real
           del rechazo y conviene decirlo tal cual. */
        const rechazo = new Error("Esta plataforma solo está habilitada para " + CORREO_AUTORIZADO +
          ". Cierra la sesión y entra con esa cuenta.");
        rechazo.code = codigo;
        throw rechazo;
      }
      if(codigo === "permission-denied"){
        try{
          const previo = (await this.all()).find(x=>x.id===a.id);
          /* La identidad del folio no debe cambiar al guardarlo. Si el documento
             del servidor trae otro uid/email, el rechazo viene de
             identidadIntacta() y hay que decir qué campo se está intentando
             pisar (nunca sugerir que «otra cuenta» impide trabajar). */
          if(previo && (previo.uid !== a.uid || previo.email !== a.email)){
            throw new Error("No se guardó: la identidad del folio (uid/email del creador) no puede cambiar. " +
              "Recarga la página para tomar la versión más reciente del servidor y vuelve a intentarlo.");
          }
        }catch(interior){
          if(interior && /la identidad del folio/.test(interior.message||"")) throw interior;
        }
      }
      /* Se reenvía el fallo con el código y el mensaje ya normalizados: el error
         envuelto de la transacción no trae `code` de primer nivel y el mensaje
         al usuario saldría vacío. El `code` se adjunta al Error para que quien
         llame (guardar()) pueda clasificar la causa sin volver a analizar texto. */
      const fallo = new Error(firebaseError(Object.assign({}, err, { code: codigo, message: detalle || String(err) })));
      fallo.code = codigo;
      fallo.cause = err;
      throw fallo;
    }
    /* Devuelve el documento EXACTO que quedó en el servidor (sin `_m`/`_fb`): quien
       guarda lo usa como su nueva BASE confirmada, para no confundir su propio eco
       en vivo con un cambio de otro dispositivo. */
    return escrito;
  },
  /* Elimina un folio con SOFT DELETE (R2): antes de borrar se marca en el
     documento quién lo elimina y cuándo, y esa marca queda en el historial. Así
     la evidencia no desaparece sin rastro y un despliegue posterior puede
     revisarlo.

     DOS MODOS, a propósito:
       · Borrado MANUAL (Historial; el usuario autorizado puede borrar CUALQUIER
         folio) → `remove(id)`: escribe la constancia en
         `auditorias/{id}/historial` dentro de la MISMA transacción. Es el R2: un
         borrado a mano deja rastro de quién lo hizo.
       · PURGA AUTOMÁTICA por vencimiento (Fase 4, `purgarFoliosVencidos()`) →
         `remove(id, { sinHistorial: true })`: un folio de más de una semana ya
         cumplió su ciclo y la purga NO deja rastro adicional (si lo dejara, el
         historial crecería sin fin con folios vencidos).
     El modo local (sin Firebase) siempre borra la copia del navegador. */
  async remove(id, opciones){
    const sinHistorial = !!(opciones && opciones.sinHistorial === true);
    if(!cloud){ const l=(await this.all()).filter(x=>x.id!==id); localStorage.setItem(COL,JSON.stringify(l)); return; }
    const por = (usuario && usuario.email) || "";
    try{
      /* Marca + historial + borrado en UNA transacción: o queda constancia y el
         folio se elimina, o no pasa nada. */
      await conLimite(runTransaction(db, async tx=>{
        const ref = doc(db,COL,id);
        const snap = await tx.get(ref);
        if(!snap.exists()) return;             /* ya no está: nada que borrar */
        const remoto = snap.data();
        /* La constancia solo se escribe en el borrado manual: la purga por
           vencimiento borra el folio sin dejar una entrada nueva en `historial`. */
        if(!sinHistorial){
          try{
            tx.set(doc(collection(ref, "historial")), {
              por: por || "—",
              en: serverTimestamp(),
              detalle: ("Eliminado por " + (por || "usuario") + ": folio \"" +
                        String(remoto.folio || "") + "\" · proveedor \"" +
                        String(remoto.proveedor || "") + "\" · paso " + (Number(remoto.paso) || 1)).slice(0, TOPE_DETALLE),
              antes: {
                folio: String(remoto.folio || "").slice(0, TOPES.folio),
                proveedor: String(remoto.proveedor || "").slice(0, TOPES.proveedor),
                paso: Number(remoto.paso) || 1
              },
              despues: { folio: "", proveedor: "", paso: Number(remoto.paso) || 1 }
            });
          }catch(errHist){ void errHist; }
        }
        tx.delete(ref);
      }), 15000, "eliminar");
    }catch(err){
      badgeError();
      /* El borrado ya NO se limita al autor del folio: el usuario autorizado
         (refaccionariahepa@gmail.com) puede eliminar cualquier folio, sin
         importar qué cuenta lo creó (`activo()` de firestore.rules exige ese
         correo). Por eso aquí NO se intenta adivinar «lo capturó otra cuenta»:
         ese mensaje describía una restricción que ya no existe y confundía.
         Solo queda explicar la causa real del fallo (red, permisos, sesión). */
      throw new Error(firebaseError(err));
    }
  }
};

const badge = document.getElementById("badge");
function badgeError(){ badge.textContent = "Firebase con error"; badge.style.background = "#b3391b"; }

/* ===== Sesión ===== */
const $login = document.getElementById("login"), $app = document.getElementById("app");
const $sesion = document.getElementById("sesion"), $mail = document.getElementById("mail");
const $err = document.getElementById("loginErr"), $btn = document.getElementById("loginBtn");
const $form = document.getElementById("formLogin");

function mostrarLogin(motivo=""){
  usuario = null;
  /* Sin sesión no hay escucha en vivo que mantener: se corta aquí para no dejar
     una suscripción abierta con un token que ya no vale. */
  desuscribirFolio();
  clearInterval(temporizador);
  /* Al salir se limpia el estado de verificación: si la misma cuenta vuelve a
     entrar sin haber verificado, se le reenviará el correo. */
  enviadoPara = ""; ultimoEnvio = 0;
  document.body.classList.add("sin-sesion");
  $login.classList.add("on");
  $app.hidden = true;
  $app.innerHTML = "";
  $sesion.hidden = true;
  $err.textContent = motivo;
  $form.reset();
  const p = document.getElementById("loginPass"); if(p) p.value = "";
  const m = document.getElementById("loginMail"); if(m) m.focus();
}

/* ===== Verificación de correo ===== */
/* Firebase limita a ~1 correo por minuto por usuario. Guardamos la marca para
   no gastar intentos y para informar al usuario cuánto falta. */
const VERIF_ESPERA = 60;
let ultimoEnvio = 0, temporizador = null, enviadoPara = "";

function esperaRestante(){
  const seg = VERIF_ESPERA - Math.floor((Date.now() - ultimoEnvio) / 1000);
  return seg > 0 ? seg : 0;
}

/* Envía el correo de verificación usando el SDK cliente.
   continueUrl hace que el enlace del correo regrese a esta misma app. */
async function enviarVerificacion(silencioso){
  if(!auth || !auth.currentUser) return false;
  try{
    await sendEmailVerification(auth.currentUser, {
      url: location.origin + location.pathname,
      handleCodeInApp: false
    });
    ultimoEnvio = Date.now();
    return true;
  }catch(err){
    if(err && err.code === "auth/too-many-requests"){
      /* No es un fallo real: Firebase pide esperar. Se trata como enviado. */
      ultimoEnvio = Date.now();
      if(!silencioso) pintarVerificacion("Ya se envió un correo hace poco. Espera un minuto antes de pedir otro.");
      else pintarVerificacion("");
      return true;
    }
    pintarVerificacion(authError(err));
    return false;
  }
}

/* Vuelve a comprobar si el correo ya fue verificado, sin pedir re-login. */
async function revisarVerificacion(){
  if(!auth || !auth.currentUser) return;
  const u = auth.currentUser;
  try{
    await u.reload();
    await u.getIdToken(true);
  }catch(e){}
  if(u.emailVerified === true){
    mostrarApp(u);
  }else{
    pintarVerificacion("Todavía no aparece verificado. Abre el enlace del correo y vuelve a intentar.");
  }
}

/* Cuenta atrás del botón de reenvío, para respetar el límite de Firebase. */
function arrancarTemporizador(){
  clearInterval(temporizador);
  const b = document.getElementById("reenviar");
  if(!b) return;
  const paso = ()=>{
    const s = esperaRestante(), btn = document.getElementById("reenviar");
    if(!btn){ clearInterval(temporizador); return; }
    if(s > 0){ btn.disabled = true; btn.textContent = `Reenviar en ${s} s`; }
    else { btn.disabled = false; btn.textContent = "Reenviar correo"; clearInterval(temporizador); }
  };
  paso();
  temporizador = setInterval(paso, 1000);
}

function pintarVerificacion(aviso){
  const u = auth && auth.currentUser;
  const pendiente = esperaRestante() > 0;
  $app.innerHTML = `<div class="card"><h2>Verifica tu correo para continuar</h2>
    <p class="hint">Enviamos un enlace de verificación a <strong>${esc((u&&u.email)||"")}</strong>.
    Abre el correo y haz clic en el enlace: con eso se habilitan la lectura y el guardado de auditorías.</p>
    <p class="hint">Si no lo ves, revisa la carpeta de <strong>spam</strong> o correo no deseado.</p>
    <div class="bar"><span class="row">
      <button class="btn" id="reenviar" ${pendiente?"disabled":""}>${pendiente?`Reenviar en ${esperaRestante()} s`:"Reenviar correo"}</button>
      <button class="btn sec" id="yaVerifique">Ya verifiqué mi correo</button>
      <button class="btn sec" id="otraCuenta">Usar otra cuenta</button>
    </span></div>
    ${aviso?`<div class="msg">${esc(aviso)}</div>`:""}</div>`;
  arrancarTemporizador();
}

async function mostrarApp(u){
  usuario = u;
  document.body.classList.remove("sin-sesion");
  $login.classList.remove("on");
  $err.textContent = "";
  $app.hidden = false;
  $sesion.hidden = false;
  $mail.textContent = u.email || "";
  /* El servidor exige correo verificado. Si aún no lo está, se envía el correo
     automáticamente y se muestra la pantalla de verificación con reenvío. */
  if(u.emailVerified !== true){
    badge.textContent = "Correo sin verificar";
    badge.style.background = "#b3391b";
    pintarVerificacion("");
    /* Envío automático al entrar, sin esperar clic del usuario.
       Se hace una sola vez por cuenta y sesión (enviadoPara guarda el correo). */
    if(enviadoPara !== u.email){
      enviadoPara = u.email;
      const ok = await enviarVerificacion(false);
      if(ok) pintarVerificacion("Te enviamos el correo de verificación. Revisa tu bandeja de entrada.");
    }
    return;
  }
  /* ===== Bloqueo por usuario NO autorizado (usuario único) =====
     Solo refaccionariahepa@gmail.com puede operar. Si alguien inicia sesión en
     Firebase Auth con otra cuenta (una cuenta antigua como
     c.moralesm1997@gmail.com, o cualquier otra), aquí se corta el flujo ANTES de
     leer o escribir nada: el servidor también lo denegaría (`activo()` de
     firestore.rules exige ese correo), pero llegar hasta un permission-denied en
     cada pantalla sería un pésimo mensaje. Se ofrece cerrar sesión y se oculta la
     operación; no se intenta ninguna lectura ni escritura. */
  if(!esCorreoAutorizado(u.email)){
    usuario = null;
    badge.textContent = "Acceso restringido";
    badge.style.background = "#b3391b";
    $mail.textContent = u.email || "";
    $sesion.hidden = false;
    $app.hidden = false;
    document.body.classList.remove("sin-sesion");
    $login.classList.remove("on");
    /* Se corta cualquier escucha en vivo o temporizador que hubiera quedado. */
    desuscribirFolio();
    clearInterval(temporizador);
    $app.innerHTML = `<div class="card"><h2>Acceso restringido</h2>
      <p class="hint">Esta plataforma está habilitada <strong>únicamente</strong> para
      <strong>${esc(CORREO_AUTORIZADO)}</strong>.</p>
      <p class="hint">Entraste con <strong>${esc(u.email || "una cuenta sin correo")}</strong>,
      que no tiene permiso para ver ni modificar auditorías.</p>
      <div class="msg msg-bad" role="alert">Cierra la sesión y vuelve a entrar con
      ${esc(CORREO_AUTORIZADO)}.</div>
      <div class="bar"><button class="btn" id="salirRestringido">Cerrar sesión</button></div></div>`;
    return;
  }
  badge.textContent = "Firebase conectado";
  badge.style.background = "#2a7a4b";
  A = blank(); vista = "nueva"; msg = "";
  /* Sin folio abierto no hay nada que escuchar. */
  desuscribirFolio();
  /* Comprobación temprana: si el navegador bloquea Firestore, conviene avisarlo
     YA y no cuando el usuario ya capturó una auditoría entera. Se hace sin
     bloquear la interfaz: si falla, se sigue mostrando la app. */
  try{ await store.all(); }
  catch(err){
    msg = (err && err.message) || String(err);
    badgeError();
  }
  try{ await render(); }
  catch(err){ $app.innerHTML = `<div class="msg">${esc(err.message||err)}</div>`; }
  /* PURGA AUTOMÁTICA de folios vencidos (Fase 4): un folio finalizado (Paso 5) al
     que le pasaron 7 días se elimina sin excepciones. Se ejecuta al abrir la app,
     una vez al día por dispositivo y SIN bloquear la pantalla: si tarda o falla, el
     usuario ni se entera (y el workflow programado de GitHub Actions, si está
     configurado, hace la misma limpieza con Admin SDK). */
  purgarFoliosVencidos()
    .then(borrados=>{ if(borrados > 0) console.info("Purga automática: " + borrados + " folio(s) vencidos eliminados."); })
    .catch(()=>{});
  /* Si quedó un borrador local de un cierre inesperado, se ofrece recuperarlo. Va
     DESPUÉS del primer render (la pantalla ya está pintada) y exige sesión iniciada;
     si recupera algo, repinta. */
  if(await recuperarBorrador()) render();
  else if(msg) render();
}

$form.addEventListener("submit", async e=>{
  e.preventDefault();
  if(!cloud){ $err.textContent = "Firebase no está configurado; no se puede iniciar sesión."; return; }
  const mail = document.getElementById("loginMail").value.trim();
  const pass = document.getElementById("loginPass").value;
  $err.textContent = ""; $btn.disabled = true; $btn.textContent = "Verificando…";
  try{
    /* La verificación del correo se comprueba en mostrarApp(): si no está
       verificada se muestra una pantalla explicativa en lugar de la app. */
    await signInWithEmailAndPassword(auth, mail, pass);
  }catch(err){
    $err.textContent = authError(err);
    const p = document.getElementById("loginPass"); if(p){ p.value = ""; p.focus(); }
  }finally{
    $btn.disabled = false; $btn.textContent = "Entrar";
  }
});

document.getElementById("salir").addEventListener("click", async ()=>{
  if(!confirm("¿Cerrar la sesión?")) return;
  clearInterval(temporizador);
  try{ await signOut(auth); }catch(err){ alert(authError(err)); }
});

/* Botones de la pantalla de verificación de correo. */
document.addEventListener("click", async e=>{
  const b = e.target.closest("button"); if(!b) return;
  if(b.id === "reenviar"){
    b.disabled = true; b.textContent = "Enviando…";
    const ok = await enviarVerificacion(true);
    if(ok) pintarVerificacion("Correo reenviado. Revisa tu bandeja, incluida la carpeta de spam.");
    return;
  }
  if(b.id === "yaVerifique"){
    b.disabled = true; b.textContent = "Comprobando…";
    await revisarVerificacion();
    return;
  }
  if(b.id === "otraCuenta"){
    clearInterval(temporizador);
    try{ await signOut(auth); }catch(err){ alert(authError(err)); }
    return;
  }
  /* Cerrar sesión desde la pantalla de ACCESO RESTRINGIDO (correo no autorizado).
     No se pide confirmación: la persona ya está viendo el aviso y lo único que
     quiere es salir de esa cuenta. */
  if(b.id === "salirRestringido"){
    b.disabled = true; b.textContent = "Cerrando…";
    try{ await signOut(auth); }
    catch(err){ alert(authError(err)); b.disabled = false; b.textContent = "Cerrar sesión"; }
  }
});

/* Fuente única de verdad: Firebase avisa cuando entra o sale la sesión. */
if(cloud){
  onAuthStateChanged(auth, async u=>{
    if(!u) return mostrarLogin("");
    /* El token cacheado puede traer emailVerified desactualizado (por ejemplo si
       la cuenta se verificó después de iniciar sesión). Se fuerza una recarga
       para que las reglas y la interfaz vean siempre el estado real. */
    try{ await u.reload(); await u.getIdToken(true); }catch(e){}
    mostrarApp(auth.currentUser || u);
  });
}else{
  /* Sin Firebase no hay control de acceso: la app queda en modo local, abierta. */
  document.body.classList.remove("sin-sesion");
  $login.classList.remove("on");
  $app.hidden = false;
  $sesion.hidden = true;
  badge.textContent = "Modo local (sin Firebase)";
  badge.style.background = "#33414f";
}

/* ===== Utilidades ===== */
/* ¿La partida tiene diferencia entre lo facturado y lo recibido? La lógica vive en
   esquema.js:hayDiferencia() (importada arriba): es la MISMA condición que exige
   el motivo en el Paso 3, la que resalta la fila en el Paso 5 y la que usa el
   reparto de avance, así que no puede haber dos criterios distintos. */

const $ = s=>document.querySelector(s);
const num = v=>(v===""||v==null)?null:Number(v);
const uid = ()=>Date.now().toString(36)+Math.random().toString(36).slice(2,5);
const esc = s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
/* Devuelve un fragmento DOM con `texto` en el que cada aparición (sin distinguir
   mayúsculas/acentos) de alguno de los `terminos` queda envuelta en <mark>.
   Construye los nodos con createElement/createTextNode: NUNCA usa innerHTML con
   el texto, así que es seguro ante XSS aunque el usuario escriba "<script>". */
function resaltarCoincidencias(texto, terminos){
  const frag = document.createDocumentFragment();
  const s = String(texto==null?"":texto);
  /* Para que las posiciones del realce coincidan con la búsqueda, se comparan
     versiones normalizadas carácter a carácter; el recorte se hace sobre el
     texto ORIGINAL para no perder acentos ni mayúsculas al mostrarlo. */
  const norm = t=>t.normalize("NFD").replace(/\p{Diacritic}/gu,"").toLowerCase();
  const sNorm = norm(s);
  const marcas = new Array(s.length).fill(false);
  (terminos||[]).forEach(t=>{
    const tNorm = norm(String(t||"")).replace(/\s+/g," ").trim();
    if(!tNorm) return;
    let desde = 0, pos;
    while((pos = sNorm.indexOf(tNorm, desde)) !== -1){
      for(let i=pos;i<pos+tNorm.length;i++) marcas[i]=true;
      desde = pos + tNorm.length;
    }
  });
  /* Se agrupan tramos consecutivos con el mismo estado en texto o <mark>. */
  let i = 0;
  while(i < s.length){
    const marcado = marcas[i];
    let j = i;
    while(j < s.length && marcas[j] === marcado) j++;
    const trozo = s.slice(i, j);
    if(marcado){ const m=document.createElement("mark"); m.textContent=trozo; frag.appendChild(m); }
    else frag.appendChild(document.createTextNode(trozo));
    i = j;
  }
  return frag;
}

/* Debounce exclusivo del buscador del Historial (~200 ms). Guarda el temporizador
   para que solo la última tecla programe el filtrado. */
let _tHist = null;
function debounceHist(fn){
  clearTimeout(_tHist);
  _tHist = setTimeout(fn, 200);
}
const hoy = ()=>{const d=new Date();d.setMinutes(d.getMinutes()-d.getTimezoneOffset());return d.toISOString().slice(0,10)};
/* Cada partida guarda los datos de identidad/cantidad (codigo, desc, fact, recib)
   y, desde el Paso 4, el conteo en anaquel SEPARADO por división:
   `realPV` (Piso de Ventas) y `realBR` (Bodega). `real` es la suma de ambas y se
   calcula solo (ver sumarReal()), para que el resto de la app (resultado, resumen,
   ajuste y PDF) siga trabajando con una única existencia total. */
const linea0 = ()=>({codigo:"",desc:"",fact:"",recib:"",realPV:"",realBR:"",real:"",motivo:"",comentario:""});
/* El responsable de la auditoría YA NO se captura: sale del correo de la sesión
   (usuario.email) y se persiste en `email`, que firestore.rules valida contra el
   token (d.email == request.auth.token.email). Por eso `blank()` no crea los
   campos `linea` ni `encargado`: las auditorías NUEVAS no los escriben (las
   VIEJAS que sí los traen se siguen leyendo; ver normalizar()).
   `verificador` sí nace vacío aquí, pero tampoco se captura a mano: se completa
   solo con el correo de la sesión al entrar al Paso 4 (ver sincronizarVerificador()). */
const blank = ()=>({id:uid(),fecha:hoy(),proveedor:"",folio:"",email:"",verificador:"",partidas:[linea0()],paso:1,creado:Date.now()});
const dR = p=>num(p.recib)-num(p.fact);
/* Existencia real total = Piso de Ventas + Bodega. Se recalcula SIEMPRE desde las
   dos divisiones para que `real` nunca quede desincronizado. Si NINGUNA de las
   dos divisiones tiene captura (ambas "") el total queda "" (partida sin contar). */
function sumarReal(p){
  const pv = num(p && p.realPV), br = num(p && p.realBR);
  if(pv==null && br==null) return "";
  return String((pv||0)+(br||0));
}
const fmt = n=>n>0?"+"+n:String(n);
const cls = n=>n<0?"neg":n>0?"pos":"z";
/* Paso 5 (Existencia en SICAR) y su comparación "Dif. sistema" se eliminaron a
   propósito: el conteo en anaquel (Paso 4) es la última cantidad que se captura
   y la única que se compara contra lo facturado/recibido. No se conserva ningún
   campo `sicar` ni el delta real-SICAR, ni en pantalla, ni en el resumen, ni en
   el PDF. Un documento que venga de una versión anterior con "sicar":paso 5 se
   degrada solo (ver normalizar()). */
function resultado(p){
  const r=dR(p), t=[];
  if(r<0)t.push("Faltante en recepción"); if(r>0)t.push("Sobrante en recepción");
  return t.length?t.join(" / "):"Conforme";
}
/* Una auditoría está terminada (100 %) solo si cumple TODO el flujo: pasos 1 a 4
   completos y haber llegado al Paso 5. El criterio vive en esquema.js
   (folioTerminado) y es el MISMO que usan el Historial, el PDF por folio y el
   PDF del día.
   POR QUÉ CAMBIÓ: antes solo se miraba `p.recib !== "" && p.real !== ""`, y como
   sumarReal() da valor a `real` en cuanto se captura UNA de las dos divisiones
   del conteo, un folio suspendido en el Paso 4 con `realPV` lleno y `realBR`
   vacío brincaba a Terminadas sin haber llegado nunca al Paso 5. Ahora se exigen
   AMBOS conteos y el Paso 5; mientras falte algo (o el usuario haya regresado a
   un paso anterior para corregir) el folio se queda en «En captura».
   Se protege además contra documentos viejos sin "partidas": sin esta guarda,
   resumen() y el historial fallaban y la tabla salía vacía. */
const completa = a=>folioTerminado(a);
function resumen(list){
  let part=0,hall=0,falt=0,sobr=0,recib=0,real=0,realPV=0,realBR=0,fact=0;
  /* Se comprueba cada nivel: un documento antiguo sin "partidas" (o con una
     partida nula) hacía fallar esta función, y con ella el historial y el PDF. */
  (Array.isArray(list)?list:[]).forEach(a=>{
    (Array.isArray(a&&a.partidas)?a.partidas:[]).forEach(p=>{
      if(!p||p.recib===""||p.real==="")return;
      part++; if(resultado(p)!=="Conforme")hall++;
      const r=dR(p); if(r<0)falt+=-r; if(r>0)sobr+=r;
      fact+=num(p.fact)||0; recib+=num(p.recib)||0; real+=num(p.real)||0;
      /* Conteo separado por división: PV (Piso de Ventas) y BR (Bodega). */
      realPV+=num(p.realPV)||0; realBR+=num(p.realBR)||0;
    });
  });
  /* Totales para ajustar inventario. Solo tienen valor como ajuste cuando la
     recepción fue conforme: si Dif. recep. != 0, lo recibido no cuadra con la
     factura y la suma no debe usarse para mover existencias.
     NOTA: el campo `aud` (número de auditorías) se retiró del resultado: solo lo
     consumía la tabla "Resumen general" del PDF, que ya no existe. El resto de las
     cifras siguen alimentando el Paso 5, el Historial y `bloqueAjuste()`. */
  const recepcionConforme = (falt===0 && sobr===0);
  const totalAjuste = recib + real;
  return {part,hall,falt,sobr,fact,recib,real,realPV,realBR,recepcionConforme,totalAjuste};
}

/* ===== Pasos, en el orden obligatorio de captura ===== */
/* Son CINCO pasos: el antiguo Paso 5 ("Existencia en SICAR") se eliminó, así que
   "Hallazgos y reporte" pasó de 6 a 5. Se usa una versión segura de las partidas:
   un documento abierto desde el historial puede no traerlas y estos predicados
   rompían la pantalla. */
const partidasSeguras = a=>Array.isArray(a&&a.partidas)?a.partidas:[];
/* Las condiciones de cada paso viven en esquema.js:pasoCompleto() desde que el
   Historial (En captura / Terminadas) y el PDF necesitan el MISMO criterio que
   la pantalla. Antes estaban duplicadas aquí y bastaba tocar una para que un
   folio apareciera en «Terminadas» sin estarlo. El texto de cada paso se queda
   en app.js porque es solo presentación. */
const pasos = [
  {t:"Datos de la factura", ok:a=>pasoCompleto(a, 1)},
  /* Paso 2: cada partida con código, descripción y cantidad facturada (> 0). */
  {t:"Partidas facturadas", ok:a=>pasoCompleto(a, 2)},
  /* Paso 3: además de capturar lo recibido, toda partida con DIFERENCIA entre lo
     facturado y lo recibido exige un MOTIVO (se anota en la misma fila). Si la
     partida cuadra, no se pide nada. La regla vive en hayDiferencia() del
     esquema, compartida con las pruebas. */
  {t:"Recepción física", ok:a=>pasoCompleto(a, 3)},
  /* Paso 4: se exigen LAS DOS divisiones del conteo (realPV y realBR). `real` es
     la suma y no basta: con solo PV capturado el folio sigue en captura.
     El verificador YA NO se captura ni se exige: sale del correo de la sesión y
     se autocompleta al entrar al Paso 4 (ver sincronizarVerificador()).
     Una auditoría vieja que ya lo traiga escrito lo conserva. */
  {t:"Conteo en anaquel", ok:a=>pasoCompleto(a, 4)},
  /* Paso 5: cierre del ciclo. Solo cuenta como «llegado» cuando el documento
     está en el Paso 5 (llegoAlUltimoPaso). */
  {t:"Hallazgos y reporte", ok:a=>pasoCompleto(a, ULTIMO_PASO)}
];
const ULTIMO = pasos.length; /* 5: se usa en las guardas de paso en lugar de un 6 fijo */
/* Navegación libre entre pasos.
   · La barra de pasos y los botones de paso están SIEMPRE habilitados: se puede
     volver a cualquier paso para corregir algo (antes, desde el Paso 5, la barra
     quedaba deshabilitada y el retroceso no se guardaba: fusionar() devolvía el
     máximo y la pantalla volvía al 5).
   · `puede()` se conserva para saber si un paso está "listo" (lo usan los avisos),
     pero NO bloquea la navegación.
   · El paso elegido se GUARDA al momento (irAPaso): así el cambio sobrevive a un
     recargado, a un eco de onSnapshot o a un autoguardado posterior, y queda
     registrado en el historial de cambios. */
function puede(a,n){ return pasos.slice(0,n-1).every(p=>p.ok(a)); }

/* El verificador del Paso 4 se asigna solo (ver sincronizarVerificador). El
   `puede()` anterior queda expuesto por si otra parte del código o una prueba
   necesita saber si un paso está "listo" sin navegar. */
void puede;

/* Pone A.paso, repinta y persiste. La pantalla se pinta ANTES de guardar: el
   usuario nunca espera a la red para cambiar de paso. Devuelve el resultado del
   guardado (false si no había nada que guardar o si la escritura se rechazó; el
   motivo queda en el indicador, como en cualquier otro guardado). */
async function irAPaso(n){
  const paso = Math.min(ULTIMO, Math.max(1, Math.trunc(num(n)) || 1));
  if(!A) return false;
  /* El panel del comentario está atado al Paso 4: al cambiar de paso se cierra
     (el texto ya está en `A`, así que no se pierde nada). */
  if(paso !== 4) cerrarComentario();
  A.paso = paso;
  /* CRONÓMETRO: cambiar de paso cierra el tramo anterior y abre el del paso
     nuevo (si aplica), o fija el fin al llegar al 100 %. Se hace ANTES de pintar
     y guardar para que el paso y el crono viajen juntos en el mismo guardado. */
  actualizarCrono();
  render();
  /* En el Historial no se captura; sin sesión no hay escritura posible. */
  if(vista !== "nueva" || !usuario) return false;
  return guardar();
}

/* Alias de ESQUEMA (no de escritura): varios puntos del código y las pruebas ya
   usan `PASOS` como la tabla de pasos. Se publica el mismo array —no una copia—
   para que cualquier cambio se vea en los dos nombres. */
const PASOS = pasos;

/* El verificador del Paso 4 sale de la sesión, igual que el Responsable del Paso 1:
   NO se captura a mano. Se autocompleta con el correo de quien tiene la sesión
   abierta, y SOLO si el documento aún no trae un verificador escrito; así una
   auditoría vieja (o una que ya se verificó) conserva su dato y no se pisa.
   El verificador se asigna ANTES de guardar/avanzar (ver render() y guardar())
   para que quede persistido aunque el usuario no escriba nada en el paso.
   Sin sesión no hay correo que asignar: el campo se deja como esté (vacío en una
   auditoría nueva) y el Paso 4 avanza igual, porque ya no se exige para continuar. */
function sincronizarVerificador(){
  if(!A) return;
  if(String(A.verificador||"").trim()) return;
  const correo = (usuario && usuario.email) || "";
  if(correo) A.verificador = correo;
}

let A = blank(), vista = "nueva", msg = "";
/* Se activa si al normalizar hubo que recortar partidas sobrantes (>20). */
/* Días que se conserva un folio finalizado antes de la purga automática. Coincide
   con SEMANA_MS de depuracion.js y con los 604800000 ms de firestore.rules. */
const DIAS_RETENCION = 7;

/* Tope de partidas por auditoría. Vive en esquema.js (importado arriba) para que
   app.js, fusion.js y firestore.rules hablen del MISMO número: 70. */
/* Topes de la CARGA MÚLTIPLE de XML en el Paso 1: 20 archivos por lote y 5 MB por
   archivo. Se comprueban ANTES de leer cada archivo para no cargar en memoria un
   comprobante enorme ni procesar un lote desmedido. */
const MAX_LOTE_ARCHIVOS = 20, MAX_LOTE_MB = 5;
/* Aviso fijo (región aria-live) si al inicio del lote no se pudo leer el historial:
   el lote sigue, pero el usuario debe revisar el Historial por posibles duplicados
   que el cotejo automático no pudo detectar. */
const AVISO_COTEJO_FALLIDO = "No se pudo comprobar contra lo ya guardado; revisa posibles duplicados en el Historial.";
let avisoLimite = false;
/* Partidas de la factura leída que NO entraron por el tope (ver aplicarExtraccion).
   Se usa para decir cuántas se quedaron fuera; si no hay tope de por medio, es 0. */
let facturaRecortada = 0;

/* Ajusta el documento al esquema que exigen las reglas de Firestore.
   Motivo: la app escribe con setDoc(), que REEMPLAZA el documento entero. Si al
   objeto le falta un campo (p. ej. una auditoría abierta desde el historial que
   se guardó con una versión anterior de la app, o un documento que no pasó por
   blank()), las reglas lo rechazan con permission-denied. Igual ocurre si un
   input type="number" entrega un valor fuera de lo previsto. Se normaliza aquí,
   en un solo punto, para que guardar() siempre envíe algo válido. */
function normalizar(a){
  const txt = (v,n)=>String(v==null?"":v).slice(0,n);
  const cantidad = v=>{
    /* Las reglas exigen TEXTO de máximo 12 caracteres en las cantidades
       (firestore.rules: `p.fact is string && p.fact.size() <= 12`).
       Si llegara un número (p. ej. de un input type="number" o de una extracción
       de factura), el documento entero se rechazaría con permission-denied.
       Por eso se convierte a texto SIEMPRE, sea cual sea el tipo de entrada. */
    if(typeof v === "number") return cantidadTexto(v);
    const s = String(v==null?"":v).trim();
    if(!s) return "";
    if(s.length <= 12) return s;
    const n = num(s);
    if(n == null || !isFinite(n)) return "";
    const f = String(n);
    return f.length <= 12 ? f : String(Math.trunc(n)).slice(0, 12);
  };
  a.id = txt(a.id, 60) || uid();
  a.fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(a.fecha||"")) ? a.fecha : hoy();
  a.folio = txt(a.folio, 60);
  a.proveedor = txt(a.proveedor, 120);
  a.verificador = txt(a.verificador, 120);
  /* `verificador` sale de la sesión (ver sincronizarVerificador()), pero se
     normaliza igual: una auditoría VIEJA con un verificador escrito a mano lo
     conserva, y las reglas exigen que sea string de hasta 120 caracteres. */
  /* `linea` y `encargado` son OPCIONALES (ver firestore.rules → lineaValida() y
     encargadoValido()). La app ya no los captura, así que un documento NUEVO no
     debe escribirlos. Solo se CONSERVAN si vienen de una auditoría VIEJA con un
     valor válido; en cualquier otro caso se eliminan para no enviar basura que
     las reglas rechazarían con permission-denied. */
  if(!["Volkswagen","Chevrolet"].includes(a.linea)) delete a.linea;
  if(typeof a.encargado === "string" && a.encargado.trim()) a.encargado = txt(a.encargado, 120);
  else delete a.encargado;
  /* El tope sale de PASOS.length (5) en lugar de un 6 escrito a mano: si se
     hubiera dejado el 6, un documento antiguo en el Paso 6 quedaría apuntando a
     un paso que ya no existe y la pantalla saldría en blanco. */
  a.paso = Math.min(ULTIMO, Math.max(1, Math.trunc(num(a.paso) || 1)));
  /* CRONÓMETRO (Fase 2): campo OPCIONAL. Si viene (o se capturó en memoria), se
     normaliza a la forma exacta del contrato (crono.js) y solo se escribe si
     tiene algún dato; un folio viejo sin crono sigue SIN la clave (y muestra
     "Sin registro"). Los acumulados nunca pueden ser negativos y el fin detiene
     cualquier tramo. */
  if(a.crono != null){
    const c = normalizarCrono(a.crono, { dispositivo: idDispositivo(), ahora: Date.now() });
    if(c.iniciadoEn || c.finEn || c.p3Ms > 0 || c.p4Ms > 0 ||
       c.p3Tramos.length || c.p4Tramos.length || Object.keys(c.activos).length) a.crono = c;
    else delete a.crono;
  } else {
    delete a.crono;
  }
  /* La marca `finalizadoEn` sella el instante en que el folio llegó al Paso 5
     (cierre del ciclo). Es la referencia de la purga automática de folios
     vencidos (7 días; ver depuracion.js) y SOLO se pone una vez: retroceder de
     paso no la borra. Los folios atrasados que no la tengan se miden por
     `creado`. */
  if(a.paso >= ULTIMO_PASO && !(Number(a.finalizadoEn) > 0)) a.finalizadoEn = Date.now();
  a.creado = Math.trunc(num(a.creado)) > 0 ? Math.trunc(num(a.creado)) : Date.now();
  /* Las reglas aceptan como máximo 20 partidas. Si un documento antiguo trajera
     más (o se abriera desde un JSON manipulado), slice(0,20) descartaría filas
     EN SILENCIO: el usuario creería haber guardado todo. Se avisa en lugar de
     perder datos a escondidas. */
  const filas = Array.isArray(a.partidas) && a.partidas.length ? a.partidas : [linea0()];
  if(filas.length > MAX_PARTIDAS) avisoLimite = true;
  /* Se escriben SIEMPRE los SEIS campos de la partida (codigo, desc, fact, recib,
     realPV, realBR, real), aunque el origen los traiga incompletos. Las reglas
     usan hasOnly() a nivel partida? No: solo validan que `partidas` sea lista de
     1..70, pero normalizar deja una forma consistente para toda la app.
     `real` se recalcula como realPV + realBR para que nunca quede desincronizado;
     un documento viejo con `real` pero sin las divisiones conserva su total en PV
     (no se pierde el conteo ya capturado). El antiguo campo `sicar` NO se escribe. */
  a.partidas = filas.slice(0, MAX_PARTIDAS).map(p=>{
    const realPV = cantidad(p && p.realPV);
    const realBR = cantidad(p && p.realBR);
    /* Documento de la versión anterior (solo `real`, sin divisiones): se migra
       poniendo el total en PV para no perder el conteo que ya estaba capturado. */
    const migrado = realPV==="" && realBR==="" && cantidad(p && p.real)!=="";
    const fila = {
      codigo: txt(p && p.codigo, TOPE_CODIGO),
      desc:   txt(p && p.desc, TOPE_DESC),
      fact:   cantidad(p && p.fact),
      recib:  cantidad(p && p.recib),
      realPV: migrado ? cantidad(p && p.real) : realPV,
      realBR: realBR,
      /* Textos nuevos por partida (Paso 3 = motivo de la incidencia; Paso 4 =
         comentario discreto). Son OPCIONALES: un documento viejo se normaliza
         con "" y las reglas lo aceptan así. El tope es el de esquema.js.
         El MOTIVO solo se conserva si la partida de verdad tiene diferencia: si
         `recib` quedó igual que `fact`, un motivo escrito antes describiría una
         incidencia que ya no existe, y no debe reaparecer en el resumen ni en el
         PDF (ver esquema.js:motivoVigente). */
      motivo:     motivoVigente({ fact: cantidad(p && p.fact), recib: cantidad(p && p.recib), motivo: p && p.motivo }).slice(0, TOPES.motivo),
      comentario: textoLimitado(p && p.comentario, TOPES.comentario)
    };
    fila.real = sumarReal(fila);
    /* Identificador ESTABLE de la partida (ver fusion.js). Los documentos viejos
       no lo traen: aquí se les asigna uno determinista para poder fusionar
       partida a partida cuando dos usuarios editan el mismo folio. */
    if(typeof p?.pid === "string" && p.pid) fila.pid = p.pid;
    return fila;
  });
  /* Toda partida sale de normalizar() con un `pid` único y estable. */
  a.partidas = asignarPids(a.partidas);
  return a;
}

/* ¿El documento cumple ya el esquema que exigen las reglas de Firestore?
   Las reglas rechazan cualquier partida con codigo vacío, así que una auditoría
   recién abierta (con la fila en blanco) todavía NO se puede guardar.
   Se replica aquí ese mínimo para avisar antes de intentar la escritura,
   incluyendo los topes de longitud de codigo (60) y desc (300) y el tope de los
   textos por partida (motivo/comentario, 300 cada uno; ver esquema.js).
   OJO: `linea` y `encargado` NO se comprueban: son campos OPCIONALES (la app ya
   no los captura) y firestore.rules los acepta ausentes o válidos. Exigirlos aquí
   bloquearía auditorías que Firestore SÍ aceptaría. */
function guardable(a){
  if(!a || !a.fecha || !String(a.proveedor||"").trim()) return false;
  const ps = Array.isArray(a.partidas)?a.partidas:[];
  if(!ps.length || ps.length > MAX_PARTIDAS) return false;
  /* Toda partida debe tener código y descripción con texto dentro de los topes,
     y cantidad > 0. Coincide con partidaValida() de firestore.rules. */
  return ps.every(p=>p
    && String(p.codigo||"").trim() && String(p.codigo||"").length <= TOPE_CODIGO
    && String(p.desc||"").trim() && String(p.desc||"").length <= TOPE_DESC
    && num(p.fact) > 0
    && textosPartidaValidos(p))
    /* El cronómetro (opcional) debe caber en el esquema que exigen las reglas. */
    && cronoValido(a.crono);
}

/* ¿Se puede GUARDAR MIENTRAS SE CAPTURA? Versión laxa de guardable().
   Motivo: una auditoría recién empezada todavía no tiene partidas capturadas
   (con la fila en blanco inicial, que el propio blank() crea a propósito), así
   que guardable() da false y el Paso 1 nunca se persistía. Consecuencia real:
   el folio NO aparecía en el historial y era imposible retomarlo más tarde.
   El único requisito que las reglas imponen de verdad para el borrador es que
   `codigo` (uno de los cinco campos, con hasOnly) esté PRESENTE aunque vaya
   vacío: parte de `^[\\s\\S]{1,60}$` a `{0,60}` justo para permitir la fila
   recién creada (ver partidaValida() en firestore.rules). */
function guardableBorrador(a){
  const ps = Array.isArray(a&&a.partidas)?a.partidas:[];
  if(!ps.length || ps.length > MAX_PARTIDAS) return false;
  return ps.every(p=>p
    && String(p.codigo??"").length <= TOPE_CODIGO
    && String(p.desc??"").length   <= TOPE_DESC
    /* Las cantidades NO pueden quedar en notación larga: las reglas
       aceptan máximo 12 caracteres y el documento completo se rechazaría. */
    && String(p.fact??"").length  <= 12
    && String(p.recib??"").length <= 12
    && String(p.real??"").length  <= 12
    && String(p.realPV??"").length <= 12
    && String(p.realBR??"").length <= 12
    && textosPartidaValidos(p))
    && cronoValido(a && a.crono);
}

async function guardar(){
  avisoLimite = false;
  /* El verificador se fija ANTES de persistir: si el usuario avanzó al Paso 5 sin
     tocar el campo, el paso que acaba de cerrar ya queda con el correo de la sesión
     guardado (y sale así en el PDF). Solo rellena si estaba vacío. */
  sincronizarVerificador();
  /* Tope de partidas: si el folio en pantalla ya trae más de las que caben, NO se
     envía (las reglas lo rechazarían con un permission-denied que parecía de
     permisos o de red). Se avisa con las cifras y el trabajo sigue en local. */
  const partidasEnPantalla = Array.isArray(A.partidas) ? A.partidas.length : 0;
  if(partidasEnPantalla > MAX_PARTIDAS){
    rechazoGuardado = avisoPartidas(A.partidas);
    autoguardadoMsg = rechazoGuardado;
    actualizarIndicador();
    respaldoLocal();
    return false;
  }
  A = normalizar(A);
  A.paso = Math.max(A.paso, 1);
  /* Sin sesión no se puede escribir: las reglas exigen uid y email del token.
     Se avisa una sola vez y se evita el permission-denied confuso. */
  if(cloud && !usuario) return false;
  /* Trazabilidad: quién capturó y cuándo, para que un reporte no se pueda atribuir a otro. */
  if(usuario){ A.uid = usuario.uid; A.email = usuario.email || ""; }
  A.actualizado = Date.now();
  /* Copia del documento REMOTO para la comprobación de vaciado destructivo
     (folio + proveedor vacíos a la vez). Se rellena al adoptar el folio en
     elegirAbierto() y en cada eco remoto de onSnapshot; si no hay copia, la
     comparación simplemente no aplica (documento nuevo). Va en `_remoto`, una
     marca de estado que firmar()/limpiarMarcas() descartan antes de escribir. */
  A._remoto = A._remoto || null;
  /* Se omite la escritura mientras el documento no cumpla el esquema: si se
     enviara, las reglas lo rechazarían con permission-denied y el usuario vería
     un error que en realidad solo significa "aún no termino de capturar".
     Se acepta el BORRADOR (mientras se captura) para que cada folio quede en
     Firestore desde el Paso 1: así aparece en el historial y se puede retomar
     después, aunque todavía no tenga partidas con código. */
  if(!guardable(A) && !guardableBorrador(A)) return false;
  /* La escritura se hace a prueba de fallos: guardar() NUNCA lanza. Antes, un
     rechazo de las reglas (folio de otra cuenta) salía del manejador async como
     "Uncaught (in promise)" y el usuario no veía nada. El motivo se traduce y se
     deja en el estado del autoguardado, que es lo que pinta el indicador. */
  let escrito = null;
  try{
    escrito = await store.save(JSON.parse(JSON.stringify(A)));
  /* `store.save()` ya tradujo el fallo a un mensaje en español (red, permisos,
     cuota, etc.). Envolverlo añade ruido y oculta la causa: el usuario ve
     "No se pudo guardar: <otro mensaje largo>" y no sabe si es red o permisos.
     Aquí el motivo se usa TAL CUAL, porque ya explica qué pasa y qué hacer. */
  }catch(err){
    const detalle = ((err && err.message) || "").trim();
    /* Vaciado destructivo (folio y proveedor vacíos a la vez): aviso fijo con la
       acción concreta. No es red ni permisos, y reintentar no lo arregla. */
    if((err && err.code) === CODIGO_VACIADO){
      rechazoGuardado = AVISO_VACIADO;
      autoguardadoMsg = AVISO_VACIADO;
      actualizarIndicador();
      return false;
    }
    /* Folio eliminado desde otro dispositivo: aviso FIJO, se detiene el
       autoguardado de este folio y el trabajo local se conserva tal cual (no se
       descarta, no se reintenta y no se recrea el folio). Se comprueba ANTES que
       los permisos y la red porque su mensaje es el más específico. */
    if(esFolioBorrado(err)){
      rechazoGuardado = AVISO_FOLIO_BORRADO;
      encontrado = true;
      autoguardadoMsg = AVISO_FOLIO_BORRADO;
      if(autoguardadoTimer){ clearTimeout(autoguardadoTimer); autoguardadoTimer = null; }
      respaldoLocal();
      actualizarIndicador();
      return false;
    }
    if(problemaDePermiso(err))                rechazoGuardado = esPorTopeDePartidas(err, A)
                                                               ? avisoPartidas(A.partidas)
                                                               : motivoPermiso(err);
    else if(pareceBloqueo(err))               rechazoGuardado = firebaseError(err);
    else if(detalle && !/^Firebase|^Error de Firebase/.test(detalle)) rechazoGuardado = detalle;
    else                                      rechazoGuardado = AVISO_RED;
    autoguardadoMsg = rechazoGuardado;
    actualizarIndicador();
    return false;
  }
  rechazoGuardado = "";
  /* El documento quedó confirmado en el servidor: se recuerda con su firma, para
     poder distinguir después un folio NUEVO (que aún no existe: el primer guardado
     lo crea) de uno que EXISTÍA y fue eliminado (ver store.save()). */
  marcarGuardado();
  /* BASE confirmada = el documento exacto que dejó el servidor (con su `rev` y el
     `dispositivoId` propio). Es contra lo que se compara un cambio remoto para no
     confundir el ECO del propio autoguardado con un cambio de otro dispositivo. Si
     el guardado no devolvió documento (modo local), se refirma la pantalla. */
  if(escrito){
    A._base = JSON.parse(JSON.stringify(escrito));
    A._remoto = JSON.parse(JSON.stringify(escrito));
  }else{
    const copia = limpiarMarcas(A);
    delete copia._fb;
    A._base = copia;
    A._remoto = JSON.parse(JSON.stringify(copia));
  }
  /* La firma de "ya guardado" (`_fb`) va de lo que quedó CONFIRMADO (la base). */
  A._fb = firma(A._base);
  /* Si el servidor devolvió algo DISTINTO a lo que quedó en pantalla (p. ej. una
     fusión trajo una partida de otro dispositivo a mitad de la escritura), la
     huella confirmada es la del SERVIDOR y la pantalla sigue marcando pendiente
     hasta que el siguiente autoguardado la suba (y al fusionar en pantalla no se
     re-aplica lo ya confirmado). Si NO hubo reconciliación (mismo contenido; es el
     caso normal), las bajas ya viajaron y se limpian ANTES de fijar la huella,
     porque la huella de la pantalla se calcula igual que en `hist` tras guardar. */
  const baseIgual = escrito && huella(normalizar(JSON.parse(JSON.stringify(escrito)))) === huella(A);
  if(baseIgual && A.borradas && A.borradas.length) delete A.borradas;
  /* Se recuerda la huella de lo que acaba de quedar a salvo (en pantalla si el
     servidor devolvió lo mismo; si no, la del servidor, seguida de lo pendiente). */
  A.hist = escrito ? huella(normalizar(JSON.parse(JSON.stringify(escrito)))) : huella(A);
  /* Si hubo que descartar filas sobrantes, se informa: el guardado fue exitoso
     pero incompleto, y el usuario debe saberlo. */
  if(avisoLimite) msg = "Se guardaron las primeras " + MAX_PARTIDAS + " partidas: el límite por auditoría es " + MAX_PARTIDAS + ". Las demás no se almacenaron.";
  return true;
}

/* Mensaje cuando un guardado explícito no procede. Si la escritura fue RECHAZADA
   (permisos o red), se muestra ese motivo —el usuario necesita saber que su folio
   no llegó a la nube—; si solo faltaban datos, se le pide completarlos. */
function msgNoGuardado(){
  return rechazoGuardado || "No se guardó el folio: revisa fecha, proveedor y folio.";
}

/* ===== Autoguardado =====
   Guardado automático tras CADA cambio, para que cerrar la pestaña por error (o
   quedarse sin batería) no borre el conteo ya trabajado. Tres capas:
     1) Copia local inmediata (localStorage): síncrona, nunca falla ni espera a la
        red. Es el respaldo de emergencia de este navegador.
     2) Escritura a Firestore con RETARDO (debounce): agrupa ráfagas de tecleo en
        una sola escritura, para no castigar la red ni las cuotas.
     3) Guardado al abandonar la página (cambiar de pestaña o cerrarla).
   El autoguardado NUNCA molesta con diálogos ni pierde el foco: solo actualiza el
   indicador de estado. Los guardados explícitos (avanzar de paso, botones) siguen
   igual y comparten la misma huella (`A.hist`). */
const AUTOGUARDADO_MS = 900;   /* espera tras la última tecla */
let autoguardadoTimer = null;  /* debounce de la escritura remota */
let autoguardando = false;     /* hay una escritura en curso */
let autoguardadoMsg = "";      /* texto del indicador ("Guardando…", "Guardado 10:32"…) */
let rechazoGuardado = "";      /* motivo del último rechazo de escritura (si lo hubo) */
let editadoPor = "";           /* correo del OTRO usuario que acaba de editar el folio */
/* El folio abierto fue ELIMINADO desde otro dispositivo (o el guardado abortó por
   eso). Mientras esté activo: aviso fijo, sin autoguardado y sin recrear el folio. */
let encontrado = false;
const AUTOGUARDADO_COL = COL + "_borrador"; /* clave local del borrador de emergencia */

/* Copia local inmediata del folio en curso. Se guarda BAJO la clave del borrador
   (no en la lista principal) para no mezclar borradores de emergencia con las
   auditorías: al reabrir la app se ofrece recuperarlo. */
function respaldoLocal(){
  try{
    if(!hayAvance(A)){ localStorage.removeItem(AUTOGUARDADO_COL); return; }
    /* El respaldo va SIN marcas de fusión (`_m`/`_fb`): son estado interno de esta
       sesión y no deben quedar en localStorage ni reenviarse al recuperarlo. */
    localStorage.setItem(AUTOGUARDADO_COL, JSON.stringify(limpiarMarcas(A)));
  }catch(err){ /* localStorage lleno o bloqueado: el respaldo remoto sigue en pie */ }
}

/* Guardado silencioso: misma validación que guardar(), pero sin diálogos. Devuelve
   true si el documento quedó a salvo (remoto) o si no había nada que guardar. */
async function autoguardar(){
  autoguardadoTimer = null;
  if(vista !== "nueva") return true;           /* en el historial no se captura */
  if(cloud && !usuario) return true;           /* sin sesión no hay escritura (ni error) */
  respaldoLocal();                              /* capa 1: respaldo local inmediato */
  /* El folio lo eliminaron desde otro dispositivo: NO se autoguarda más (recrearlo
     desharía el borrado) y la copia local se conserva con el aviso ya puesto. */
  if(encontrado) return false;
  if(!hayAvance(A)) return true;                /* nada que conservar todavía */
  if(huella(A) === A.hist) return true;         /* ya está a salvo: no se reescribe */
  /* Si todavía no cumple el esquema, el respaldo local ya conserva el avance y se
     intentará de nuevo en el siguiente cambio. */
  if(!guardable(A) && !guardableBorrador(A)) return true;
  autoguardando = true;
  autoguardadoMsg = "Guardando…";
  actualizarIndicador();
  try{
    const ok = await guardar();                 /* capa 2: escritura (Firestore o local) */
    /* guardar() no lanza: devuelve false tanto si el documento aún no cumple el
       esquema (no hay nada que guardar todavía) como si la escritura fue
       RECHAZADA. Se distinguen por `rechazoGuardado`:
         · rechazo de permisos → aviso fijo y claro. NO se reintenta solo: reintentar
           no arregla un permiso y dejaría la app martillando Firestore en un bucle
           inútil. La copia local ya está hecha, así que el trabajo NO se pierde.
         · rechazo de red → se conserva el aviso de siempre, que sí invita a
           volver a intentarlo cuando vuelva la conexión.
         · sin rechazo → simplemente faltaban datos: no se pinta alarma. */
    if(rechazoGuardado){
      autoguardadoMsg = rechazoGuardado;
    }else{
      autoguardadoMsg = ok ? `Guardado ${new Date().toLocaleTimeString("es-MX",{hour:"2-digit",minute:"2-digit"})}`
                           : "Cambios pendientes";
    }
    return ok;
  }catch(err){
    /* Red de seguridad: guardar() ya no debería lanzar, pero si algo se escapa no
       puede romper la captura ni perderse el respaldo local. Se clasifica igual. */
    rechazoGuardado = problemaDePermiso(err)
                        ? (esPorTopeDePartidas(err, A) ? avisoPartidas(A.partidas) : motivoPermiso(err))
                        : (pareceBloqueo(err) ? firebaseError(err) : AVISO_RED);
    autoguardadoMsg = rechazoGuardado;
    return false;
  }finally{
    autoguardando = false;
    actualizarIndicador();
  }
}

/* Programa el autoguardado tras la última tecla (debounce). Los cambios se
   acumulan: si el usuario sigue escribiendo, se reinicia el contador. */
function programarAutoguardado(){
  respaldoLocal();                     /* respaldo local SIN esperar al debounce */
  if(encontrado) return;               /* folio eliminado: ya no se guarda solo */
  if(autoguardadoTimer) clearTimeout(autoguardadoTimer);
  autoguardadoTimer = setTimeout(autoguardar, AUTOGUARDADO_MS);
}

/* ===== Marcas de fusión (`_m`, `_fb`) y folio eliminado en otro dispositivo =====
   `_m` guarda QUÉ CAMPOS modificó este usuario (por partida y en la cabecera) para
   poder guardarlos tal cual, incluso en blanco: es lo que distingue un vaciado
   deliberado de una pantalla desactualizada (ver fusion.js). `_fb` es la firma de
   los datos que este cliente ya vio confirmados en el servidor: sirve para saber
   que un documento inexistente antes EXISTÍA y no es un folio recién abierto. */

/* Marca un campo de CABECERA como modificado por este usuario. */
function marcarCabecera(campo){
  A._m = marcarCampo(A._m, campo, null);
}

/* Marca un campo de una PARTIDA. `i` es el índice que llega en data-i. */
function marcarPartida(i, campo){
  const p = partidasSeguras(A)[i];
  if(!p || !p.pid) return;
  A._m = marcarCampo(A._m, campo, p.pid);
}

/* Copia sin marcas de fusión, para el modo local y para el respaldo de emergencia:
   `_m` y `_fb` son estado interno, nunca deben viajar ni quedar en localStorage.
   `_remoto` es la foto del último documento del servidor (solo para detectar el
   vaciado destructivo y fusionar en pantalla): tampoco se persiste. `_base` es la
   copia confirmada en el servidor (ver fusionarPantalla): tampoco se persiste. */
function limpiarMarcas(a){
  const d = firmar(a);
  d._fb = a && a._fb;
  delete d._m;
  delete d._remoto;
  delete d._base;
  return d;
}

/* ¿El documento que está en pantalla ya se confirmó en el servidor? Se recuerda
   con la firma de los datos (`_fb`), no con un simple "ya guardé": una firma
   actualizada solo se fija cuando la escritura remota terminó bien. */
function marcarGuardado(){
  if(!cloud) return;
  A._fb = firma(A);
}
function actualizarIndicador(){
  const el = document.getElementById("estadoGuardado");
  if(el) el.innerHTML = textoIndicador();
}
function textoIndicador(){
  if(autoguardando) return `<span class="guardado gu" role="status">● Guardando…</span>`;
  /* El mensaje se clasifica para elegir el color: rojo (gr) para un rechazo de
     permisos, que es el caso más grave y el que antes pasaba desapercibido;
     aviso (gn) para el fallo de red. */
  if(autoguardadoMsg){
    /* Rojo (gr) para un rechazo de permisos o de acceso restringido, que es el
       caso más grave y el que antes pasaba desapercibido; ámbar (gn) para el
       fallo de red. Ya no existe el mensaje «lo capturó otra cuenta»: con un
       único usuario autorizado ese rechazo no puede ocurrir. */
    const clase = /^No tienes permiso|^Esta plataforma solo está habilitada|^Este folio tiene|^No se guardó:/.test(autoguardadoMsg) ? "gr"
                : (/Sin conexión/.test(autoguardadoMsg) ? "gn" : "gk");
    return `<span class="guardado ${clase}" role="status">${esc(autoguardadoMsg)}</span>`;
  }
  if(huella(A) === A.hist && hayAvance(A)) return `<span class="guardado gk" role="status">✓ Guardado</span>`;
  return "";
}

/* Aviso "Actualizado desde otro dispositivo": se muestra dentro de la barra del
   paso, junto al indicador de guardado. Es solo informativo: no interrumpe ni
   pierde el foco. Todas las personas usan la MISMA cuenta, así que el aviso NO
   nombra a nadie (el correo sería el mismo): dice que el cambio vino de otro
   dispositivo. Se apaga solo a los pocos segundos (ver avisoRemotoTemporal). */
const AVISO_OTRO_DISPOSITIVO = "Actualizado desde otro dispositivo";
function avisoRemoto(){
  /* El folio eliminado tiene prioridad: es el aviso más importante (el guardado
     está detenido) y no debe quedar oculto por el de "editado por otro". */
  if(encontrado) return `<span class="guardado gr" role="status">${AVISO_FOLIO_BORRADO}</span>`;
  if(!editadoPor) return "";
  return `<span class="guardado gk" role="status" title="Otro dispositivo actualizó este folio. Al guardar, los cambios se unen.">✎ ${AVISO_OTRO_DISPOSITIVO}</span>`;
}

/* ===== Aviso TRANSITORIO de cambio remoto (sin tocar #app) =====
   Antes, al adoptar un documento que había cambiado en otro dispositivo se ponía
   `msg` y se llamaba a render(): eso reconstruía TODO #app (perdía foco, cursor y
   teclado móvil, y cerraba el panel del comentario). Ahora el aviso vive en un
   nodo fijo FUERA de #app (`#aviso-remoto`), con aria-live, que aparece y se
   apaga solo: la pantalla de captura no se repinta. Mientras el aviso está
   visible, la barra del paso también lo muestra (`avisoRemoto()`). */
let _avisoRemotoTimer = null;
function avisoRemotoTemporal(texto){
  editadoPor = texto || AVISO_OTRO_DISPOSITIVO;
  actualizarIndicador();
  const el = document.getElementById("aviso-remoto");
  if(el){
    el.textContent = "✎ " + (texto || AVISO_OTRO_DISPOSITIVO);
    el.hidden = false;
    el.classList.add("on");
  }
  if(_avisoRemotoTimer) clearTimeout(_avisoRemotoTimer);
  _avisoRemotoTimer = setTimeout(()=>{
    _avisoRemotoTimer = null;
    editadoPor = "";
    const e2 = document.getElementById("aviso-remoto");
    if(e2){ e2.classList.remove("on"); e2.hidden = true; e2.textContent = ""; }
    actualizarIndicador();
  }, 4000);
}
function limpiarAvisoRemoto(){
  if(_avisoRemotoTimer){ clearTimeout(_avisoRemotoTimer); _avisoRemotoTimer = null; }
  editadoPor = "";
  const el = document.getElementById("aviso-remoto");
  if(el){ el.classList.remove("on"); el.hidden = true; el.textContent = ""; }
}

/* Al abrir la app tras un cierre inesperado, si quedó un borrador local con avance
   (y en pantalla no hay nada nuevo capturado), se ofrece recuperarlo. Así el cierre
   de pestaña no pierde el conteo ni siquiera cuando la escritura remota no llegó.
   Requisitos que cumple (decisión del 2026-10-23):
     1) solo con sesión iniciada y la pantalla ya pintada; al recuperar, REPINTA;
     2) "Descartar" exige una segunda confirmación explícita, y "Retomar" es la
        acción por defecto (un Enter despistado retoma, no borra);
     3) si el folio ya no existe en el servidor NO se recrea en silencio: se
        pregunta y se explica que cambiaría el responsable;
     4) lo que se retoma se guarda de inmediato (deja de vivir solo en localStorage).
   Devuelve true si recuperó algo. */
function recuperarBorrador(){
  return recuperarBorradorAsync().catch(()=>false);
}

/* Cuerpo async: la comprobación del folio (3) necesita leer el servidor. */
async function recuperarBorradorAsync(){
  try{
    /* (1) Con sesión pendiente la app aún no pinta nada: el diálogo saldría sobre
       una pantalla en blanco. Se reintenta en el siguiente arranque. */
    if(cloud && !usuario) return false;
    if(hayAvance(A)) return false;           /* ya hay algo en pantalla: no se pisa */
    const crudo = localStorage.getItem(AUTOGUARDADO_COL);
    if(!crudo) return false;
    let b = null;
    try{ b = JSON.parse(crudo); }
    catch(err){ localStorage.removeItem(AUTOGUARDADO_COL); return false; } /* ilegible */
    if(!hayAvance(b)){ localStorage.removeItem(AUTOGUARDADO_COL); return false; }
    const nombre = b.folio ? ` el folio ${b.folio}` : " una captura sin folio";
    /* Texto honesto: el borrador puede existir porque el guardado FALLABA (permisos
       o red), no porque se estuviera guardando solo. */
    if(!confirm(`Se encontró${nombre} sin subir (no había conexión o faltaban permisos).\n\n` +
                "Aceptar = retomarlo donde quedó.\n" +
                "Cancelar = te pregunta si quieres eliminar el borrador (no lo borra sin confirmar).")){
      /* (2) Descartar NO es instantáneo: el borrador local puede ser la única copia.
         Confirmación aparte, con "Cancelar" (conservar) como opción segura. */
      const descartar = confirm("Tu borrador local puede ser la única copia de este avance.\n\n" +
                                "Aceptar = ELIMINAR el borrador.\n" +
                                "Cancelar = conservarlo para el próximo arranque.");
      if(descartar) localStorage.removeItem(AUTOGUARDADO_COL);
      return false;
    }
    /* (3) ¿El folio sigue en el servidor? Se pregunta ANTES de tocar nada, para no
       revivir en silencio un folio que alguien borró a propósito. */
    const existia = await folioExisteEnServidor(b.id);
    if(existia === false){
      const seguir = confirm(`El folio${b.folio ? " " + b.folio : ""} ya no existe en el servidor: ` +
                             "lo eliminaron desde otro dispositivo.\n\n" +
                             "Si lo retomas se guardará como folio NUEVO y quedará a tu nombre " +
                             `(${(usuario && usuario.email) || "tu cuenta"}), no al de quien lo capturó: ` +
                             "cambia el responsable y se pierde el historial del folio anterior.\n\n" +
                             "Aceptar = guardarlo como folio nuevo.\n" +
                             "Cancelar = no hacer nada (el avance se conserva solo en este dispositivo).");
      if(!seguir){ msg = "No se recuperó el borrador: el folio ya no existe en el servidor."; render(); return false; }
      /* Es un folio nuevo: id y creado nuevos, y sin la firma del anterior (si no,
         guardar() creería que lo eliminaron y se negaría a escribirlo). */
      b = Object.assign({}, b, { id: uid(), creado: Date.now() });
      delete b._fb;
    }
    A = normalizar(b);
    A.paso = Math.min(ULTIMO, Math.max(1, Math.trunc(num(A.paso)) || 1));
    const esNuevo = existia === false;
    /* (1) Se repinta YA: el diálogo pudo salir cuando la pantalla aún estaba vacía. */
    msg = esNuevo
      ? `Se recuperó${nombre} como folio NUEVO (el original ya no existía).`
      : `Se recuperó${nombre} tal como quedó.`;
    /* El borrador recuperado es un folio EN PANTALLA: también se escucha en vivo
       (suscribirFolio se llama en render(), abajo). La BASE confirmada es la copia
       recuperada (el ID de dispositivo del borrador NO se confía: al guardar se
       sella el de este dispositivo). */
    A._base = JSON.parse(JSON.stringify(limpiarMarcas(A)));
    /* (4) Se intenta subir de inmediato: el respaldo local ya no es la única copia.
       guardar() no lanza; si falla, el aviso queda en el indicador de guardado. */
    if(!encontrado) Promise.resolve().then(()=>guardar()).then(actualizarIndicador, ()=>{});
    return true;
  }catch(err){ return false; /* borrador ilegible: se ignora sin molestar */ }
}

/* ¿El folio existe en el servidor? Solo se consulta en modo nube con sesión; en
   cualquier otro caso devuelve null ("no se sabe").
   Se lee la colección completa (el mismo store.all() que usa el Historial) porque un
   getDoc a un documento de OTRA cuenta daría permission-denied y parecería borrado. */
async function folioExisteEnServidor(id){
  if(!cloud || !usuario || !id) return null;
  try{
    const lista = await store.all();
    return (lista||[]).some(x=>x && x.id === id);
  }catch(err){
    /* Sin lectura no se puede afirmar que el folio desapareció: null = no se sabe, y
       el flujo es el de siempre (sin preguntar nada más). */
    return null;
  }
}


/* ===== Render ===== */
function render(){
  if(cloud && !usuario) return; /* sin sesión no se pinta nada */
  /* ESCUCHA EN VIVO DE TODO FOLIO EN PANTALLA: no solo los abiertos desde el
     Historial. Un folio NUEVO (desde su primer guardado), reabierto o recuperado
     de un borrador queda escuchado mientras esté en la vista de captura; si se
     abre otro folio, `suscribirFolio()` (idempotente) cambia la escucha. Así los
     cambios de otro dispositivo (y la creación del folio por otro) llegan al
     instante. En el Historial no hay folio en pantalla: `desuscribirFolio()` lo
     corta quien entra al Historial (ver los botones nHist/nueva). */
  if(vista === "nueva" && A && A.id) suscribirFolio(A.id);
  /* CRONÓMETRO: al pintar la captura se recalcula su estado (abre/cierra tramo
     según el paso y el avance) y se enciende el refresco visual (cada segundo
     solo texto, sin guardar). En el Historial se apaga. */
  if(vista === "nueva" && A){
    actualizarCrono();
    arrancarRefrescoCrono();
  }else{
    pararRefrescoCrono();
  }
  /* Se autocompleta el verificador ANTES de pintar: al entrar (o reentrar) al Paso 4
     el campo ya muestra el correo de la sesión, aunque el usuario no escriba nada.
     Solo actúa si está vacío, así no pisa un valor ya guardado. */
  sincronizarVerificador();
  $("#nNueva").classList.toggle("on",vista==="nueva");
  $("#nHist").classList.toggle("on",vista==="hist");
  if(vista==="hist") return renderHist();
  const n=A.paso;
  /* La barra de pasos permite volver a CUALQUIER paso (ya no se deshabilita el
     que aún no se ha completado: se puede revisar y corregir en cualquier orden).
     `done` marca los que ya están completos; `on`, el actual. */
  const steps = pasos.map((p,i)=>{
    const k=i+1, ok=p.ok(A);
    return `<button data-go="${k}" class="${k===n?"on":""} ${ok?"done":""}" aria-current="${k===n?"step":"false"}"><b>Paso ${k}</b>${p.t}</button>`;
  }).join("");
  /* Barra de avance (0–100 %) junto a la barra de pasos, con el color del
     semáforo (rojo 0–49, ámbar 50–99, verde solo al 100 %). El HTML sale de
     esquema.js:barraAvanceHTML y NO usa style="..." inline (CSP). Se actualiza
     en vivo desde los manejadores de `input`/`change` (ver actualizarBarraAvance)
     sin repintar #app, para no perder el foco ni cerrar el panel del comentario. */
  $appBarra = `<div class="barra-pasos" id="barraPasos" data-pct="${avanceFolio(A).porcentaje}">` +
    `<div class="steps">${steps}</div>` +
    `<div class="prog-paso" id="progPaso">${barraAvanceHTML(A, {etiqueta:"Avance del folio"})}</div>` +
    `</div>`;
  $("#app").innerHTML = `${$appBarra}<div class="card">${paso(n)}</div>${msg?`<div class="msg">${esc(msg)}</div>`:""}`;
  msg="";
}

/* Refresca EN VIVO la barra de avance de la pantalla de captura.
   POR QUÉ NO SE REPINTA #app: cualquier innerHTML nuevo destruye el campo que
   se está escribiendo (se pierde el foco, y en móvil se cierra el teclado) y
   cierra el panel del comentario del Paso 4. Por eso se actualizan solo el
   `value` del <progress>, la clase del semáforo y el texto del porcentaje.
   Es la MISMA función de esquema.js que pinta la barra completa, así que el
   porcentaje y el color de la pantalla y del Historial no pueden discrepar. */
let $appBarra = "";
function actualizarBarraAvance(){
  const cont = document.getElementById("progPaso");
  /* No hay barra (vista Historial o sin folio pintado): nada que actualizar.
     También se protege el caso de un documento sin querySelector (un DOM muy
     reducido, como el de alguna prueba): actualizar la barra NUNCA debe romper
     la captura del campo. */
  if(!cont || typeof cont.querySelector !== "function") return null;
  const av = avanceFolio(A);
  const texto = textoAvance(av.porcentaje);
  const barra = cont.querySelector("progress.barra-avance");
  if(barra){
    barra.value = av.porcentaje;
    barra.setAttribute("value", String(av.porcentaje));
    barra.className = "barra-avance sem-" + av.color;
    barra.setAttribute("aria-label", "Avance del folio: " + texto + (av.terminado ? " · terminado" : ""));
  }
  const pct = cont.querySelector(".barra-pct");
  if(pct){
    pct.textContent = texto;
    pct.className = "barra-pct sem-" + av.color;
  }
  /* El texto solo para lectores de pantalla también se refresca: es la fuente
     accesible del porcentaje cuando el navegador no expone <progress>. */
  const sr = cont.querySelector(".prog .sr");
  if(sr) sr.textContent = "Avance del folio: " + texto + (av.terminado ? " · terminado" : "");
  const prog = cont.querySelector(".prog");
  if(prog && prog.dataset) prog.dataset.pct = String(av.porcentaje);
  const caja = document.getElementById("barraPasos");
  if(caja && caja.dataset) caja.dataset.pct = String(av.porcentaje);
  return av;
}

/* ===== CRONÓMETRO DE CONTEO (Fase 2) =====
   Se aplica a `A.crono` en CADA cambio de captura (tecla, paso, remoto). Las
   reglas viven en crono.js:aplicarReglasCrono(): inicio en el 1er dato del Paso 3,
   corrida solo en Paso 3/4, fin definitivo al llegar al 100 %
   (folioTerminado). `actualizarCrono()` MUTA `A.crono` y NO guarda por sí sola:
   quien llama decide programar el autoguardado SOLO si el crono cambió de verdad
   (así el refresco visual cada segundo no dispara escrituras ni auditorías). */
function actualizarCrono(ahora){
  if(!A) return false;
  const t = ahora == null ? Date.now() : ahora;
  const disp = idDispositivo();
  const r = aplicarReglasCrono(A, t, folioTerminado(A), { dispositivo: disp });
  const antes = JSON.stringify(normalizarCrono(A.crono));
  const despues = JSON.stringify(r.crono);
  if(despues !== antes){ A.crono = r.crono; }
  pintarCronoTiempo();
  return despues !== antes;
}

/* PAUSA AL SALIR DEL FOLIO: cierra SOLO LA SESIÓN DE ESTE DISPOSITIVO.
   Regla: apagar la pantalla (`visibilitychange`) NO detiene el cronómetro —el
   tiempo sigue corriendo por marcas de tiempo reales—, pero SALIR DEL FOLIO (ir
   al Historial, empezar/cambiar a otro folio, o cerrar la pestaña en `pagehide`)
   SÍ cierra la sesión de ESTE dispositivo para que un folio suspendido no siga
   acumulando horas mientras está cerrado. Las sesiones de los OTROS dispositivos
   que siguen abiertos NO se tocan.
   Convierte el tramo propio `[ancla, ahora]` en un intervalo CERRADO
   (`p3Tramos`/`p4Tramos`), borra `activos[miId]` y anota `cierres[miId]`, SIN
   tocar `finEn` (el fin definitivo es solo al llegar al 100 %). Opciones:
     · `{ guardar: true }` → además persiste de inmediato (para las salidas que
       no llaman a guardar() por sí mismas: Historial, "nuevo", lote).
       Las salidas que YA llaman a `guardar()` después (cambiar de folio) usan
       `{ guardar: false }` para que todo viaje en ese mismo guardado.
   Devuelve true si cerró una sesión. */
function pausarCronoAlSalir(opciones){
  if(vista !== "nueva") return false;             /* solo hay cronómetro de un folio ABIERTO en captura */
  if(!A || !A.crono) return false;
  const disp = idDispositivo();
  const ahora = Date.now();
  const antes = JSON.stringify(normalizarCrono(A.crono));
  const cerrado = cerrarSesion(A.crono, { dispositivo: disp, ahora });
  const cerro = JSON.stringify(cerrado) !== antes;
  A.crono = cerrado;
  pintarCronoTiempo();
  respaldoLocal();
  if(opciones && opciones.guardar === true && (!cloud || usuario) && hayAvance(A) && (guardable(A) || guardableBorrador(A))){
    /* Dispara sin await (el llamador puede estar en `pagehide`). Si falla, el
       respaldo local ya conserva el acumulado. */
    try{ guardar(); }catch(err){ /* ver arriba */ }
  }
  return cerro;
}

/* Texto del tiempo de un paso / total de un folio para pantalla y PDF. Usa el
   contrato de crono.js: un folio viejo sin crono → "Sin registro". */
function tiempoPaso(doc, paso){
  if(!tieneCrono(doc)) return "Sin registro";
  return formatearMs(msPaso(doc, paso, Date.now()));
}
function tiempoTotal(doc){
  if(!tieneCrono(doc)) return "Sin registro";
  return formatearMs(msTotal(doc, Date.now()));
}

/* Pinta los tiempos EN VIVO en la barra del cronómetro (si está en pantalla).
   Solo actualiza nodos de texto: NUNCA reconstruye #app ni escribe en Firestore.
   Habla del MISMO criterio que crono.js (Paso 3, Paso 4 y total). */
function pintarCronoTiempo(){
  if(!A) return;
  const ahora = Date.now();
  const set = (id, texto)=>{ const el = document.getElementById(id); if(el && el.textContent !== texto) el.textContent = texto; };
  const conRegistro = tieneCrono(A);
  set("cronoP3", conRegistro ? formatearMs(msPaso(A, 3, ahora)) : "Sin registro");
  set("cronoP4", conRegistro ? formatearMs(msPaso(A, 4, ahora)) : "Sin registro");
  set("cronoTotal", conRegistro ? formatearMs(msTotal(A, ahora)) : "Sin registro");
}

/* Bloque visible del cronómetro en la pantalla de captura (Paso 3 y 4). */
function bloqueCronoHTML(){
  const conRegistro = tieneCrono(A);
  const ahora = Date.now();
  const t = (id, v)=>`<div class="kpi"><span>${id}</span><strong id="${v[0]}">${esc(v[1])}</strong></div>`;
  return `<div class="kpis crono" aria-live="off" title="El tiempo corre mientras el folio está abierto en Paso 3 o 4 y se detiene al llegar al 100 %">` +
    t("Tiempo en Paso 3", ["cronoP3", conRegistro ? formatearMs(msPaso(A, 3, ahora)) : "Sin registro"]) +
    t("Tiempo en Paso 4", ["cronoP4", conRegistro ? formatearMs(msPaso(A, 4, ahora)) : "Sin registro"]) +
    t("Tiempo total del folio", ["cronoTotal", conRegistro ? formatearMs(msTotal(A, ahora)) : "Sin registro"]) +
    `</div>`;
}

/* Refresco VISUAL del cronómetro: cada segundo se recalcula por MARCA DE TIEMPO
   REAL (no por contadores) y solo se actualizan los nodos de texto. NO guarda:
   `actualizarCrono` no llama a programarAutoguardado() ni a guardar(). Así:
     · apagar la pantalla NO detiene el conteo (Date.now() sigue corriendo),
     · el refresco no escribe en Firestore ni genera entradas de auditoría,
     · recargar la página retoma desde A.crono (Firestore/localStorage). */
let cronoRefresco = null;
function arrancarRefrescoCrono(){
  if(cronoRefresco) return;
  cronoRefresco = setInterval(()=>{
    if(vista !== "nueva" || !A) return;
    if(!pasoDeCrono(A.paso)) return;
    /* Re-evalúa solo el avance visual (no toca datos ni guarda). */
    pintarCronoTiempo();
  }, 1000);
}
function pararRefrescoCrono(){
  if(cronoRefresco){ clearInterval(cronoRefresco); cronoRefresco = null; }
}

function paso(n){
  const filas = f=>partidasSeguras(A).map((p,i)=>f(p,i)).join("");
  /* El aviso de cada campo indica si la app puede rellenarlo sola (fecha, folio del
     XML o PDF): al pulsar Guardar y continuar, lo que siga siendo ese valor por
     defecto nació del sistema y NO se marca como "modificado por el usuario". */
  const pDate = (v)=>/^\d{4}-\d{2}-\d{2}$/.test(String(v||"")) ? v : "";
  const dataCab = (campo, def)=>`data-i="c" data-k="${campo}" data-def="${esc(def||"")}"`;
  /* `extra` va ANTES de "Guardar y continuar" a propósito: el botón que avanza de
     paso es siempre el último de la barra y no debe moverse de sitio entre pasos. */
  const nav = (extra="")=>`<div class="bar"><button class="btn sec" data-go="${n-1}" ${n===1?"disabled":""}>Anterior</button>${extra}<button class="btn" id="sig" ${PASOS[n-1].ok(A)?"":"disabled"}>Guardar y continuar</button></div>`;
  /* El aviso de "sin guardar" y el botón de otro folio se agregan a la barra.
     El botón SÍ se ofrece también en el Paso 1: cuando la entrada del folio es
     MANUAL (no por XML/PDF), el usuario teclea el folio y necesita abrir el
     siguiente sin antes capturar todas las partidas. Como el folio solo se puede
     guardar una vez escrito, la condición de hayAvance() ya evita ofrecer un botón
     que no haría nada (en un folio recién abierto no aparece). */
  const navTodos = extra=>(vista==="hist" ? nav(extra) : nav(`<span class="avisoFolio"><span id="estadoGuardado" role="status" aria-live="polite" aria-atomic="true">${textoIndicador()}</span>${avisoRemoto()}${avisoSinGuardar()}</span>`+extra));
  if(n===1) return `<h2>Datos de la factura</h2>
    ${avisoSinGuardar()}
    <p class="hint">Captura primero los datos del documento que llegó con la mercancía.
    Si ya tienes el XML o el PDF de la factura, cárgalo aquí y el folio, el proveedor y la fecha se llenan solos;
    si la factura viene <strong>a mano</strong>, escribe el folio tal como aparece impreso.</p>
    <div class="card box-factura">
      <h2 class="h-tight">Traer datos de la factura (XML CFDI o PDF)</h2>
      <p class="hint mb-s">Toma <strong>folio, proveedor y fecha</strong> de la factura y, si es XML,
      también sus partidas. El archivo se lee <strong>solo en tu navegador</strong>: no se sube ni se guarda.</p>
      <p class="hint mb-s">Si eliges <strong>varios XML a la vez</strong> (hasta ${MAX_LOTE_ARCHIVOS}, ${MAX_LOTE_MB} MB por archivo),
      cada factura se guarda como una <strong>auditoría aparte</strong> con su propio folio y quedan en el historial.</p>
      <div class="row">
        <input type="file" id="factura" multiple accept=".xml,.pdf,application/xml,text/xml,application/pdf" class="inp-file">
        <button class="btn sec" id="limpiarFact" hidden>Descartar archivo</button>
      </div>
      <div id="facturaMsg" role="status" aria-live="polite" aria-atomic="false"></div>
    </div>
    <div class="grid">
      <label>Fecha de recepción<input type="date" ${dataCab("fecha", pDate(hoy()))} value="${esc(A.fecha)}"></label>
      <label>Proveedor<input ${dataCab("proveedor", "")} value="${esc(A.proveedor)}"></label>
      <label>Folio de factura<input ${dataCab("folio", "")} value="${esc(A.folio)}"></label>
      <label>Responsable<input value="${esc((usuario&&usuario.email)||"")}" readonly aria-readonly="true" title="Se asigna solo con tu sesión"></label>
    </div>
    <p class="hint">¿Llegó otra factura? <strong>Empezar otro folio</strong> guarda esta en el historial
    (aparece como <strong>En captura</strong>) y abre la siguiente sin cerrar nada.</p>
    ${navTodos(botonOtroFolio())}`;
  if(n===2) return `<h2>Partidas de la factura</h2><p class="hint">Copia cada renglón tal como viene en la factura: código, descripción y cantidad facturada.</p>
    <div class="card box-factura">
      <h2 class="h-tight">Cargar factura (XML CFDI o PDF)</h2>
      <p class="hint mb-s">Extrae <strong>número de parte y cantidad</strong> automáticamente.
      El archivo se lee <strong>solo en tu navegador</strong>: no se sube ni se guarda en la base de datos,
      únicamente se registran las partidas que confirmes.</p>
      <div class="row">
        <input type="file" id="factura" accept=".xml,.pdf,application/xml,text/xml,application/pdf" class="inp-file">
        <button class="btn sec" id="limpiarFact" hidden>Descartar archivo</button>
      </div>
      <div id="facturaMsg"></div>
    </div>
    <div class="tw"><table><caption class="sr">Partidas de la factura</caption><tr><th scope="col">Código</th><th scope="col">Descripción</th><th scope="col" class="n">Cant. facturada</th><th scope="col"><span class="sr">Acciones</span></th></tr>
    ${filas((p,i)=>`<tr><td><input data-i="${i}" data-k="codigo" aria-label="Código de la partida ${i+1}" value="${esc(p.codigo)}"></td><td><input data-i="${i}" data-k="desc" aria-label="Descripción de la partida ${i+1}" value="${esc(p.desc)}"></td><td class="n"><input type="number" min="0" step="1" data-i="${i}" data-k="fact" aria-label="Cantidad facturada de la partida ${i+1}" value="${esc(p.fact)}"></td><td><button class="btn del" data-del="${i}" ${A.partidas.length<2?"disabled":""}>Quitar</button></td></tr>`)}
    </table></div><div class="bar"><button class="btn sec" id="add" ${A.partidas.length>=MAX_PARTIDAS?"disabled":""}>Agregar partida</button>${A.partidas.length>=MAX_PARTIDAS?`<span class="hint">Máximo ${MAX_PARTIDAS} partidas por auditoría.</span>`:""}${botonOtroFolio()}</div>${nav()}`;
  if(n===3) return `<h2>Recepción física</h2><p class="hint">Cuenta lo que realmente llegó, pieza por pieza, y captura la cantidad recibida de cada partida.
    Si una partida <strong>no cuadra</strong> con lo facturado, aparecerá el <strong>motivo de la incidencia</strong>:
    es obligatorio para continuar (si la partida cuadra, el campo ni se muestra).</p>
    ${bloqueCronoHTML()}
    <div class="tw"><table><caption class="sr">Recepción física por partida</caption><tr><th scope="col">Código</th><th scope="col">Descripción</th><th scope="col" class="n">Facturada</th><th scope="col" class="n">Recibida</th><th scope="col" class="n">Diferencia</th><th scope="col">Motivo de la incidencia</th></tr>
    ${filas((p,i)=>{
      /* El campo de motivo SOLO se muestra cuando HAY DIFERENCIA (`recib` ya
         capturado y distinto de lo facturado). Mientras `recib` esté vacío o la
         partida cuadre, la caja queda oculta: pedir un motivo que no aplica era
         ruido y confundía. Al teclear `recib` se muestra/oculta en vivo sin
         repintar la tabla (ver el manejador de `input`). */
      const dif = motivoVisible(p);
      return `<tr class="${dif?"hall":""}"><td>${esc(p.codigo)}</td><td>${esc(p.desc)}</td><td class="n">${esc(p.fact)}</td>` +
        `<td class="n"><input type="number" min="0" step="1" data-i="${i}" data-k="recib" aria-label="Cantidad recibida de la partida ${i+1}" value="${esc(p.recib)}"></td>` +
        `<td class="n" data-d="${i}">${p.recib===""?"":`<span class="${cls(dR(p))}">${fmt(dR(p))}</span>`}</td>` +
        /* Solo se pinta el valor del motivo si sigue habiendo diferencia: un motivo
           escrito antes, con la partida ya cuadrada, no debe reaparecer (ni en este
           campo, ni en el resumen, ni en el PDF; ver motivoVigente()). */
        `<td class="td-motivo" data-m="${i}"${dif?"":" hidden"}><input data-i="${i}" data-k="motivo" maxlength="${TOPE_MOTIVO}" aria-label="Motivo de la incidencia de la partida ${i+1}" aria-required="true" placeholder="Obligatorio: explica la diferencia" value="${esc(motivoVigente(p))}">` +
        `<span class="contador" data-c="${i}">${esc(motivoVigente(p).length)}/${TOPE_MOTIVO}</span></td></tr>`;
    })}
    </table></div>${navTodos(botonOtroFolio())}`;
  if(n===4) return `<h2>Conteo en anaquel</h2><p class="hint">Lo hace el verificador, por separado de quien recibió la mercancía. Las cantidades esperadas no se muestran para que el conteo sea independiente. Cuenta la existencia de cada código <strong>dividida por ubicación</strong>: las piezas del <strong>Piso de Ventas (PV)</strong> y las de la <strong>Bodega (BR)</strong>; el total se suma solo. El verificador se asigna solo con tu sesión.
    Si quieres, agrega un <strong>comentario por artículo</strong> con el ícono <span class="ico-com" aria-hidden="true">💬</span> (máximo ${TOPE_COMENTARIO} caracteres).</p>
    <div class="grid"><label>Verificador<input value="${esc((usuario&&usuario.email)||A.verificador||"")}" readonly aria-readonly="true" title="Se asigna solo con tu sesión"></label></div>
    ${bloqueCronoHTML()}
    <div class="tw"><table><caption class="sr">Conteo en anaquel por partida (PV y BR)</caption><tr><th scope="col">Código</th><th scope="col">Descripción</th><th scope="col" class="n">PV · Piso de Ventas</th><th scope="col" class="n">BR · Bodega</th><th scope="col" class="n">Total real</th><th scope="col"><span class="sr">Comentario del artículo</span></th></tr>
    ${filas((p,i)=>{
      const tiene = tieneComentario(p);
      return `<tr><td>${esc(p.codigo)}</td><td>${esc(p.desc)}</td>` +
        `<td class="n"><input type="number" min="0" step="1" data-i="${i}" data-k="realPV" aria-label="Existencia en Piso de Ventas de la partida ${i+1}" value="${esc(p.realPV)}"></td>` +
        `<td class="n"><input type="number" min="0" step="1" data-i="${i}" data-k="realBR" aria-label="Existencia en Bodega de la partida ${i+1}" value="${esc(p.realBR)}"></td>` +
        `<td class="n" data-t="${i}">${p.real===""?"":esc(p.real)}</td>` +
        /* Ícono DISCRETO: un 💬 pequeño que abre el PANEL del comentario. Si ya hay
           comentario guardado, se marca con un punto (aria-label lo dice). */
        `<td class="td-com"><button type="button" class="ico-com ${tiene?"on":""}" data-com="${i}" aria-expanded="${comAbierto===i?"true":"false"}" aria-controls="com-panel" title="${tiene?"Ver o editar el comentario":"Agregar un comentario"}">💬<span class="sr">${tiene?"Comentario guardado":"Sin comentario"}</span></button></td></tr>`;
    })}
    </table></div>
    ${panelComentario()}
    ${navTodos(botonOtroFolio())}`;
  /* n===5 es AHORA la pantalla de hallazgos: el antiguo paso de captura de SICAR
     desapareció, así que no hay ningún bloque intermedio que devolver aquí. */
  const r=resumen([A]);
  return `<h2>Hallazgos de la auditoría</h2><p class="hint">Folio ${esc(A.folio)} · ${esc(A.proveedor)} · ${esc(A.email||A.encargado||"")} · ${esc(A.fecha)}</p>
    <div class="kpis">
      <div class="kpi"><span>Tiempo en Paso 3</span><strong id="cronoP3">${esc(tiempoPaso(A, 3))}</strong></div>
      <div class="kpi"><span>Tiempo en Paso 4</span><strong id="cronoP4">${esc(tiempoPaso(A, 4))}</strong></div>
      <div class="kpi"><span>Tiempo total del folio</span><strong id="cronoTotal">${esc(tiempoTotal(A))}</strong></div>
      <div class="kpi"><span>Partidas revisadas</span><strong>${r.part}</strong></div>
      <div class="kpi ${r.hall?"bad":"ok"}"><span>Con hallazgo</span><strong>${r.hall}</strong></div>
      <div class="kpi ${r.falt?"bad":"ok"}"><span>Piezas faltantes en recepción</span><strong>${r.falt}</strong></div>
      <div class="kpi"><span>Piezas sobrantes</span><strong>${r.sobr}</strong></div>
    </div>
    ${bloqueAjuste(r)}
    <div class="tw"><table><caption class="sr">Hallazgos y resultado por partida</caption><tr><th scope="col">Código</th><th scope="col">Descripción</th><th scope="col" class="n">Fact.</th><th scope="col" class="n">Recib.</th><th scope="col" class="n">Real PV</th><th scope="col" class="n">Real BR</th><th scope="col" class="n">Real total</th><th scope="col">Resultado</th><th scope="col">Incidencias y comentarios</th></tr>
    ${filas(p=>`<tr class="${resultado(p)==="Conforme"?"":"hall"}"><td>${esc(p.codigo)}</td><td>${esc(p.desc)}</td><td class="n">${esc(p.fact)}</td><td class="n">${esc(p.recib)}</td><td class="n">${p.realPV===""?"—":esc(p.realPV)}</td><td class="n">${p.realBR===""?"—":esc(p.realBR)}</td><td class="n">${esc(p.real)}</td><td>${resultado(p)}</td><td class="td-nota">${notaPartida(p)}</td></tr>`)}
    </table></div>
    <p class="hint">Puedes volver a cualquier paso con la barra de arriba o con <strong>Anterior</strong>: el avance se guarda tal como lo dejes.</p>
    <div class="bar"><button class="btn sec" data-go="4">Anterior</button><span class="row">${botonOtroFolio()}<button class="btn sec" id="compartir" title="Enviar el PDF sin descargarlo">Compartir PDF</button><button class="btn" id="pdf">Descargar PDF</button></span></div>`;
}

/* ===== Paso 4: panel del comentario por artículo =====
   POR QUÉ UN PANEL Y NO UN <input> DENTRO DE LA TABLA
   La versión anterior ponía un `<input>` de una línea dentro de una celda de 44 px
   (`td-com`). En un móvil eso deja un espacio mínima donde no se ve lo que se
   escribe, y el cuadro se cerraba solo: al abrirlo únicamente se cambiaba el
   atributo `hidden` del DOM, así que cualquier re-renderizado (el eco del
   autoguardado en onSnapshot, por ejemplo) lo hacía desaparecer y expulsaba el
   foco a media captura.

   Ahora la interfaz es un PANEL a todo el ancho con `<textarea rows="4">`, contador
   en vivo «X/300», fuente de 16 px (evita el zoom automático de iOS) y un botón
   explícito *Listo / Cerrar*. El estado `comAbierto` (índice de la partida) vive en
   memoria: el panel sobrevive a cualquier repintado y SOLO se cierra cuando el
   usuario pulsa el botón o cambia de paso/folio. */
let comAbierto = -1;

function panelComentario(){
  const p = partidasSeguras(A)[comAbierto];
  if(!p) return "";
  const texto = String(p.comentario||"");
  return `<div class="com-panel" id="com-panel" role="group" aria-labelledby="com-titulo">
    <h3 class="h-tight" id="com-titulo">Comentario del artículo${p.codigo?`: <span class="com-cod">${esc(p.codigo)}</span>`:""}</h3>
    <p class="hint mb-s">${p.desc?esc(p.desc):"Escribe la nota que quieras dejar de este artículo."}</p>
    <label class="sr" for="comTexto">Comentario del artículo</label>
    <textarea id="comTexto" rows="4" maxlength="${TOPE_COMENTARIO}" data-k="comentario" data-i="${comAbierto}" aria-describedby="comCuenta" placeholder="Comentario del artículo (opcional)">${esc(texto)}</textarea>
    <div class="com-pie">
      <span class="contador contador-com" id="comCuenta" role="status" aria-live="polite" aria-atomic="true" data-cc="${comAbierto}">${texto.length}/${TOPE_COMENTARIO}</span>
      <button type="button" class="btn" data-com-cerrar="1">Listo</button>
    </div>
  </div>`;
}

/* Abre/cierra el panel del comentario. Devuelve true si quedó abierto.
   El estado se guarda en `comAbierto` —no solo en el DOM— para que ningún
   re-renderizado lo cierre. */
function alternarComentario(i){
  const idx = Number(i);
  comAbierto = (comAbierto === idx) ? -1 : idx;
  return comAbierto >= 0;
}

/* Cierra el panel (botón Listo, cambio de paso, cambio de folio). */
function cerrarComentario(){
  const estaba = comAbierto >= 0;
  comAbierto = -1;
  const panel = document.getElementById("com-panel");
  if(panel && panel.parentNode) panel.parentNode.removeChild(panel);
  /* El ícono vuelve a su estado plegado. */
  document.querySelectorAll('[data-com]').forEach(b=>{
    if(b && b.setAttribute) b.setAttribute("aria-expanded", "false");
  });
  /* Al cerrar el panel, el campo ya no tiene el foco: se refresca la vista con
     los valores del modelo (incluido lo que haya llegado de otro dispositivo
     mientras el panel estaba abierto). */
  if(estaba) refrescarEnfocado();
  return estaba;
}

/* ¿Vale la pena guardar lo que hay en pantalla? Misma condición que usa el botón
   "Empezar otro folio": si el usuario no capturó NADA (la pantalla recién abierta,
   sin folio, sin proveedor y con la fila en blanco), no hay nada que guardar y no
   se le molesta con avisos ni con un botón que no haría nada.
   OJO: `linea` y `encargado` ya NO se capturan, así que no cuentan como avance
   (un documento VIEJO que los traiga sí tiene folio/proveedor, y por eso ya
   aparecería por esas otras señales). */
function hayAvance(a){
  if(!a) return false;
  if(String(a.folio||"").trim() || String(a.proveedor||"").trim()
     || String(a.verificador||"").trim()) return true;
  return partidasSeguras(a).some(p=>p && (p.codigo||p.desc||p.fact||p.recib||p.real));
}

/* Aviso de respaldo. Con el autoguardado encendido, el avance se conserva solo:
   una copia local queda al instante y la escritura remota se dispara con retardo.
   Por eso aquí NO se alarma con "se perderá el folio" (ya no es cierto). Solo se
   recuerda guardar cuando el documento todavía NO cumple el esquema (falta fecha,
   proveedor o folio): hasta entonces no hay nada definitivo que confirmar. */
function avisoSinGuardar(){
  if(huella(A) === A.hist) return "";
  if(guardable(A) || guardableBorrador(A))
    return `<span class="avisoAuto" title="Se guarda solo mientras capturas">Si cierras ahora, tu avance queda a salvo.</span>`;
  return `<span class="avisoAuto pend" title="El folio aún no se puede guardar">Aún sin guardar: completa fecha, proveedor y folio.</span>`;
}

/* Huella del avance capturado. Puede ser "optimista" (marcar algo como guardado
   que las reglas rechacen): en ese caso se pierde un aviso, nunca datos.
   En cambio, si dijera que NO hay cambios cuando sí los hay, el aviso de
   "sin guardar" se apagaría solo y el avance se perdería en silencio. */
function cronoHuella(c){
  const n = normalizarCrono(c);
  const activos = Object.keys(n.activos).sort().map(d => d + "@" + n.activos[d].ancla + ":" + n.activos[d].paso).join("|");
  const cierres = Object.keys(n.cierres).sort().map(d => d + "@" + n.cierres[d]).join("|");
  return [n.iniciadoEn||0, n.finEn||0, n.baseP3Ms, n.baseP4Ms, n.p3Ms, n.p4Ms,
    JSON.stringify(n.p3Tramos), JSON.stringify(n.p4Tramos), activos, cierres,
    n.tramo ? n.tramo.ancla + ":" + n.tramo.paso : ""].join(",");
}

function huella(a){
  return [a && a.folio, a && a.fecha, a && a.proveedor, a && a.email,
          a && a.verificador, a && a.paso, a && a.finalizadoEn,
          /* Se incluyen los campos de la partida (ya sin `sicar`): si se dejara
             fuera alguno, capturarlo no cambiaría la huella y el aviso de
             "sin guardar" no aparecería (y el usuario perdería el dato al salir).
             `motivo` y `comentario` entran también: son datos que el usuario
             escribe y deben disparar el autoguardado como cualquier otro.
             El `pid` entra también: fusionar por partida puede reordenar o anexar
             filas del otro usuario y eso debe contar como un cambio que guardar. */
          partidasSeguras(a).map(p=>[p&&p.pid,p&&p.codigo,p&&p.desc,p&&p.fact,p&&p.recib,p&&p.realPV,p&&p.realBR,p&&p.real,p&&p.motivo,p&&p.comentario].join("\u0001")).join("\u0002"),
          /* CRONÓMETRO (Fase 2): entra en la huella SOLO su estado ALMACENADO
             (inicio, fin, acumulados cerrados y tramo). NO incluye el tiempo que
             corre en vivo: así el refresco visual cada segundo NO cambia la
             huella y NO dispara autoguardado ni entradas de auditoría. Sí cambia
             cuando de verdad hay que guardar (inicio, fin, cambio/cierre de tramo). */
          cronoHuella(a && a.crono)
         ].join("\u0000");
}

/* Botón para abrir OTRO folio sin perder el que está en pantalla. Sirve tanto
   para la factura que llegó con XML/PDF como para la captura MANUAL: en ambos
   casos el folio ya escrito es el que se guarda y queda en el historial.
   NO se exige el documento completo (guardable()): eso era precisamente lo que
   dejaba folios sin ninguna forma de guardarlos. Basta el borrador, porque cada
   folio se guarda con su propio id y así se pueden llevar varios a la vez. */
function botonOtroFolio(){
  if(!hayAvance(A)) return "";
  /* Cuando ya hay folio escrito, el texto lo nombra: en la captura manual el
     encargado teclea varios folios seguidos y así confirma cuál se está guardando. */
  const f = String(A.folio||"").trim();
  return `<button class="btn sec" id="nuevoFolio" title="Guarda este folio en el historial como En captura y abre el siguiente">Empezar otro folio${f?` después de ${esc(f)}`:""}</button>`;
}

/* Diálogo con las salidas reales del encargado: dejar el folio actual a medias
   (queda en el historial) o retomar el que se quedó pendiente. Se usa <dialog>
   nativo en vez de confirm(): ahí solo caben dos botones y aquí se ofrecen hasta
   TRES caminos, y además el texto admite formato.
   Con varias facturas capturadas A MANO, el camino habitual es "Guardar y empezar
   otro": se teclea el folio de la siguiente sin salir de la pantalla. */
function elegirFolio(folioActual, pendiente, avance){
  return new Promise(resolver=>{
    const d = document.createElement("dialog");
    d.className = "dlg";
    d.innerHTML = `
      <h2>Empezar otro folio</h2>
      <p class="hint">${avance && folioActual ? `El folio <strong>${esc(folioActual)}</strong> está en pantalla.` : "El folio en pantalla ya se guardó."}</p>
      ${avance ? `<p>Se guarda tal como va y queda en el historial como <strong>En captura</strong>.
        Lo retomas cuando quieras con <strong>Reanudar</strong>: no se pierde nada y no hay que terminarlo ahora.
        Es el camino normal cuando llegan <strong>varias facturas capturadas a mano</strong>.</p>` : ""}
      <div class="bar">
        <button class="btn sec" data-x="cancelar">Mejor lo termino ahora</button>
        ${avance ? `<button class="btn sec" data-x="${pendiente ? "guardarPendiente" : "guardar"}">${pendiente ? "Guardar y seguir con el pendiente" : "Guardar y empezar otro"}</button>` : ""}
        ${pendiente ? `<button class="btn" data-x="retomar">Retomar ${esc(pendiente.folio||"el folio pendiente")}</button>` : ""}
        ${avance ? `<button class="btn" data-x="nuevo">Empezar uno nuevo en blanco</button>` : ""}
      </div>
      ${pendiente && pendiente.folio ? `<p class="hint">Pendiente en el servidor: <strong>${esc(pendiente.folio)}</strong> · ${esc(pendiente.proveedor||"sin proveedor")} · Paso ${esc(String(pendiente.paso||1))}</p>` : ""}
      ${pendiente && !avance ? `<p class="hint">También puedes empezar un folio en blanco desde <strong>Auditoría del día</strong>.</p>` : ""}`;
    document.body.appendChild(d);
    /* Un clic fuera del diálogo devuelve cancelar: nunca debe quedar la pantalla
       bloqueada esperando una decisión. */
    d.addEventListener("click", ev=>{ if(ev.target === d) resolver(cerrar(d, "cancelar")); });
    d.addEventListener("click", ev=>{
      const b = ev.target.closest && ev.target.closest("button[data-x]");
      if(!b) return;
      resolver(cerrar(d, b.dataset.x));
    });
    d.showModal();
  });
}
function cerrar(d, r){ try{ d.close(); }catch(err){} d.remove(); return r; }

/* Guarda el folio en pantalla y busca el borrador más antiguo que quedó a medias.
   Solo se consulta Firestore si hace falta (el historial ya trae la lista).
   Devuelve true si conviene que el usuario decida: hay algo en pantalla sin
   guardar, o hay otro folio "En captura" esperando a ser retomado. */
async function otroFolio(){
  const avance = hayAvance(A);
  /* `reabrible` filtra los documentos que de verdad se pueden retomar: los que
     tienen folio/proveedor/fecha y al menos una partida con código. Sin ese filtro
     aparecerían borradores inútiles (una fila vacía, sin folio que mostrar). */
  const reabrible = a=>a && a.id!==A.id && !completa(a) && (a.folio||a.proveedor||a.fecha)
    && String(a.paso||"").trim() && partidasSeguras(a).some(p=>p && (p.codigo||p.desc||p.fact));
  let lista = window._list;
  if(!Array.isArray(lista) || !lista.length){
    try{ lista = await store.all(); }catch(err){ lista = window._list; }
  }
  const pendiente = (Array.isArray(lista)?lista:[]).filter(reabrible)
    .sort((a,b)=>(a.actualizado||a.creado||0)-(b.actualizado||b.creado||0))[0] || null;
  /* Se recuerda cuál se ofreció retomar: con varios folios pendientes, el diálogo
     y el manejador del clic tienen que hablar del MISMO documento. */
  window._folioPendiente = pendiente ? pendiente.id : null;
  if(!avance && !pendiente) return false;
  return elegirFolio(avance ? A.folio : "", pendiente, avance);
}

/* Pone en pantalla un documento ya guardado. Se usa desde el historial
   (data-open) y desde el diálogo de "Empezar otro folio", para que el folio se
   retome EXACTAMENTE donde quedó: antes siempre abría en el Paso 1 aunque el
   documento estuviera capturado hasta el Paso 4. */
function elegirAbierto(a){
  if(!a){ msg="Esa auditoría ya no existe. Actualiza el historial."; return renderHist(); }
  /* Se abre otro folio: el panel del comentario del anterior se cierra. */
  cerrarComentario();
  A = normalizar(JSON.parse(JSON.stringify(a)));
  vista = "nueva";
  const p = Math.min(ULTIMO, Math.max(1, Math.trunc(num(A.paso))||1));
  A.paso = p;
  /* Se recuerda el documento del servidor tal como llegó: sirve para detectar un
     vaciado destructivo (folio y proveedor vacíos a la vez) antes de escribir.
     También es la BASE confirmada para la fusión de pantalla: el primer eco de la
     escucha (idéntico) no se muestra como cambio de otro dispositivo. */
  A._remoto = JSON.parse(JSON.stringify(a));
  A._base = JSON.parse(JSON.stringify(a));
  /* Todo lo que venga del servidor está ya a salvo: la huella parte de aquí para
     que el autoguardado no reescriba lo mismo ni dispare un aviso de cambios. */
  A.hist = huella(A);
  msg = p>1
    ? `Folio ${A.folio||"sin folio"} reabierto: continúa en el Paso ${p}, donde lo dejaste.`
    : `Folio ${A.folio||"sin folio"} reabierto.`;
  /* Se empieza a escuchar el documento: si OTRO dispositivo lo edita o lo ELIMINA,
     la pantalla se entera en vivo (ver suscribirFolio()). */
  suscribirFolio(A.id);
  /* Si el documento que se acaba de abrir no existe (lo eliminaron mientras el
     historial estaba en pantalla), la escucha lo acaba de detectar: se limpia el
     bloqueo del folio ANTERIOR para dejar solo el estado del folio escuchado. */
  if(folioDesconocido && !encontrado){ encontrado = false; }
  return render();
}

/* ===== Trabajo simultáneo: escucha en vivo del folio EN PANTALLA =====
   Con la fusión por transacción (store.save()) ya no se pierde el trabajo del otro,
   pero sin esto el usuario de este dispositivo seguiría viendo datos viejos hasta
   recargar. onSnapshot avisa al instante de los cambios remotos.
   La escucha se abre para TODO folio en pantalla (nuevo desde su primer guardado,
   reabierto desde el Historial o recuperado de un borrador): ver render().

   Regla de oro: NUNCA se pisa lo que el usuario está tecleando. Si aquí hay
   cambios sin guardar (o una escritura en curso), el documento remoto se FUSIONA
   en pantalla (fusionarPantalla) y se pinta SOLO campo por campo, sin tocar el que
   tiene el cursor. El guardado local, al fusionar, incorpora lo del otro igual. */
let _folioId = null;        /* id del folio escuchado (null = ninguno) */
let _cancelarFolio = null;  /* función para cancelar la escucha anterior */
let folioDesconocido = false; /* el folio escuchado todavía NO existe en el servidor
                                 (recién abierto, sin primer guardado): si de pronto
                                 existe, es que otro dispositivo lo creó. */
let folioRemoto = null;     /* último documento recibido del servidor */

/* ¿El folio en pantalla ya está al día con el servidor (nada pendiente de aquí)?
   Se conserva como utilidad pública de la escucha en vivo; la decisión de repintar
   completo o solo campo por campo está en `hayPendienteLocal()`/`aplicarRemoto()`. */
function puedoPisar(){
  if(vista !== "nueva") return false;
  if(autoguardando) return false;
  return !hayPendienteLocal(A);
}
/* La escucha en vivo la usa (para comprobar "pantalla en paz" antes de adoptar
   el eco) y las pruebas la invocan desde el vm; el `void` evita que eslint la
   marque como declarada y nunca usada dentro de este archivo. */
void puedoPisar;

/* ¿El usuario tiene un CAMPO ABIERTO/ENFOCADO mientras captura? Se usa como
   salvaguarda del repintado: si alguien está escribiendo (el comentario del
   Paso 4, el motivo del Paso 3 o cualquier cantidad) no se puede reconstruir
   `#app.innerHTML` porque se cerraría la caja abierta y se perdería el foco.
   El contenido remoto SÍ se actualiza (ver aplicarRemoto/pintarCamposFusionados):
   solo el campo con el cursor se deja para cuando pierda el foco. */
function campoEnfocado(){
  if(comAbierto >= 0) return true;
  try{
    const el = document.activeElement;
    if(!el || !el.dataset) return false;
    /* Campos de partida (data-i numérico) y de cabecera (data-i="c"). */
    return el.dataset.k !== undefined || el.id === "comTexto";
  }catch(err){ return false; }
}

/* ¿Hay ALGO tecleado aquí que todavía no está confirmado en el servidor? True si
   la pantalla difiere de la BASE confirmada (lo último que el servidor devolvió) o
   si hay campos marcados (`_m`) sin confirmar. Un campo que solo TIENE el foco y
   NO se ha modificado (el usuario pasó con Tab o abrió el panel del comentario)
   NO cuenta como pendiente: lo que llegue de otro dispositivo debe verse en ese
   campo, aunque el foco esté en él (y al salir, el valor queda como se ve).
   Esto es lo que garantiza que nunca se vuelva a guardar un valor viejo que solo
   estaba en pantalla. Se usa como salvaguarda del repintado. */
function hayPendienteLocal(a){
  a = a || A;
  if(!a) return false;
  if(autoguardando) return true;
  const base = a._base || null;
  if(base){
    if(huella(a) !== huella(base)) return true;
  }else if(huella(a) !== a.hist){
    return true;
  }
  const pend = marcasPendientes(a, base);
  if(pend.cabecera && pend.cabecera.length) return true;
  return Object.keys(pend.partidas || {}).length > 0;
}

/* Marca de un sello de Firestore, para comparar dos documentos sin depender del
   tipo (Timestamp, número o Date). Se usa para no repetir el mismo aviso. */
function marcaSello(d){
  const v = (d && d.actualizadoEn) || (d && d.actualizado);
  if(v == null) return 0;
  if(typeof v === "number") return v;
  if(typeof v.toMillis === "function") return v.toMillis();
  if(v instanceof Date) return v.getTime();
  if(typeof v.seconds === "number") return v.seconds * 1000;
  /* Sellos en texto (ISO o cualquier cadena de una prueba/servidor): se comparan tal
     cual. Devolver 0 haría pasar por "mismo sello" dos documentos distintos y el
     aviso de edición ajena no se pintaría nunca. */
  return String(v);
}

/* ¿Este cambio remoto lo hizo OTRO DISPOSITIVO? Se compara el identificador
   INTERNO del dispositivo que guardó (`dispositivoId`, campo normal del documento)
   con el de este navegador. NO se compara el correo: todas las personas usan la
   misma cuenta, así que el correo de cualquier guardado es el mismo.
   · Folios viejos SIN `dispositivoId`: no se puede atribuir a este dispositivo,
     así que se tratan como "de otro" (si el contenido es distinto, se avisa). */
function esDeOtro(d){
  const disp = dispositivoDe(d);
  if(!disp) return true;
  return disp !== idDispositivo();
}

function indicarRemoto(d){
  /* Todas las personas comparten la cuenta: el aviso NO nombra a nadie, dice que
     el cambio vino de otro dispositivo. Es transitorio y no repinta #app. */
  void d;
  avisoRemotoTemporal(AVISO_OTRO_DISPOSITIVO);
}

/* Pinta EN PANTALLA lo que quedó tras fusionar con un documento remoto, SIN
   reconstruir #app: solo cambia el `value` de los campos que NO están enfocados
   (el que tiene el cursor/teclado no se toca nunca) y refresca las celdas
   derivadas (real, diferencia, motivo, íconos, barra de avance, botón). Así el
   cambio del otro dispositivo se ve al instante sin perder foco ni cursor. */
function pintarCamposFusionados(){
  if(vista !== "nueva") return;
  const activo = (()=>{ try{ return document.activeElement; }catch(err){ return null; } })();
  const esActivo = (el)=> !!(el && activo && (el === activo || (el.contains && activo.contains && el.contains(activo))));
  const ponValor = (el, v)=>{
    if(!el || esActivo(el)) return;
    const s = v == null ? "" : String(v);
    if(el.value !== s) el.value = s;
  };
  CAMPOS_CABECERA.forEach(k=>{
    ponValor(document.querySelector(`[data-i="c"][data-k="${k}"]`), A[k]);
  });
  partidasSeguras(A).forEach((p,i)=>{
    CAMPOS_MARCA.partida.forEach(k=>{
      const el = document.querySelector(`[data-i="${i}"][data-k="${k}"]`);
      if(!el) return;
      ponValor(el, k === "motivo" ? motivoVigente(p) : p[k]);
    });
    const celdaReal = document.querySelector(`[data-t="${i}"]`);
    if(celdaReal) celdaReal.textContent = p.real === "" ? "" : p.real;
    const celdaDif = document.querySelector(`[data-d="${i}"]`);
    if(celdaDif) celdaDif.innerHTML = p.recib === "" ? "" : `<span class="${cls(dR(p))}">${fmt(dR(p))}</span>`;
    const celdaMotivo = document.querySelector(`[data-m="${i}"]`);
    const dif = motivoVisible(p);
    if(celdaMotivo) celdaMotivo.hidden = !dif;
    const inpMotivo = document.querySelector(`[data-i="${i}"][data-k="motivo"]`);
    if(inpMotivo){
      ponValor(inpMotivo, motivoVigente(p));
      if(dif) inpMotivo.setAttribute("aria-required", "true");
    }
    const ico = document.querySelector(`[data-com="${i}"]`);
    if(ico) ico.classList.toggle("on", tieneComentario(p));
    const contMot = document.querySelector(`[data-c="${i}"]`);
    if(contMot) contMot.textContent = String(motivoVigente(p)).length + "/" + TOPE_MOTIVO;
    const contCom = document.querySelector(`[data-cc="${i}"]`);
    if(contCom) contCom.textContent = String(p.comentario || "").length + "/" + TOPE_COMENTARIO;
  });
  const com = document.getElementById("comTexto");
  if(com && comAbierto >= 0 && comAbierto < partidasSeguras(A).length){
    const p = partidasSeguras(A)[comAbierto];
    const vigente = p ? String(p.comentario || "") : "";
    if(!esActivo(com) && com.value !== vigente) com.value = vigente;
    const cc = document.getElementById("comCuenta");
    if(cc) cc.textContent = String(com.value || "").length + "/" + TOPE_COMENTARIO;
  }
  const s = document.getElementById("sig");
  if(s) s.disabled = !pasos[A.paso-1].ok(A);
  actualizarBarraAvance();
  pintarCronoTiempo();
  actualizarIndicador();
}

/* Aplica a la pantalla de captura un documento REMOTO que NO es eco de lo que ya
   estaba confirmado aquí:
     1) fusionarPantalla(): se ve lo del otro dispositivo y lo tecleado aquí que
        aún no está confirmado NO se pierde;
     2) la BASE pasa a ser el remoto y `hist` su huella: lo confirmado no cuenta
        como "cambio sin guardar";
     3) se pinta: con foco o con campos pendientes se actualiza campo por campo
        (pintarCamposFusionados) y el campo con el cursor no se toca; si no hay
        foco ni pendientes, render() completo;
     4) aviso transitorio "Actualizado desde otro dispositivo" (sin `msg` que
        reconstruya #app ni mueva el foco). */
function aplicarRemoto(d){
  const antesHuella = huella(A);
  const stepAntes = A.paso;
  const remoto = normalizar(JSON.parse(JSON.stringify(d)));
  const base = A._base || null;
  const enfocado = campoEnfocado();
  /* Con un campo abierto (o el panel del comentario) NO se cambia de paso: eso
     reconstruiría la pantalla y cerraría lo que se está escribiendo. Tampoco se
     cambia de paso si hay cambios propios sin confirmar: la pantalla se quedaría
     en otro paso con lo tecleado "a medias". El paso del otro se verá al salir
     del campo o cuando se guarde lo de aquí. */
  const hayPendAntes = hayPendienteLocal(A);
  const fusionado = fusionarPantalla(remoto, A, base, { por: (usuario && usuario.email) || "", en: Date.now(), dispositivo: idDispositivo(), pasoFijo: (enfocado || hayPendAntes) ? A.paso : null });
  /* El sello del SERVIDOR manda: al guardar, fusionar() verá el remoto más nuevo. */
  fusionado.actualizadoEn = d && d.actualizadoEn;
  fusionado.actualizado = d && d.actualizado;
  fusionado.actualizadoPor = d && d.actualizadoPor;
  fusionado.rev = remoto.rev;
  if(remoto.id) fusionado.id = remoto.id;
  if(remoto.uid) fusionado.uid = remoto.uid;
  if(remoto.email) fusionado.email = remoto.email;
  if(remoto.creado) fusionado.creado = remoto.creado;
  /* Estado interno: marcas propias y foto del servidor confirmada. */
  fusionado._m = A._m;
  fusionado._fb = A._fb;
  fusionado._remoto = JSON.parse(JSON.stringify(d));
  fusionado._base = JSON.parse(JSON.stringify(remoto));
  const deOtro = esDeOtro(d);
  /* `hayPend`: ¿queda algo tecleado aquí sin confirmar DESPUÉS de fusionar? Un
     campo que solo tiene el foco NO es pendiente (no se tocó): el valor remoto se
     muestra en el modelo y, si el campo está enfocado, se pinta al salir de él
     (ver `refrescarEnfocado`). */
  A = fusionado;
  A.hist = huella(remoto);
  folioRemoto = d;
  /* CRONÓMETRO: lo del otro dispositivo (inicio/fin, intervalos cerrados y sus
     sesiones activas) ya llegó fusionado en `fusionado.crono` (fusionarPantalla).
     La sesión PROPIA no se toca (fusionarCrono con `dispositivo` = el mío). Aquí
     se re-aplica la regla local por si el folio ya está terminado y se refresca el
     texto. Si cambió de verdad, `hayPendienteLocal()` (por huella) hará que el
     autoguardado lo suba; el refresco solo pinta. */
  actualizarCrono();
  const hayPend = hayPendienteLocal(A);
  const cambiaAlgo = antesHuella !== huella(remoto) || stepAntes !== remoto.paso;
  /* VISTA PREVIA DEL XML PROTEGIDA: mientras el Paso 1 muestra la extracción
     pendiente en `#facturaMsg` esperando el clic en `#aplicarFact`, un `render()`
     completo reconstruiría #app y BORRARÍA esa vista previa (y el botón para
     aplicarla). En ese caso nunca se repinta la pantalla completa: el remoto ya
     quedó en el modelo `A` (fusionado) y solo se refrescan los campos sueltos
     que no tienen el cursor, si la vista previa no estaba en otro paso. */
  if(!enfocado && !hayPend && !facturaPendiente){
    render();
  }else{
    pintarCamposFusionados();
  }
  if(deOtro && cambiaAlgo) indicarRemoto(d);
  if(!hayPend && autoguardadoTimer){ clearTimeout(autoguardadoTimer); autoguardadoTimer = null; }
  actualizarIndicador();
}

/* El campo que TIENE el cursor no se sobrescribe mientras se escribe. Si mientras
   está enfocado llegó un valor de otro dispositivo (que ya se muestra en los demás
   campos y está en el modelo `A`), esto lo pinta EN CUANTO el campo deja de ser el
   activo (al salir de él con Tab o clic, al cambiar de paso o al cerrar el panel
   del comentario). Se llama en los eventos `focusout`/`change` y al cerrar el
   panel, así que lo que se ve al salir es exactamente lo que está en `A` — y al
   guardar nunca se reenvía el valor viejo que solo estaba en pantalla. */
function refrescarEnfocado(){
  if(vista !== "nueva" || !A) return;
  const activo = (()=>{ try{ return document.activeElement; }catch(err){ return null; } })();
  const esActivo = (el)=> !!(el && activo && (el === activo || (el.contains && activo.contains && el.contains(activo))));
  const ponValor = (el, v)=>{
    if(!el || esActivo(el)) return;
    const s = v == null ? "" : String(v);
    if(el.value !== s) el.value = s;
  };
  CAMPOS_CABECERA.forEach(k=>{
    ponValor(document.querySelector(`[data-i="c"][data-k="${k}"]`), A[k]);
  });
  partidasSeguras(A).forEach((p,i)=>{
    CAMPOS_MARCA.partida.forEach(k=>{
      const el = document.querySelector(`[data-i="${i}"][data-k="${k}"]`);
      if(!el) return;
      ponValor(el, k === "motivo" ? motivoVigente(p) : p[k]);
    });
  });
  const com = document.getElementById("comTexto");
  if(com && comAbierto >= 0 && comAbierto < partidasSeguras(A).length){
    const p = partidasSeguras(A)[comAbierto];
    if(!esActivo(com)) ponValor(com, p ? p.comentario : "");
  }
}

function suscribirFolio(id){
  if(!cloud || !usuario) return;
  if(_folioId === id && _cancelarFolio) return;  /* ya se está escuchando ese folio */
  desuscribirFolio();
  _folioId = id;
  _cancelarFolio = onSnapshot(doc(db,COL,id), snap=>{
    /* Documento INEXISTENTE. Ya no se ignora en silencio: si este cliente sabía que
       el folio existía (lo guardó o la propia escucha lo confirmó), entonces lo
       ELIMINARON desde otro dispositivo → aviso fijo y fin del autoguardado. Un
       folio NUEVO que aún no se ha guardado también da "no existe", pero ahí no hay
       nada eliminado: solo se recuerda el estado. */
    if(!snap.exists()){
      if(A && A._fb) marcarFolioBorrado();
      else if(!folioRemoto) folioDesconocido = true;
      return;
    }
    if(_folioId !== id) return;                 /* escucha vieja: ya se canceló */
    const d = snap.data();
    folioDesconocido = false;
    const remoto = normalizar(JSON.parse(JSON.stringify(d)));
    const dispRem = dispositivoDe(remoto);
    const basePrevia = A._base || null;
    /* ¿Es el MISMO documento que ya confirmamos como base? Es el ECO de nuestro
       propio guardado (o un reenvío del SDK): no se repinta, no se avisa y NO se
       ejecuta aplicarRemoto(). Por qué NO se compara el sello: después de guardar(),
       `A._base.actualizadoEn` es el sentinela `serverTimestamp()` (se clona como
       `{}` → `[object Object]`), mientras que el snapshot ya trae el Timestamp real
       del servidor; los sellos nunca coinciden y el eco se tomaba por un cambio
       ajeno. Se compara la HUELLA (el contenido, que sí es idéntico) + que el
       documento lo haya sellado ESTE dispositivo (`dispositivoId` propio).
       Al reconocer el eco se actualiza SILENCIOSAMENTE la base con el documento del
       servidor (con su sello real), para que la siguiente comparación ya tenga el
       sello bueno y el estado de "base confirmada" quede al día. */
    if(basePrevia && huella(remoto) === huella(basePrevia) && dispRem && dispRem === dispositivoDe(basePrevia)){
      A._base = JSON.parse(JSON.stringify(remoto));
      A._remoto = JSON.parse(JSON.stringify(d));
      folioRemoto = d;
      folioDesconocido = false;
      if(!hayPendienteLocal(A) && autoguardadoTimer){ clearTimeout(autoguardadoTimer); autoguardadoTimer = null; }
      return;
    }
    /* Reenvío idéntico del último remoto ya aplicado: nada nuevo que mostrar. La
       igualdad se decide por CONTENIDO (huella); el sello solo se usa cuando ambos
       documentos lo traen de verdad (no un sentinela sin sello). */
    if(folioRemoto && dispRem === dispositivoDe(folioRemoto)
       && huella(remoto) === huella(normalizar(folioRemoto)) && basePrevia && huella(remoto) === huella(basePrevia)){
      A._base = JSON.parse(JSON.stringify(remoto));
      A._remoto = JSON.parse(JSON.stringify(d));
      return;
    }
    aplicarRemoto(d);
  }, err=>{
    /* Un fallo de la escucha (red, permisos) no debe romper la captura: la app
       sigue funcionando con el guardado por transacción. */
    void err;
  });
}

/* Cancela la escucha al cerrar el folio, cerrar sesión o abrir otro. */
function desuscribirFolio(){
  if(_cancelarFolio){ try{ _cancelarFolio(); }catch(err){} }
  _cancelarFolio = null; _folioId = null; folioRemoto = null; folioDesconocido = false;
  limpiarAvisoRemoto();
  /* La escucha del Historial se corta junto con la del folio: quien llega aquí
     (salir del Historial, cerrar sesión, abrir un folio) ya no lo necesita. */
  cortarHistorial();
  /* El bloqueo por "folio eliminado" es de ESTE folio: al cerrarlo se olvida (el
     respaldo local ya quedó guardado y no se descarta nunca solo). */
  if(encontrado){ encontrado = false; rechazoGuardado = ""; if(autoguardadoMsg === AVISO_FOLIO_BORRADO) autoguardadoMsg = ""; }
}

/* El folio escuchado (o recién guardado) NO existe en el servidor: lo eliminaron
   desde otro dispositivo. Se deja un aviso FIJO y se DETIENE el autoguardado de
   este folio: recrearlo desharía el borrado del otro y crearía dos documentos para
   la misma evidencia. La copia local NO se toca (el trabajo no se pierde) y no hay
   bucle: no se reintenta la escritura. Se idempotente: el aviso se pone una vez. */
function marcarFolioBorrado(){
  encontrado = true;
  rechazoGuardado = AVISO_FOLIO_BORRADO;
  autoguardadoMsg = AVISO_FOLIO_BORRADO;
  if(autoguardadoTimer){ clearTimeout(autoguardadoTimer); autoguardadoTimer = null; }
  respaldoLocal();                     /* el avance queda a salvo en este dispositivo */
  actualizarIndicador();
  /* Se repinta sin tocar el foco: el aviso también va en la barra del paso, así
     aparece aunque la pantalla no tenga el indicador de guardado a la vista. */
  if(vista === "nueva" && !autoguardando) render();
}

/* ===== Historial en vivo =====
   Antes el Historial se pintaba con getDocs (una sola lectura): si otro dispositivo
   creaba, cambiaba o borraba un folio, la tabla no se enteraba hasta recargar.
   Ahora, mientras el Historial esté en pantalla, se escucha la COLECCIÓN con
   onSnapshot. Cuando llega un cambio real se reemplaza `window._list` y se repinta
   SOLO el cuerpo de la tabla (`window._histPintar`) con el TEXTO QUE HAYA EN EL
   BUSCADOR: el input no se reconstruye, así que conserva texto, foco y cursor.
   Los folios vencidos siguen yéndose al instante (misma purga de siempre). */
let _cancelarHist = null;
function cortarHistorial(){
  if(_cancelarHist){ try{ _cancelarHist(); }catch(err){} }
  _cancelarHist = null;
}
function vigilarHistorial(){
  if(!cloud || !usuario) return;
  cortarHistorial();
  _cancelarHist = onSnapshot(collection(db, COL), snap=>{
    if(vista !== "hist") return;
    const pintar = window._histPintar;
    if(typeof pintar !== "function") return;
    let lista = snap.docs.map(d=>d.data());
    /* Si llegó un folio vencido (o se lee uno al vuelo), se va al instante igual
       que en renderHist: se elimina del servidor y de la lista. La purga no se
       espera para pintar; si falla, el folio reaparece en el siguiente evento. */
    const ahora = Date.now();
    const { vencidos } = separarVencidos(lista, ahora);
    if(vencidos.length){
      const idsV = new Set(vencidos.map(a=>a.id));
      lista = lista.filter(a=>!idsV.has(a.id));
      borrarVencidos(vencidos, ahora).catch(()=>{});
    }
    lista = lista.sort((a,b)=>(b.fecha+b.creado).toString().localeCompare((a.fecha+a.creado).toString()));
    window._list = lista;
    window._histLista = lista;
    /* El texto que está escrito en el buscador: se respeta tal cual. */
    const inp = document.getElementById("buscarHist");
    pintar(inp && typeof inp.value === "string" ? inp.value : "");
  }, ()=>{
    /* Un fallo de la escucha no rompe el Historial ya pintado: el botón de
       recargar / volver a entrar sigue funcionando igual. */
  });
}

/* Bloque de totales para ajustar inventario.
   Se muestra el conteo total de Recibidos + Real, pero SOLO se presenta como
   cifra utilizable para ajuste si Dif. recep. no tiene diferencias. */
function bloqueAjuste(r){
  const filasTot = `<div class="tw"><table>
      <caption class="sr">Totales de la auditoría en piezas</caption>
      <tr><th scope="col">Concepto</th><th scope="col" class="n">Piezas</th></tr>
      <tr><td>Total facturado</td><td class="n">${r.fact}</td></tr>
      <tr><td>Total recibido</td><td class="n">${r.recib}</td></tr>
      <tr><td>Real en Piso de Ventas (PV)</td><td class="n">${r.realPV}</td></tr>
      <tr><td>Real en Bodega (BR)</td><td class="n">${r.realBR}</td></tr>
      <tr><td>Total real en anaquel (PV + BR)</td><td class="n">${r.real}</td></tr>
      <tr><td><strong>Recibido + Real (conteo total)</strong></td><td class="n"><strong>${r.totalAjuste}</strong></td></tr>
    </table></div>`;
  if(r.recepcionConforme){
    return `<div class="card v-ok">
      <h2>Conteo total para ajuste de inventario</h2>
      <p class="hint">La recepción fue <strong>conforme</strong>: Dif. recep. no presenta diferencias
      (sin faltantes ni sobrantes), por lo que el conteo es confiable como base del ajuste.</p>
      <div class="kpis">
        <div class="kpi ok"><span>Recibidos</span><strong>${r.recib}</strong></div>
        <div class="kpi ok"><span>+ Real</span><strong>${r.real}</strong></div>
        <div class="kpi ok"><span>Total para ajustar</span><strong>${r.totalAjuste}</strong></div>
      </div>
      ${filasTot}
      <p class="hint">Ajuste sugerido: fijar la existencia en <strong>${r.totalAjuste}</strong> piezas
      (real + recibido).</p>
    </div>`;
  }
  return `<div class="card v-bad">
    <h2>Conteo total no utilizable para ajuste</h2>
    <p class="hint">Dif. recep. <strong>sí tiene diferencias</strong>
    (faltantes: ${r.falt}, sobrantes: ${r.sobr}), así que lo recibido no cuadra con la factura
    y la suma <strong>no debe usarse</strong> para mover existencias hasta que se aclare la recepción.</p>
    ${filasTot}
    <p class="hint">Solo informativo. Resuelve primero la diferencia de recepción para que el conteo
    sea válido como ajuste.</p>
  </div>`;
}

async function renderHist(){
  /* Toda la vista depende de esta lectura. Si fallaba (reglas, red, sesión),
     la excepción escapaba y la pantalla quedaba sin pintar: parecía que no
     había nada guardado. Ahora se informa la causa real. */
  let list;
  try{
    list = await store.all();
  }catch(err){
    $("#app").innerHTML = `<div class="card"><h2>Historial y reportes</h2>
      <div class="msg msg-bad">No se pudo leer el historial:
      ${esc(err.message)}</div>
      <p class="hint">Si el problema persiste, verifica tu correo (Firebase → Authentication)
      y que sigas dentro con la misma cuenta que capturó las auditorías.</p></div>`;
    window._list = [];
    return;
  }
  list = (list||[]).sort((a,b)=>(b.fecha+b.creado).toString().localeCompare((a.fecha+a.creado).toString()));
  /* PURGA INMEDIATA APROVECHANDO ESTA MISMA LECTURA (sin lecturas extra).
     Antes la purga solo corría al arrancar y con una ventana de 20 h por
     dispositivo: si el usuario entraba al Historial después de esa ventana —o si
     la purga de arranque había fallado por permisos—, seguía VIENDO folios de más
     de 7 días. Aquí ya tenemos la lista en la mano: lo vencido se elimina del
     servidor y desaparece de la tabla al instante, sin depender del cooldown.
     El criterio es el MISMO de siempre (depuracion.js:esElegibleParaPurga). */
  if(cloud && usuario){
    const { vencidos } = separarVencidos(list, Date.now());
    /* El folio ABIERTO también cuenta si venció: borrarVencidos() lo elimina y
       soltarFolioPurgado() suelta la copia en pantalla (si no, el autoguardado la
       recrearía). No se excluye: era justo la razón por la que algunos folios
       viejos no desaparecían nunca. */
    if(vencidos.length){
      const { ids } = await borrarVencidos(vencidos, Date.now());
      if(ids.length){
        const fuera = new Set(ids);
        list = list.filter(a=>!fuera.has(a.id));
        if(Array.isArray(window._list)) window._list = window._list.filter(a=>!fuera.has(a.id));
        const previa = leerMarcaPurga();
        /* La marca se deja como "purga hecha" sin castigar el arranque siguiente:
           los folios vencidos ya no están, así que no hay nada que reintentar. */
        if(!previa.fallos) escribirMarcaPurga({ en: Date.now(), borrados: ids.length });
      }
    }
  }
  /* Las funciones que usa historial.js viven aquí: se pasan explícitas para que el
     módulo siga siendo puro y probable fuera del navegador. `avance` es la barra
     de progreso (esquema.js:barraAvanceHTML) que se pinta dentro de la celda de
     Folio/Estado de TODAS las filas, sin agregar columnas a la tabla. */
  const deps = { esc, completa, resumen, ultimo: ULTIMO, num,
                 avance: (a, opciones)=>barraAvanceHTML(a, opciones) };
  /* Arma el conjunto de filas (con o sin filtro) con cuerpoHistorial(): devuelve
     { html, mapa } donde `mapa` son las partidas que coincidieron con la búsqueda. */
  const cuerpoDe = (filtrado, enCaptura, terminadas)=>cuerpoHistorial(filtrado, enCaptura, terminadas, deps);
  $("#app").innerHTML = vistaHistorial({ hoy, esc, aviso: msg });
  /* Repinta SOLO el cuerpo de la tabla y el contador. Así el input no pierde el
     foco mientras el usuario escribe (no se reconstruye toda la tarjeta).
     IMPORTANTE (historial en vivo): la lista se LEE de `window._list` en CADA
     repintado —no la `list` inicial capturada por closure—, porque vigilarHistorial()
     reemplaza `window._list` cuando llega un cambio por onSnapshot. Al leer la
     lista actual se recalculan `enCaptura` y `terminadas` cada vez, de modo que un
     folio que pasa de "En captura" a "Terminadas" (o que aparece/desaparece) se ve
     al instante sin recargar y sin perder el texto del buscador. */
  const pintarCuerpo = texto=>{
    const actual = Array.isArray(window._list) ? window._list : list;
    const enCaptura = actual.filter(a=>!completa(a));
    const terminadas = actual.filter(a=>completa(a));
    const filtrado = buscarRegistros(actual, texto);
    const {html, mapa} = cuerpoDe(filtrado, enCaptura, terminadas);
    /* Los términos (ya normalizados) se usan para realzar con <mark>. */
    const terminos = String(texto||"").split(/\s+/).filter(Boolean);
    const tbody = document.getElementById("histCuerpo");
    if(tbody) tbody.innerHTML = html;
    /* La fila extra de partidas NO lleva texto del usuario en innerHTML: los
       nodos se arman aquí con textContent/<mark> (resaltarCoincidencias). */
    if(tbody) tbody.querySelectorAll("ul[data-match]").forEach(ul=>{
      const idxs = mapa.get(ul.dataset.match) || [];
      const reg = actual.find(x=>x.id===ul.dataset.match);
      if(!reg) return;
      idxs.forEach(i=>{
        const p = (reg.partidas||[])[i]; if(!p) return;
        const li = document.createElement("li");
        const cod = document.createElement("strong");
        cod.appendChild(resaltarCoincidencias(p.codigo||"", terminos));
        if(p.codigo) cod.appendChild(document.createTextNode(" · "));
        li.appendChild(cod);
        li.appendChild(resaltarCoincidencias(p.desc||"", terminos));
        if(p.fact !== "" && p.fact != null){
          const cant = document.createElement("span");
          cant.className = "coincidencia-cant";
          cant.appendChild(document.createTextNode(" (fact. "));
          cant.appendChild(resaltarCoincidencias(p.fact, terminos));
          cant.appendChild(document.createTextNode(")"));
          li.appendChild(cant);
        }
        ul.appendChild(li);
      });
    });
    const cuenta = document.getElementById("buscarCuenta");
    const resumenCuenta = cuentaBuscador(texto, filtrado.length, actual.length);
    if(cuenta) cuenta.textContent = resumenCuenta.texto;
    const btn = document.getElementById("limpiarHist");
    if(btn) btn.hidden = !resumenCuenta.limpiarVisible;
  };
  window._histLista = list;
  window._histPintar = pintarCuerpo;
  window._list = list; msg="";
  /* Estado inicial (sin filtro): se pinta todo el cuerpo una vez. */
  pintarCuerpo("");
  /* HISTORIAL EN VIVO: cualquier alta/cambio/borrado hecho desde otro dispositivo
     se ve solo, sin recargar y sin perder el texto del buscador. */
  vigilarHistorial();
}

/* ===== Eventos ===== */
document.addEventListener("input",e=>{
  const t=e.target;
  /* --- Súper buscador del Historial --- */
  if(t.id==="buscarHist"){
    /* Debounce ~200 ms: no filtra en cada tecla sino cuando el usuario pausa,
       y solo repinta el cuerpo de la tabla (el input conserva el foco). */
    debounceHist(()=>{ if(window._histPintar) window._histPintar(t.value); });
    return;
  }
  /* `data-i="c"` son los campos de la CABECERA (fecha, proveedor, folio). Cada tecla
     deja el campo MARCADO como modificado por este usuario: es lo que permite
     guardar un vaciado a propósito sin abrir la puerta a que una pantalla vieja
     borre lo capturado por otro (ver fusion.js). */
  if(t.dataset.i==="c"){
    const k=t.dataset.k;
    if(!CAMPOS_MARCA.cabecera.includes(k)) return;
    A[k]=t.value;
    marcarCabecera(k);
  }
  else if(t.dataset.i!==undefined && t.dataset.k){
    const i=+t.dataset.i, k=t.dataset.k, p=partidasSeguras(A)[i];
    if(!p) return;
    /* Los textos por partida tienen tope propio (300). El input ya trae
       maxlength, pero un pegado o un valor inyectado podría rebasarlo: se recorta
       aquí, igual que hace normalizar(), para que el servidor nunca rechace el
       documento por longitud. */
    if(k==="motivo" || k==="comentario"){
      const tope = k==="motivo" ? TOPE_MOTIVO : TOPE_COMENTARIO;
      p[k]=String(t.value == null ? "" : t.value).slice(0, tope);
      if(t.value !== p[k]) t.value = p[k];
      /* Contador visible: "123/300". El del motivo va DENTRO de su celda (que solo
         existe cuando hay diferencia); el del comentario, en el panel del Paso 4. */
      const cont = document.querySelector(`[data-c="${i}"], [data-cc="${i}"]`);
      if(cont){ cont.textContent = p[k].length + "/" + tope; }
      /* El ícono del comentario se marca en cuanto hay texto. */
      if(k==="comentario"){
        const ico = document.querySelector(`[data-com="${i}"]`);
        if(ico) ico.classList.toggle("on", tieneComentario(p));
      }
    } else {
      p[k]=t.value;
    }
    /* Entra en la lista blanca de campos marcables (`real` se deriva; `pid` es la
       identidad de la fila y no se toca con el teclado). */
    if(CAMPOS_MARCA.partida.includes(k)) marcarPartida(i,k);
    /* Conteo en anaquel dividido: al editar PV o BR se recalcula la existencia
       total (`real`) y se refresca solo su celda, sin repintar toda la pantalla
       para no perder el foco del campo que se está escribiendo. */
    if(k==="realPV" || k==="realBR"){
      p.real=sumarReal(p);
      const c=document.querySelector(`[data-t="${t.dataset.i}"]`); if(c) c.textContent=p.real===""?"":p.real;
    }
    /* Diferencia de recepción (Paso 3): si el usuario teclea lo recibido, la fila
       pasa a "con diferencia" y el motivo se vuelve obligatorio. Se refresca la
       celda de la diferencia y se MUESTRA u OCULTA la caja del motivo sin repintar
       la tabla: así no se pierde el foco del campo `recib` que se está tecleando.
       Si la partida vuelve a cuadrar (o se deja vacía), el motivo se esconde y su
       valor deja de contar (motivoVigente()), de modo que no aparece un motivo
       residual en el resumen ni en el PDF. */
    if(k==="recib"){
      const c=document.querySelector(`[data-d="${t.dataset.i}"]`);
      if(c) c.innerHTML=p.recib===""?"":`<span class="${cls(dR(p))}">${fmt(dR(p))}</span>`;
      const fila = t.closest ? t.closest("tr") : null;
      const dif = motivoVisible(p);
      if(fila) fila.classList.toggle("hall", dif);
      const celdaMotivo = document.querySelector(`[data-m="${t.dataset.i}"]`);
      const inpMotivo = document.querySelector(`[data-i="${i}"][data-k="motivo"]`);
      if(celdaMotivo){
        /* `hidden` en la CELDA (no en el input): al ocultar solo el input quedaría
           una celda vacía ocupando columna y el hueco se notaría en la tabla. */
        if(celdaMotivo.hidden === dif) celdaMotivo.hidden = !dif;
        if(dif && inpMotivo) inpMotivo.setAttribute("aria-required", "true");
      }
      if(inpMotivo){
        /* Al ocultarse la caja se limpia el valor mostrado: el dato tecleado sigue
           en `p.motivo` por si la diferencia vuelve, pero no se envía al resumen si
           la partida cuadra (motivoVigente()). */
        const vigente = motivoVigente(p);
        if(inpMotivo.value !== vigente) inpMotivo.value = vigente;
      }
    }
  } else return;
  const s=$("#sig"); if(s) s.disabled=!pasos[A.paso-1].ok(A);
  /* Barra de avance EN VIVO: se actualiza aquí —y no con render()— porque un
     repintado de #app destruiría el campo que se está escribiendo (foco, teclado
     en móvil) y cerraría el panel del comentario del Paso 4. */
  actualizarBarraAvance();
  /* CRONÓMETRO: al capturar cada dato se re-evalúa su estado (inicia en el 1er
     dato del Paso 3, cierra/abre tramo al cambiar de paso). El refresco visual
     cada segundo NO pasa por aquí ni escribe; la escritura la decide el
     autoguardado por `huella()`, que incluye el crono SOLO cuando cambia de
     verdad (inicio/fin/tramo). */
  actualizarCrono();
  /* Autoguardado: cada tecla/valor dispara (con retardo) la escritura, para que
     cerrar la pestaña nunca pierda lo capturado. */
  programarAutoguardado();
});

/* Aviso de folio duplicado mientras se teclea (no en cada tecla: solo cuando el
   campo pierde el foco). Aquí NO se consulta Firestore para no castigar la red
   en un evento de formulario: se usa la lista que ya trajo el historial. Si el
   usuario abrió el historial, la comprobación es exacta. */
document.addEventListener("focusout", async e=>{
  const t = e.target;
  /* Al SALIR de un campo enfocado, se pinta lo que esté en el modelo `A` (en
     particular un valor que haya llegado de otro dispositivo mientras el cursor
     estaba en el campo: ver refrescarEnfocado). El campo que acaba de perder el
     foco NO es el activo: se actualiza; el que reciba el foco (p. ej. con Tab) no
     se toca hasta que se salga de él. Es síncrono para que se vea al instante. */
  if(t && t.dataset && (t.dataset.k !== undefined || t.id === "comTexto") && vista === "nueva") refrescarEnfocado();
  if(!t || t.dataset.i !== "c" || t.dataset.k !== "folio") return;
  if(!Array.isArray(window._list) || !window._list.length) return;
  const f = String(A.folio).trim().toLowerCase();
  const previo = window._list.find(x=>x && x.id !== A.id && String(x.folio||"").trim().toLowerCase() === f);
  if(!previo) return;
  /* Se evita repetir el mismo aviso en cada salida del campo. */
  if(window._folioAvisado === A.id + "|" + f) return;  window._folioAvisado = A.id + "|" + f;  msg = `El folio ${A.folio} ya está capturado (${previo.fecha} · ${previo.proveedor||"sin proveedor"}). Si es la misma factura, ábrela desde el historial en lugar de duplicarla.`;  render();
});



document.addEventListener("change", async e=>{
  const t = e.target;
  /* Al cambiar el valor de un campo (y soltarlo: <select>, fecha del calendario,
     input type=number en algunos navegadores) se refresca la vista con el modelo,
     incluidos los valores que hayan llegado de otro dispositivo mientras el campo
     estaba enfocado. El campo activo no se toca; el que se acaba de soltar sí. */
  if(vista === "nueva" && t && t.dataset && (t.dataset.k !== undefined || t.id === "comTexto") && t.dataset.go === undefined) refrescarEnfocado();
  /* Al SALIR del Paso 1 (``Guardar y continuar``) se decide qué campos del folio
     modificó DE VERDAD este usuario. Los que sigan con el valor por defecto que la
     app calculó (la fecha de hoy, el folio/proveedor que trajo el XML o el PDF)
     NO se marcan: si se marcara todo al avanzar, ese valor de relleno pisaría en la
     fusión lo que otro dispositivo acabara de capturar (regla "nada se pisa con
     vacío"). Un campo tocado se queda marcado aunque el usuario lo devuelva a su
     valor original: lo importante es que lo tocó. */
  if(t && t.dataset && t.dataset.f && t.dataset.go !== undefined && vista === "nueva"){
    CAMPOS_MARCA.cabecera.forEach(k=>{
      const el = document.querySelector(`[data-i="c"][data-k="${k}"]`);
      if(!el) return;
      const def = el.dataset.def == null ? "" : el.dataset.def;
      if(!(el.value === def && el.value !== "")) marcarCabecera(k);
    });
  }
  /* Campos del formulario y de las tablas: algunos navegadores no emiten `input`
     para <select> ni rellenando fecha con el calendario. Se programa aquí el
     autoguardado para no perder ese cambio (los campos data-f de la cabecera y
     los data-k de las partidas). En modo historial no se captura, así que se ignora. */
  if(vista === "nueva" && t && !t.dataset.go && (t.dataset.i !== undefined || t.dataset.k)){
    /* Algunos navegadores solo emiten `change` (no `input`) al rellenar la fecha
       con el calendario o al escribir en una celda: la barra de avance se
       refresca aquí también para no quedarse con el porcentaje anterior. */
    actualizarBarraAvance();
    programarAutoguardado();
  }
  /* Al salir del Paso 1 se guarda el folio SOLO: es el momento en que el usuario
     ya tiene los datos de la factura y lo más probable es que continúe después.
     Si esto se dejara al "Guardar y continuar", cerrar la pestaña aquí perdía el
     folio entero. Solo aplica a la pantalla de captura (vista "nueva"): en el
     historial el mismo id de campo aparece en los filtros del reporte, y no debe
     dispararse un guardado desde ahí.
     NOTA: el cambio de paso por la BARRA (`data-go` sin `data-f`) no pasa por aquí;
     lo maneja el listener de clic, que permite retroceder libremente. */
  if(t.dataset && t.dataset.go !== undefined && t.dataset.f && vista === "nueva"){
    const k = +t.dataset.go;
    /* El tope sale del número de pasos (5) y no de un 6 fijo: con el 6 se seguiría
       aceptando un salto a un paso que ya no existe. */
    if(k >= 1 && k <= ULTIMO && A.paso !== k){
      A.paso = k;
      /* CRONÓMETRO: el cambio de paso también abre/cierra su tramo. */
      actualizarCrono();
      /* `guardar()` no lanza: devuelve false cuando el documento todavía no cumple
         el esquema. Aquí NO se revierte el paso: volver a un paso anterior es
         legítimo y el aviso de "sin guardar" ya explica qué falta. Revertirlo era
         justo lo que hacía que el retroceso "no funcionara". */
      await guardar();
    }
    return;
  }
  if(t.id !== "factura") return;
  /* El mismo id de archivo existe en el Paso 1 y en el Paso 2: se ignora si el
     control no está realmente en pantalla (restos de otra vista) para no mezclar
     la extracción de partidas con la de cabecera. */
  if(!t.isConnected) return;
  const archivos = t.files ? [...t.files] : [];
  const archivo = archivos[0];
  if(!archivo) return;
  /* CARGA MÚLTIPLE: si se eligieron DOS O MÁS XML, cada uno se convierte en su
     propia auditoría y se guarda de inmediato. Solo aplica capturando una
     auditoría nueva (el Paso 1 no existe en el historial). Elegir un único
     archivo conserva el flujo de siempre (rellena la auditoría en pantalla). */
  if(archivos.length > 1 && vista === "nueva"){
    const cajaLote = document.getElementById("facturaMsg");
    if(cajaLote) cajaLote.innerHTML = `<div class="msg">Procesando <strong>${archivos.length}</strong> archivos…</div>`;
    const bLimpiarLote = document.getElementById("limpiarFact");
    if(bLimpiarLote) bLimpiarLote.hidden = false;
    let resumen = null;
    try{
      resumen = await procesarLoteXML(archivos);
    }catch(err){
      if(cajaLote) cajaLote.innerHTML = `<div class="msg msg-bad">No se pudo procesar el lote: ${esc(err.message||err)}</div>`;
    }finally{
      /* El input se limpia para soltar los archivos. Se permanece en el historial,
         donde ya aparecen todas las auditorías recién guardadas, con un resumen
         textual del lote (el detalle ya se anunció en #facturaMsg, aria-live). */
      t.value = "";
      msg = resumen ? resumen.resumenTexto : "No se pudo procesar el lote de XML.";
      /* CRONÓMETRO (Fase 2, punto 3): al salir hacia el Historial se pausa el crono
         del folio que hubiera abierto en captura y se persiste el acumulado. */
      pausarCronoAlSalir({ guardar: true });
      desuscribirFolio();
      vista = "hist";
      await renderHist();
    }
    return;
  }
  await leerArchivoFactura(archivo);
  /* Se limpia el input para que el archivo deje de estar referenciado. */
  t.value = "";
});

/* Lee UN archivo elegido en el Paso 1 o en el Paso 2 (XML/PDF) y deja la vista
   previa en #facturaMsg esperando el clic en `#aplicarFact`. Vive como función
   propia (en vez de dentro del manejador `change`) para que las pruebas puedan
   reproducir EXACTAMENTE este flujo sin depender del registro de listeners del
   DOM. No lanza: cualquier fallo de lectura se anuncia en la propia caja. */
async function leerArchivoFactura(archivo){
  const caja = document.getElementById("facturaMsg");
  if(caja) caja.innerHTML = `<div class="msg">Leyendo <strong>${esc(archivo.name)}</strong>…</div>`;
  const bLimpiar = document.getElementById("limpiarFact");
  if(bLimpiar) bLimpiar.hidden = false;
  try{
    /* El archivo se procesa en memoria; en ningún momento se sube a un servidor. */
    const res = await leerFactura(archivo);
    /* Se emparejan los datos de cabecera del CFDI con el formulario.
       IMPORTANTE: además de asignarlos a `A`, hay que REFLEJARLOS en los campos
       del Paso 1. Antes solo se cambiaba `A` y el usuario veía los inputs vacíos:
       parecía que la lectura no había servido de nada hasta cambiar de paso. */
    const cab = res.cabecera || {};
    let aplicados = [];
    if(cab.folio && !A.folio){ A.folio = cab.folio; aplicados.push("folio"); }
    if(cab.proveedor && !A.proveedor){ A.proveedor = cab.proveedor; aplicados.push("proveedor"); }
    if(cab.fecha && (!A.fecha || A.fecha===hoy())){ A.fecha = cab.fecha; aplicados.push("fecha"); }
    pintarExtraccion(res, archivo.name);
    /* El folio real de la factura no debe capturarse dos veces: si ya existe una
       auditoría con ese folio, casi siempre es un duplicado (y un ajuste de
       inventario aplicado dos veces). Se avisa aquí, al leer el archivo. */
    if(aplicados.includes("folio")) await revisarFolioDuplicado();
    pintarCabecera(aplicados);
    /* Se informa DE DÓNDE salió cada dato: si el folio vino del UUID del timbre
       (y no del número impreso en el papel) o si la fecha es la de emisión y no
       la de recepción, el usuario debe verlo antes de seguir capturando. */
    const detalles = [];
    /* cab.folioOrigen y cab.fecha vienen del CFDI (archivo del usuario) y este
       texto se inserta con insertAdjacentHTML más abajo: se escapan aquí para
       no inyectar HTML desde el archivo cargado. */
    if(aplicados.includes("folio") && cab.folioOrigen) detalles.push(`el folio salió de «${esc(cab.folioOrigen)}»`);
    if(aplicados.includes("fecha") && cab.fecha) detalles.push(`la fecha (${esc(cab.fecha)}) es la de emisión del CFDI: cámbiala si la mercancía llegó otro día`);
    if(aplicados.length){
      const c2 = document.getElementById("facturaMsg");
      if(c2) c2.insertAdjacentHTML("afterbegin",
        `<div class="msg msg-ok">También se tomaron del CFDI: ${aplicados.join(", ")}.
        Verifícalos en el Paso 1${detalles.length?` — ${detalles.join("; ")}`:""}.</div>`);
    }
  }catch(err){
    if(caja) caja.innerHTML = `<div class="msg">No se pudo leer el archivo: ${esc(err.message||err)}</div>`;
  }finally{
    /* Los datos tomados del CFDI (folio/proveedor/fecha o partidas) se guardan solos. */
    if(vista === "nueva") programarAutoguardado();
  }
}

/* El botón "Limpiar" del buscador del Historial: borra el texto, repinta y
   devuelve el foco al campo. Va en su propio listener (síncrono) para no entrar
   en la cadena async del listener de acciones, que hace `return` con mensajes. */
document.addEventListener("click",e=>{
  const b=e.target.closest("#limpiarHist"); if(!b) return;
  const inp=document.getElementById("buscarHist");
  if(inp){ inp.value=""; inp.focus(); }
  if(window._histPintar) window._histPintar("");
});
/* Esc dentro del buscador: limpia el texto sin salir de la vista (Gestalt de
   "escapar cancela la búsqueda"). */
document.addEventListener("keydown",e=>{
  if(e.key!=="Escape") return;
  const inp=e.target && e.target.id==="buscarHist" ? e.target : null;
  if(!inp || !inp.value) return;
  inp.value="";
  if(window._histPintar) window._histPintar("");
});
document.addEventListener("click",async e=>{
  const b=e.target.closest("button"); if(!b) return;
  try{
    if(b.id==="aplicarFact"){
      const n = aplicarExtraccion();
      /* Si la factura traía más partidas de las que caben, se avisa AHORA: quedarse
         en silencio hacía que el folio pareciera completo y el guardado chocara
         después con el tope sin explicación. */
      const sobrantes = facturaRecortada;
      facturaPendiente = null;
      facturaRecortada = 0;
      msg = n ? `Se cargaron ${n} partidas desde la factura. No se guardó ninguna copia del archivo.`
              + (sobrantes ? ` Atención: la factura traía ${n + sobrantes} partidas y solo caben ${MAX_PARTIDAS} por auditoría; ${sobrantes} no se cargaron.` : "")
              : "No se cargó ninguna partida: revisa que el código y la cantidad sean válidos.";
      programarAutoguardado();  /* las partidas cargadas se conservan aunque se cierre la pestaña */
      return render();
    }
    if(b.id==="cancelarFact" || b.id==="limpiarFact"){
      facturaPendiente = null;
      msg = "Archivo descartado. No se guardó nada.";
      return render();
    }
    if(b.id==="nNueva"){cortarHistorial();vista="nueva";facturaRecortada=0;return render();}
    /* Empezar una auditoría desde el historial: evita el viaje por la pestaña
       "Auditoría del día" cuando el encargado ya está trabajando en el historial.
       Si hay un folio a medias en pantalla, se pasa por el mismo diálogo del botón
       "Empezar otro folio" para no perderlo en silencio. */
    if(b.id==="nuevaDesdeHist"){
      if(vista!=="nueva" || !hayAvance(A)){ desuscribirFolio(); A = blank(); msg = ""; vista = "nueva"; return render(); }
      const r = await otroFolio();
      if(r === "cancelar") return renderHist();
      if(r === "retomar" || r === "guardarPendiente"){
        /* CRONÓMETRO (Fase 2, punto 3): al cambiar de folio se pausa el crono del
           folio que sale. `pausarCronoAlSalir()` cierra el tramo ANTES del guardado
           para que el acumulado viaje en ese mismo guardado. */
        pausarCronoAlSalir();
        if(r === "guardarPendiente" && !await guardar()){ msg = msgNoGuardado(); return renderHist(); }
        const l = (window._list||[]).find(x=>x.id===window._folioPendiente) || null;
        if(!l){ msg = "Ese folio ya no está disponible."; return renderHist(); }
        return elegirAbierto(l);
      }
      if(r === "nuevo" || r === false){
        pausarCronoAlSalir();
        if(hayAvance(A) && !await guardar()){ msg = msgNoGuardado(); return renderHist(); }
        A = blank(); msg = ""; vista = "nueva"; return render();
      }
      /* Guardar y empezar otro: el folio en pantalla se guarda y se abre uno nuevo. */
      pausarCronoAlSalir();
      if(!await guardar()){ msg = msgNoGuardado(); return renderHist(); }
      desuscribirFolio();
      A = blank(); msg = "Folio guardado en el historial. Captura el siguiente."; vista = "nueva"; return render();
    }
    if(b.id==="nHist"){
      /* CRONÓMETRO (Fase 2, punto 3): salir del folio hacia el Historial PAUSA el
         cronómetro (cierra el tramo activo y guarda el acumulado) para que el folio
         suspendido no siga sumando horas mientras está cerrado. */
      pausarCronoAlSalir({ guardar: true });
      desuscribirFolio();
      vista="hist";
      return render();
    }
    /* Navegación entre pasos: LIBRE en los dos sentidos. Se guarda el paso elegido
       al momento (irAPaso), así que volver del Paso 5 a uno anterior queda en
       Firestore y no lo revierte ningún eco ni ningún autoguardado posterior. */
    if(b.dataset.go!==undefined){
      const k=+b.dataset.go;
      if(k>=1 && k<=ULTIMO && k!==A.paso) await irAPaso(k);
      return;
    }
    /* Ícono discreto de comentario (Paso 4): abre el PANEL del comentario del
       artículo. El estado se guarda en `comAbierto` (no solo en el DOM), así que
       ningún re-renderizado lo cierra; y si el panel está cerrado se pinta de una
       vez sin reconstruir la tabla (no se pierde lo tecleado en PV/BR). */
    if(b.dataset.com!==undefined){
      alternarComentario(b.dataset.com);
      return render();
    }
    /* Botón explícito *Listo* del panel del comentario: se cierra y se conserva lo
       escrito (ya está en `A`). Es el ÚNICO camino que lo cierra, además del
       cambio de paso o de folio. */
    if(b.dataset.comCerrar!==undefined){
      cerrarComentario();
      return render();
    }
    /* "Ver cambios": historial de auditoría del folio (solo lectura). */
    if(b.dataset.hist){
      return verHistorial(b.dataset.hist);
    }
    if(b.id==="add"){
      if(A.partidas.length<MAX_PARTIDAS) A.partidas.push(linea0());
      else msg="El límite es "+MAX_PARTIDAS+" partidas por auditoría.";
      return render();
    }
    if(b.dataset.del){
      /* Al quitar una partida los índices se recorren: el panel del comentario
         apuntaría a otra fila, así que se cierra. */
      cerrarComentario();
      A.partidas.splice(+b.dataset.del,1);
      return render();
    }
    /* Avanzar de paso: se valida el paso actual (por eso el botón "Guardar y
       continuar" solo se habilita cuando el paso está completo) y se guarda el
       avance. Retroceder es libre y va por data-go. */
    if(b.id==="sig"){
      if(!pasos[A.paso-1].ok(A)){
        /* El motivo de la incidencia es el requisito nuevo del Paso 3: sin él no
           se avanza y se dice exactamente por qué. */
        msg = A.paso===3
          ? "Escribe el motivo de la incidencia en cada partida que no cuadre (las piezas recibidas no coinciden con lo facturado)."
          : "Completa los datos de este paso para continuar.";
        return render();
      }
      const anterior = A.paso;
      A.paso=Math.min(ULTIMO,A.paso+1);
      /* CRONÓMETRO (Fase 2): el cambio de paso cierra el tramo del paso anterior
         (acumula p3Ms/p4Ms) y abre el del nuevo paso —o sella `finEn` si este
         avance es el que llega al 100 % (Paso 5)—. Se hace ANTES de guardar para
         que ese cierre y el fin viajen EN EL MISMO guardado a Firestore (si se
         hiciera después, el servicio de Firestore guardaría el tramo todavía
         abierto y el tiempo del paso anterior no quedaría persistido). */
      actualizarCrono();
      /* Al avanzar de paso se intenta persistir el avance; si el documento aún no
         cumple el esquema (p. ej. paso 1 sin partidas capturadas) no es un error,
         solo significa que todavía no hay nada que guardar.
         Como el borrador ya SÍ se guarda, el avance de cada folio queda en
         Firestore y se puede dejar a medias y retomar después. */
      const guardado = await guardar();
      /* Llegar al Paso 5 CIERRA el ciclo: es el instante que cuenta la purga de
         folios vencidos (7 días). Normalizar() ya dejó `finalizadoEn`. */
      msg = guardado
        ? (A.paso===ULTIMO
            ? `Folio finalizado. Queda disponible ${DIAS_RETENCION} días; después se elimina automáticamente.`
            : `Avance guardado. Puedes empezar otro folio cuando quieras: este quedará en el historial como “En captura · Paso ${A.paso}”.`)
        : (anterior>=2
            ? "No se guardó el avance: revisa que cada partida tenga código, descripción y cantidad facturada."
            : "Avance sin guardar todavía: completa fecha, proveedor y folio.");
      return render();
    }
    if(b.id==="nuevo"){ cerrarComentario(); pausarCronoAlSalir({ guardar: true }); A=blank();msg="";return render();}
    /* Empezar otro folio sin perder el que está en pantalla. Los tres caminos
       comparten el mismo guardado: el borrador se persiste con su propio id, así
       que se pueden llevar varios folios a la vez. */
    if(b.id==="nuevoFolio"){
      const r = await otroFolio();
      /* Sin avance que guardar y sin pendientes: no hay nada que decidir y se
         responde con la misma acción del botón anterior ("Nueva auditoría"). */
      if(r === false){ cerrarComentario(); pausarCronoAlSalir(); A=blank(); return render(); }
      if(r === "cancelar") return;
      if(r === "nuevo"){
        /* CRONÓMETRO (Fase 2, punto 3): al empezar otro folio se pausa el crono
           del folio que sale (cierra su tramo y guarda el acumulado). */
        pausarCronoAlSalir();
        if(hayAvance(A)){ const ok = await guardar(); if(!ok) return; }
        desuscribirFolio();
        cerrarComentario();
        A = blank();
        msg = "Empezando en blanco. El folio anterior quedó guardado en el historial.";
        return render();
      }
      if(r === "retomar"){
        /* El folio actual sigue en pantalla y SIN guardar: no se pisa en silencio.
           Si el guardado no procede (documento que las reglas rechazarían), se
           pregunta antes de perder el avance. */
        pausarCronoAlSalir();
        if(hayAvance(A)){
          const ok = await guardar();
          if(!ok && !confirm("El folio en pantalla no se puede guardar todavía (revisa fecha, proveedor y folio).\n\nSi abres el folio pendiente, este avance se perderá.\n¿Continuar de todos modos?")) return;
        }
        if(window._folioPendiente){
          const l = (window._list||[]).find(x=>x.id===window._folioPendiente) || null;
          if(!l){ msg = "Ese folio ya no está disponible. Actualiza el historial."; return render(); }
          return elegirAbierto(l);
        }
        /* Sin documento localizable, se abre el historial: ahí está el botón
           *Reanudar* de cada folio en captura, con el paso donde quedó. */
        msg = "Elige el folio que quieres retomar en el historial.";
        desuscribirFolio();
        vista = "hist";
        return render();
      }
      /* "Guardar y empezar otro" o "Guardar y seguir con el pendiente": en los dos
         casos el folio en pantalla se guarda; en el segundo, además se abre el
         pendiente. Si el guardado no procede se avisa, en lugar de abrir un folio
         en blanco como si el anterior estuviera a salvo. */
      pausarCronoAlSalir();
      const ok = await guardar();
      if(!ok){
        msg = msgNoGuardado();
        return render();
      }
      if(r === "guardarPendiente"){
        /* El avance ya quedó a salvo: ahora se puede abrir el pendiente sin riesgo. */
        const l = (window._list||[]).find(x=>x.id===window._folioPendiente) || null;
        if(!l){ msg = "Ese folio ya no está disponible. Actualiza el historial."; return render(); }
        return elegirAbierto(l);
      }
      desuscribirFolio();
      cerrarComentario();
      A = blank();
      msg = "Folio guardado en el historial. Captura el siguiente: el anterior sigue disponible.";
      return render();
    }
    if(b.id==="pdf"){
      /* Antes de generar el reporte se persiste; el motivo de un fallo de guardado
         ya viene explicado por guardar() (permisos, red, vaciado…), así que se
         respeta en lugar de sustituirlo por un texto genérico. */
      const guardado = await guardar();
      if(!guardado){ msg = rechazoGuardado || "Para generar el reporte, completa fecha, proveedor y al menos una partida con código, descripción y cantidad facturada."; return render(); }
      crearPDF([A],`Folio ${A.folio} · ${A.proveedor}`);
      msg = "PDF generado: revisa la carpeta de descargas de este dispositivo.";
      return render();
    }
    /* COMPARTIR el PDF sin descargarlo primero (Paso 5). En móviles con Web Share
       de archivos se abre la hoja del sistema; en escritorio se descarga, se avisa
       y se abre la vista previa (ver compartirPDF). */
    if(b.id==="compartir"){
      const guardado = await guardar();
      if(!guardado){ msg = rechazoGuardado || "Para compartir el reporte, completa fecha, proveedor y al menos una partida con código, descripción y cantidad facturada."; return render(); }
      let r = "descargado";
      try{ r = await compartirPDF([A],`Folio ${A.folio} · ${A.proveedor}`); }
      catch(err){ msg = (err && err.message) || String(err); return render(); }
      msg = r === "compartido" ? "PDF enviado a la hoja de compartir del sistema."
          : r === "cancelado" ? "No se compartió el PDF (cerraste la hoja de compartir). El folio no cambia."
          : "Este navegador no permite compartir archivos directamente: el PDF se DESCARGÓ y se abrió su vista previa.";
      return render();
    }
    if(b.dataset.open){
      /* Si el registro ya no existe en la lista (lo borró otro usuario mientras
         esta pantalla estaba abierta), find() devuelve undefined y todo el
         render fallaría. Se avisa en vez de dejar la pantalla en blanco. */
      const encontrado = (window._list||[]).find(x=>x.id===b.dataset.open);
      if(!encontrado){ msg="Esa auditoría ya no existe. Actualiza el historial."; return renderHist(); }
      /* Si ya había otro folio a medias en pantalla, se avisa antes de pisarlo:
         el avance del folio actual ya está guardado (se persiste en cada paso),
         pero conviene que el usuario lo sepa y pueda volver con "Reanudar". */
      const enPantalla = vista==="nueva" && A && A.id !== encontrado.id && hayAvance(A);
      if(enPantalla && !confirm(`Tienes otro folio abierto${A.folio?` (${A.folio})`:` (${A.proveedor||"sin folio"})`} sin terminar.\n\n¿Quieres guardar su avance antes de abrir ${encontrado.folio||"la auditoría seleccionada"}?\n\nAceptar = guardar el avance y abrir la otra.\nCancelar = abrir la otra sin guardar (el avance en pantalla se pierde).`)){
        /* Cancelar ya NO significa "no hacer nada": antes el botón *Reanudar* no
           hacía absolutamente nada si el usuario cancelaba, y parecía roto. */
        msg = "No se abrió nada. El folio en pantalla sigue tal como lo tenías; si quieres conservarlo, pulsa Guardar y continuar.";
        return render();
      }
      if(enPantalla){
        /* CRONÓMETRO (Fase 2, punto 3): al cambiar de folio se pausa el crono del
           folio que sale (cierra su tramo) antes de guardar. */
        pausarCronoAlSalir();
        await guardar();
      }else{
        pausarCronoAlSalir();
      }
      return elegirAbierto(encontrado);
    }
    if(b.dataset.pdf){
      const a=(window._list||[]).find(x=>x.id===b.dataset.pdf);
      if(!a){ msg="Esa auditoría ya no existe. Actualiza el historial."; return renderHist(); }
      if(!completa(a)){ msg="Esa auditoría aún está en captura. Complétala (pasos 1 a 5) para generar su PDF."; return renderHist(); }
      return crearPDF([a],`Folio ${a.folio} · ${a.proveedor}`);
    }
    if(b.dataset.rm){if(confirm("¿Eliminar esta auditoría? No se puede deshacer.")){await store.remove(b.dataset.rm);}return renderHist();}
    if(b.id==="pdfDia"){
      const d=$("#dia").value;
      if(!d){ msg="Elige una fecha para el reporte."; return renderHist(); }
      /* Se relee de Firestore en lugar de confiar en window._list: si la lista
         está desactualizada (o vacía tras recargar la página), el botón parecía
         no funcionar. Y si falla la lectura, se informa la causa real. */
      let todos;
      try{ todos = await store.all(); }
      catch(err){ msg="No se pudo leer el historial: "+err.message; return renderHist(); }
      const l = todos.filter(a=>a.fecha===d && completa(a));
      if(!l.length){
        const enFecha = todos.filter(a=>a.fecha===d).length;
        msg = enFecha
          ? `Hay ${enFecha} auditoría(s) del ${d} pero ninguna está completa (pasos 1 a 5). Termínalas para incluirlas en el reporte.`
          : `No hay auditorías con fecha ${d}.`;
        return renderHist();
      }
      return crearPDF(l,`Reporte del día ${d}`);
    }
  }catch(err){
    /* Si guardar() ya explicó por qué no se pudo escribir (rechazo de permisos o
       fallo de red), ese motivo es el útil y NO se pisa con un texto genérico. */
    msg = rechazoGuardado || ("No se pudo completar la acción: " + ((err && err.message) || String(err)));
    vista==="hist"?renderHist():render();
  }
});

/* Al abandonar la página (cambiar de pestaña o cerrarla) se fuerza el guardado
   pendiente. `visibilitychange` cubre cambiar de app/pestaña en móvil, que es de
   donde vienen la mayoría de los "cierres sin querer". En el respaldo local se
   escribe de forma SÍNCRONA (nunca se pierde); en Firestore se dispara la escritura
   sin esperarla, que es lo mejor que permite el navegador al cerrar. */
function guardarAlSalir(opciones){
  if(vista !== "nueva") return;
  /* CRONÓMETRO (Fase 2, punto 3): SALIR de la página (`pagehide`) SÍ pausa el
     cronómetro (cierra el tramo activo y lo persiste): la pestaña se cerró y el
     folio no debe seguir acumulando tiempo mientras está cerrado. Apagar la
     pantalla (`visibilitychange`) NO pausa: el folio sigue ABIERTO y el tiempo
     debe seguir corriendo (se calcula por marcas de tiempo reales). */
  if(opciones && opciones.pausarCrono === true) pausarCronoAlSalir();
  respaldoLocal();
  if(autoguardadoTimer) { clearTimeout(autoguardadoTimer); autoguardadoTimer = null; }
  if(hayAvance(A) && huella(A) !== A.hist && (guardable(A) || guardableBorrador(A)) && (!cloud || usuario)){
    /* Se lanza sin await: en `pagehide` no hay tiempo de esperar la respuesta. */
    try{ guardar(); }catch(err){}
  }
}
document.addEventListener("visibilitychange", ()=>{ if(document.visibilityState === "hidden") guardarAlSalir(); });
window.addEventListener("pagehide", ()=>guardarAlSalir({ pausarCrono: true }));
/* Respaldo extra en escritorio cuando se cierra la ventana: NO se usa preventDefault
   (no se quiere bloquear el cierre), solo se aprovecha para guardar el respaldo local. */
window.addEventListener("beforeunload", ()=>{ if(vista === "nueva") respaldoLocal(); });

/* ===== Extracción de partidas desde la factura (XML CFDI o PDF) =====
   IMPORTANTE: el archivo nunca se sube ni se guarda. Se lee en memoria con la
   File API del navegador, se extraen número de parte y cantidad, y el objeto
   File se descarta. A Firestore solo viajan las partidas confirmadas. */

/* Normaliza una cantidad y la devuelve como TEXTO.
   Devuelve string porque las reglas de Firestore exigen que fact/recib/real
   sean siempre texto (firestore.rules: `p.fact is string`). Si aquí saliera un
   número, el documento entero sería rechazado con permission-denied. */
function aNumero(v){
  if(v==null) return null;
  let t=String(v).trim().replace(/[^\d.,-]/g,"");
  if(!t) return null;
  const uc=t.lastIndexOf(","), up=t.lastIndexOf(".");
  if(uc>-1 && up>-1){
    /* El último separador es el decimal; el otro es de miles. */
    if(uc>up) t=t.replace(/\./g,"").replace(",",".");
    else t=t.replace(/,/g,"");
  }else if(uc>-1){
    /* Con coma: "1,50" es decimal en es-MX y "1,000" es mil. Se decide por el
       número de decimales: tres dígitos exactos = separador de miles. */
    t = (t.length-uc-1===3 && /^\d{1,3}(,\d{3})+$/.test(t)) ? t.replace(/,/g,"") : t.replace(",",".");
  }else if(up>-1){
    /* Solo puntos. En una factura mexicana el punto es el DECIMAL: el CFDI
       escribe Cantidad="1.000" para una pieza y Cantidad="2.5" para dos y
       medio. Interpretarlo como miles multiplicaba por mil la cantidad
       (el renglón de 1 pieza se cargaba como 1000), así que se respeta el
       valor tal como viene: no hay conversión que aplicar. */
  }
  const n=Number(t);
  return isFinite(n) ? n : null;
}

/* Convierte a texto seguro (12 caracteres máximo) lo que devuelve aNumero(). */
const cantidadTexto = v=>{
  const n = typeof v === "number" ? v : aNumero(v);
  if(n == null || !isFinite(n) || n <= 0) return "";
  const s = String(n);
  return s.length <= 12 ? s : String(Math.trunc(n)).slice(0, 12);
};
const limpia = s=>String(s??"").replace(/\s+/g," ").trim();
/* Topes de longitud que impone firestore.rules a cada partida. Los números viven
   en esquema.js (TOPE_CODIGO/TOPE_DESC equivalentes a TOPES.codigo/TOPES.desc). */
const TOPE_DESC = TOPES.desc, TOPE_CODIGO = TOPES.codigo;
/* Topes de los textos NUEVOS por partida (Paso 3 y Paso 4). El mismo 300 que
   valida esquema.js y que aceptan las reglas. */
const TOPE_MOTIVO = TOPES.motivo, TOPE_COMENTARIO = TOPES.comentario;

/* Nota legible de una partida: motivo de la incidencia (Paso 3) y comentario
   (Paso 4). Se pinta en el Paso 5 y en el Historial. Todo va escapado.
   El motivo solo aparece si la partida SIGUE sin cuadrar (motivoVigente): un
   motivo escrito antes de corregir la cantidad no debe leerse como una
   incidencia que ya no existe. */
function notaPartida(p){
  const partes = [];
  const motivo = motivoVigente(p);
  if(motivo.trim()) partes.push(`<strong>Motivo:</strong> ${esc(motivo)}`);
  if(String((p && p.comentario) || "").trim()) partes.push(`<em>Comentario:</em> ${esc(p.comentario)}`);
  return partes.join("<br>");
}

/* --- XML CFDI 3.3 / 4.0 --- */
function extraerXML(texto){
  const doc = new DOMParser().parseFromString(texto,"application/xml");
  if(doc.querySelector("parsererror")) throw new Error("El XML está dañado o no es un CFDI válido.");
  /* Los conceptos del CFDI traen NoIdentificacion (número de parte) y Cantidad. */
  let nodos = [...doc.getElementsByTagName("cfdi:Concepto")].concat([...doc.getElementsByTagName("Concepto")]);
  nodos = nodos.filter((n,i,a)=>a.indexOf(n)===i);
  /* Si el XML no es CFDI, se aceptan otros nombres de atributo. */
  if(!nodos.length) nodos = [...doc.querySelectorAll("[NoIdentificacion],[Codigo],[SKU],[CodigoArticulo],[ClaveProdServ]")];
  if(!nodos.length) throw new Error("No se encontraron conceptos en el XML. ¿Es una factura CFDI?");
  const crudo = nodos.map(n=>{
    const g=k=>n.getAttribute(k) || n.getAttribute(k.toLowerCase()) || "";
    /* Se devuelven los CINCO campos que exige partidaValida() de firestore.rules.
       Antes faltaban recib/real (y sobraba sicar): la partida quedaba incompleta y
       las reglas rechazaban el documento ENTERO con permission-denied si por
       cualquier ruta no pasaba por aplicarExtraccion() (que era quien los agregaba
       después). */
    return {
      /* Los topes replican `p.codigo.size() <= 60` y `p.desc.size() <= 300`
         de partidaValida(): una descripción larga del CFDI hacía fallar el
         guardado completo con permission-denied. */
      /* ClaveProdServ va AL FINAL como respaldo: en el CFDI es obligatoria,
         mientras que NoIdentificacion (el número de parte) es OPCIONAL. Sin este
         respaldo, un comprobante que solo trae ClaveProdServ dejaba `codigo`
         vacío y partidaValida() lo rechazaba (exige `p.codigo.size() > 0`). */
      codigo: limpia(g("NoIdentificacion") || g("Codigo") || g("SKU") || g("CodigoArticulo") || g("ClaveProdServ")).slice(0, TOPE_CODIGO),
      desc:   limpia(g("Descripcion") || n.textContent).slice(0, TOPE_DESC),
      /* Se entrega TEXTO: las reglas exigen `p.fact is string`. */
      fact:   cantidadTexto(g("Cantidad")),
      /* Lo facturado llega con la cantidad; lo recibido se captura en el Paso 3. */
      recib:  "",
      real:   "",
      /* El conteo por división (PV/BR) se captura en el Paso 4, no viene del CFDI. */
      realPV: "",
      realBR: ""
    };
  }).filter(p=>p.codigo || p.desc);
  /* Aviso: una partida SIN código no se puede guardar. partidaValida() exige
     `p.codigo.size() > 0`, así que ese documento daría permission-denied. Se
     informa con el conteo y el nombre del atributo alterno (ClaveProdServ, que
     es obligatorio en el CFDI) para que la causa quede explícita. */
  const sinCodigo = crudo.filter(p=>!p.codigo).length;
  const aviso = sinCodigo
    ? `Atención: ${sinCodigo} de ${crudo.length} partida(s) no traen código de artículo. ` +
      `Captúralo a mano (sugerencia: usa la clave de producto del SAT).`
    : "";
  return {partidas:crudo, cabecera:leerCabeceraCFDI(doc), fuente:"XML CFDI", aviso};
}

/* Toma folio, proveedor y fecha del comprobante, para no teclearlos tampoco.
   Los recortes replican los topes de contenidoValido() (folio 60, proveedor 120):
   una razón social larga hacía que el guardado fallara con permission-denied. */
function leerCabeceraCFDI(doc){
  const g=(tag,attr)=>{const n=doc.getElementsByTagName(tag)[0];return n?(n.getAttribute(attr)||""):"";};
  const emisor = doc.getElementsByTagName("cfdi:Emisor")[0] || doc.getElementsByTagName("Emisor")[0];
  /* El folio del CFDI es el identificador de la factura. El atributo estándar es
     Folio, pero hay comprobantes que solo traen Serie (o nada en Folio y el dato
     dentro del texto). Se intentan, en orden: Folio; Serie + Folio; Folie (error
     frecuente de captura en emisores); y por último el Folio del Timbre Fiscal
     Digital, que el SAT asigna y es único. Se conserva el UUID solo si no hubo
     ninguna otra opción, porque es largo pero identifica la factura sin dudas. */
  const folioSucio = limpia(g("cfdi:Comprobante","Folio"));
  const serie      = limpia(g("cfdi:Comprobante","Serie"));
  /* UUID del timbre fiscal: identifica la factura sin ambigüedad. Se expone
     aparte (campo `uuid`) para la carga múltiple, que deduplica por él cuando
     está presente y cae a `proveedor·folio` cuando no. */
  const uuid       = limpia(g("cfdi:TimbreFiscalDigital","UUID") || g("TimbreFiscalDigital","UUID"));
  let folio = folioSucio, origenFolio = folioSucio ? "Comprobante/Folio" : "";
  if(!folio && serie){ folio = `${serie} ${folioSucio}`.trim(); origenFolio = "Serie + Folio"; }
  if(!folio){
    const alterno = limpia(g("cfdi:Comprobante","Folie"));
    if(alterno){ folio = alterno; origenFolio = "Comprobante/Folie (atributo no estándar)"; }
  }
  if(!folio){
    if(uuid){ folio = uuid; origenFolio = "UUID del timbre fiscal"; }
  }
  if(!folio && serie){ folio = serie; origenFolio = "Serie"; }
  return {
    /* El recorte replica el tope de contenidoValido() (folio 60): una cadena más
       larga hacía que el guardado fallara con permission-denied. */
    folio: folio.slice(0, 60),
    /* Se informa de dónde salió el folio: si vino del UUID conviene que el
       usuario lo sepa, porque no coincide con el número impreso en el papel. */
    folioOrigen: folio ? origenFolio : "",
    /* UUID del timbre: se conserva aparte para la clave de duplicados del lote. */
    uuid: uuid.slice(0, 60),
    fecha:  limpia(g("cfdi:Comprobante","Fecha").slice(0,10)),
    proveedor: limpia(emisor ? emisor.getAttribute("Nombre") : "").slice(0, 120)
  };
}

/* --- PDF: se lee el texto de todas las páginas y se buscan renglones --- */
async function extraerPDF(archivo){
  const pdfjs = window.pdfjsLib;
  if(!pdfjs) throw new Error("No se pudo cargar el lector de PDF. Revisa tu conexión y recarga la página.");
  pdfjs.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  const datos = await archivo.arrayBuffer();
  const doc = await pdfjs.getDocument({data:datos}).promise;
  const lineas = [];
  for(let n=1;n<=doc.numPages;n++){
    const pag = await doc.getPage(n);
    const cont = await pag.getTextContent();
    /* pdf.js entrega fragmentos sueltos: se agrupan por coordenada Y. */
    const porY = new Map();
    cont.items.forEach(it=>{
      const y = Math.round(it.transform[5]);
      if(!porY.has(y)) porY.set(y,[]);
      porY.get(y).push({x:it.transform[4], t:it.str});
    });
    [...porY.entries()].sort((a,b)=>b[0]-a[0]).forEach(([,frs])=>{
      const txt = frs.sort((a,b)=>a.x-b.x).map(f=>f.t).join(" ").replace(/\s+/g," ").trim();
      if(txt) lineas.push(txt);
    });
  }
  return lineas;
}

/* Interpreta cada renglón del PDF: código al inicio y cantidad al final.
   Es heurística porque el PDF no tiene estructura; el usuario revisa y corrige. */
function partidasDesdeLineas(lineas){
  const out=[];
  const basura = /^(subtotal|total|importe|iva|descuento|folio|fecha|rfc|factura|cliente|direcci|p[áa]gina|cantidad|precio|unidad|clave|no\.?\s*identif|descripci)/i;
  lineas.forEach(l=>{
    if(basura.test(l)) return;
    /* Patrón: código ... cantidad (la cantidad suele cerrar el renglón). */
    const m = l.match(/^([A-Za-z0-9][A-Za-z0-9._\-/]{2,29})\s+(.{3,80}?)\s+(\d{1,6}(?:[.,]\d{1,3})?)\s*(?:pz|pza|pieza|piezas|kg|m|caja|paq|und)?\.?$/i);
    if(!m) return;
    const cant = cantidadTexto(m[3]);
    if(cant === "" ) return;
    const codigo = limpia(m[1]), desc = limpia(m[2]);
    /* Descarta renglones que en realidad son totales o claves fiscales. */
    if(!codigo || /^\d{6,}$/.test(codigo)) return;
    /* Se entregan los SEIS campos del esquema (ver partidaValida() en
       firestore.rules): los conteos por división quedan vacíos, para que la
       partida esté completa aunque no pase por aplicarExtraccion(). */
    out.push({
      codigo: codigo.slice(0, TOPE_CODIGO),
      desc:   desc.slice(0, TOPE_DESC),
      fact:   cant,
      recib:  "",
      real:   "",
      realPV: "",
      realBR: ""
    });
  });
  return out;
}

/* Orquesta la lectura: decide por extensión y tipo real del archivo. */
async function leerFactura(archivo){
  const nombre = (archivo.name||"").toLowerCase();
  const esPdf = nombre.endsWith(".pdf") || archivo.type==="application/pdf";
  if(esPdf){
    const lineas = await extraerPDF(archivo);
    return {partidas:partidasDesdeLineas(lineas), cabecera:{}, fuente:"PDF", lineas};
  }
  return extraerXML(await archivo.text());
}


/* Refleja en los campos del Paso 1 lo que se tomó de la factura.
   Se hace por DOM porque render() aún no ha corrido: los inputs ya están en
   pantalla con los valores viejos y el usuario debe VER que se llenaron. */
function pintarCabecera(campos){
  (campos||[]).forEach(k=>{
    const el = document.querySelector(`[data-i="c"][data-k="${k}"]`);
    /* Al traer el dato de la factura (XML/PDF) se actualiza el valor por defecto:
       ese valor nació del SISTEMA, no del usuario, así que no se marca como
       "modificado" si luego avanza el paso sin tocarlo (ver el evento change). */
    if(el){ el.value = A[k]; if("def" in el.dataset) el.dataset.def = String(A[k] == null ? "" : A[k]); }
  });
}

/* ¿Ya hay otra auditoría guardada con ese folio? Se compara sin distinguir
   mayúsculas ni espacios, y se ignora la auditoría abierta (comparando ids). */
async function yaExisteFolio(folio){
  const f = String(folio||"").trim().toLowerCase();
  if(!f) return null;
  /* window._list puede estar vacía si el usuario nunca abrió el historial: en
     ese caso se consulta a Firestore. Si la lectura falla (red bloqueada), se
     sigue sin avisar en lugar de impedir la captura. */
  let lista = window._list;
  if(!Array.isArray(lista) || !lista.length){
    try{ lista = await store.all(); }catch(err){ return null; }
  }
  return (lista||[]).find(x=>x && x.id !== A.id
    && String(x.folio||"").trim().toLowerCase() === f) || null;
}

/* Avisa si el folio de la factura ya fue capturado. Un folio es la identidad de
   la factura: capturarlo dos veces duplica el conteo de ajuste de inventario.
   Es un AVISO, no un bloqueo: una factura puede recibirse en dos parcialidades
   legítimas y el criterio final es del encargado. */
async function revisarFolioDuplicado(){
  const caja = document.getElementById("facturaMsg");
  if(!caja) return;
  if(!String(A.folio||"").trim()) return;
  const previo = await yaExisteFolio(A.folio);
  if(!previo) return;
  caja.insertAdjacentHTML("afterbegin",
    `<div class="msg msg-bad">
      <strong>Atención: el folio ${esc(A.folio)} ya está capturado</strong>
      (${esc(previo.fecha)} · ${esc(previo.proveedor||"sin proveedor")}${completa(previo)?"":" · en captura"}).
      Si estás capturando la misma factura, ábrela desde el historial en lugar de duplicarla:
      el conteo de ajuste de inventario se contaría dos veces.
    </div>`);
}

/* Pinta la vista previa: el usuario decide qué se queda antes de guardar nada. */
let facturaPendiente = null;
function pintarExtraccion(res, nombreArchivo){
  const caja = document.getElementById("facturaMsg");
  if(!caja) return;
  facturaPendiente = res;
  const p = res.partidas;
  if(!p.length){
    const extra = res.lineas
      ? `<details class="det-pdf"><summary>Ver el texto que se leyó del PDF (${res.lineas.length} líneas)</summary>
         <pre class="pre-pdf">${esc(res.lineas.slice(0,80).join("\n"))}</pre></details>`
      : "";
    caja.innerHTML = `<div class="msg">No se detectaron partidas en <strong>${esc(nombreArchivo)}</strong>.
      Captura las partidas a mano.${extra}</div>`;
    return;
  }
  caja.innerHTML = `<div class="card mt-lg v-ok">
    <p class="hint mb-s"><strong>${p.length} partidas detectadas</strong> en ${esc(res.fuente)}.
    Revisa y corrige lo que haga falta; solo se guardará lo que confirmes.</p>
    ${res.aviso ? `<div class="msg mb-s">${esc(res.aviso)}</div>` : ""}
    <div class="tw"><table><caption class="sr">Partidas detectadas en el archivo cargado</caption><tr><th scope="col">#</th><th scope="col">Código (no. de parte)</th><th scope="col">Descripción</th><th scope="col" class="n">Cantidad</th><th scope="col">Usar</th></tr>
    ${p.map((x,i)=>`<tr>
      <td>${i+1}</td>
      <td><input data-x="codigo" data-j="${i}" aria-label="Código de la partida detectada ${i+1}" value="${esc(x.codigo)}"></td>
      <td><input data-x="desc" data-j="${i}" aria-label="Descripción de la partida detectada ${i+1}" value="${esc(x.desc)}"></td>
      <td class="n"><input type="number" min="0" step="1" data-x="fact" data-j="${i}" aria-label="Cantidad de la partida detectada ${i+1}" value="${esc(x.fact)}"></td>
      <td><input type="checkbox" data-x="usar" data-j="${i}" checked aria-label="Cargar la partida detectada ${i+1}" class="cb-auto"></td>
    </tr>`).join("")}
    </table></div>
    <div class="bar"><button class="btn" id="aplicarFact">Cargar ${p.length} partidas</button>
    <button class="btn sec" id="cancelarFact">Cancelar</button></div>
    <p class="hint mt-s">Al cargar, el archivo se descarta de la memoria. No se guarda ninguna copia.</p>
  </div>`;
}

/* ¿La fila está TOTALMENTE vacía? Sin código, sin descripción y sin ninguna
   cantidad (facturada, recibida o de anaquel). Las marcas internas de fusión
   (`pid`, `_t`, `_m`) NO cuentan como dato: una fila que se creó en blanco y
   luego pasó por normalizar() (que le asigna `pid`) sigue estando vacía. */
function partidaVacia(p){
  if(!p) return true;
  return !["codigo","desc","fact","recib","realPV","realBR","real"].some(k=>String(p[k]??"").trim());
}

/* Vuelca lo confirmado en las partidas de la auditoría, sin tocar el archivo. */
function aplicarExtraccion(){
  facturaRecortada = 0;
  if(!facturaPendiente) return 0;
  const nuevas = facturaPendiente.partidas.map((x,i)=>({x,i}))
    .filter(({i})=>{
      const c = document.querySelector(`[data-x="usar"][data-j="${i}"]`);
      /* La vista previa NO siempre está en pantalla (p. ej. al cargar el archivo
         desde el Paso 1 el usuario confirma en el mismo lugar): sin casilla se
         entiende que la partida se usa. */
      return !c || c.type !== "checkbox" || c.checked;
    })
    .map(({x,i})=>{
      const val=(k,def)=>{
        const el=document.querySelector(`[data-x="${k}"][data-j="${i}"]`);
        /* Solo cuenta un input REAL: el DOM mínimo de las pruebas devuelve un
           nodo genérico para cualquier selector, y ese nodo no es la vista previa
           en pantalla (p. ej. al cargar el archivo desde el Paso 1). */
        return el && el.tagName === "INPUT" && typeof el.value === "string" ? el.value : def;
      };
      /* cantidadTexto() garantiza TEXTO y el máximo de 12 caracteres que
         exigen las reglas de Firestore. Antes se usaba String(aNumero(...)||""),
         que convertía "0" en "" y dejaba pasar notaciones largas. */
      /* Los topes replican el tamaño máximo que aceptan las reglas para codigo
         (60) y desc (300): sin ellos, una descripción larga del CFDI hacía que
         Firestore rechazara el documento completo con permission-denied. */
      return {
        codigo: limpia(val("codigo",x.codigo)).slice(0, TOPE_CODIGO),
        desc:   limpia(val("desc",x.desc)).slice(0, TOPE_DESC),
        fact:   cantidadTexto(val("fact",x.fact))
      };
    })
    /* El filtro exige código porque partidaValida() rechaza `codigo` vacío
       (`p.codigo.size() > 0`). extraerXML() ya garantiza un código mediante el
       respaldo ClaveProdServ, así que solo se descarta si el usuario borró el
       campo a mano o la cantidad quedó en cero. */
    .filter(x=>x.codigo && aNumero(x.fact)>0)
    /* Se completan los campos de la partida aquí y también en extraerXML():
       las reglas exigen que existan TODOS, aunque vayan vacíos. Si faltara uno
       solo, Firestore rechaza el documento completo.
       Los conteos por división (PV/BR) nacen vacíos: se capturan en el Paso 4.
       `sicar` ya NO se agrega. */
    .map(x=>({codigo:x.codigo, desc:x.desc, fact:x.fact, recib:"", real:"", realPV:"", realBR:""}));
  if(!nuevas.length) return 0;
  /* Se respeta el tope de partidas que exigen las reglas de Firestore. */
  const libres = MAX_PARTIDAS - A.partidas.length;
  const van = nuevas.slice(0, libres);
  /* Cuántas se quedaron fuera por el tope: se avisa al confirmar (ver el listener de
     "aplicarFact"), porque recortar en silencio dejaba el folio incompleto. */
  facturaRecortada = nuevas.length - van.length;
  /* NADA EN BLANCO: se descartan las partidas TOTALMENTE vacías que hubiera antes
     de agregar las extraídas (la fila inicial de blank()/linea0(), o la que quedó
     sin datos después de borrarle el contenido). Antes solo se reconocía la fila
     inicial exacta (código/descripción/cantidad vacíos) y una con rastro (`pid`,
     `_m`, o cantidades de PV/BR) sobrevivía como recuadro en blanco al final.
     Nunca se toca una partida que tenga algún dato capturado. */
  const antes = A.partidas.filter(p=>!partidaVacia(p));
  /* Se construye una lista NUEVA en vez de reasignar la que ya está en `A.partidas`
     antes de leerla: así las partidas previas siguen ahí y solo se les añaden las
     nuevas (antes se hacía `A.partidas = A.partidas.filter(...).concat(van)` en una
     sola expresión, y lo que quedaba era solo la lista filtrada). */
  for(const x of van) antes.push(x);
  A.partidas = antes;
  /* Si no quedó nada (por ejemplo, el tope ya estaba lleno), se deja una fila
     para poder seguir capturando. */
  if(!A.partidas.length) A.partidas = [linea0()];
  return van.length;
}

/* ===== Carga múltiple de XML (un CFDI = una auditoría) =====
   El usuario puede elegir VARIOS XML en el Paso 1. Cada comprobante se convierte
   en una auditoría propia (su id, su folio, su creado) con las partidas del CFDI,
   y TODAS quedan guardadas en el historial. Es un proceso "omitir y seguir": si un
   archivo falla (dañado, sin partidas, duplicado o demasiado grande) NO se aborta
   el lote: se omite y se informa. Nada se guarda a medias: cada auditoría se
   persiste completa con normalizar() (el mismo esquema que exigen las reglas). */

/* Clave con la que se detecta una factura repetida DENTRO del lote.
   Se prefiere el UUID del timbre fiscal (identifica la factura sin dudas); si el
   CFDI no lo trae, se usa `proveedor·folio`. En minúsculas y sin espacios sobrantes
   para no contar como distintas dos capturas de la misma factura. */
function claveFacturaDe(cabecera){
  const uuid = String((cabecera&&cabecera.uuid)||"").trim().toLowerCase();
  if(uuid) return "uuid:" + uuid;
  const prov = String((cabecera&&cabecera.proveedor)||"").trim().toLowerCase();
  const folio = String((cabecera&&cabecera.folio)||"").trim().toLowerCase();
  return "pf:" + prov + "\u00b7" + folio;
}

/* Clave con la que se compara un CFDI del lote contra las auditorías YA GUARDADAS
   (Firestore/local). Solo se dispone de la cabecera, no del timbre, así que se usa
   proveedor + folio normalizados con normalizarTexto() (minúsculas, sin acentos y
   sin espacios sobrantes). Así una factura capturada ayer como "Refaccionaria del
   Norte" · "A-1001" se reconoce aunque el XML de hoy traiga "REFACCIONARIA DEL
   NORTE" · "a-1001". Devuelve "" si falta cualquiera de los dos datos. */
function claveGuardadaDe(cabecera){
  const prov = normalizarTexto((cabecera&&cabecera.proveedor)||"");
  const folio = normalizarTexto((cabecera&&cabecera.folio)||"");
  if(!prov || !folio) return "";
  return prov + "\u00b7" + folio;
}

/* Convierte las partidas crudas del CFDI al esquema completo que exigen las reglas
   (todos los campos presentes, cantidades como texto). Devuelve TODAS las partidas
   válidas (código y cantidad>0); el tope lo aplica quien llama, para poder avisar
   cuántas se quedaron fuera. */
function partidasDeCFDI(crudas){
  return (crudas||[])
    .map(x=>({
      codigo: limpia(x.codigo).slice(0, TOPE_CODIGO),
      desc:   limpia(x.desc).slice(0, TOPE_DESC),
      fact:   cantidadTexto(x.fact),
      recib:  "", real: "", realPV: "", realBR: ""
    }))
    .filter(x=>x.codigo && aNumero(x.fact)>0);
}

/* Arma la auditoría NUEVA a partir de un CFDI ya leído. El responsable sale de la
   sesión (`email`), igual que en guardar(). `paso` = 2 cuando el CFDI trae cabecera
   (fecha, proveedor y folio) y partidas; si falta algo, queda en 1 para completarlo. */
function auditoriaDesdeCFDI(res){
  const cab = res.cabecera || {};
  const a = blank();
  a.fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(cab.fecha||"")) ? cab.fecha : a.fecha;
  a.proveedor = String(cab.proveedor||"");
  a.folio = String(cab.folio||"");
  a.email = (usuario && usuario.email) || "";
  /* El tope se aplica aquí (y no en partidasDeCFDI) para poder decir en el resumen
     cuántas partidas de la factura no se cargaron. Antes se recortaban en silencio y
     el folio quedaba incompleto sin que nadie lo supiera. */
  const todas = partidasDeCFDI(res.partidas);
  const partes = todas.slice(0, MAX_PARTIDAS);
  if(todas.length > MAX_PARTIDAS) a.sobrantes = todas.length - MAX_PARTIDAS;
  a.partidas = partes.length ? partes : [linea0()];
  const cabeceraCompleta = !!(a.fecha && String(a.proveedor).trim() && String(a.folio).trim());
  a.paso = (partes.length && cabeceraCompleta) ? 2 : 1;
  return a;
}

/* Procesa un LOTE de archivos elegidos en el Paso 1. Devuelve un resumen con lo
   guardado y lo omitido para anunciarlo en la región aria-live. Nunca lanza por un
   archivo malo: se omite y se sigue con el siguiente. */
async function procesarLoteXML(archivos){
  const caja = document.getElementById("facturaMsg");
  const n = archivos.length;
  /* (1) Tope de cantidad. Se procesan los primeros y se avisa del resto. */
  const dentro = archivos.slice(0, MAX_LOTE_ARCHIVOS);
  const porCantidad = n - dentro.length;
  const guardados = [], omitidos = [];
  /* Claves vistas en ESTE lote: evita guardar dos veces la misma factura. */
  const vistas = new Set();
  /* Índice de lo YA guardado (Firestore/local), leído UNA sola vez al inicio del
     lote (no una lectura por archivo). Se compara por proveedor·folio normalizado.
     Si la lectura falla (sin red), se sigue: el dedupe contra lo guardado es una
     red de seguridad, no debe impedir procesar el lote. */
  const yaGuardadas = new Set();
  let cotejoFalló = false;
  try{
    const previos = await store.all();
    for(const p of (previos||[])){
      const k = claveGuardadaDe({proveedor:p&&p.proveedor, folio:p&&p.folio});
      if(k) yaGuardadas.add(k);
    }
  }catch(err){
    /* Sin red o sin permiso de lectura: se omite el cotejo contra lo guardado, pero
       el lote CONTINÚA. Se avisa también en pantalla (región aria-live) además de la
       consola, porque pudo quedar una factura sin detectar como repetida. */
    cotejoFalló = true;
    console.warn("No se pudo leer el historial para el cotejo del lote:", err && err.message);
  }
  const bytes = MAX_LOTE_MB * 1024 * 1024;
  for(const archivo of dentro){
    const nombre = archivo.name || "archivo";
    /* (2) Tope por archivo (5 MB). Se comprueba antes de leer para no cargarlo. */
    if(typeof archivo.size === "number" && archivo.size > bytes){
      omitidos.push({nombre, motivo:`pesa más de ${MAX_LOTE_MB} MB`});
      continue;
    }
    let res;
    try{
      /* El lote es de XML; se reutiliza extraerXML() para no duplicar el parser. */
      res = extraerXML(await archivo.text());
    }catch(err){
      omitidos.push({nombre, motivo: (err && err.message) || "no se pudo leer"});
      continue;
    }
    /* (3) Sin partidas: se omite y NUNCA se guarda (así lo pidió el usuario).
       Si la factura trae MÁS partidas que el tope, se guarda recortada pero se AVISA
       con el número exacto: antes el recorte era silencioso y el folio quedaba
       incompleto sin que la persona lo supiera (y sin poder borrar algo que no veía). */
    const todas = partidasDeCFDI(res.partidas);
    if(!todas.length){
      omitidos.push({nombre, motivo:"sin partidas: no se guardó"});
      continue;
    }
    res.partidasExcedidas = todas.length > MAX_PARTIDAS ? todas.length - MAX_PARTIDAS : 0;
    /* (4) Duplicado dentro del lote: se omite para no contar dos veces el ajuste. */
    const clave = claveFacturaDe(res.cabecera);
    if(vistas.has(clave)){
      omitidos.push({nombre, motivo:"factura repetida en el lote"});
      continue;
    }
    vistas.add(clave);
    /* (4b) Ya capturada antes: se compara contra el historial por proveedor·folio
       normalizado. Se omite para no contar dos veces el ajuste de inventario. Es
       más laxo que el dedupe interno (no hay UUID del timbre en lo guardado), así
       que solo aplica cuando el CFDI trae proveedor Y folio. */
    const claveGuardada = claveGuardadaDe(res.cabecera);
    if(claveGuardada && yaGuardadas.has(claveGuardada)){
      omitidos.push({nombre, motivo:`ya capturada antes (folio ${String((res.cabecera&&res.cabecera.folio)||"").trim()})`});
      continue;
    }
    /* (5) Se persiste la auditoría completa. */
    const a = normalizar(auditoriaDesdeCFDI(res));
    if(usuario){ a.uid = usuario.uid; a.email = usuario.email || ""; }
    a.actualizado = Date.now();
    try{
      await store.save(JSON.parse(JSON.stringify(a)));
      guardados.push({nombre, folio:a.folio, proveedor:a.proveedor, paso:a.paso, sobrantes:res.partidasExcedidas||0});
    }catch(err){
      omitidos.push({nombre, motivo:(err && err.message) || "no se pudo guardar"});
    }
  }
  /* Resumen en la región aria-live (#facturaMsg) que ya está en el HTML. */
  if(caja){
    const filasG = guardados.map(g=>`<li><strong>${esc(g.folio||"sin folio")}</strong> · ${esc(g.proveedor||"sin proveedor")} <span class="hint">(Paso ${g.paso}${g.sobrantes?` · ${g.sobrantes} partida(s) no cupieron`:""})</span></li>`).join("");
    const filasO = omitidos.map(o=>`<li>${esc(o.nombre)}: <strong>${esc(o.motivo)}</strong></li>`).join("");
    caja.innerHTML = `<div class="card mt-lg ${guardados.length?"v-ok":"v-bad"}">
      <p class="hint mb-s"><strong>${guardados.length} de ${n} XML guardados</strong> como auditorías aparte${omitidos.length?`, ${omitidos.length} omitidos`:""}.</p>
      ${guardados.length?`<ul class="lista-lote">${filasG}</ul>`:""}
      ${omitidos.length?`<p class="hint mb-s">Omitidos (no se guardaron):</p><ul class="lista-lote">${filasO}</ul>`:""}
      ${porCantidad>0?`<p class="hint">Se ignoraron ${porCantidad} archivo(s) más: el máximo es ${MAX_LOTE_ARCHIVOS} por lote.</p>`:""}
      ${cotejoFalló?`<p class="hint v-bad" role="status">${esc(AVISO_COTEJO_FALLIDO)}</p>`:""}
    </div>`;
  }
  /* Resumen en texto plano para el aviso del Historial (donde se deja al usuario). */
  const resumenTexto = `${guardados.length} de ${n} XML guardados como auditorías aparte` +
    (guardados.some(g=>g.sobrantes) ? `; ${guardados.filter(g=>g.sobrantes).length} folio(s) con partidas recortadas por el tope de ${MAX_PARTIDAS}` : "") +
    (omitidos.length ? `; ${omitidos.length} omitidos (${omitidos.map(o=>o.motivo).join(", ")})` : "") +
    (porCantidad>0 ? `; ${porCantidad} ignorados por pasar de ${MAX_LOTE_ARCHIVOS}` : "") +
    (cotejoFalló ? `; ${AVISO_COTEJO_FALLIDO}` : "") + ".";
  return {guardados, omitidos, porCantidad, cotejoFalló, resumenTexto};
}


/* ===== PDF ===== */
/* Verifica que las librerías del CDN estén disponibles antes de generar nada.
   Si el navegador bloqueó cdnjs (bloqueador de anuncios, red restringida,
   ERR_BLOCKED_BY_CLIENT), window.jspdf queda undefined y el botón "no hacía
   nada" con un error incomprensible (Cannot destructure property 'jsPDF'...).
   El PDF se genera en el navegador: no depende de Firestore ni de la sesión. */
function pdfListo(){
  if(!window.jspdf || typeof window.jspdf.jsPDF !== "function") return false;
  return true;
}
function avisoPdf(){
  return "No se pudieron cargar las librerías del PDF (jspdf desde cdnjs). " +
    "Revisa que el navegador o la red no estén bloqueando cdnjs.cloudflare.com, " +
    "o genera el reporte desde otra red. El resto de la aplicación sigue funcionando.";
}

/* Reporte PDF. El dibujo vive en reporte.js (módulo con pruebas); aquí solo se
   valida que las librerías del CDN estén cargadas, se genera el documento y se
   entrega. Devuelve { doc, nombre } para que el llamador decida qué hacer
   (descargar o compartir). */
function generarPDF(list, titulo){
  if(!pdfListo()) throw new Error(avisoPdf());
  if(!window.jspdf.jsPDF.API || !window.jspdf.jsPDF.API.autoTable){
    /* autoTable se registra como plugin de jsPDF al cargarse: sin él la tabla de
       artículos no se dibujaría y el PDF saldría sin partidas. */
    throw new Error(avisoPdf());
  }
  return generarReporte(list, titulo, (utiles, tit, d)=>{
    const doc = d || new window.jspdf.jsPDF({ unit: "pt", format: "letter" });
    dibujarReporte(utiles, tit, doc);
    return doc;
  });
}

/* Descarga el PDF (comportamiento de siempre). Devuelve el nombre del archivo. */
function crearPDF(list, titulo){
  const { doc, nombre } = generarPDF(list, titulo);
  doc.save(nombre);
  return nombre;
}

/* ¿Se puede compartir un ARCHIVO PDF con este navegador? La Web Share API de
   archivos solo existe en algunos móviles/navegadores (Android Chrome, Safari
   iOS 15+). Se comprueba de verdad: tener `navigator.share` no garantiza que
   acepte archivos (`navigator.canShare` es la prueba). */
function puedeCompartirPDF(archivo){
  try{
    return !!(navigator.canShare && navigator.share && archivo && navigator.canShare({ files: [archivo] }));
  }catch(err){ return false; }
}

/* COMPARTIR el PDF sin descargarlo primero (Paso 5).
   · Si el navegador sabe compartir archivos: se abre la hoja de compartir del
     sistema con el PDF adjunto.
   · Si no (escritorio, navegadores sin soporte): se DESCARGA el archivo, se avisa
     con claridad y se abre la vista previa en una pestaña nueva.
   · Si el usuario cancela la hoja de compartir, no es un error: no se hace nada. */
async function compartirPDF(list, titulo){
  const { doc, nombre } = generarPDF(list, titulo);
  let archivo = null;
  try{
    const blob = doc.output("blob");
    archivo = new File([blob], nombre, { type: "application/pdf" });
  }catch(err){ archivo = null; }
  if(archivo && puedeCompartirPDF(archivo)){
    try{
      await navigator.share({ files: [archivo], title: titulo, text: "Reporte de hallazgos" });
      return "compartido";
    }catch(err){
      /* AbortError = el usuario cerró la hoja de compartir: no es un fallo. */
      if(err && err.name === "AbortError") return "cancelado";
      /* Cualquier otro fallo cae al camino de descarga + vista previa. */
    }
  }
  /* Descarga directa (la app sigue funcionando aunque el sistema no comparta). */
  doc.save(nombre);
  /* Vista previa: se abre el PDF en una pestaña nueva. Si el navegador bloquea la
     pestaña (popup), no pasa nada: el archivo ya se descargó. */
  try{
    const url = URL.createObjectURL(doc.output("blob"));
    window.open(url, "_blank", "noopener");
    setTimeout(()=>URL.revokeObjectURL(url), 60000);
  }catch(err){ /* sin vista previa: la descarga ya quedó hecha */ }
  return "descargado";
}


/* El arranque lo dispara onAuthStateChanged: con sesión pinta la app, sin sesión pinta el login. */
if(!cloud) render();
