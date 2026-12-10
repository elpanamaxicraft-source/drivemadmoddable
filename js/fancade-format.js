/*
 * fancade-format.js — parser/serializador del formato de juego de Fancade (versiones 26-31).
 *
 * ESTADO DEL FORMATO (verificado, no hipotetico):
 *   - Validado con round-trip byte-exacto contra:
 *       assets/games/5F084A0BCE06B710 (Drive Mad v30, 969173 bytes),
 *       assets/games/menu (v30), stockPrefabs.fcpl (v31, 597 prefabs),
 *       assets/blocks/BALL y WHEEL (v27).
 *   - Referencias usadas para confirmarlo:
 *       https://github.com/BitcoderCZ/Fancade_Loader_Lib  (C#, MIT) — RawGame.cs / RawPrefab.cs
 *
 * Layout (little-endian):
 *   GAME      := u16 version | str name | str author | str description |
 *                u16 idOffset | u16 numbPrefabs | PREFAB[numbPrefabs]
 *   PREFABLIST:= u32 segmentCount | u16 idOffset | PREFAB[segmentCount]   (archivos .block / .fcpl)
 *   PREFAB    := u16 header | [u8 typeByte] | [str name] | [u8 data1] | [u32 data2] |
 *                [u8 backgroundColor] | [u8 colliderByte] | [u16 groupId + vec3b posInGroup] |
 *                [u8 voxels[3072]] | [vec3us size + u16 blocks[size.x*size.y*size.z]] |
 *                [u16 numbSettings + SETTING[numbSettings]] |
 *                [u16 numbConnections + CONNECTION[numbConnections]]
 *   SETTING   := u8 index | u8 type | vec3us pos | valor segun type (1=u8 2=u16 3=i32 4=f32 5=vec3f 6+=str)
 *   CONNECTION:= vec3us from | vec3us to | vec3us fromVoxel | vec3us toVoxel
 *
 *   header bits: 0 connections | 1 settings | 2 blocks | 3 voxels | 4 inGroup |
 *                5 colliderByte | 6 unEditable | 7 unEditable2 | 8 backgroundColor |
 *                9 data2 | 10 data1 | 11 name | 12 typeByte
 *
 *   Los ids de bloque dentro de `blocks` son ids de PREFAB: < idOffset => stock de Fancade
 *   (597 prefabs hoy), >= idOffset => prefab del propio juego (id = idOffset + indice).
 *   La cadena de un prefab con longitud es u8 + bytes ASCII (max 255).
 *
 * Creditos: juego original Drive Mad y motor Fancade (c) Martin Magni.
 * Este parser: uso personal/educativo.
 */
