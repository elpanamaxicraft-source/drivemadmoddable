# Drive Mad — versión web estática modificable desde la consola

Juego original **Drive Mad** (c) **Martin Magni**, hecho con [Fancade](https://fancade.com).
Runtime web original de Fancade (Emscripten + paquete de datos). Este repo **no añade ni
quita nada al juego**: monta el mismo runtime y el mismo paquete de datos en local y expone
una API de consola (`window.DM`) para modificar los niveles de forma reversible.

> **Uso personal / educativo.** Drive Mad y Fancade son obra de Martin Magni. Juego
> oficial: https://poki.com/es/drive-mad · https://martinmagni.com · https://fancade.com.
> Este repo es un estudio técnico sin ánimo de lucro; todos los derechos del juego, del
> motor y de los assets son de su autor.

## Arrancar

**Modo 1 — doble clic (file://):** abre `index.html` con Chrome o Firefox y ya está.
Sin servidor, sin build, sin npm. Probado en Chromium 120+ y Firefox 144+ (Windows/macOS/Linux de escritorio).

**Modo 2 — GitHub Pages:** sube el repo tal cual y activa Pages. Funciona bajo subruta
(`usuario.github.io/repo/`) porque **todas las rutas son relativas**. Ver [subir a GitHub Pages](#subir-a-github-pages).

## Estructura

```
index.html            shell del juego (estilos, canvas) + scripts locales en orden fijo
.nojekyll             evita que GitHub Pages procese el sitio
js/shell.js           shell original del build web (progresión, foco, resize) — 1 línea marcada añadida
js/runtime.js         runtime Emscripten de Fancade — 1 cambio marcado: manifiesto externo
js/fancade-format.js  parser/serializador del formato de juego de Fancade (v26-31)
js/dm.js              API de consola DM (velocidad, mods, repack, export/import, persistencia)
data/index.data.js    paquete de datos ORIGINAL (249 archivos, 717057 bytes) como data URI -> blob
data/manifest.js      manifiesto del paquete (window.DM_MANIFEST)
data/stock-catalog.js catálogo de los 597 prefabs stock de Fancade (id, nombre, tipo)
wasm/index.wasm.js    runtime WebAssembly original inline (data URI + Module.wasmBinary)
webapp/cover.jpg      portada de la pantalla de carga (generada, estilo del sitio)
README.md
```

Los scripts se cargan en este orden (importante):

```html
<script src="wasm/index.wasm.js"></script>      <!-- define window.Module.wasmBinary y window['index.wasm'] -->
<script src="data/index.data.js"></script>      <!-- define window['index.data'] (blob del paquete) y window.DM_ORIGINAL_B64 -->
<script src="data/manifest.js"></script>        <!-- define window.DM_MANIFEST -->
<script src="data/stock-catalog.js"></script>   <!-- define window.DM_STOCK_CATALOG -->
<script src="js/fancade-format.js"></script>    <!-- define window.FcFormat -->
<script src="js/dm.js"></script>                <!-- define window.DM y carga js/runtime.js al terminar -->
<script src="js/shell.js"></script>             <!-- shell original -->
```

`js/dm.js` decide qué paquete está activo (original o mod guardado), ajusta
`window['index.data']` y `window.DM_MANIFEST`, y **entonces** inyecta `js/runtime.js`
—siempre después de `DOMContentLoaded`, para que el shell ya haya definido su `Module`—,
que hace `loadPackage(window.DM_MANIFEST)` y `xhr.open("GET", window["index.data"])`
exactamente como el original.

## Cómo funciona (por qué funciona en file://)

El build web de Fancade carga dos archivos remotos (`index.wasm.js` e `index.data.js`)
que en el original se descargaban de un CDN. Este repo los sustituye por archivos hermanos
con **el mismo mecanismo interno**, adaptado para `file://`:

1. **Wasm**: `wasm/index.wasm.js` contiene el `.wasm` original inline (data URI) y lo
   decodifica a `window.Module.wasmBinary`. El runtime de Emscripten honra esa propiedad
   (`if (Module["wasmBinary"]) wasmBinary = Module["wasmBinary"]`) y **no hace ninguna
   petición de red**. `shell.js` propaga esa propiedad al objeto `Module` (única línea
   añadida al shell, marcada con `/* DM: */`).
2. **Datos**: `data/index.data.js` crea el blob del paquete en `window['index.data']`
   igual que el original. El runtime hace `xhr.open("GET", window["index.data"])`
   (XHR a `blob:` — permitido en `file://`) y trocea el paquete según el manifiesto.
3. **Mods**: cuando hay un mod guardado, `dm.js` sustituye `window['index.data']` por un
   blob con el paquete modificado y `window.DM_MANIFEST` por el manifiesto con offsets
   nuevos. El resto del runtime no cambia.

Nada hace `fetch()`/XHR a archivos locales relativos (eso falla en `file://` por CORS);
todo entra por `<script src>` relativos y data URIs/blobs.

## La API de consola (`window.DM`)

Abre DevTools (F12) y escribe `DM.help()`. Los métodos que leen el juego devuelven
Promises (la consola acepta `await` directamente).

### Leer

| Comando | Qué hace |
| --- | --- |
| `await DM.info()` | juego cargado, autor, nº de niveles/prefabs, multiplicador de velocidad, mod activo |
| `await DM.levels()` | lista de niveles (índice, nombre, tamaño, celdas ocupadas) |
| `await DM.level(i)` | detalle: bloques por id con conteo, settings, conexiones |
| `await DM.blocks("texto")` | catálogo de bloques (597 stock + prefabs del juego), filtro opcional |
| `await DM.getCell(i,x,y,z)` | bloque en esa celda (id y nombre) |
| `await DM.dumpLevel(i)` | mapa ASCII capa a capa para orientarse |
| `DM.status()` | almacenamiento disponible y tamaños |

En `dumpLevel`: `.`=vacío, `#`=Normal, `@`=Physics, `$`=Script, `A-Z`=prefab del juego
(inicial del nombre: el coche es `C`, ruedas `W`...).

### Editar

| Comando | Qué hace |
| --- | --- |
| `await DM.setCell(i,x,y,z,b)` | pone el bloque `b` (id numérico o nombre) |
| `await DM.clearCell(i,x,y,z)` | vacía la celda |
| `await DM.setCells(i,[[x,y,z,b],...])` | edición por lotes |
| `DM.renameLevel(i,"Nombre")` | renombra un nivel |
| `DM.meta({name,author,description})` | cambia los datos del juego |
| `DM.cloneLevel(i)` | clona un nivel al final (id nuevo) |
| `DM.moveLevel(de,a)` | reordena niveles remapeando los ids referenciados |

Los ejes: `x` es el avance del coche, `y` la altura (0 = suelo), `z` la profundidad.
El tamaño de cada nivel lo ves en `DM.levels()`. Si el nombre es ambiguo (p. ej. hay dos
bloques `Dirt`), `setCell` avisa y pide el id numérico.

### Velocidad del coche

```js
await DM.getSpeed();      // { multiplier: 1, motorConst: -100, accBrakeConst: 600, formula: ... }
await DM.setSpeed(2);     // coche el DOBLE de rápido: parchea, guarda y recarga solo
await DM.setSpeed(0.5);   // a la mitad (bueno para ver la física)
await DM.setSpeed(3, { noReload: true }); DM.reload();  // equivalente en dos pasos
await DM.setSpeed(2, { save: false });   // solo en memoria (se pierde al salir)
```

`DM.setSpeed(x)` acepta `0.05 ≤ x ≤ 20` y **se acumula** con los demás mods (niveles
editados, etc.). Para volver a la velocidad original: `DM.reset()` (borra todo el mod) o
`await DM.setSpeed(1)`.

### Guardar y aplicar

| Comando | Qué hace |
| --- | --- |
| `await DM.save()` | serializa + comprime (zlib) + repack del paquete + persiste |
| `DM.reload()` | recarga y juega con el mod |
| `DM.reset()` | borra el mod y vuelve al original |

```js
// ejemplo: torre en First Gear
await DM.setCells(0, [[8,1,3,1],[8,2,3,1],[8,3,3,1]]);  // Stone Block (id 1)
await DM.save(); DM.reload();
```

### Respaldos (independientes del navegador)

| Comando | Qué hace |
| --- | --- |
| `DM.export("package")` | descarga `drive-mad-mod.bin` (contenedor DMPKG1: manifiesto+meta+paquete) |
| `DM.export("script")` | descarga un `data/index.data.js` con tu mod, listo para el repo |
| `DM.export("manifest")` | descarga el `data/manifest.js` correspondiente |
| `DM.import(file)` | importa un `.bin` DMPKG1, el paquete original (717057 bytes) o un `index.data.js` |

`DM.import()` sin argumentos abre un selector de archivos.

### Persistencia

El mod se guarda en `localStorage` (sincrónico) y se replica en IndexedDB; en `file://`
puede no persistir según el navegador/privado — por eso existen siempre `DM.export()` y
`DM.import()`. `DM.status()` muestra qué almacenamiento está disponible.

## Formato del juego: confirmado vs hipótesis

Todo lo siguiente está **confirmado con los bytes** (round-trip byte-exacto del
serializador contra los archivos reales; ver `js/fancade-format.js` para el layout
completo comentado):

- **Contenedor de datos**: paquete de `file_packager` de Emscripten, 717057 bytes, 249
  archivos, manifiesto `loadPackage({...})` en el `index.html` original (aquí en
  `data/manifest.js`). Dos offsets venían como float; se convierten a `int`.
- **Compresión**: los archivos de juego (`/assets/games/*`) y bloques (`/assets/blocks/*`)
  van comprimidos en **zlib** dentro del paquete; los WAV, el atlas PNG y las vistas HTML
  van en claro. Al guardar, DM recomprime el juego con `CompressionStream('deflate')`
  (fallback: zlib con bloques stored, también válido).
- **Formato de juego** (v30 en Drive Mad; el parser soporta 26-31):
  `u16 versión · str nombre · str autor · str descripción · u16 idOffset · u16 nºPrefabs · PREFAB[]`,
  con strings ASCII de longitud u8 (máx 255). Los **niveles son prefabs** de tipo 3
  (`Level`): su grid es `vec3us tamaño + u16 bloque[celda]` en orden x + y·sx + z·sx·sy.
- **Ids**: los ids de bloque `< idOffset` (596 en Drive Mad) son prefabs stock de Fancade
  (597 hoy; el runtime remapea `+1` al cargar un juego guardado con 596). Los ids
  `>= idOffset` son prefabs del propio juego (coche, decoración, scripts: "Car Middle",
  "Wheel 8x8", "Game" —el script principal—, etc.), con id = idOffset + índice.
- **Catálogo stock**: generado desde `stockPrefabs.fcpl` de
  [BitcoderCZ/Fancade_Loader_Lib](https://github.com/BitcoderCZ/Fancade_Loader_Lib) (MIT),
  que además sirvió para confirmar el formato (RawGame.cs / RawPrefab.cs).
- **Drive Mad**: 169 prefabs = 100 niveles (ids 596-695) + 69 prefabs custom.
- **La física del coche** (verificada trazando el script `Game`, prefab 708):
  hay un único bloque `Angular Motor` (stock 376) en (18,0,482) que mueve todas las
  ruedas por sus constraints (`$Cs`, sección "Step Wheels"):

  ```
  velocidadMotor = (-100.0 * Boost) + Speed
  ```

  donde `Boost` se calcula por rueda (orientación + velocidad del coche) y `Speed`
  vale **-600 al acelerar** (`$Acc`, touch/botón izquierdo... vía `Negate`) y
  **+600 al frenar/marcha atrás** (`$Brk`). Las dos constantes son bloques `Number`
  del propio script: `-100.0` en la celda (8,0,479) y `600.0` en (9,0,506).
  `DM.setSpeed()` escala ambas por el mismo factor → velocidad y fuerza de arranque
  escalan linealmente. Las conexiones entre bloques de script adyacentes son implícitas
  (solo se almacenan los cables no adyacentes: 418 en el script Game).

**Hipótesis / no confirmado** (funciona, pero sin verificación independiente):

- La semántica de los settings de script (tipos 7-19, terminales) fuera de la cadena de
  conducción descrita arriba (esa sí está trazada): se preservan byte a byte pero no se
  interpretan.
- Que el runtime acepte grids **agrandados** (no probado: `setCell` solo permite celdas
  dentro del tamaño actual del nivel).
- Comportamiento del editor de Fancade si abres un juego modificado en la app (aquí no aplica).

## Reproducir la descarga del runtime original

Los binarios de este repo provienen del build web público. Para volver a descargarlos:

```bash
curl -L -o wasm/index.wasm.js  "https://deckard.openprocessing.org/user485717/visual2458132/hf42bec4b58ab09712c0f3bedb92cada1/index.wasm.js"
curl -L -o wasm/index.wasm     "https://deckard.openprocessing.org/user485717/visual2458132/hf42bec4b58ab09712c0f3bedb92cada1/index.wasm"
curl -L -o data/index.data.js  "https://deckard.openprocessing.org/user485717/visual2458132/hf42bec4b58ab09712c0f3bedb92cada1/index.data.js"
```

Ojo: el `index.wasm.js` remoto usa blob URL, que **este runtime no acepta**; este repo
lo reempaqueta como data URI + `Module.wasmBinary` (ver `wasm/index.wasm.js`). El
`index.data.js` remoto es sustituible tal cual por el generado por `DM.export("script")`.

## Subir a GitHub Pages

1. Crea un repo y sube TODO el contenido de esta carpeta (con `.nojekyll`):
   ```bash
   git init && git add -A && git commit -m "Drive Mad modificable"
   git remote add origin https://github.com/TU_USUARIO/drive-mad-moddable.git
   git push -u origin main
   ```
2. En **Settings → Pages → Build and deployment → Source**: `Deploy from a branch`,
   rama `main`, carpeta `/ (root)`. Guarda.
3. En 1-2 minutos estará en `https://TU_USUARIO.github.io/drive-mad-moddable/`.
   `.nojekyll` evita que Jekyll filtre archivos con `_`.

Los mods que guardes con `DM.save()` quedan en el **navegador** (por origen). Para que
un mod sea parte del repo: `DM.export("script")` → sustituye `data/index.data.js`, y
`DM.export("manifest")` → sustituye `data/manifest.js`. Al recargar, todo el mundo carga
tu mod como paquete original.

## Probar en local con servidor (opcional)

El repo no necesita servidor, pero si quieres verificarlo como en Pages:

```bash
python3 -m http.server 8000   # en la carpeta del repo
# http://localhost:8000
```

## Tabla de pruebas

| Modo | Chromium 143 (headless) | Firefox 144 (headless) |
| --- | --- | --- |
| `http://` arranque | OK (0 errores, render verificado) | OK (0 errores, wasm+UI) |
| `file://` arranque | OK (0 errores, render verificado) | OK (0 errores, wasm+UI) |
| `DM.setCell` → `save` → `reload` | OK, mod persistido y jugado | OK, mod persistido y jugado |
| `DM.getSpeed` / `DM.setSpeed` → `reload` | OK (x2.5 persistido; paquete validado byte a byte) | OK (x1.5 y x3.0 persistidos) |
| `DM.export` / `DM.import` | OK (contenedor validado byte a byte) | OK |
| `DM.cloneLevel` / `moveLevel` / `renameLevel` / `meta` | OK | OK |
| `DM.reset` | OK | OK |
| stress: 6× (boot → setSpeed → reload → reset) | OK, 0 errores | — |

Durante las pruebas se encontró y corrigió una carrera real: `js/runtime.js` se inyecta
como script dinámico (`async=false`) y podía ejecutarse antes de que el parser llegara a
`js/shell.js`, cuyo `var Module = {...}` reemplazaba el objeto del runtime después de
haber asignado `_main` (error intermitente `entryFunction is not a function`). `dm.js`
ahora inyecta el runtime siempre tras `DOMContentLoaded`.

*(la verificación de Firefox se hizo con builds headless; el canvas WebGL requiere un
escritorio con GPU/drivers — el arranque, la API y la persistencia no dependen de eso)*

## Créditos

- **Drive Mad** y el motor **Fancade**: © Martin Magni (martinmagni.com · fancade.com).
  Versión web original publicada en Poki; runtime y assets © su autor.
- Ingeniería del formato de juego: referencia comunitaria
  [BitcoderCZ/Fancade_Loader_Lib](https://github.com/BitcoderCZ/Fancade_Loader_Lib) (licencia MIT),
  usada solo como documentación del formato binario.
- Parser/serializador de este repo: implementación propia en JS, validada byte a byte
  contra el paquete original.
- Contenido de niveles, bloques, texturas (`atlas.png`), fuente (`baloo2.woff`) y sonidos:
  © Martin Magni — redistribuidos aquí tal cual, con el único fin del uso personal/educativo
  que motiva este repo. No lo uses para nada comercial.
