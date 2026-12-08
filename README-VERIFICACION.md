# Microinventarios — verificación de cuentas y despliegue

## Por qué aparece «Firestore rechazó la operación (permission-denied)»

Las reglas exigen **correo verificado** (`email_verified == true`). Las cuentas
creadas a mano en la consola de Firebase nacen con `emailVerified = false`, por
eso el login entra pero Firestore rechaza leer o guardar.

## Cómo verificarlo (elige una opción)

### Opción A — Desde la propia app (recomendada, ya implementada)
El usuario solo tiene que iniciar sesión con su correo y contraseña. La app:

1. Detecta que el correo no está verificado.
2. **Envía el correo de verificación automáticamente** con `sendEmailVerification`.
3. Muestra la pantalla «Verifica tu correo para continuar» con:
   - **Reenviar correo** (con cuenta atrás de 60 s, por el límite de Firebase).
   - **Ya verifiqué mi correo** (recarga el token y entra sin re-login).
   - **Usar otra cuenta** (cierra la sesión).

El enlace del correo regresa a la app (`continueUrl` = URL de la página). No hace
falta tocar la consola de Firebase.

> **Requisito de dominio:** en Firebase → Authentication → Settings → *Dominios
> autorizados* deben figurar los dominios desde donde se abre la app (por ejemplo
> `localhost` y el dominio de producción). Si falta, el SDK devuelve
> `auth/unauthorized-continue-uri` y la app lo indica con ese mensaje.


### Opción B — Desde la consola de Firebase (si el correo no llega)
1. Abre https://console.firebase.google.com/project/microinventarios-a7998/authentication/users
2. Menú de tres puntos (⋮) del usuario → **Send email verification**.
3. Revisa la plantilla del correo en Authentication → Templates si no llega.

### Opción C — Crear la cuenta ya verificada por Admin SDK
Requiere una clave de servicio (**nunca** la pongas en el HTML):

```js
// script local, con: npm i firebase-admin
const admin = require("firebase-admin");
admin.initializeApp({ credential: admin.credential.applicationDefault() });

await admin.auth().createUser({
  email: "usuario@dominio.com",
  password: "ContraseñaTemporal123",
  emailVerified: true,
});
```
Ejecuta con `GOOGLE_APPLICATION_CREDENTIALS=ruta/clave-servicio.json node alta.js`.

## Errores de consola que NO son fallas de la app

### `Access to fetch at 'https://cdn.tailwindcss.com/' blocked by CORS`
Este proyecto **no usa Tailwind** (verificado: 0 referencias en el repositorio).
El error lo produce una **extensión del navegador** (Tailwind DevTools, React
DevTools, Wappalyzer u otra) que intenta descargar ese CDN en cada página.
Además, `cdn.tailwindcss.com` es solo para desarrollo, nunca para producción.
**Se comprueba así:** abre la app en incógnito (Ctrl+Shift+N); el error desaparece.

### `net::ERR_BLOCKED_BY_CLIENT` en `firestore.googleapis.com`
Código que emite el navegador cuando **una extensión cancela la petición**.
No lo puede generar la aplicación. Causa habitual: bloqueador de anuncios
(uBlock, AdBlock, Brave Shields, Privacy Badger) que corta el canal del
WebChannel de Firestore por confundirlo con un rastreador.

**Efecto real:** Firebase reintenta sin rendirse y la operación se queda
esperando. La app ahora **corta a los 15 s** con un mensaje claro en lugar de
dejar la pantalla trabada.

**Soluciones, de más simple a más completa:**
1. Abrir la app en **incógnito** o desactivar extensiones en ese sitio.
2. Poner `firestore.googleapis.com` y `*.googleapis.com` en la lista blanca
   del bloqueador para el dominio de la app.
3. En equipos de la empresa, usar un navegador con perfil limpio o desplegar
   la app como **PWA** (los bloqueadores no interfieren igual).

> Las peticiones `.../Terminate` que aparecen en el log son **normales**:
> Firestore cierra sus canales abiertos al descargar la página. Solo son
> preocupantes si van acompañadas de un error de escritura.

### Códigos de estado de transporte
`400` y `404` en las peticiones a `google.firestore.v1.Firestore` son
**respuestas normales** del protocolo de streaming (apertura y cierre de
canales). No indican fallo por sí mismos.

## Seguridad del despliegue

La `apiKey` de Firebase es **pública por diseño**: va incrustada en el HTML de
cualquier app web de Firebase. Identifica el proyecto, no autoriza nada. Lo que
realmente protege los datos son las **reglas de Firestore**, que sí exigen
sesión y correo verificado.