(function (global) {
  'use strict';

  var PREFAB_TYPE = { NORMAL: 0, PHYSICS: 1, SCRIPT: 2, LEVEL: 3 };
  var SETTING = {
    BYTE: 1, USHORT: 2, INT: 3, FLOAT: 4, VEC3: 5, STRING: 6,
    VOID_TERMINAL: 7, FLOAT_TERMINAL_IN: 8, FLOAT_TERMINAL_OUT: 9,
    VEC3_TERMINAL_IN: 10, VEC3_TERMINAL_OUT: 11, ROT_TERMINAL_IN: 12, ROT_TERMINAL_OUT: 13,
    BOOL_TERMINAL_IN: 14, BOOL_TERMINAL_OUT: 15, OBJ_TERMINAL_IN: 16, OBJ_TERMINAL_OUT: 17,
    CON_TERMINAL_IN: 18, CON_TERMINAL_OUT: 19
  };
  var DEFAULT_BG = 26; // FcColor.Blue
  var DEFAULT_NAME = 'New Block';
  var MIN_VERSION = 26, MAX_VERSION = 31;
  var VOXELS_LEN = 8 * 8 * 8 * 6; // 3072

  // ---------------------------------------------------------------- lector
  function Reader(buf) {
    // acepta ArrayBuffer, Uint8Array y vistas (subarray) sobre buffers mayores
    var u8 = (buf instanceof Uint8Array) ? buf : new Uint8Array(buf);
    this.u8 = u8;
    this.v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    this.i = 0;
  }
  Reader.prototype.u8v = function () { return this.u8[this.i++]; };
  Reader.prototype.u16v = function () { var x = this.v.getUint16(this.i, true); this.i += 2; return x; };
  Reader.prototype.u32v = function () { var x = this.v.getUint32(this.i, true); this.i += 4; return x; };
  Reader.prototype.i32v = function () { var x = this.v.getInt32(this.i, true); this.i += 4; return x; };
  Reader.prototype.f32v = function () { var x = this.v.getFloat32(this.i, true); this.i += 4; return x; };
  Reader.prototype.strv = function () {
    var n = this.u8v();
    var s = '';
    for (var k = 0; k < n; k++) s += String.fromCharCode(this.u8[this.i + k]);
    this.i += n;
    return s;
  };
  Reader.prototype.v3b = function () { return [this.u8v(), this.u8v(), this.u8v()]; };
  Reader.prototype.v3us = function () { return [this.u16v(), this.u16v(), this.u16v()]; };
  Reader.prototype.bytes = function (n) { var b = this.u8.subarray(this.i, this.i + n); this.i += n; return b; };
  Reader.prototype.left = function () { return this.u8.length - this.i; };

  // ---------------------------------------------------------------- escritor
  function Writer() { this.a = []; }
  Writer.prototype.u8v = function (x) { this.a.push(x & 0xff); };
  Writer.prototype.u16v = function (x) { this.a.push(x & 0xff, (x >>> 8) & 0xff); };
  Writer.prototype.u32v = function (x) { this.a.push(x & 0xff, (x >>> 8) & 0xff, (x >>> 16) & 0xff, (x >>> 24) & 0xff); };
  Writer.prototype.i32v = function (x) { this.u32v(x | 0); };
  Writer.prototype.f32v = function (x) {
    var dv = new DataView(new ArrayBuffer(4));
    dv.setFloat32(0, x, true);
    for (var k = 0; k < 4; k++) this.a.push(dv.getUint8(k));
  };
  Writer.prototype.strv = function (s) {
    var b = asciiBytes(s);
    if (b.length > 255) throw new Error('String demasiado largo (max 255 bytes ASCII): ' + s);
    this.u8v(b.length);
    for (var k = 0; k < b.length; k++) this.a.push(b[k]);
  };
  Writer.prototype.v3b = function (t) { this.u8v(t[0]); this.u8v(t[1]); this.u8v(t[2]); };
  Writer.prototype.v3us = function (t) { this.u16v(t[0]); this.u16v(t[1]); this.u16v(t[2]); };
  Writer.prototype.bytes = function (u8) { for (var k = 0; k < u8.length; k++) this.a.push(u8[k]); };
  Writer.prototype.done = function () { return new Uint8Array(this.a); };

  function asciiBytes(s) {
    var out = new Uint8Array(s.length);
    for (var k = 0; k < s.length; k++) {
      var c = s.charCodeAt(k);
      if (c > 0x7e) throw new Error('El formato solo acepta ASCII: "' + s + '" (caracter codigo ' + c + ')');
      out[k] = c;
    }
    return out;
  }

  // ---------------------------------------------------------------- settings
  function readSetting(r) {
    var idx = r.u8v(), t = r.u8v(), pos = r.v3us(), val;
    switch (t) {
      case SETTING.BYTE: val = r.u8v(); break;
      case SETTING.USHORT: val = r.u16v(); break;
      case SETTING.INT: val = r.i32v(); break;
      case SETTING.FLOAT: val = r.f32v(); break;
      case SETTING.VEC3: val = [r.f32v(), r.f32v(), r.f32v()]; break;
      default: val = r.strv(); break; // string (6) y terminales (7+)
    }
    return { index: idx, type: t, pos: pos, value: val };
  }

  function writeSetting(w, s) {
    w.u8v(s.index); w.u8v(s.type); w.v3us(s.pos);
    var t = s.type, v = s.value;
    switch (t) {
      case SETTING.BYTE: w.u8v(v); break;
      case SETTING.USHORT: w.u16v(v); break;
      case SETTING.INT: w.i32v(v); break;
      case SETTING.FLOAT: w.f32v(v); break;
      case SETTING.VEC3: w.f32v(v[0]); w.f32v(v[1]); w.f32v(v[2]); break;
      default: w.strv(String(v)); break;
    }
  }

  function readConnection(r) {
    return { from: r.v3us(), to: r.v3us(), fromVoxel: r.v3us(), toVoxel: r.v3us() };
  }
  function writeConnection(w, c) {
    w.v3us(c.from); w.v3us(c.to); w.v3us(c.fromVoxel); w.v3us(c.toVoxel);
  }

  // ---------------------------------------------------------------- prefab
  function parsePrefab(r) {
    var h = r.u16v();
    var p = { header: h };
    p.type = (h >>> 12) & 1 ? r.u8v() : PREFAB_TYPE.NORMAL;
    p.name = (h >>> 11) & 1 ? r.strv() : DEFAULT_NAME;
    p.data1 = (h >>> 10) & 1 ? r.u8v() : null;
    p.data2 = (h >>> 9) & 1 ? r.u32v() : null;
    p.backgroundColor = (h >>> 8) & 1 ? r.u8v() : DEFAULT_BG;
    p.collider = (h >>> 5) & 1 ? r.u8v() : 1 /* Box */;
    if ((h >>> 4) & 1) { p.groupId = r.u16v(); p.posInGroup = r.v3b(); } else { p.groupId = 0; p.posInGroup = null; }
    p.voxels = (h >>> 3) & 1 ? r.bytes(VOXELS_LEN) : null;
    p.size = null;
    p.blocks = null;
    if ((h >>> 2) & 1) {
      var size = r.v3us();
      p.size = size;
      var n = size[0] * size[1] * size[2];
      p.blocks = new Uint16Array(n);
      for (var k = 0; k < n; k++) p.blocks[k] = r.u16v();
      p._blockCount = n;
    }
    if ((h >>> 1) & 1) {
      var ns = r.u16v();
      p.settings = [];
      for (var a = 0; a < ns; a++) p.settings.push(readSetting(r));
    } else p.settings = null;
    if (h & 1) {
      var nc = r.u16v();
      p.connections = [];
      for (var b = 0; b < nc; b++) p.connections.push(readConnection(r));
    } else p.connections = null;
    return p;
  }

  function writePrefab(w, p) {
    w.u16v(p.header);
    if ((p.header >>> 12) & 1) w.u8v(p.type);
    if ((p.header >>> 11) & 1) w.strv(p.name);
    if ((p.header >>> 10) & 1) w.u8v(p.data1);
    if ((p.header >>> 9) & 1) w.u32v(p.data2);
    if ((p.header >>> 8) & 1) w.u8v(p.backgroundColor);
    if ((p.header >>> 5) & 1) w.u8v(p.collider);
    if ((p.header >>> 4) & 1) { w.u16v(p.groupId); w.v3b(p.posInGroup); }
    if ((p.header >>> 3) & 1) w.bytes(p.voxels);
    if ((p.header >>> 2) & 1) {
      w.v3us(p.size);
      var n = p.size[0] * p.size[1] * p.size[2];
      for (var k = 0; k < n; k++) w.u16v(p.blocks[k]);
    }
    if ((p.header >>> 1) & 1) {
      w.u16v(p.settings.length);
      for (var a = 0; a < p.settings.length; a++) writeSetting(w, p.settings[a]);
    }
    if (p.header & 1) {
      w.u16v(p.connections.length);
      for (var b = 0; b < p.connections.length; b++) writeConnection(w, p.connections[b]);
    }
  }

  // ---------------------------------------------------------------- game
  function parseGame(bytes) {
    var r = new Reader(bytes);
    var g = {};
    g.version = r.u16v();
    if (g.version < MIN_VERSION || g.version > MAX_VERSION) {
      throw new Error('Version de juego Fancade no soportada: ' + g.version + ' (soportadas ' + MIN_VERSION + '-' + MAX_VERSION + ')');
    }
    g.name = r.strv();
    g.author = r.strv();
    g.description = r.strv();
    g.idOffset = r.u16v();
    var n = r.u16v();
    g.prefabs = new Array(n);
    for (var k = 0; k < n; k++) g.prefabs[k] = parsePrefab(r);
    g.consumed = r.i;
    g.leftover = r.left();
    return g;
  }

  function writeGame(g) {
    var w = new Writer();
    w.u16v(g.version);
    w.strv(g.name);
    w.strv(g.author);
    w.strv(g.description);
    w.u16v(g.idOffset);
    w.u16v(g.prefabs.length);
    for (var k = 0; k < g.prefabs.length; k++) writePrefab(w, g.prefabs[k]);
    return w.done();
  }

  // PrefabList (archivos .block / .fcpl): u32 count + u16 idOffset + prefabs
  function parsePrefabList(bytes) {
    var r = new Reader(bytes);
    var n = r.u32v();
    var idOffset = r.u16v();
    var prefabs = new Array(n);
    for (var k = 0; k < n; k++) prefabs[k] = parsePrefab(r);
    return { idOffset: idOffset, prefabs: prefabs, leftover: r.left() };
  }
  function writePrefabList(l) {
    var w = new Writer();
    w.u32v(l.prefabs.length);
    w.u16v(l.idOffset);
    for (var k = 0; k < l.prefabs.length; k++) writePrefab(w, l.prefabs[k]);
    return w.done();
  }

  // ---------------------------------------------------------------- utilidades
  // Orden de memoria del grid: x + y*sizeX + z*sizeX*sizeY (x es el eje rapido)
  function cellIndex(size, x, y, z) {
    return x + y * size[0] + z * size[0] * size[1];
  }
  function inBounds(size, x, y, z) {
    return x >= 0 && y >= 0 && z >= 0 && x < size[0] && y < size[1] && z < size[2];
  }
  function prefabId(g, index) { return g.idOffset + index; }
  function isLevel(p) { return p.type === PREFAB_TYPE.LEVEL; }

  global.FcFormat = {
    PREFAB_TYPE: PREFAB_TYPE,
    SETTING: SETTING,
    DEFAULT_BG: DEFAULT_BG,
    DEFAULT_NAME: DEFAULT_NAME,
    VOXELS_LEN: VOXELS_LEN,
    Reader: Reader,
    Writer: Writer,
    parseGame: parseGame,
    writeGame: writeGame,
    parsePrefabList: parsePrefabList,
    writePrefabList: writePrefabList,
    cellIndex: cellIndex,
    inBounds: inBounds,
    prefabId: prefabId,
    isLevel: isLevel
  };
})(window);
