/*
 * dm.js — API de consola para modificar Drive Mad (Fancade) desde el navegador.
 *
 * Todo funciona con rutas relativas y sin fetch()/XMLHttpRequest a archivos locales,
 * por lo que sirve tanto con doble clic (file://) como en GitHub Pages bajo subruta.
 * El paquete de datos se sustituye con el mismo mecanismo del original:
 *   window['index.data'] = Blob URL  +  window.DM_MANIFEST = {files:[{filename,start,end}],...}
 * y el runtime (js/runtime.js) hace xhr.open('GET', window['index.data']) sobre ese blob.
 *
 * Juego original: Drive Mad (c) Martin Magni, hecho con Fancade. Uso personal/educativo.
 */
(function () {
  'use strict';
  if (window.DM) return;

  var Fc = window.FcFormat;
  var LS = { pkg: 'dm_mod_pkg_b64', manifest: 'dm_mod_manifest_json', meta: 'dm_mod_meta_json' };
  var IDB = { db: 'dm-mods', store: 'kv' };
  var CONTAINER_MAGIC = 'DMPKG1';

  var state = {
    originalManifest: null,   // manifiesto original (data/manifest.js)
    modB64: null,             // base64 del mod almacenado (o null)
    modManifest: null,
    meta: null,               // {created, updated, desc, ops, packageSize}
    activeB64: null,          // paquete ACTIVO en base64
    activeManifest: null,
    pkgBytes: null,           // Uint8Array del paquete activo
    fileMap: null,            // Map filename -> Uint8Array (vista sobre pkgBytes)
    gamePath: null,
    game: null,               // juego parseado (cache)
    catalog: null,            // Map id -> {id,name,type,origin}
    storage: { localStorage: false, indexedDB: false }
  };

  // ------------------------------------------------------------ helpers base64
  function b64ToBytes(b64) {
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function bytesToB64(u8) {
    var CHUNK = 0x8000, parts = [];
    for (var i = 0; i < u8.length; i += CHUNK) {
      parts.push(String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK)));
    }
    return btoa(parts.join(''));
  }
  function bytesToDataUri(u8) {
    return 'data:application/octet-stream;base64,' + bytesToB64(u8);
  }

  // ------------------------------------------------------------ persistencia
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) {} }

  function idbOpen() {
    return new Promise(function (res, rej) {
      if (!state.storage.indexedDB) return rej(new Error('IndexedDB no disponible'));
      var rq = indexedDB.open(IDB.db, 1);
      rq.onupgradeneeded = function () { rq.result.createObjectStore(IDB.store); };
      rq.onsuccess = function () { res(rq.result); };
      rq.onerror = function () { rej(rq.error); };
    });
  }
  function idbGet(k) {
    return idbOpen().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction(IDB.store, 'readonly');
        var rq = tx.objectStore(IDB.store).get(k);
        rq.onsuccess = function () { res(rq.result || null); };
        rq.onerror = function () { rej(rq.error); };
      });
    });
  }
  function idbSet(k, v) {
    return idbOpen().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction(IDB.store, 'readwrite');
        tx.objectStore(IDB.store).put(v, k);
        tx.oncomplete = function () { res(true); };
        tx.onerror = function () { rej(tx.error); };
      });
    });
  }
  function idbDel(k) {
    return idbOpen().then(function (db) {
      return new Promise(function (res) {
        var tx = db.transaction(IDB.store, 'readwrite');
        tx.objectStore(IDB.store).delete(k);
        tx.oncomplete = function () { res(true); };
        tx.onerror = function () { res(false); };
      });
    }).catch(function () { return false; });
  }

  // ------------------------------------------------------------ zlib
  // Comprimir con zlib (RFC1950) — CompressionStream('deflate') si existe;
  // fallback: zlib con bloques DEFLATE "stored" (valido, sin compresion real).
  function zlibCompress(u8) {
    if (typeof CompressionStream === 'function') {
      try {
        var cs = new CompressionStream('deflate');
        var stream = new Blob([u8]).stream().pipeThrough(cs);
        return new Response(stream).arrayBuffer().then(function (ab) { return new Uint8Array(ab); });
      } catch (e) { /* fallback abajo */ }
    }
    return Promise.resolve(zlibStored(u8));
  }
  function zlibStored(u8) {
    var out = [0x78, 0x01]; // cabecera zlib, nivel rapido
    var n = u8.length, i = 0;
    if (n === 0) {
      out.push(1, 0, 0, 0xff, 0xff);
    } else {
      while (i < n) {
        var len = Math.min(65535, n - i);
        var last = (i + len >= n) ? 1 : 0;
        out.push(last, len & 0xff, (len >>> 8) & 0xff, (~len) & 0xff, ((~len) >>> 8) & 0xff);
        for (var k = 0; k < len; k++) out.push(u8[i + k]);
        i += len;
      }
    }
    // adler32
    var a = 1, b = 0;
    for (var j = 0; j < n; j++) { a = (a + u8[j]) % 65521; b = (b + a) % 65521; }
    var adler = (b << 16) | a;
    out.push((adler >>> 24) & 0xff, (adler >>> 16) & 0xff, (adler >>> 8) & 0xff, adler & 0xff);
    return new Uint8Array(out);
  }

  function zlibDecompress(u8) {
    if (typeof DecompressionStream !== 'function') {
      return Promise.reject(new Error('Este navegador no soporta DecompressionStream (necesario para parsear el juego).'));
    }
    var ds = new DecompressionStream('deflate');
    var stream = new Blob([u8]).stream().pipeThrough(ds);
    return new Response(stream).arrayBuffer().then(function (ab) { return new Uint8Array(ab); });
  }

  // ------------------------------------------------------------ descargas
  function download(blob, filename) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
  }

  // ------------------------------------------------------------ arranque
  function detectStorage() {
    try { localStorage.setItem('__dm_t', '1'); localStorage.removeItem('__dm_t'); state.storage.localStorage = true; } catch (e) {}
    try { state.storage.indexedDB = !!(window.indexedDB && window.indexedDB.open); } catch (e) {}
  }

  function validManifest(m, bytesLen) {
    if (!m || !m.files || !m.files.length || typeof m.remote_package_size !== 'number') return false;
    if (bytesLen && m.remote_package_size !== bytesLen) return false;
    var last = m.files[m.files.length - 1];
    if (bytesLen && last.end !== bytesLen) return false;
    return true;
  }

  function applyActivePackage() {
    // activa el paquete (mod u original) para el runtime, ANTES de cargar js/runtime.js
    var bytes = b64ToBytes(state.activeB64);
    if (!validManifest(state.activeManifest, bytes.length)) {
      console.error('[DM] manifiesto invalido para el paquete activo; se usa el original');
      state.activeB64 = window.DM_ORIGINAL_B64;
      state.activeManifest = state.originalManifest;
      state.modB64 = null; state.modManifest = null; state.meta = null;
      bytes = b64ToBytes(state.activeB64);
    }
    if (state.modB64) {
      var blob = new Blob([bytes], { type: 'application/octet-stream' });
      window['index.data'] = URL.createObjectURL(blob); // mismo mecanismo que el original
      window.DM_MANIFEST = state.modManifest;
    } else {
      window.DM_MANIFEST = state.originalManifest;
    }
    state.pkgBytes = bytes;
  }

  function loadRuntime() {
    // DM: el runtime se inyecta dinamicamente DESPUES de resolver el mod, pero
    // SIEMPRE tras DOMContentLoaded. Si se inyectara antes, js/runtime.js (script
    // dinamico async=false) podria ejecutarse antes que js/shell.js (aun no parseado),
    // y el "var Module = {...}" del shell reemplazaria el objeto del runtime despues
    // de que este asignara _main -> "entryFunction is not a function" (carrera real,
    // reproducida en Chromium). Tras DCL todos los scripts del parser ya corrieron.
    function go() {
      var s = document.createElement('script');
      s.src = 'js/runtime.js';
      s.async = false;
      (document.head || document.documentElement).appendChild(s);
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', go);
    } else {
      go();
    }
  }

  function boot() {
    detectStorage();
    state.originalManifest = window.DM_MANIFEST; // puesto por data/manifest.js
    window.DM_MANIFEST_ORIGINAL = state.originalManifest;

    var stored = readStoredSync();
    var ready;
    if (stored) {
      state.modB64 = stored.b64; state.modManifest = stored.manifest; state.meta = stored.meta;
      state.activeB64 = stored.b64; state.activeManifest = stored.manifest;
      ready = Promise.resolve(true);
    } else if (state.storage.indexedDB) {
      ready = idbGet('pkg').then(function (rec) {
        if (rec && rec.b64 && rec.manifest) {
          state.modB64 = rec.b64; state.modManifest = rec.manifest; state.meta = rec.meta || null;
          state.activeB64 = rec.b64; state.activeManifest = rec.manifest;
          return true;
        }
        return false;
      }).catch(function () { return false; });
    } else {
      ready = Promise.resolve(false);
    }

    ready.then(function (hadIdbMod) {
      try {
        if (!hadIdbMod && !state.modB64) {
          state.activeB64 = window.DM_ORIGINAL_B64;
          state.activeManifest = state.originalManifest;
        }
        applyActivePackage();
      } catch (e) {
        console.error('[DM] fallo al aplicar paquete, se usa el original:', e);
        state.activeB64 = window.DM_ORIGINAL_B64;
        state.activeManifest = state.originalManifest;
        applyActivePackage();
      }
      loadRuntime();
      // en segundo plano: decodificar archivos, corregir fuente y parsear el juego
      decodePackage()
        .then(function () { fontFix(); return warmParse(); })
        .then(function () {
          console.log('[DM] listo. Escribe DM.help() para ver los comandos. Paquete: ' + (state.modB64 ? 'MOD activo' : 'original'));
        })
        .catch(function (e) { console.warn('[DM] parse previo no disponible:', e && e.message ? e.message : e); });
    });
  }

  function readStoredSync() {
    var b64 = lsGet(LS.pkg), man = lsGet(LS.manifest), meta = lsGet(LS.meta);
    if (!b64 || !man) return null;
    try {
      return { b64: b64, manifest: JSON.parse(man), meta: meta ? JSON.parse(meta) : null };
    } catch (e) { return null; }
  }

  // ------------------------------------------------------------ paquete
  function decodePackage() {
    if (state.fileMap && state.pkgBytes) return Promise.resolve(state.fileMap);
    var map = new Map();
    var files = state.activeManifest.files;
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      map.set(f.filename, state.pkgBytes.subarray(f.start, f.end));
    }
    state.fileMap = map;
    for (var j = 0; j < files.length; j++) {
      var fn = files[j].filename;
      var m = /^\/assets\/games\/([0-9A-Fa-f]{16})$/.exec(fn);
      if (m) { state.gamePath = fn; break; }
    }
    if (!state.gamePath) return Promise.reject(new Error('No se encontro el juego en el paquete'));
    return Promise.resolve(map);
  }

  function ensureGame() {
    if (state.game) return Promise.resolve(state.game);
    return decodePackage().then(function (map) {
      var raw = map.get(state.gamePath);
      if (raw[0] === 0x78) {
        return zlibDecompress(raw).then(function (dec) {
          var g = Fc.parseGame(dec);
          if (g.leftover) console.warn('[DM] bytes sobrantes tras parsear el juego:', g.leftover);
          state.game = g;
          buildCatalog();
          return g;
        });
      }
      var g2 = Fc.parseGame(raw);
      if (g2.leftover) console.warn('[DM] bytes sobrantes tras parsear el juego:', g2.leftover);
      state.game = g2;
      buildCatalog();
      return g2;
    });
  }

  function warmParse() { return ensureGame().catch(function (e) { console.warn('[DM]', e.message || e); }); }

  function buildCatalog() {
    var g = state.game;
    var cat = new Map();
    var stock = window.DM_STOCK_CATALOG || [];
    for (var i = 0; i < stock.length; i++) {
      cat.set(stock[i].id, { id: stock[i].id, name: stock[i].name, type: stock[i].type, origin: 'stock' });
    }
    for (var k = 0; k < g.prefabs.length; k++) {
      var p = g.prefabs[k];
      cat.set(Fc.prefabId(g, k), {
        id: Fc.prefabId(g, k), name: p.name || Fc.DEFAULT_NAME, type: p.type, origin: 'game', index: k
      });
    }
    state.catalog = cat;
  }

  // ------------------------------------------------------------ catalogo / resolucion
  function typeNames(t) {
    return t === 0 ? 'Normal' : t === 1 ? 'Physics' : t === 2 ? 'Script' : t === 3 ? 'Level' : String(t);
  }

  function resolveBlock(idOrName) {
    if (typeof idOrName === 'number') {
      var e = state.catalog.get(idOrName);
      if (!e) throw new Error('No existe el id de bloque ' + idOrName + ' (usa DM.blocks() para ver el catalogo)');
      return e;
    }
    var q = String(idOrName).trim().toLowerCase(), exact = [], partial = [];
    state.catalog.forEach(function (c) {
      var nm = (c.name || '').toLowerCase();
      if (nm === q) exact.push(c); else if (nm.indexOf(q) >= 0) partial.push(c);
    });
    var list = exact.length ? exact : partial;
    if (!list.length) throw new Error('Bloque no encontrado: "' + idOrName + '". Usa DM.blocks("texto") para buscar.');
    if (list.length > 1) {
      throw new Error('Bloque ambiguo: "' + idOrName + '" coincide con ' + list.length + ' ids: ' +
        list.slice(0, 8).map(function (c) { return c.id + '=' + c.name; }).join(', ') + '... Usa el id.');
    }
    return list[0];
  }

  // ------------------------------------------------------------ edicion
  function levelPrefab(i) {
    var g = state.game, idx = -1, seen = -1;
    for (var k = 0; k < g.prefabs.length; k++) {
      if (Fc.isLevel(g.prefabs[k])) { seen++; if (seen === i) { idx = k; break; } }
    }
    if (idx < 0) throw new Error('No existe el nivel ' + i + ' (hay ' + (seen + 1) + '). DM.levels() para listar.');
    return idx;
  }

  function levelCell(levelIndex, x, y, z) {
    var k = levelPrefab(levelIndex);
    var p = state.game.prefabs[k];
    if (!p.blocks || !p.size) throw new Error('El nivel ' + levelIndex + ' no tiene grid de bloques');
    if (!Fc.inBounds(p.size, x, y, z)) {
      throw new Error('Fuera de rango: (' + x + ',' + y + ',' + z + ') no esta en size=' + p.size.join('x'));
    }
    return { prefabIndex: k, prefab: p, cell: Fc.cellIndex(p.size, x, y, z) };
  }

  function levelsList() {
    var out = [];
    for (var k = 0; k < state.game.prefabs.length; k++) {
      var p = state.game.prefabs[k];
      if (!Fc.isLevel(p)) continue;
      var used = 0;
      if (p.blocks) for (var c = 0; c < p.blocks.length; c++) if (p.blocks[c]) used++;
      out.push({
        index: out.length,
        id: Fc.prefabId(state.game, k),
        name: p.name,
        size: p.size ? p.size.join('x') : null,
        cells: used,
        settings: p.settings ? p.settings.length : 0,
        connections: p.connections ? p.connections.length : 0
      });
    }
    return out;
  }

  function markOp(text) {
    if (!state.meta) state.meta = { created: new Date().toISOString(), updated: null, desc: '', ops: [] };
    state.meta.updated = new Date().toISOString();
    state.meta.ops = state.meta.ops || [];
    state.meta.ops.push(text);
    if (state.meta.ops.length > 100) state.meta.ops.shift();
  }

  // ------------------------------------------------------------ API DM
  var DM = {};

  DM.help = function () {
    var h = [
      'DM — modificar Drive Mad desde la consola (juego (c) Martin Magni).',
      'Los metodos que leen el juego devuelven Promises: usa await (la consola ya lo admite).',
      '',
      '  await DM.info()            que juego hay cargado y si hay un MOD activo',
      '  await DM.levels()          lista de niveles (indice, nombre, tamano, bloques)',
      '  await DM.level(i)          detalle de un nivel (bloques por id, settings, conexiones)',
      '  await DM.blocks(q)         catalogo de bloques (opcional filtro por texto)',
      '  await DM.getCell(i,x,y,z)  bloque en esa celda del nivel i',
      '  await DM.setCell(i,x,y,z,b)  pone un bloque (b = id o nombre, ej. 5 o "Dirt")',
      '  await DM.clearCell(i,x,y,z)  vacia la celda (id 0)',
      '  await DM.setCells(i,[[x,y,z,b],...])  edita varias celdas de golpe',
      '  await DM.dumpLevel(i)      mapa ASCII por capas (para orientarse)',
      '',
      '  await DM.getSpeed()        multiplicador de velocidad del coche actual',
      '  await DM.setSpeed(x)       cambia la velocidad del coche (1 = original, 2 = doble)',
      '                             parchea, guarda y recarga solo. Opciones:',
      '                               {save:false}   solo en memoria (no persiste)',
      '                               {noReload:true} guarda sin recargar la pagina',
      '',
      '  DM.renameLevel(i,"Nombre") renombra un nivel',
      '  DM.meta({name,author,description}) cambia los datos del juego',
      '  DM.cloneLevel(i)           duplica un nivel y lo anade al final',
      '  DM.moveLevel(de,a)         reordena niveles (remapea ids referenciados)',
      '',
      '  await DM.save()            serializa + comprime + repack + guarda el mod',
      '  DM.reload()                recarga la pagina para aplicar el mod guardado',
      '  DM.reset()                 borra el mod y vuelve al paquete original',
      '',
      '  DM.export("package")       descarga el paquete modificado (.bin DMPKG1)',
      '  DM.export("script")        descarga data/index.data.js listo para el repo',
      '  DM.export("manifest")      descarga data/manifest.js para acompanar al anterior',
      '  DM.import(file)            importa .bin DMPKG1 / paquete original / index.data.js',
      '',
      '  DM.status()                almacenamiento disponible y tamanos',
      '',
      'Flujo tipico:  await DM.setCell(0, 10, 1, 3, "Dirt"); await DM.save(); DM.reload();',
      'Velocidad:     await DM.setSpeed(2)   (o DM.setSpeed(0.5) para ir lento)'
    ];
    console.log(h.join('\n'));
  };

  DM.info = function () {
    return ensureGame().then(function (g) {
      var lv = 0;
      for (var k = 0; k < g.prefabs.length; k++) if (Fc.isLevel(g.prefabs[k])) lv++;
      var speed = null;
      try {
        var c = driveConsts();
        speed = c.motor.value / DRIVE_BASE.motor;
      } catch (e) { speed = null; }
      return {
        gameFile: state.gamePath,
        version: g.version,
        name: g.name,
        author: g.author,
        description: g.description,
        idOffset: g.idOffset,
        prefabs: g.prefabs.length,
        levels: lv,
        speedMultiplier: speed,
        mod: state.modB64 ? {
          active: true,
          created: state.meta && state.meta.created,
          updated: state.meta && state.meta.updated,
          desc: state.meta && state.meta.desc,
          lastOps: state.meta && state.meta.ops ? state.meta.ops.slice(-5) : []
        } : { active: false }
      };
    });
  };

  DM.levels = function () { return ensureGame().then(levelsList); };

  DM.level = function (i) {
    return ensureGame().then(function () {
      var k = levelPrefab(i), p = state.game.prefabs[k];
      var hist = {};
      if (p.blocks) {
        for (var c = 0; c < p.blocks.length; c++) {
          var id = p.blocks[c];
          if (!id) continue;
          var e = state.catalog.get(id) || { name: '?' };
          var key = id;
          if (!hist[key]) hist[key] = { id: id, name: e.name, type: typeNames(e.type), count: 0 };
          hist[key].count++;
        }
      }
      return {
        index: i, id: Fc.prefabId(state.game, k), name: p.name, size: p.size,
        blocks: Object.keys(hist).map(function (kk) { return hist[kk]; }).sort(function (a, b) { return b.count - a.count; }),
        settings: p.settings,
        connections: p.connections
      };
    });
  };

  DM.blocks = function (q) {
    return ensureGame().then(function () {
      var out = [];
      state.catalog.forEach(function (c) { out.push({ id: c.id, name: c.name, type: typeNames(c.type), origin: c.origin }); });
      out.sort(function (a, b) { return a.id - b.id; });
      if (!q) return out;
      var s = String(q).toLowerCase();
      return out.filter(function (c) {
        return c.name.toLowerCase().indexOf(s) >= 0 || String(c.id) === s;
      });
    });
  };

  DM.getCell = function (i, x, y, z) {
    return ensureGame().then(function () {
      var c = levelCell(i, x, y, z);
      var id = c.prefab.blocks[c.cell];
      var e = state.catalog.get(id);
      return { x: x, y: y, z: z, id: id, name: e ? e.name : null, type: e ? typeNames(e.type) : null };
    });
  };

  DM.setCell = function (i, x, y, z, b) {
    return ensureGame().then(function () {
      var c = levelCell(i, x, y, z);
      var e = resolveBlock(b);
      var old = c.prefab.blocks[c.cell];
      c.prefab.blocks[c.cell] = e.id;
      markOp('setCell(' + i + ',' + x + ',' + y + ',' + z + '): ' + old + ' -> ' + e.id + ' (' + e.name + ')');
      return { x: x, y: y, z: z, from: { id: old, name: (state.catalog.get(old) || {}).name }, to: { id: e.id, name: e.name } };
    });
  };

  DM.clearCell = function (i, x, y, z) {
    return DM.setCell(i, x, y, z, 0);
  };

  DM.setCells = function (i, list) {
    return ensureGame().then(function () {
      var res = [];
      for (var k = 0; k < list.length; k++) {
        var it = list[k];
        var c = levelCell(i, it[0], it[1], it[2]);
        var e = resolveBlock(it[3]);
        c.prefab.blocks[c.cell] = e.id;
        res.push([it[0], it[1], it[2], e.id]);
      }
      markOp('setCells(' + i + '): ' + list.length + ' celdas');
      return res;
    });
  };

  var DUMP_CHARS = { 0: '.', 1: '#', 2: '@', 3: '$' }; // Normal, Physics, Script, Level
  DM.dumpLevel = function (i) {
    return ensureGame().then(function () {
      var k = levelPrefab(i), p = state.game.prefabs[k];
      if (!p.blocks) throw new Error('sin grid');
      var sx = p.size[0], sy = p.size[1], sz = p.size[2];
      var out = ['Nivel ' + i + ' "' + p.name + '"  size=' + p.size.join('x') + '  (x=columnas, z=filas, una capa por y)'];
      for (var y = sy - 1; y >= 0; y--) {
        out.push('-- y=' + y + ' --');
        for (var z = 0; z < sz; z++) {
          var line = '';
          for (var x = 0; x < sx; x++) {
            var id = p.blocks[Fc.cellIndex(p.size, x, y, z)];
            var ch;
            if (!id) ch = '.';
            else if (id >= state.game.idOffset) {
              var nm = (state.catalog.get(id) || {}).name || '?';
              ch = (nm.replace(/[^A-Za-z0-9]/g, '')[0] || '?').toUpperCase();
            } else {
              var t = (state.catalog.get(id) || {}).type;
              ch = DUMP_CHARS[t] || '+';
            }
            line += ch;
          }
          out.push(line);
        }
      }
      out.push('leyenda: .=vacio #=Normal @=Physics $=Script A-Z=prefab del juego (inicial del nombre)');
      console.log(out.join('\n'));
      return out.join('\n');
    });
  };

  DM.renameLevel = function (i, name) {
    return ensureGame().then(function () {
      if (typeof name !== 'string' || !name.length) throw new Error('nombre invalido');
      var k = levelPrefab(i);
      var p = state.game.prefabs[k];
      var old = p.name;
      p.name = name;
      p.header |= (1 << 11); // nonDefaultName
      markOp('renameLevel(' + i + '): "' + old + '" -> "' + name + '"');
      return { index: i, old: old, name: name };
    });
  };

  DM.meta = function (patch) {
    return ensureGame().then(function (g) {
      if (!patch) return { name: g.name, author: g.author, description: g.description };
      if (patch.name != null) { g.name = String(patch.name); markOp('meta.name="' + g.name + '"'); }
      if (patch.author != null) { g.author = String(patch.author); markOp('meta.author="' + g.author + '"'); }
      if (patch.description != null) { g.description = String(patch.description); markOp('meta.description'); }
      return { name: g.name, author: g.author, description: g.description };
    });
  };

  DM.cloneLevel = function (i, newName) {
    return ensureGame().then(function () {
      var k = levelPrefab(i), src = state.game.prefabs[k];
      if ((src.header >> 4) & 1) throw new Error('El nivel ' + i + ' esta agrupado; clonar grupos no esta soportado');
      var copy = {
        header: src.header, type: src.type,
        name: newName || (src.name + ' (copia)'),
        data1: src.data1, data2: src.data2,
        backgroundColor: src.backgroundColor, collider: src.collider,
        groupId: 0, posInGroup: null,
        voxels: src.voxels ? new Uint8Array(src.voxels) : null,
        size: src.size ? src.size.slice() : null,
        blocks: src.blocks ? new Uint16Array(src.blocks) : null,
        settings: src.settings ? src.settings.map(function (s) {
          return { index: s.index, type: s.type, pos: s.pos.slice(), value: Array.isArray(s.value) ? s.value.slice() : s.value };
        }) : null,
        connections: src.connections ? src.connections.map(function (c) {
          return { from: c.from.slice(), to: c.to.slice(), fromVoxel: c.fromVoxel.slice(), toVoxel: c.toVoxel.slice() };
        }) : null
      };
      state.game.prefabs.push(copy);
      var newIndex = state.game.prefabs.length - 1;
      markOp('cloneLevel(' + i + ') -> indice ' + newIndex + ' id ' + Fc.prefabId(state.game, newIndex));
      buildCatalog();
      return { sourceIndex: i, newIndex: newIndex, newId: Fc.prefabId(state.game, newIndex), name: copy.name, note: 'Aparecera como el ULTIMO nivel.' };
    });
  };

  DM.moveLevel = function (from, to) {
    return ensureGame().then(function () {
      var g = state.game;
      var lvIdx = [];
      for (var k = 0; k < g.prefabs.length; k++) if (Fc.isLevel(g.prefabs[k])) lvIdx.push(k);
      if (from < 0 || to < 0 || from >= lvIdx.length || to >= lvIdx.length) {
        throw new Error('indices fuera de rango (hay ' + lvIdx.length + ' niveles)');
      }
      var item = lvIdx.splice(from, 1)[0];
      lvIdx.splice(to, 0, item);
      var newOrder = [];
      var li = 0, ci = 0;
      for (var t = 0; t < g.prefabs.length; t++) {
        if (Fc.isLevel(g.prefabs[t])) { newOrder.push(lvIdx[li++]); } else { newOrder.push(t); }
      }
      // ids antiguos -> nuevos (id = idOffset + indice)
      var remap = new Map();
      for (var old = 0; old < g.prefabs.length; old++) {
        var neu = newOrder.indexOf(old);
        if (neu !== old && g.idOffset + old >= g.idOffset) remap.set(g.idOffset + old, g.idOffset + neu);
      }
      var reordered = new Array(g.prefabs.length);
      for (var a = 0; a < g.prefabs.length; a++) reordered[newOrder[a]] = g.prefabs[a];
      g.prefabs = reordered;
      // remapear referencias en blocks y groupIds
      var nRefs = 0;
      for (var b = 0; b < g.prefabs.length; b++) {
        var p = g.prefabs[b];
        if (p.blocks) {
          for (var c = 0; c < p.blocks.length; c++) {
            var id = p.blocks[c];
            if (id >= g.idOffset && remap.has(id)) { p.blocks[c] = remap.get(id); nRefs++; }
          }
        }
        if (p.groupId && p.groupId >= g.idOffset && remap.has(p.groupId)) p.groupId = remap.get(p.groupId);
      }
      markOp('moveLevel(' + from + ' -> ' + to + '), ' + nRefs + ' referencias remapeadas');
      buildCatalog();
      return { movedFrom: from, movedTo: to, remappedRefs: nRefs };
    });
  };

  // ------------------------------------------------------------ velocidad del coche
  // VERIFICADO byte a byte en el juego Drive Mad v30 (script 'Game'):
  //   - Cada rueda se mueve con UN bloque 'Angular Motor' (stock 376) en (18,0,482):
  //       velocidadMotor = (-100 * Boost) + Speed
  //     'Boost' se calcula por rueda en la seccion "Step Wheels" (orientacion +
  //     velocidad del coche) y 'Speed' = -600 al acelerar ($Acc) / +600 al frenar ($Brk).
  //   - Ambas constantes son bloques 'Number' del propio script Game:
  //       -100.0 en la celda (8,0,479)   y   600.0 en la celda (9,0,506)
  //   - Escalar las dos por el mismo factor escala linealmente la velocidad
  //     (y la fuerza) del coche: DM.setSpeed(2) deja el coche al doble.
  var DRIVE_BASE = { motor: -100.0, accBrk: 600.0 }; // valores originales verificados

  function approxEq(x, y) { return Math.abs(x - y) < 0.001; }

  function findGameScript() {
    var g = state.game, best = -1, bestBlocks = -1;
    for (var k = 0; k < g.prefabs.length; k++) {
      var p = g.prefabs[k];
      if (p.type === Fc.PREFAB_TYPE.SCRIPT && p.name === 'Game') {
        var n = p.blocks ? p.blocks.length : 0;
        if (n > bestBlocks) { best = k; bestBlocks = n; }
      }
    }
    if (best < 0) throw new Error('No se encontro el script Game en el juego');
    return best;
  }

  function floatSettingAt(p, pos) {
    for (var i = 0; i < p.settings.length; i++) {
      var s = p.settings[i];
      if (s.type === Fc.SETTING.FLOAT && s.pos[0] === pos[0] && s.pos[1] === pos[1] && s.pos[2] === pos[2]) return s;
    }
    return null;
  }

  // Localiza las dos constantes de conduccion (robusto: por posicion + valor;
  // si el mod las movio, re-busca por valor entre los FLOAT del script Game).
  function driveConsts() {
    var p = state.game.prefabs[findGameScript()];
    var motor = floatSettingAt(p, [8, 0, 479]);
    var accBrk = floatSettingAt(p, [9, 0, 506]);
    var ok = motor && approxEq(motor.value, DRIVE_BASE.motor) && accBrk && approxEq(accBrk.value, DRIVE_BASE.accBrk);
    if (!ok) {
      var fMot = [], fAcc = [];
      for (var i = 0; i < p.settings.length; i++) {
        var s = p.settings[i];
        if (s.type !== Fc.SETTING.FLOAT) continue;
        if (approxEq(s.value, DRIVE_BASE.motor)) fMot.push(s);
        else if (approxEq(s.value, DRIVE_BASE.accBrk)) fAcc.push(s);
      }
      if (fMot.length === 1 && fAcc.length === 1) { motor = fMot[0]; accBrk = fAcc[0]; }
    }
    if (!motor || !accBrk) {
      throw new Error('No se encontraron las constantes de velocidad (-100 / 600) en el script Game.');
    }
    return { prefab: p, motor: motor, accBrk: accBrk };
  }

  DM.getSpeed = function () {
    return ensureGame().then(function () {
      var c = driveConsts();
      var m = c.motor.value / DRIVE_BASE.motor;
      return {
        multiplier: m,
        motorConst: c.motor.value,
        accBrakeConst: c.accBrk.value,
        original: { motorConst: DRIVE_BASE.motor, accBrakeConst: DRIVE_BASE.accBrk },
        formula: 'velocidadMotor = (' + c.motor.value + ' * Boost) + Speed; Speed = -' + c.accBrk.value + ' al acelerar, +' + c.accBrk.value + ' al frenar'
      };
    });
  };

  DM.setSpeed = function (mult, opts) {
    opts = opts || {};
    var p = ensureGame().then(function () {
      if (typeof mult !== 'number' || !isFinite(mult) || mult <= 0) {
        throw new Error('DM.setSpeed(mult): mult debe ser un numero > 0 (1 = original, 2 = doble).');
      }
      if (mult > 20) throw new Error('mult demasiado alto (max 20): la fisica se romperia.');
      if (mult < 0.05) throw new Error('mult demasiado bajo (min 0.05): el coche no se moveria.');
      var c = driveConsts();
      var old = c.motor.value / DRIVE_BASE.motor;
      c.motor.value = DRIVE_BASE.motor * mult;
      c.accBrk.value = DRIVE_BASE.accBrk * mult;
      markOp('setSpeed(' + mult + '): motor=' + c.motor.value + ', accBrk=' + c.accBrk.value + ' (antes x' + old + ')');
      return { multiplier: mult, previous: old, motorConst: c.motor.value, accBrakeConst: c.accBrk.value };
    });
    if (opts.save === false) return p; // solo parchea en memoria (se pierde al salir)
    return p.then(function (res) {
      return DM.save({ desc: 'velocidad x' + res.multiplier }).then(function (saved) {
        res.saved = saved.saved;
        res.persisted = saved.persisted;
        res.warnings = saved.warnings;
        if (!opts.noReload) {
          console.log('[DM] velocidad x' + res.multiplier + ' aplicada y guardada. Recargando en 1.2s...');
          setTimeout(function () { location.reload(); }, 1200);
        } else {
          console.log('[DM] velocidad x' + res.multiplier + ' guardada. Llama a DM.reload() para jugarla.');
        }
        return res;
      });
    });
  };

  // ------------------------------------------------------------ save / reload / reset
  DM.save = function (opts) {
    opts = opts || {};
    return ensureGame().then(function (g) {
      var gameBytes = Fc.writeGame(g);
      return zlibCompress(gameBytes).then(function (comp) {
        // rebuild del paquete con el juego nuevo
        var files = state.activeManifest.files.slice();
        var outFiles = [], offset = 0, parts = [];
        for (var i = 0; i < files.length; i++) {
          var f = files[i];
          var bytes = (f.filename === state.gamePath) ? comp : state.pkgBytes.subarray(f.start, f.end);
          outFiles.push({ filename: f.filename, start: offset, end: offset + bytes.length, audio: f.audio });
          parts.push(bytes);
          offset += bytes.length;
        }
        var pkg = new Uint8Array(offset);
        var po = 0;
        for (var j = 0; j < parts.length; j++) { pkg.set(parts[j], po); po += parts[j].length; }
        var manifest = { files: outFiles, remote_package_size: offset };

        var b64 = bytesToB64(pkg);
        if (!state.meta) state.meta = { created: new Date().toISOString(), updated: null, desc: '', ops: [] };
        state.meta.updated = new Date().toISOString();
        state.meta.packageSize = pkg.length;
        if (opts.desc) state.meta.desc = String(opts.desc);

        var warnings = [];
        var okLs = lsSet(LS.pkg, b64) && lsSet(LS.manifest, JSON.stringify(manifest)) && lsSet(LS.meta, JSON.stringify(state.meta));
        if (!okLs) warnings.push('localStorage no pudo guardar (cuota/privado). Probando IndexedDB...');
        var idbOk = null;
        var p = state.storage.indexedDB ? idbSet('pkg', { b64: b64, manifest: manifest, meta: state.meta })
          .then(function (ok) { idbOk = ok; return ok; })
          .catch(function () { idbOk = false; return false; }) : Promise.resolve(false);
        return p.then(function (okIdb) {
          if (!okLs && okIdb) warnings.push('Guardado en IndexedDB (se cargara al recargar).');
          if (!okLs && !okIdb) warnings.push('NO se pudo persistir: usa DM.export("package") para no perder los cambios.');
          // activar en caliente para la proxima carga
          state.modB64 = b64; state.modManifest = manifest;
          state.activeB64 = b64; state.activeManifest = manifest;
          state.pkgBytes = pkg; state.fileMap = null; state.game = null;
          return {
            saved: true,
            packageSize: pkg.length,
            gameCompressed: comp.length,
            gameRaw: gameBytes.length,
            b64KB: Math.round(b64.length / 1024),
            persisted: { localStorage: okLs, indexedDB: !!okIdb },
            warnings: warnings,
            note: 'Llama a DM.reload() para jugar con los cambios.'
          };
        });
      });
    });
  };

  DM.reload = function () { location.reload(); };

  DM.reset = function () {
    lsDel(LS.pkg); lsDel(LS.manifest); lsDel(LS.meta);
    return idbDel('pkg').then(function () { location.reload(); });
  };

  // ------------------------------------------------------------ export / import
  function containerFor(pkgBytes, manifest) {
    var json = JSON.stringify({ v: 1, manifest: manifest, meta: state.meta, game: state.gamePath });
    var head = new TextEncoder().encode(CONTAINER_MAGIC + '\0');
    var len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, json.length, true);
    var body = new TextEncoder().encode(json);
    var out = new Uint8Array(head.length + 4 + body.length + pkgBytes.length);
    out.set(head, 0); out.set(len, head.length); out.set(body, head.length + 4); out.set(pkgBytes, head.length + 4 + body.length);
    return out;
  }

  DM.export = function (mode) {
    mode = mode || 'package';
    if (mode === 'package') {
      decodePackage().then(function () {
        var cont = containerFor(state.pkgBytes, state.activeManifest);
        download(new Blob([cont], { type: 'application/octet-stream' }), 'drive-mad-mod.bin');
        console.log('[DM] exportado drive-mad-mod.bin (' + cont.length + ' bytes). Importalo con DM.import(file).');
      });
      return 'exporting package...';
    }
    if (mode === 'script') {
      // data/index.data.js con el paquete activo, listo para sustituir en el repo
      var text = '/* Paquete de datos MODIFICADO con DM (generado por DM.export("script")).\n' +
        '   Mecanismo identico al original: data URI -> Blob URL en window[\'index.data\']. */\n' +
        'window.DM_ORIGINAL_B64="' + state.activeB64 + '";\n' +
        "window['index.data']=function(t){try{var e=atob(t.split(\",\")[1]),a=t.split(\",\")[0].split(\":\")[0],r=new ArrayBuffer(e.length),o=new Uint8Array(r);for(i=0;i<e.length;i++)o[i]=e.charCodeAt(i);a=new Blob([r],{type:a});return URL.createObjectURL(a)}catch(t){alert(\"Failed to convert data URL to Blob URL\"),console.error(\"Failed to convert data URL to Blob URL:\",t)}}(\"data:application/octet-stream;base64,\"+window.DM_ORIGINAL_B64);\n";
      download(new Blob([text], { type: 'text/javascript' }), 'index.data.js');
      console.log('[DM] exportado index.data.js. Sustituyelo en data/ y actualiza tambien data/manifest.js (DM.export("manifest")).');
      return 'exporting script...';
    }
    if (mode === 'manifest') {
      var mt = '/* Manifiesto del paquete (generado por DM.export("manifest")). */\nwindow.DM_MANIFEST=' + JSON.stringify(state.activeManifest) + ';\n';
      download(new Blob([mt], { type: 'text/javascript' }), 'manifest.js');
      console.log('[DM] exportado manifest.js. Sustituyelo en data/ (acompana al index.data.js de DM.export("script")).');
      return 'exporting manifest...';
    }
    throw new Error('modo invalido: package | script | manifest');
  };

  DM.import = function (file) {
    var p = (file && file.arrayBuffer) ? Promise.resolve(file) : askFile();
    return p.then(function (f) { return f.arrayBuffer(); }).then(function (ab) {
      var bytes = new Uint8Array(ab), manifest = null, meta = null;
      var head = new TextDecoder().decode(bytes.subarray(0, 7));
      if (head === CONTAINER_MAGIC + '\0') {
        var jsonLen = new DataView(ab, 7, 4).getUint32(0, true);
        var json = new TextDecoder().decode(bytes.subarray(11, 11 + jsonLen));
        var cont = JSON.parse(json);
        manifest = cont.manifest; meta = cont.meta || null;
        bytes = bytes.subarray(11 + jsonLen);
      } else if (bytes.length === state.originalManifest.remote_package_size) {
        manifest = state.originalManifest;
      } else {
        var text = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 200)));
        if (/window\['index\.data'\]|window\[.index\.data.\]/.test(text) || /base64,/.test(text)) {
          var full = new TextDecoder().decode(bytes);
          var m = /base64,([A-Za-z0-9+/=]+)/.exec(full);
          if (!m) throw new Error('No se encontro el base64 en el archivo .js');
          bytes = b64ToBytes(m[1]);
          if (bytes.length === state.originalManifest.remote_package_size) manifest = state.originalManifest;
        }
      }
      if (!manifest) throw new Error('Formato no reconocido. Usa el .bin de DM.export("package"), el paquete original (717057 bytes) o un index.data.js del original.');
      if (!validManifest(manifest, bytes.length)) {
        throw new Error('El manifiesto no cuadra con los bytes (' + bytes.length + ' vs ' + manifest.remote_package_size + ').');
      }
      var b64 = bytesToB64(bytes);
      state.modB64 = b64; state.modManifest = manifest; state.meta = meta || { created: new Date().toISOString(), updated: new Date().toISOString(), desc: 'importado', ops: [] };
      lsSet(LS.pkg, b64); lsSet(LS.manifest, JSON.stringify(manifest)); lsSet(LS.meta, JSON.stringify(state.meta));
      return idbSet('pkg', { b64: b64, manifest: manifest, meta: state.meta }).catch(function () { return false; }).then(function () {
        console.log('[DM] importado. Recargando...');
        setTimeout(function () { location.reload(); }, 300);
        return { imported: true, bytes: bytes.length, meta: state.meta };
      });
    });
  };

  function askFile() {
    return new Promise(function (res, rej) {
      var inp = document.createElement('input');
      inp.type = 'file';
      inp.onchange = function () { if (inp.files && inp.files[0]) res(inp.files[0]); else rej(new Error('no se eligio archivo')); };
      inp.click();
    });
  }

  // ------------------------------------------------------------ status
  DM.status = function () {
    var s = {
      storage: {
        localStorage: state.storage.localStorage,
        indexedDB: state.storage.indexedDB,
        protocol: location.protocol,
        note: 'En file:// el almacenamiento puede no persistir segun el navegador; usa DM.export()/DM.import() como respaldo.'
      },
      package: {
        activeIsMod: !!state.modB64,
        bytes: state.pkgBytes ? state.pkgBytes.length : null,
        b64KB: state.activeB64 ? Math.round(state.activeB64.length / 1024) : null,
        manifest: state.activeManifest ? state.activeManifest.files.length + ' archivos' : null
      },
      meta: state.meta
    };
    try {
      var total = (lsGet(LS.pkg) || '').length + (lsGet(LS.manifest) || '').length;
      s.storage.modStoredKB = Math.round(total / 1024);
    } catch (e) {}
    console.log(JSON.stringify(s, null, 2));
    return s;
  };

  DM._state = state; // para depurar desde consola

  // ------------------------------------------------------------ fuente del UI
  function fontFix() {
    try {
      var f = state.fileMap.get('/assets/views/baloo2.woff');
      if (!f) return;
      var url = URL.createObjectURL(new Blob([f], { type: 'font/woff' }));
      var st = document.createElement('style');
      st.textContent = "@font-face{font-family:'baloo 2';font-style:normal;font-weight:800;font-display:swap;src:url(" + url + ") format('woff');}";
      document.head.appendChild(st);
    } catch (e) { /* no critico */ }
  }

  // ------------------------------------------------------------ go
  try {
    boot();
  } catch (e) {
    console.error('[DM] error arrancando la API (el juego arranca sin mods):', e);
    try { loadRuntime(); } catch (e2) { console.error('[DM] fatal:', e2); }
  }
  window.DM = DM;
})();