**Lo que NUNCA debe subirse al repositorio:** claves de servicio del Admin SDK
(`clave-servicio.json`), archivos `.env` con secretos, o cualquier credencial de
cuenta de servicio. `firestore.rules` está en `.gitignore`, lo cual está bien
para no exponer la topología, pero conviene mantener una copia de respaldo
privada porque es la única barrera entre los datos y el público.

## Despliegue de reglas

```bash
cd "c:\Users\Keep On Code\Documents\MicroInventarios"
firebase login
firebase deploy --only firestore:rules
```

Comprueba que subieron: Firebase → Firestore → Reglas (debe verse el bloque
de `auditorias` con `correoVerificado()`).

### Freno de seguridad (`predeploy`)

`firebase deploy` corre antes `scripts/freno-predeploy.mjs`, que **aborta** el
despliegue si:

1. no hay repositorio git utilizable;
2. `HEAD` no está en `main` (rama principal), o `main` no apunta al mismo commit
   que `origin/main`;
3. `git status` tiene cambios sin commitear (los **ignorados no cuentan**:
   `informes/`, `*.log`, `.firebase/`…);
4. el proyecto de Firebase resuelto no es el de producción
   (`microinventarios-a7998`).

La razón: el deploy publica la copia del **disco**, no un commit. Con cambios
sueltos, lo que llega a producción no está en el historial, no se puede
revertir con `git revert` y puede dejar al cliente desalineado con las reglas.

**Escape explícito (nunca por defecto).** Para una urgencia deliberada o para
CI con el checkout ya verificado:

```bash
# PowerShell
$env:FIREBASE_DEPLOY_SIN_FRENO=1; firebase deploy --only hosting
# Git Bash / macOS / Linux
FIREBASE_DEPLOY_SIN_FRENO=1 firebase deploy --only hosting
```

Deja rastro en la salida (`⚠️ freno de predeploy OMITIDO`) y hay que anotarlo en
el registro del turno. Para comprobar el freno sin desplegar:
`node scripts/freno-predeploy.mjs`.

#### Si `sw.js` quedó modificado después de un despliegue

El segundo `predeploy` es `node scripts/actualizar-version-sw.mjs`, que **reescribe
`const VERSION` en `sw.js`** con el hash del contenido. Por eso, al terminar
cualquier despliegue, `git status` muestra `M sw.js`: no es un error ni un cambio
manual, es el versionado automático que el deploy acaba de necesitar.

Como el freno exige el árbol limpio, el **siguiente** despliegue abortaría con
«hay 1 cambio(s) sin commitear: M sw.js». La forma correcta de seguir:

```powershell
# 1) asegurarse de que el árbol solo tiene ese cambio
git status --porcelain

# 2) commitear la versión que produjo el despliegue anterior
git add sw.js
git commit -m "chore(sw): versiona el shell con la version desplegada"

# 3) publicar el commit (el freno exige main == origin/main)
git push origin main

# 4) comprobar el freno ANTES de desplegar: debe terminar con
#    "freno: OK, se puede desplegar." y salir con código 0
node scripts/freno-predeploy.mjs

# 5) desplegar. El predeploy volverá a subir la VERSION (incluye el SHA del
#    commit) y dejará sw.js modificado otra vez: es lo esperado.
firebase deploy --only hosting
```

Requisitos de `firebase deploy`: tener `firebase-tools` instalado
(`npm i -g firebase-tools`) y la sesión abierta (`firebase login`). El comando se
lanza desde la raíz del repositorio.

Si lo que buscas es que `sw.js` quede limpio **sin** desplegar (por ejemplo, tras
un despliegue cancelado), basta con revertirlo a la versión del commit:
`git checkout -- sw.js` (o `git restore sw.js`). Nunca lo edites a mano.



## Trazabilidad, reglas nuevas y purga de folios

### Historial de cambios (`auditorias/{id}/historial/{cambioId}`)

- Se escribe **en la misma transacción** que el folio (`store.save()`), con
  `{ por, en, detalle, antes, despues }`. `en` es `request.time` (hora del
  servidor) y `por` debe ser el correo del token: las reglas lo exigen.
- Las reglas **solo permiten crear y leer**: no hay `update` ni `delete` (un
  historial editable no es un historial).
- Se consulta desde el Historial con el botón **Cambios** de cada fila.
- Si la escritura de una entrada falla (red, reglas atrasadas), el folio se
  guarda igual: perder una entrada nunca debe costar el conteo.

