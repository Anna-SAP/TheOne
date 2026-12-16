/*
 * THE ONE — Song2Prompt 分离 Worker：在后台线程里跑一段一段的人声分离
 *
 * 页面（separate.js）把运行时的 wasm 字节、模型字节和一段段音频传进来，这里算完把人声传回去。
 * 这个线程自己不下载任何数据文件，也不往任何地方发东西：
 *   开头先把这个线程里能联网的接口全部摘掉，再载入第三方运行时（onnxruntime-web，MIT，未改动）。
 *   所以哪怕运行时里有联网代码，在这里也调不到。
 */
(function () {
  'use strict';

  // ---------- 1. 摘掉所有能往外发数据的接口（必须在载入运行时之前） ----------
  ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport', 'RTCPeerConnection', 'RTCDataChannel', 'WebSocketStream'].forEach(function (name) {
    try { Object.defineProperty(self, name, { value: undefined, writable: false, configurable: false }); }
    catch (e) { try { self[name] = undefined; } catch (e2) { /* 这个环境里本来就没有 */ } }
  });

  // ---------- 2. 载入同目录的计算核心和本仓库自带的运行时（都是同源静态文件） ----------
  importScripts('sepcore.js', 'tagcore.js', '../vendor/ort/ort.wasm.min.js');
  var core = self.TheOne.sepcore, tagcore = self.TheOne.tagcore, ort = self.ort;
  var session = null, job = null, io = null;      // 分离
  var tagger = null, tagIo = null;                // 声音类别识别

  function fail(id, e) { self.postMessage({ type: 'error', id: id, message: String((e && e.message) || e) }); }

  function init(msg) {
    var t0 = Date.now();
    ort.env.wasm.numThreads = 1;                 // 一个 Worker 一条线程；并行靠多开 Worker，不需要 SharedArrayBuffer
    ort.env.wasm.proxy = false;
    ort.env.wasm.wasmPaths = new URL('../vendor/ort/', self.location.href).href;   // 只用来找同目录的胶水脚本
    ort.env.wasm.wasmBinary = msg.wasm;          // wasm 本体由页面读好传进来，运行时不用自己去取
    ort.env.logLevel = 'error';
    function open(bytes) {
      var model = core.parseContainer(new Uint8Array(bytes));
      var weights = core.expandWeights(model);
      var graph = new Uint8Array(model.graph);   // 复制一份：运行时可能长期持有这块内存
      return ort.InferenceSession.create(graph, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
        externalData: [{ path: model.header.external.name, data: weights }]
      }).then(function (s) { return { session: s, io: model.header.io }; });
    }
    return open(msg.model).then(function (m) {
      session = m.session; io = m.io;
      job = new core.SegmentJob();
      return msg.tagger ? open(msg.tagger) : null;
    }).then(function (m) {
      if (m) { tagger = m.session; tagIo = m.io; }
      self.postMessage({ type: 'ready', ms: Date.now() - t0 });
    });
  }

  /** 一窗 10 秒的单声道音频（22.05 kHz）→ 527 类的打分和一个 192 维的向量 */
  function tag(msg) {
    var t0 = Date.now();
    var feats = tagcore.features(msg.mono);
    var feeds = {};
    feeds[tagIo.input] = new ort.Tensor('float32', feats, [1, tagcore.BINS, tagcore.FRAMES]);
    return tagger.run(feeds).then(function (out) {
      var logits = new Float32Array(out[tagIo.outputs[0]].data), embed = new Float32Array(out[tagIo.outputs[1]].data);
      self.postMessage({ type: 'tag', id: msg.id, logits: logits, embed: embed, ms: Date.now() - t0 }, [logits.buffer, embed.buffer]);
    });
  }

  function segment(msg) {
    var t0 = Date.now();
    var input = job.load(msg.left, msg.right);
    var t1 = Date.now();
    var feeds = {};
    feeds[io.input] = new ort.Tensor('float32', input, [1, 2, core.FRAMES, core.BINS]);
    return session.run(feeds).then(function (out) {
      var t2 = Date.now();
      var res = job.finish(out[io.output].data, msg.outLen);
      var s = res.stats;
      self.postMessage({
        type: 'seg', id: msg.id, left: res.left, right: res.right, stats: s,
        ms: { stft: t1 - t0, infer: t2 - t1, istft: Date.now() - t2 }
      }, [res.left.buffer, res.right.buffer, s.mix.buffer, s.voc.buffer, s.amb.buffer]);
    });
  }

  self.onmessage = function (ev) {
    var msg = ev.data || {};
    var work;
    try {
      if (msg.type === 'init') work = init(msg);
      else if (msg.type === 'seg') work = session ? segment(msg) : Promise.reject(new Error('分离引擎还没准备好'));
      else if (msg.type === 'tag') work = tagger ? tag(msg) : Promise.reject(new Error('识别模型还没准备好'));
      else return;
    } catch (e) { fail(msg.id, e); return; }
    work.catch(function (e) { fail(msg.id, e); });
  };
})();
