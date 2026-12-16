/*
 * THE ONE — Song2Prompt 人声 / 伴奏分离：页面这一侧的调度
 *
 * 用户只导入一首原曲，这里在本机把它拆成人声和伴奏两轨，后面的分析按轨去听。
 * 音频从头到尾不离开这台设备。这个文件里的联网只有一种：
 *   用 GET 把本站自带的三个静态文件读下来（分离模型、声音类别识别模型、运行模型用的 wasm），不带任何请求体，不带用户数据。
 *
 * - 懒加载：只有真的要分析一首歌时才下载（首次约 17.5 MB），下载后存进浏览器缓存，之后不再下载。
 * - 分离完再顺手做一件事：在整曲、伴奏、人声三条轨上每隔几秒识别一次"这是什么声音"，给后面的乐器和人声判断当依据。
 * - 分段：一首歌切成约 10 秒一段，交给几个后台线程并行处理；页面内存里只多出一份人声。
 * - 进度与取消：下载、启动、分离三个阶段都有进度；随时可以取消，或跳过分离直接分析整曲。
 * - 失败不抛错：返回 {ok:false, reason, message}，由调用方降级成整曲分析，并标出哪些结论因此不那么可靠。
 */
(function (root) {
  'use strict';
  var T = root.TheOne = root.TheOne || {};
  var core = T.sepcore || (typeof require !== 'undefined' ? require('./sepcore.js') : null);
  var tagcore = T.tagcore || (typeof require !== 'undefined' ? require('./tagcore.js') : null);

  // 要读的三个文件。bytes 是仓库里那个 gzip 文件的大小（算进度用）；sha256 是解压之后内容的校验值
  var ASSETS = [
    { key: 'wasm', path: 'vendor/ort/ort-wasm-simd-threaded.wasm.gz', bytes: 3799557, sha256: '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d' },
    { key: 'model', path: 'models/spleeter-vocals-q8.s2pm.gz', bytes: 8362814, sha256: 'fc39467de2c6ad7a027bc8e0da84989455ea7993653400f8aeabe3f87b578027' },
    { key: 'tagger', path: 'models/ced-tiny-q8.s2pm.gz', bytes: 5305647, sha256: 'f11d0d4955515b0fae1cc1e8f0efed6ff1c5d826e3a9d7ef3912530c77c46989' }
  ];
  var WORKER_PATH = 'js/sepworker.js';
  var CACHE_NAME = 'theone-s2p-separation-v1';
  var DOWNLOAD_BYTES = ASSETS.reduce(function (a, x) { return a + x.bytes; }, 0);

  var MAX_SECONDS = 15 * 60;        // 和解码的上限一致
  var BUDGET_SECONDS = 150;         // 按头几段的速度估出来整首要超过这么久，就不等了
  var TAG_BUDGET_SECONDS = 60;      // 识别声音类别是锦上添花：估出来要超过这么久就跳过这一步
  var TAG_HOP_SECONDS = 5;          // 伴奏每 5 秒一窗（窗长 10 秒）；整曲和人声轨隔一窗取一个
  var STALL_SECONDS = 60;           // 这么久没有任何一段算完，当作卡死
  var INIT_SECONDS = 60;            // 引擎启动的上限

  // 失败原因：给界面的说法。key 会原样记进分析结果，下游据此降低置信度
  var REASONS = {
    unsupported: '这个浏览器缺少分离需要的功能',
    local: '页面是从本地磁盘直接打开的，浏览器不允许它读取分离模型',
    memory: '这台设备的内存不够跑分离',
    long: '这首歌太长，分离会占用过多内存',
    download: '分离模型没能下载下来',
    corrupt: '下载到的分离模型不完整',
    init: '分离引擎没能启动',
    slow: '这台设备跑分离太慢',
    crash: '分离过程中出了错',
    skipped: '你选择了跳过分离',
    cancelled: '已取消'
  };

  function failure(reason, detail) { return { ok: false, reason: reason, message: REASONS[reason] || REASONS.crash, detail: detail || '' }; }

  /** 这台设备开几个后台线程。内存报得小就少开；报不出内存的浏览器按 4 GB 算 */
  function poolSize(nSegments, env) {
    env = env || {};
    var cores = env.cores || 2, mem = env.memory || 4;
    if (mem < 2) return 0;
    var n = Math.max(1, Math.min(4, cores - 1));
    if (mem < 4) n = 1; else if (mem < 8) n = Math.min(n, 2);
    return Math.max(1, Math.min(n, nSegments));
  }

  /** 进浏览器之前就能判断跑不了的情况。能跑返回 null */
  function precheck(nSamples, env) {
    env = env || {};
    if (!env.worker || !env.wasm || !env.fetch) return failure('unsupported', '没有 Worker / WebAssembly / fetch');
    if (env.protocol === 'file:') return failure('local', 'file://');
    if (nSamples / core.SR > MAX_SECONDS) return failure('long', Math.round(nSamples / core.SR) + ' 秒');
    if ((env.memory || 4) < 2) return failure('memory', 'deviceMemory=' + env.memory);
    return null;
  }

  function isGzip(u8) { return u8.length > 2 && u8[0] === 0x1f && u8[1] === 0x8b; }

  function hex(buf) {
    var u = new Uint8Array(buf), s = '';
    for (var i = 0; i < u.length; i++) s += (u[i] < 16 ? '0' : '') + u[i].toString(16);
    return s;
  }

  // ---------- 浏览器里才有的部分 ----------

  function environment() {
    var nav = root.navigator || {};
    return {
      worker: typeof root.Worker === 'function',
      wasm: typeof root.WebAssembly === 'object' && typeof root.WebAssembly.instantiate === 'function',
      fetch: typeof root.fetch === 'function',
      gunzip: typeof root.DecompressionStream === 'function',
      protocol: root.location ? root.location.protocol : '',
      cores: nav.hardwareConcurrency || 2,
      memory: nav.deviceMemory || 0
    };
  }

  function openCache() {
    try { return root.caches ? root.caches.open(CACHE_NAME).catch(function () { return null; }) : Promise.resolve(null); }
    catch (e) { return Promise.resolve(null); }
  }

  function gunzip(u8) {
    var stream = new Blob([u8]).stream().pipeThrough(new root.DecompressionStream('gzip'));
    return new Response(stream).arrayBuffer().then(function (b) { return new Uint8Array(b); });
  }

  /** 传输形态的字节 → 解压、校验后的内容。校验不过抛 corrupt */
  function unpack(asset, raw, env) {
    var step;
    if (isGzip(raw)) {
      if (!env.gunzip) return Promise.reject(failure('unsupported', '没有 DecompressionStream'));
      step = gunzip(raw).catch(function (e) { throw failure('corrupt', asset.key + ' 解压失败：' + (e && e.message)); });
    } else step = Promise.resolve(raw);
    return step.then(function (bytes) {
      if (!(root.crypto && root.crypto.subtle)) return bytes;      // 非安全上下文算不了校验值，只能信任同源文件
      return root.crypto.subtle.digest('SHA-256', bytes).then(function (d) {
        if (hex(d) !== asset.sha256) throw failure('corrupt', asset.key + ' 校验值不对');
        return bytes;
      });
    });
  }

  /** 读一个文件：先看缓存，没有再下载。onBytes(已读字节) 报进度 */
  function loadAsset(asset, env, cache, ctl, onBytes) {
    var fromCache = cache ? cache.match(asset.path).then(function (r) { return r ? r.arrayBuffer() : null; }).catch(function () { return null; }) : Promise.resolve(null);
    return fromCache.then(function (cached) {
      if (cached) {
        return unpack(asset, new Uint8Array(cached), env).then(function (bytes) {
          onBytes(asset.bytes);
          return { bytes: bytes, cached: true };
        }, function () {
          // 缓存里的坏了：删掉重新下载
          return cache.delete(asset.path).catch(function () {}).then(function () { return download(); });
        });
      }
      return download();
    });

    function download() {
      var init = { credentials: 'same-origin', cache: 'default' };
      if (ctl.abort) init.signal = ctl.abort.signal;
      return root.fetch(asset.path, init).then(function (resp) {
        if (!resp.ok) throw failure('download', asset.path + ' → HTTP ' + resp.status);
        if (!resp.body || !resp.body.getReader) return resp.arrayBuffer().then(function (b) { return new Uint8Array(b); });
        var reader = resp.body.getReader(), parts = [], got = 0;
        function pump() {
          return reader.read().then(function (r) {
            if (r.done) {
              var all = new Uint8Array(got), at = 0;
              parts.forEach(function (p) { all.set(p, at); at += p.length; });
              return all;
            }
            parts.push(r.value); got += r.value.length;
            onBytes(Math.min(got, asset.bytes));
            return pump();
          });
        }
        return pump();
      }, function (e) {
        throw failure(ctl.stopped || 'download', asset.path + '：' + ((e && e.message) || e));
      }).then(function (raw) {
        return unpack(asset, raw, env).then(function (bytes) {
          onBytes(asset.bytes);
          if (cache) {
            try { cache.put(asset.path, new Response(raw, { headers: { 'Content-Type': 'application/octet-stream' } })).catch(function () {}); } catch (e) { /* 存不进缓存不影响这一次 */ }
          }
          return { bytes: bytes, cached: false };
        });
      });
    }
  }

  /**
   * 分离一首歌。
   * @param {Float32Array[]} chans 22.05 kHz 的左右声道（单声道就只给一个）
   * @param {{onProgress?:function({phase:string, ratio:number, loaded?:number, total?:number, done?:number, segments?:number, eta?:number})}} [opts]
   *   phase：'download' 下载模型 → 'init' 启动引擎 → 'separate' 分离 → 'tag' 识别声音类别
   * @returns {{promise: Promise<object>, cancel: function(), skip: function()}}
   *   promise 永远不 reject：
   *     成功 {ok:true, vocals:[L,R], frames:{hop, mix, voc, amb}, tags, timing}
   *          tags（可能为 null）= {window, times:[秒], mix:[…], accomp:[…], vocals:[…]}，
   *          三条轨各是一列 {t, logits:Float32Array(527), embed:Float32Array(192)}
   *     失败 {ok:false, reason, message, detail, timing}
   */
  function start(chans, opts) {
    opts = opts || {};
    var env = opts.env || environment();
    var onProgress = opts.onProgress || function () {};
    var t0 = Date.now();
    var timing = { cached: false, downloadMs: 0, initMs: 0, separateMs: 0, tagMs: 0, totalMs: 0, workers: 0, segments: 0, segmentMs: 0, tagWindows: 0, tagWindowMs: 0 };
    var ctl = { stopped: null, abort: typeof root.AbortController === 'function' ? new root.AbortController() : null, workers: [], settle: null, timer: null };

    function stop(reason) {
      if (ctl.stopped) return;
      // 分离已经做完、只剩识别声音类别时按"跳过"：分离结果照用，只是不等这一步了
      if (reason === 'skipped' && ctl.partial) { ctl.settle(ctl.partial); return; }
      ctl.stopped = reason;
      if (ctl.abort) { try { ctl.abort.abort(); } catch (e) { /* 已经结束的请求 */ } }
      if (ctl.settle) ctl.settle(failure(reason));
    }
    function cleanup() {
      if (ctl.timer) { clearInterval(ctl.timer); ctl.timer = null; }
      ctl.workers.forEach(function (w) { try { w.terminate(); } catch (e) { /* 已经没了 */ } });
      ctl.workers = [];
    }

    var promise = new Promise(function (resolve) {
      var settled = false;
      ctl.settle = function (result) {
        if (settled) return;
        settled = true;
        cleanup();
        timing.totalMs = Date.now() - t0;
        result.timing = timing;
        resolve(result);
      };

      var n = chans[0].length;
      var pre = precheck(n, env);
      if (pre) { ctl.settle(pre); return; }
      var left = chans[0], right = chans[1] || chans[0];

      // ---------- 1. 下载（或读缓存） ----------
      var loaded = {};
      function report() {
        var sum = 0;
        ASSETS.forEach(function (a) { sum += loaded[a.key] || 0; });
        onProgress({ phase: 'download', ratio: sum / DOWNLOAD_BYTES, loaded: sum, total: DOWNLOAD_BYTES });
      }
      report();
      openCache().then(function (cache) {
        return Promise.all(ASSETS.map(function (a) {
          return loadAsset(a, env, cache, ctl, function (b) { loaded[a.key] = b; if (!ctl.stopped) report(); });
        }));
      }).then(function (got) {
        if (ctl.stopped) return;
        timing.cached = got.every(function (g) { return g.cached; });
        timing.downloadMs = Date.now() - t0;
        var files = {};
        ASSETS.forEach(function (a, i) { files[a.key] = got[i].bytes; });
        run(files);
      }).catch(function (e) {
        ctl.settle(e && e.ok === false ? e : failure(ctl.stopped || 'download', String((e && e.message) || e)));
      });

      // ---------- 2. 启动后台线程，3. 分段分离 ----------
      function run(files) {
        var segs = core.plan(n);
        var size = poolSize(segs.length, env);
        timing.workers = size; timing.segments = segs.length;
        var vocals = [new Float32Array(n), new Float32Array(n)];
        var nFrames = Math.ceil(n / core.HOP);
        var frames = { hop: core.HOP, mix: new Float32Array(nFrames), voc: new Float32Array(nFrames), amb: new Float32Array(nFrames) };
        var next = 0, done = 0, ready = 0, sumMs = 0, tInit = Date.now(), tSep = 0, lastBeat = Date.now();
        onProgress({ phase: 'init', ratio: 0 });

        ctl.timer = setInterval(function () {
          var idle = (Date.now() - lastBeat) / 1000;
          if (!ready && idle > INIT_SECONDS) ctl.settle(failure('init', '启动超过 ' + INIT_SECONDS + ' 秒'));
          else if (ready && idle > STALL_SECONDS) ctl.settle(ctl.partial || failure('slow', STALL_SECONDS + ' 秒没有进展'));
        }, 1000);

        function feed(w) {
          if (next >= segs.length) return;
          var s = segs[next++];
          var l = core.readSpan(left, s.readFrom), r = right === left ? l.slice() : core.readSpan(right, s.readFrom);
          w.postMessage({ type: 'seg', id: s.index, left: l, right: r, outLen: s.outLen }, [l.buffer, r.buffer]);
        }

        function onMessage(w, msg) {
          if (settled) return;
          lastBeat = Date.now();
          if (msg.type === 'ready') {
            ready++;
            if (ready === 1) { timing.initMs = Date.now() - tInit; tSep = Date.now(); }
            onProgress({ phase: 'separate', ratio: done / segs.length, done: done, segments: segs.length });
            feed(w);
          } else if (msg.type === 'seg') {
            var s = segs[msg.id];
            vocals[0].set(msg.left, s.outFrom);
            vocals[1].set(msg.right, s.outFrom);
            var f0 = s.outFrom / core.HOP;
            frames.mix.set(msg.stats.mix, f0); frames.voc.set(msg.stats.voc, f0); frames.amb.set(msg.stats.amb, f0);
            done++;
            sumMs += msg.ms.stft + msg.ms.infer + msg.ms.istft;
            var per = sumMs / done, eta = (segs.length - done) * per / 1000 / Math.max(1, ready);
            if (done <= 2 && eta > BUDGET_SECONDS) { ctl.settle(failure('slow', '一段要 ' + Math.round(per) + ' 毫秒，整首估计还要 ' + Math.round(eta) + ' 秒')); return; }
            onProgress({ phase: 'separate', ratio: done / segs.length, done: done, segments: segs.length, eta: eta });
            if (done === segs.length) {
              timing.separateMs = Date.now() - tSep;
              timing.segmentMs = Math.round(per);
              startTagging();
            } else feed(w);
          } else if (msg.type === 'tag') {
            onTag(w, msg);
          } else if (msg.type === 'error') {
            // 识别声音类别出错不影响分离结果
            if (ctl.partial) ctl.settle(ctl.partial);
            else ctl.settle(failure(ready && msg.id != null ? 'crash' : 'init', msg.message));
          }
        }

        // ---------- 4. 在整曲、伴奏、人声三条轨上识别声音类别 ----------
        var tagJobs = [], tagNext = 0, tagDone = 0, tagMs = 0, tTag = 0, tags = null;
        function startTagging() {
          ctl.partial = { ok: true, vocals: vocals, frames: frames, tags: null };
          if (!files.tagger || !tagcore || opts.tags === false) { ctl.settle(ctl.partial); return; }
          var starts = tagcore.windows(n, TAG_HOP_SECONDS);
          tags = { window: tagcore.WINDOW_SECONDS, mix: [], accomp: [], vocals: [] };
          starts.forEach(function (s, i) {
            tagJobs.push({ kind: 'accomp', at: s });
            if (i % 2 === 0 || i === starts.length - 1) { tagJobs.push({ kind: 'vocals', at: s }); tagJobs.push({ kind: 'mix', at: s }); }
          });
          timing.tagWindows = tagJobs.length;
          tTag = Date.now();
          onProgress({ phase: 'tag', ratio: 0, done: 0, segments: tagJobs.length });
          ctl.workers.forEach(feedTag);
        }
        function feedTag(w) {
          if (tagNext >= tagJobs.length) return;
          var id = tagNext++, j = tagJobs[id], len = Math.min(tagcore.IN_SAMPLES, n - j.at), mono = new Float32Array(tagcore.IN_SAMPLES);
          for (var i = 0; i < len; i++) {
            var k = j.at + i, m = (left[k] + right[k]) / 2, v = (vocals[0][k] + vocals[1][k]) / 2;
            mono[i] = j.kind === 'mix' ? m : j.kind === 'vocals' ? v : m - v;
          }
          w.postMessage({ type: 'tag', id: id, mono: mono }, [mono.buffer]);
        }
        function onTag(w, msg) {
          var j = tagJobs[msg.id];
          tags[j.kind].push({ t: j.at / core.SR, logits: msg.logits, embed: msg.embed });
          tagDone++; tagMs += msg.ms;
          var eta = (tagJobs.length - tagDone) * (tagMs / tagDone) / 1000 / Math.max(1, ctl.workers.length);
          if (tagDone <= 3 && eta > TAG_BUDGET_SECONDS) { ctl.settle(ctl.partial); return; }
          onProgress({ phase: 'tag', ratio: tagDone / tagJobs.length, done: tagDone, segments: tagJobs.length, eta: eta });
          if (tagDone === tagJobs.length) {
            ['mix', 'accomp', 'vocals'].forEach(function (k) { tags[k].sort(function (a, b) { return a.t - b.t; }); });
            timing.tagMs = Date.now() - tTag;
            timing.tagWindowMs = Math.round(tagMs / tagDone);
            ctl.settle({ ok: true, vocals: vocals, frames: frames, tags: tags });
          } else feedTag(w);
        }

        try {
          for (var i = 0; i < size; i++) {
            (function () {
              var w = new root.Worker(WORKER_PATH);
              ctl.workers.push(w);
              w.onmessage = function (ev) { onMessage(w, ev.data || {}); };
              w.onerror = function (ev) {
                if (ev && ev.preventDefault) ev.preventDefault();
                ctl.settle(failure(ready ? 'crash' : 'init', (ev && ev.message) || '后台线程出错'));
              };
              // 每个线程各拿一份字节（复制后转交）：它们之间不共享内存
              var wasm = files.wasm.slice().buffer, model = files.model.slice().buffer, tagger = files.tagger ? files.tagger.slice().buffer : null;
              w.postMessage({ type: 'init', wasm: wasm, model: model, tagger: tagger }, tagger ? [wasm, model, tagger] : [wasm, model]);
            })();
          }
        } catch (e) {
          ctl.settle(failure('init', String((e && e.message) || e)));
        }
      }
    });

    return {
      promise: promise,
      cancel: function () { stop('cancelled'); },
      skip: function () { stop('skipped'); }
    };
  }

  var api = {
    start: start, precheck: precheck, poolSize: poolSize, isGzip: isGzip,
    ASSETS: ASSETS, REASONS: REASONS, DOWNLOAD_BYTES: DOWNLOAD_BYTES, WORKER_PATH: WORKER_PATH, CACHE_NAME: CACHE_NAME
  };
  T.separate = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