### Vaciado destructivo (hallazgo B)

Un cambio que deje **`folio` y `proveedor` vacíos a la vez** sobre un documento
que sí los tenía se rechaza:

- en el cliente, con el aviso «No se guardó: el cambio dejaría el folio sin
  número y sin proveedor…» (no gasta red);
- en `firestore.rules` (`cambioAuditable()`), salvo que quien guarda suba `rev`
  incrementado y firme con su correo (vaciado deliberado, queda en el historial).

### Purga automática de folios (> 7 días tras finalizar)

| Aspecto | Cómo queda |
|---|---|
| Criterio | Folio en **Paso 5** y **≥ 7 días (604800000 ms, `SEMANA_MS`)** desde `finalizadoEn`; si no existe esa marca (folios **atrasados** de cargas/migraciones previas) desde `creado`. El campo `fecha` (día de recepción) **no** interviene: puede ser anterior a `creado` y borraría folios recién capturados. Definido en `depuracion.js` (`esElegibleParaPurga`) y replicado en `firestore.rules` (`folioVencido()`), verificado por `tests/esquema.test.cjs`. |
| Sin excepciones | Se elimina aunque tenga diferencias, incidencias o comentarios, y sea de cualquier usuario. **Incluso el folio abierto en pantalla**: si venció, se borra y la app suelta la copia en memoria (abre un folio nuevo y avisa), para que el autoguardado no lo recree. |
| Mecanismo 1 (siempre activo) | La app purga **al abrirse** (una vez al día por dispositivo) y **al abrir el Historial**, aprovechando la lectura que ya hace `store.all()`: lo vencido se elimina y desaparece de la tabla al instante, sin esperar al cooldown de 20 h. Las reglas permiten a cualquier usuario activo borrar un folio **vencido de otro** (condición acotada: solo vencidos). |
| Sin ocultar fallos | La marca `localStorage.purga_vista` **solo** se renueva con una purga **completa**. Si algún `store.remove()` falla (p. ej. `permission-denied` porque las reglas no estaban desplegadas), no se fija la ventana de 20 h y en la consola aparece `[purga] no se pudo eliminar el folio …` con la causa y la pista de despliegue. El siguiente arranque o la apertura del Historial reintentan. |
| Mecanismo 2 (recomendado) | Workflow programado **gratuito** `.github/workflows/purga-folios.yml` + `scripts/purgar-folios.mjs` con Firebase Admin SDK. No depende de que nadie abra la app. |

> **Despliegue obligatorio:** la purga borra folios **ajenos** vencidos gracias a
> `folioVencido()` en `firestore.rules`. Si esas reglas aún no están desplegadas en
> `microinventarios-a7998`, los borrados desde la app fallan con `permission-denied`
> y los folios siguen a la vista. Orden correcto:
>
> ```bash
> firebase deploy --only firestore:rules      # primero las reglas
> firebase deploy --only hosting              # después la app
> firebase deploy --only firestore:rules,hosting   # o los dos a la vez
> ```

Para activar el workflow (una sola vez):

1. Google Cloud Console → proyecto `microinventarios-a7998` → **IAM y
   administración → Cuentas de servicio** → *Crear cuenta de servicio* con los
   roles **Cloud Datastore User** y **Firebase Admin SDK Administrator Service
   Agent** → *Claves → Agregar clave → JSON* (se descarga el archivo).
2. GitHub → repo → **Settings → Secrets and variables → Actions → New repository
   secret**: nombre `FIREBASE_SERVICE_ACCOUNT`, valor = el JSON completo.
   **Sin este secreto el workflow falla con un mensaje claro y no borra nada**:
   es el único paso manual que falta para que la purga corra también del lado de
   GitHub Actions.
3. Listo: corre todos los días a las 07:00 UTC y también a mano (*Actions →
   Purga de folios vencidos → Run workflow*, con opción de *modo seco*).

Comprobar en local sin borrar nada:

```bash
npm i --no-save firebase-admin
node scripts/purgar-folios.mjs --seco
```

El script imprime, por cada folio vencido, **qué campo decidió** la antigüedad
(`por finalizadoEn` o `por creado`) y cuántos días lleva, y lista aparte los
folios del Paso 5 **sin ninguna marca de fecha** (esos no se tocan: sin dato de
antigüedad no se borra evidencia).

## App Check (paso manual pendiente)

