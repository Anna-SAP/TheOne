/*
 * THE ONE — Song2Prompt 的历史记录
 * 每听完一首就在本机存一条：细听的结果（listen 给的 res，提示词、结论表和解读全都从它生成）和你的人声选择。
 * 打开一条时拿同一份 res 重新渲染：结果页和当时一样，不用重新分析，人声和补充细节也接着能改。
 *
 * 存在浏览器的 IndexedDB 里（这台设备、这个浏览器、这个网址），不上传；音频不存。分两张表：
 *   entries  每首一条小记录（歌名、时间、来源文件、摘要、人声选择），列表只读这张
 *   results  每首的 res，点开那一首时才读
 * 最多 LIMIT（99）首：满了以后再存一首新的，就移出保存时间最早的那一首。
 * 可以导出成 JSON（结果数据 + 当时选择下的提示词），导出的 JSON 也能再导入回来（比如换一台设备）。
 */
(function () {
  'use strict';
  var root = typeof self !== 'undefined' ? self : globalThis;

  var LIMIT = 99;
  var DB_NAME = 'theone-song2prompt', DB_VERSION = 1;
  var FORMAT = 'theone-song2prompt-history', FORMAT_VERSION = 1;

  // ---------- 不碰浏览器存储的部分（node --test 直接测） ----------

  function hasOwn(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function finite(x) { return typeof x === 'number' && isFinite(x); }

  /*
   * JSON 装不下的值：NaN、±Infinity、−0、undefined、类型化数组。导出时换成 {"$s2p": 记号} 这样的小对象，导入时还原，
   * 导入回来的 res 和存进去的一模一样（IndexedDB 自己用结构化克隆，本来就原样保存，不经过这一步）。
   * 分析结果里没有叫 "$s2p" 的键，所以不另做转义
   */
  var TAG = '$s2p';
  var TYPED = ['Float32Array', 'Float64Array', 'Int8Array', 'Int16Array', 'Int32Array', 'Uint8Array', 'Uint8ClampedArray', 'Uint16Array', 'Uint32Array'];
  var SPECIAL = { 'NaN': NaN, 'Infinity': Infinity, '-Infinity': -Infinity, '-0': -0, 'undefined': undefined };

  function replacer(key, v) {
    if (typeof v === 'number') {
      if (v !== v) return { $s2p: 'NaN' };
      if (v === Infinity) return { $s2p: 'Infinity' };
      if (v === -Infinity) return { $s2p: '-Infinity' };
      if (v === 0 && 1 / v < 0) return { $s2p: '-0' };
      return v;
    }
    // undefined 也打记号（最外层除外）：数组里要占住位置，对象里的键要留着（结构化克隆就是这样存的）
    if (v === undefined) return key === '' && !Array.isArray(this) ? v : { $s2p: 'undefined' };
    if (v && typeof v === 'object' && ArrayBuffer.isView(v)) {
      var kind = Object.prototype.toString.call(v).slice(8, -1);
      if (TYPED.indexOf(kind) >= 0) return { $s2p: kind, v: Array.prototype.slice.call(v) };
    }
    return v;
  }

  /** 把 toJSON 打的记号还原。就地改刚解析出来的对象，不另拷一份 */
  function unpack(v) {
    if (Array.isArray(v)) {
      for (var i = 0; i < v.length; i++) v[i] = unpack(v[i]);
      return v;
    }
    if (!v || typeof v !== 'object') return v;
    if (typeof v[TAG] === 'string' && hasOwn(v, TAG)) {
      var t = v[TAG];
      if (hasOwn(SPECIAL, t)) return SPECIAL[t];
      if (TYPED.indexOf(t) >= 0 && Array.isArray(v.v) && typeof root[t] === 'function') return new root[t](v.v.map(unpack));
    }
    Object.keys(v).forEach(function (k) {
      if (k === '__proto__') return;  // 赋值会改原型：导入的文件里有这个键就原样留着
      v[k] = unpack(v[k]);
    });
    return v;
  }

  function toJSON(value) { return JSON.stringify(value, replacer); }
  function fromJSON(text) { return unpack(JSON.parse(text)); }

  function pad(n) { return String(n).padStart(2, '0'); }
  /** 本地时间：2026-12-18 21:30 */
  function stamp(ms) {
    var t = new Date(ms);
    return t.getFullYear() + '-' + pad(t.getMonth() + 1) + '-' + pad(t.getDate()) + ' ' + pad(t.getHours()) + ':' + pad(t.getMinutes());
  }
  /** 导出的文件名：song2prompt-history-20261218-2130.json；只导出一首时用歌名 */
  function exportName(ms, song) {
    var t = new Date(ms);
    var when = t.getFullYear() + pad(t.getMonth() + 1) + pad(t.getDate()) + '-' + pad(t.getHours()) + pad(t.getMinutes());
    var what = song ? String(song).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    return 'song2prompt-' + (what || 'history') + '-' + when + '.json';
  }

  var idSeq = 0;
  function newId(now) {
    return 'r' + Math.max(0, Math.floor(now || Date.now())).toString(36) + (++idSeq).toString(36) + Math.random().toString(36).slice(2, 7);
  }
  function validId(id) { return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null; }

  /** 新的在前；同一时刻存的按 id 排，顺序固定 */
  function byNewest(list) {
    return list.slice().sort(function (a, b) { return (b.savedAt - a.savedAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0); });
  }

  /** 再存一首之前要移出哪几条：已有 limit 首（或更多）时，从最早的开始移出，留出一个位置 */
  function overflow(entries, limit) {
    limit = limit || LIMIT;
    return byNewest(entries || []).slice(Math.max(0, limit - 1));
  }

  /**
   * 导入：已经有的（同一个 id，多半是同一份导出又导了一次）跳过；剩下的按保存时间从新到旧放，放满为止，不挤掉已有的记录
   * @returns {{add:object[], dup:number, over:number}} over：放不下、没有导入的条数
   */
  function planImport(existing, incoming, limit) {
    limit = limit || LIMIT;
    var have = {}, fresh = [], dup = 0;
    (existing || []).forEach(function (e) { have[e.id] = true; });
    (incoming || []).forEach(function (r) {
      if (have[r.entry.id]) { dup++; return; }
      have[r.entry.id] = true;
      fresh.push(r);
    });
    fresh.sort(function (a, b) { return b.entry.savedAt - a.entry.savedAt; });
    var room = Math.max(0, limit - (existing || []).length);
    return { add: fresh.slice(0, room), dup: dup, over: Math.max(0, fresh.length - room) };
  }

  function str(x, max) { return typeof x === 'string' ? x.slice(0, max || 300) : ''; }

  /** 来源文件：只留认得的几项。kind 是 file（你选的音频）或 demo（合成示例） */
  function cleanSource(s) {
    if (!s || typeof s !== 'object') return { kind: 'file', name: '' };
    var out = { kind: s.kind === 'demo' ? 'demo' : 'file', name: str(s.name) };
    if (finite(s.size)) out.size = s.size;
    if (s.type) out.type = str(s.type, 100);
    if (finite(s.lastModified)) out.lastModified = s.lastModified;
    return out;
  }
  /** 列表上那一行的摘要：只是显示用的几项字 */
  function cleanSummary(s) {
    s = s && typeof s === 'object' ? s : {};
    return { tempo: str(s.tempo, 60), key: str(s.key, 60), genre: str(s.genre, 120), duration: finite(s.duration) ? s.duration : null, stems: !!s.stems };
  }
  /**
   * 人声选择：这里只看类型对不对；具体的取值认不认得，由界面按当前的词表再核一遍。
   * voiceProfile 是人声画像里你选的各项：单选 / 档位是字符串，多选是字符串数组，音高是数（MIDI）。
   * voiceDetails 是旧版“补充人声细节”的五个单选，旧记录里还有，打开时会换算成画像
   */
  function cleanChoices(c) {
    c = c && typeof c === 'object' ? c : {};
    var out = { vocal: str(c.vocal, 40), voiceProfile: null };
    var plain = function (o) { return o && typeof o === 'object' && !Array.isArray(o); };
    if (plain(c.voiceDetails)) {
      out.voiceDetails = {};
      Object.keys(c.voiceDetails).forEach(function (k) { if (typeof c.voiceDetails[k] === 'string') out.voiceDetails[k] = c.voiceDetails[k].slice(0, 60); });
    }
    if (plain(c.voiceProfile)) {
      out.voiceProfile = {};
      Object.keys(c.voiceProfile).slice(0, 80).forEach(function (k) {
        var v = c.voiceProfile[k], key = String(k).slice(0, 40);
        if (typeof v === 'string') out.voiceProfile[key] = v.slice(0, 60);
        else if (typeof v === 'number' && isFinite(v)) out.voiceProfile[key] = v;
        else if (Array.isArray(v)) out.voiceProfile[key] = v.filter(function (x) { return typeof x === 'string'; }).slice(0, 24).map(function (x) { return x.slice(0, 60); });
      });
    }
    return out;
  }

  /**
   * 导出的文档。records 的每一条：歌名、保存时间、来源、摘要、人声选择、按那时的选择写出的提示词，最后是完整的分析结果（导入要用它）
   * @param {{entry:object, res:object, prompts?:object, promptsError?:string}[]} items
   */
  function exportDoc(items, now) {
    return {
      format: FORMAT, version: FORMAT_VERSION, app: 'THE ONE · Song2Prompt',
      exportedAt: new Date(now || Date.now()).toISOString(),
      about: '每条记录：name 歌名，savedAt 分析的时间，source 当时的音频文件（音频本身没有导出），summary 摘要，choices 你选的人声和人声画像，' +
        'prompts 按这些选择写出的提示词，analysis 完整的分析结果（在 Song2Prompt 的历史记录里“导入 JSON”就能还原成结果页）。' +
        '分析结果里 {"$s2p": "NaN"} 这类小对象是 JSON 写不下的值（NaN、Infinity、-0、undefined）。',
      count: items.length,
      records: items.map(function (it) {
        var e = it.entry, r = {
          id: e.id, name: e.name, savedAt: new Date(e.savedAt).toISOString(),
          source: e.source, summary: e.summary, choices: e.choices
        };
        if (it.prompts) r.prompts = it.prompts;
        if (it.promptsError) r.promptsError = it.promptsError;
        r.analysis = it.res;
        return r;
      })
    };
  }

  /** 导出文档里的一条 → {entry, res}；缺了还原结果页必需的东西就返回 null */
  function recordFromExport(r, now) {
    if (!r || typeof r !== 'object') return null;
    var res = r.analysis;
    if (!res || typeof res !== 'object' || !res.f || typeof res.f !== 'object' || !res.d || typeof res.d !== 'object' || !finite(res.f.duration)) return null;
    var savedAt = finite(r.savedAt) ? r.savedAt : Date.parse(r.savedAt);
    var name = str(r.name).trim();
    if (!finite(savedAt) || !name) return null;
    var entry = {
      id: validId(r.id) || newId(now), savedAt: savedAt, updatedAt: savedAt, name: name,
      source: cleanSource(r.source), summary: cleanSummary(r.summary), choices: cleanChoices(r.choices)
    };
    return { entry: entry, res: res };
  }

  /**
   * 读导出的 JSON 文本。整份不认得时给 error；认得的话 records 是能还原的那几条，bad 是缺东西、跳过的条数
   * @returns {{records?: {entry:object,res:object}[], bad?: number, error?: string}}
   */
  function readExport(text, now) {
    var doc;
    try { doc = fromJSON(String(text)); } catch (e) { return { error: '这不是 JSON 文件，或者文件不完整' }; }
    if (!doc || typeof doc !== 'object' || doc.format !== FORMAT || !Array.isArray(doc.records)) return { error: '这不是 Song2Prompt 导出的历史记录' };
    if (!(doc.version >= 1)) return { error: '这份记录的格式版本认不出来' };
    if (doc.version > FORMAT_VERSION) return { error: '这份记录是更新版本的 Song2Prompt 导出的，这一版读不了' };
    var records = [], bad = 0;
    doc.records.forEach(function (r) {
      var got = recordFromExport(r, now);
      if (got) records.push(got); else bad++;
    });
    return { records: records, bad: bad };
  }

  // ---------- 浏览器里的存储（IndexedDB） ----------

  var dbp = null;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise(function (resolve, reject) {
      var idb = null;
      try { idb = root.indexedDB || null; } catch (e) { idb = null; }  // 有的浏览器在禁用存储时一读就抛错
      if (!idb) { reject(new Error('这个浏览器不能在本机存数据')); return; }
      var req;
      try { req = idb.open(DB_NAME, DB_VERSION); } catch (e) { reject(e); return; }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains('entries')) db.createObjectStore('entries', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('results')) db.createObjectStore('results', { keyPath: 'id' });
      };
      req.onsuccess = function () {
        var db = req.result;
        // 别的标签页里更新的版本要升级数据库：这边先让开，下次用时重新打开
        db.onversionchange = function () { db.close(); dbp = null; };
        db.onclose = function () { dbp = null; };
        resolve(db);
      };
      req.onerror = function () { reject(req.error || new Error('打不开本机的历史记录')); };
    });
    dbp.catch(function () { dbp = null; });
    return dbp;
  }

  /**
   * 一个事务：body(tx, done, fail) 里发请求，done(值) 记下结果，fail(错) 中止事务。事务提交以后才算成功
   *（写入失败，比如存储空间不够，会在提交时才报出来）
   */
  function transact(stores, mode, body) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx, out, failure = null;
        try { tx = db.transaction(stores, mode); } catch (e) { reject(e); return; }
        tx.oncomplete = function () { resolve(out); };
        tx.onabort = function () { reject(failure || tx.error || new Error('没能写进本机的历史记录')); };
        var fail = function (e) { if (!failure) failure = e; try { tx.abort(); } catch (e2) { /* 已经结束 */ } };
        try { body(tx, function (v) { out = v; }, fail); } catch (e) { fail(e); }
      });
    });
  }
  /** 请求成功时调 then；then 里抛错（比如结果数据存不进去）就中止整个事务 */
  function on(req, then, fail) {
    req.onsuccess = function () { try { then(req.result); } catch (e) { fail(e); } };
  }

  /** 列表：每首的小记录，新的在前 */
  function list() {
    return transact(['entries'], 'readonly', function (tx, done, fail) {
      on(tx.objectStore('entries').getAll(), function (all) { done(byNewest(all || [])); }, fail);
    });
  }

  /** 一首：{entry, res}；不在了两样都是 null */
  function load(id) {
    return transact(['entries', 'results'], 'readonly', function (tx, done, fail) {
      var out = { entry: null, res: null };
      on(tx.objectStore('entries').get(id), function (e) { out.entry = e || null; }, fail);
      on(tx.objectStore('results').get(id), function (r) { out.res = r ? r.res : null; }, fail);
      done(out);
    });
  }

  /** 全部（导出用）：[{entry, res}]，新的在前 */
  function all() {
    return transact(['entries', 'results'], 'readonly', function (tx, done, fail) {
      var entries = null, results = null, out = [];
      var join = function () {
        if (!entries || !results) return;
        var byId = {};
        results.forEach(function (r) { byId[r.id] = r.res; });
        byNewest(entries).forEach(function (e) { if (byId[e.id]) out.push({ entry: e, res: byId[e.id] }); });
      };
      on(tx.objectStore('entries').getAll(), function (x) { entries = x || []; join(); }, fail);
      on(tx.objectStore('results').getAll(), function (x) { results = x || []; join(); }, fail);
      done(out);
    });
  }

  /**
   * 存一首。满了先移出最早的；移出和写入在同一个事务里，写不进去时什么都不变
   * @returns {Promise<{entry:object, evicted:object[]}>}
   */
  function add(entry, res, limit) {
    return transact(['entries', 'results'], 'readwrite', function (tx, done, fail) {
      var E = tx.objectStore('entries'), R = tx.objectStore('results');
      on(E.getAll(), function (have) {
        var gone = overflow(have, limit);
        gone.forEach(function (g) { E.delete(g.id); R.delete(g.id); });
        R.put({ id: entry.id, res: res });
        E.put(entry);
        done({ entry: entry, evicted: gone });
      }, fail);
    });
  }

  /** 改一首的小记录（人声选择、摘要）；不在了返回 null */
  function update(id, patch) {
    return transact(['entries'], 'readwrite', function (tx, done, fail) {
      var E = tx.objectStore('entries');
      on(E.get(id), function (e) {
        if (!e) { done(null); return; }
        Object.keys(patch || {}).forEach(function (k) { e[k] = patch[k]; });
        e.updatedAt = Date.now();
        E.put(e);
        done(e);
      }, fail);
    });
  }

  function remove(id) {
    return transact(['entries', 'results'], 'readwrite', function (tx, done) {
      tx.objectStore('entries').delete(id);
      tx.objectStore('results').delete(id);
      done(true);
    });
  }

  function clear() {
    return transact(['entries', 'results'], 'readwrite', function (tx, done) {
      tx.objectStore('entries').clear();
      tx.objectStore('results').clear();
      done(true);
    });
  }

  /** 导入 readExport 读出来的记录：规则见 planImport。返回 {added, dup, over} */
  function addMany(records, limit) {
    return transact(['entries', 'results'], 'readwrite', function (tx, done, fail) {
      var E = tx.objectStore('entries'), R = tx.objectStore('results');
      on(E.getAll(), function (have) {
        var plan = planImport(have, records, limit);
        plan.add.forEach(function (r) { R.put({ id: r.entry.id, res: r.res }); E.put(r.entry); });
        done({ added: plan.add.length, dup: plan.dup, over: plan.over });
      }, fail);
    });
  }

  /**
   * 请浏览器把这个网站的数据当成“要留着的”：存储空间紧张时不先清它。Chrome 自己判断给不给，
   * Firefox 会问你一次。只在第一次存进记录以后问
   */
  var asked = false;
  function persist() {
    if (asked) return;
    asked = true;
    try {
      var S = root.navigator && root.navigator.storage;
      if (!S || typeof S.persist !== 'function' || typeof S.persisted !== 'function') return;
      S.persisted().then(function (yes) { return yes || S.persist(); }).catch(function () { /* 不给也照样能用 */ });
    } catch (e) { /* 同上 */ }
  }

  var api = {
    LIMIT: LIMIT, FORMAT: FORMAT, FORMAT_VERSION: FORMAT_VERSION,
    toJSON: toJSON, fromJSON: fromJSON, stamp: stamp, exportName: exportName, newId: newId, byNewest: byNewest,
    overflow: overflow, planImport: planImport, cleanSource: cleanSource, cleanSummary: cleanSummary, cleanChoices: cleanChoices,
    exportDoc: exportDoc, readExport: readExport,
    list: list, load: load, all: all, add: add, update: update, remove: remove, clear: clear, addMany: addMany, persist: persist
  };
  root.TheOne = root.TheOne || {};
  root.TheOne.history = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