El código **no** inicializa App Check a propósito: si se activara en el cliente
sin registrar antes el sitio en la consola, todas las llamadas quedarían
rechazadas. Pasos, en este orden:

1. Firebase Console → **App Check** → pestaña *Apps* → la app web →
   **Registrar** con el proveedor **reCAPTCHA Enterprise**.
2. Crear la clave del sitio en <https://www.google.com/recaptcha/admin> (tipo
   *Puntuación*, dominio `microinventarios-a7998.web.app`). Google devuelve una
   **clave de sitio** con forma `6L…`.
3. En `firebase-config.js` añadir:
   ```js
   export const appCheckSiteKey = "6L..."; // reCAPTCHA Enterprise
   ```
   Para depurar en local se puede usar además
   `self.FIREBASE_APPCHECK_DEBUG_TOKEN = true;` antes de cargar `app.js`.
4. Añadir en `app.js` (arriba, junto a `initializeApp`):
   ```js
   import { initializeAppCheck, ReCaptchaEnterpriseProvider, getToken } from
     "https://www.gstatic.com/firebasejs/10.12.2/firebase-app-check.js";
   if (firebaseConfig.appCheckSiteKey) {
     initializeAppCheck(app, {
       provider: new ReCaptchaEnterpriseProvider(firebaseConfig.appCheckSiteKey),
       isTokenAutoRefreshEnabled: true
     });
   }
   ```
5. Solo cuando la pestaña *API* de App Check muestre **«Verificadas»** en
   Firestore, activar *Enforce* y (opcional) exigirlo en las reglas.
6. Añadir `https://www.google.com/recaptcha/` y
   `https://recaptchaenterprise.googleapis.com` a `connect-src` y
   `script-src` de la CSP de `firebase.json`.

## Límites que imponen las reglas

| Límite | Valor | Motivo |
|---|---|---|
| Partidas por auditoría | 70 | Sin recursión ni bucles en el lenguaje de reglas (`MAX_PARTIDAS` y `partidasValidas()` deben coincidir) |
| Longitud de `codigo` | 60 | Validación de entrada (OWASP ASVS V5) |
| Longitud de `desc` | 300 | Igual |
| Longitud de cantidades | 12 | Igual |
| Longitud de nombres | 120 | Igual |
| Paso de la captura | 1 a 5 | La auditoría tiene cinco pasos |

### Esquema vigente: cinco pasos, sin paso de SICAR

El paso **«Existencia en SICAR»** se eliminó por completo, junto con su columna
**«Dif. sistema»** del PDF. La captura queda así:

| Paso | Nombre | Captura |
|---|---|---|
| 1 | Datos de la factura | Fecha, línea, proveedor, folio, encargado |
| 2 | Partidas facturadas | Código, descripción y cantidad facturada |
| 3 | Recepción física | Cantidad recibida (y su diferencia contra la factura) |
| 4 | Conteo en anaquel | Verificador (automático: el correo de la sesión) y existencia real contada **por división**: PV (Piso de Ventas) y BR (Bodega) |
| 5 | Hallazgos y reporte | Diferencias calculadas y descarga del PDF |

Cada partida se guarda con **seis campos**: `codigo`, `desc`, `fact`, `recib`,
`realPV`, `realBR` y `real`. En el Paso 4 el verificador captura **dos cantidades
separadas** —`realPV` (piezas en Piso de Ventas) y `realBR` (piezas en Bodega)— y el
total `real` se calcula como `realPV + realBR` (ver `sumarReal()`). Así el reporte
muestra la existencia **dividida por ubicación** y, en la misma línea, su total.

El **verificador no se captura a mano**: sale del correo de la sesión abierta, igual
que el Responsable del Paso 1. Se muestra de solo lectura y se autocompleta al entrar
al Paso 4 (`sincronizarVerificador()`), **solo si el documento aún no trae un
verificador escrito** —así una auditoría vieja o ya verificada conserva su dato— y se
fija **antes de guardar/avanzar**, de modo que queda persistido aunque no se edite
nada ese paso. El Paso 4 ya **no exige** verificador para avanzar: basta con capturar
`realPV` y `realBR` de cada partida. Sin sesión el campo queda vacío y el paso avanza
igual.

Un documento guardado con la versión anterior (con `division` y/o `sicar`, y
`paso: 6`) **no se puede volver a guardar tal cual**: la app lo normaliza al abrirlo
(descarta `sicar`, baja el paso a 5 y, si traía un `real` único sin divisiones,
migra ese total a `realPV` para no perder el conteo), por lo que basta reabrirlo y
guardarlo una vez. Las reglas solo validan que `partidas` sea una lista de 1 a 70
elementos (no los campos individuales), así que **no exige volver a desplegar
`firestore.rules`**.

#### Clasificación En captura / Terminadas y barra de avance

Un folio se considera **100 % terminado** (y por tanto pasa a **Terminadas**, habilita
su botón **PDF** y entra al **PDF del día**) solo si cumple **todo**:

1. **Paso 1** — `fecha` válida (AAAA-MM-DD), `proveedor` y `folio` no vacíos.
2. **Paso 2** — al menos 1 partida y todas con `codigo`, `desc` y `fact > 0`.
3. **Paso 3** — todas con `recib` capturado y con `motivo` cuando `hayDiferencia(p)`.
4. **Paso 4** — todas con **`realPV` Y `realBR`** (el total `real` no basta, porque se
   calcula con una sola de las dos divisiones).
5. **Haber llegado al Paso 5** (`paso >= 5`).

La regla vive una sola vez en `esquema.js` (`folioTerminado()`, `pasoCompleto()`,
`llegoAlUltimoPaso()`) y la consumen `app.js`, `historial.js`, `reporte.js` y las
pruebas. Consecuencias:

- Un conteo **suspendido en el Paso 4** con solo `realPV` (o con todo capturado pero sin
  avanzar al Paso 5) se queda en **En captura**, con su botón `PDF` **deshabilitado** y
  fuera del PDF del día.
- **Retroceso temporal**: si un folio ya estaba en Terminadas (Paso 5) y se reabre para
  corregir algo volviendo a un paso anterior, cuenta como **En captura** mientras
  `paso < 5` y regresa a **Terminadas** al volver al Paso 5 con todo completo.

Junto a la barra de pasos 1–5 (captura) y dentro de la celda **Folio/Estado** del
Historial se muestra una **barra de avance 0–100 %** con semáforo
(`esquema.js:avanceFolio()` / `barraAvanceHTML()`):

- **Cálculo granular**: cada casilla obligatoria suma un punto (campos de la cabecera,
  campos de cada partida, `realPV` y `realBR` por separado y el cierre en el Paso 5),
  así capturar solo PV o parte de las filas mueve la barra de forma proporcional.
- **Candado anti-falsos 100 %**: `100` **solo** se devuelve cuando `terminado === true`;
  si falta cualquier casilla (o aún no se llegó al Paso 5) el valor se topa en **`99`**.
- **Semáforo**: **rojo** 0–49 %, **ámbar** 50–99 %, **verde** únicamente 100 %.
- Se construye con `<progress class="barra-avance sem-…" value="…" max="100">` y clases de
  `styles.css`: **nunca** con `style="…"` inline, porque la CSP del Hosting usa
  `style-src 'self'` sin `'unsafe-inline'`. El porcentaje se muestra como texto visible y
  en `aria-label`. En la captura se refresca **en vivo** desde `input`/`change` sin
  re-renderizar `#app.innerHTML` (no se pierde el foco ni se cierra el panel del Paso 4).


**Importante:** la migración (incluido el conteo por división) y el autoguardado
**no exigen volver a desplegar `firestore.rules`**. Solo la eliminación histórica
del paso de SICAR requirió un despliegue de reglas (`firebase deploy --only
firestore:rules`); una vez desplegadas, no hace falta ningún despliegue más.

## Autoguardado (no se pierde el avance al cerrar la pestaña)

Antes, si el encargado capturaba parte de un folio y **cerraba la pestaña sin
pulsar «Guardar y continuar»**, ese conteo se perdía. Ahora **cada cambio se
guarda solo**, con tres capas de seguridad:

1. **Respaldo local inmediato (`localStorage`).** En cuanto se escribe en cualquier
   campo (o se cambia de valor), el folio se copia al instante bajo la clave
   `auditorias_borrador`. Es **síncrono**: no espera a la red ni depende de Firebase.
   Es lo que hace que, incluso sin conexión o si la pestaña se cierra de golpe, el
   avance quede recuperable.
2. **Escritura remota con retardo (*debounce*, ~900 ms).** Tras la última tecla se
   escribe una sola vez en Firestore (o en `localStorage` cuando no hay Firebase),
   para no saturar la red ni las cuotas con cada letra.
3. **Guardado al abandonar la página.** Escuchando `visibilitychange` (cambiar de
   pestaña/aplicación en móvil) y `pagehide`/`beforeunload` (cerrar la ventana) se
   fuerza el guardado pendiente antes de salir.

Durante la captura, la barra de cada paso muestra un **indicador de estado**:
«Guardando…», «✓ Guardado HH:MM» o «Sin conexión: guardado local». El aviso de
«avance sin guardar» ya **no alarma** diciendo que el folio se perderá: mientras el
documento sea guardable recuerda «Si cierras ahora, tu avance queda a salvo».

**Recuperación tras un cierre inesperado:** al volver a abrir la app, si quedó un
borrador local con avance, se ofrece **retomarlo donde quedó** (o empezar en blanco).
Así el conteo sobrevive incluso cuando la escritura remota no llegó a confirmarse.


## Prueba automatizada del flujo

`verificar-pasos.cjs` ejecuta el código real de `app.js` dentro de un DOM mínimo
(sin navegador) usando el runner integrado `node:test`, y comprueba el rediseño de
cinco pasos:

```bash
npm test               # equivale a: node --test verificar-pasos.cjs
```

Cubre: número y títulos de los pasos, captura completa sin `sicar`, el conteo en
anaquel **dividido en dos cantidades (PV y BR) que suman el total**, el **verificador
automático** (solo lectura con el correo de la sesión, sin exigirlo para avanzar y sin
pisar un valor ya guardado), llegada al
Paso 5 por clics reales, contenido de `resumen()`/`resultado()` (con totales PV y BR
separados), persistencia del documento normalizado, degradación y **migración** de
documentos antiguos (paso 6 con `sicar`, o con un `real` único), **el autoguardado**
(respaldo local inmediato, guardado silencioso y aviso que ya no alarma), botón
«Empezar otro folio» y el PDF, que ahora trae **solo la tabla de artículos** de cada
folio (con las columnas Real PV / Real BR / Real total y sin columnas SICAR /
«Dif. sistema»): ya no incluye las tablas «Resumen general» ni «Conteo total para
ajuste de inventario». Se prueba el PDF con **1 partida**, con **muchas partidas**
(obliga a saltar de página), con una **auditoría vieja** y en el **reporte del día**.

## Usuario único: lectura vs escritura

Toda la plataforma está habilitada para **un único correo**:
`refaccionariahepa@gmail.com`. `activo()` en `firestore.rules` exige, además de sesión,
correo verificado y cuenta no deshabilitada, que el token pertenezca a ese correo. Por
tanto **cualquier otra cuenta de Firebase Auth** —incluida la antigua
`c.moralesm1997@gmail.com` y cualquier cuenta nueva— queda **denegada para leer, crear,
actualizar y eliminar** tanto en `auditorias` como en `auditorias/{id}/historial`.

- **Leer** auditorías: el usuario autorizado.
- **Crear**: el usuario autorizado, con su propio `uid`/`email` (la identidad del creador
  es inmutable: `uid`, `email`, `id` y `creado` no pueden cambiar al editar).
- **Editar**: el usuario autorizado, firmando el cambio (`actualizadoPor` = correo del
  token). Dos **dispositivos de la misma cuenta** pueden trabajar el mismo folio a la vez
  sin pisarse (fusión por partida con `runTransaction` + `onSnapshot`).
- **Borrar**: el usuario autorizado puede borrar **cualquier folio**, sin importar qué
  cuenta lo creó. Es lo que permite eliminar los registros históricos de cuentas
  anteriores. El borrado manual deja constancia en `auditorias/{id}/historial`; además se
  conserva la **purga automática de folios vencidos (> 7 días tras el Paso 5)**.

En la interfaz, si alguien inicia sesión con otro correo, `app.js` (`mostrarApp`) muestra
la pantalla **«Acceso restringido»** —indicando que solo está habilitado
`refaccionariahepa@gmail.com`— con un botón para **cerrar sesión**, sin intentar lecturas
ni escrituras que el servidor va a denegar.

> **Importante — Firebase Console → Authentication → Users:** deshabilita o **elimina**
> las cuentas antiguas (como `c.moralesm1997@gmail.com`) si ya no se desean conservar.
> Estas reglas ya las deniegan en Firestore, pero deshabilitarlas impide que alguien
> siquiera pueda iniciar sesión con ellas.
>
> El correo está escrito en `firestore.rules` (`esUsuarioAutorizado()`) y en `app.js`
> (`CORREO_AUTORIZADO`) porque las reglas no pueden importar JavaScript. La prueba
> `el correo autorizado coincide en firestore.rules y app.js` de `tests/esquema.test.cjs`
> falla si los dos archivos se separan.
