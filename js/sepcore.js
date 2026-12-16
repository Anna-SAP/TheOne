/*
 * THE ONE — Song2Prompt 人声 / 伴奏分离：不碰模型运行时的那一半
 *
 * 分离用的是 Spleeter 2stems 的人声 U-Net（MIT）。它吃幅度谱、吐一张 0–1 的软掩码：
 *   掩码 × 混音的复数谱 = 人声；混音 − 人声 = 伴奏（两轨相加一定等于原曲）。
 * 原模型按 44.1 kHz、4096 点窗、帧移 1024、只看前 1024 个频点（0–11 kHz）训练。
 * 这里直接在页面已有的 22.05 kHz 解码上做：2048 点窗、帧移 512，频点间隔和帧率与原来完全一样，
 * 幅度乘 2 补回窗长减半的差（实测两种做法的人声相差不到 −48 dB）。
 *
 * 这个文件只有纯计算，Worker（sepworker.js）和 Node 测试共用：
 *   plan()            把一首歌切成互相重叠的段，每段单独推理，只留中间不受边界影响的部分
 *   Stft              正反短时傅里叶变换
 *   SegmentJob        一段的全流程：变换 → 喂给模型的幅度 → 套掩码 → 反变换 → 这一段的人声和统计
 *   parseContainer()  读模型容器；expandWeights() 把 8 位权重还原成 float32
 * 不依赖 DOM，不联网。
 */
(function (root) {
  'use strict';

  // ---------- 模型的几何（和 tools/build_models.py 写进容器头部的一致） ----------
  var SR = 22050, N = 2048, HOP = 512, BINS = 1024, FRAMES = 512, SCALE = 2;
  var HALF = N / 2 + 1;                     // 1025 个频点；模型只看前 1024 个，最高那一个（奈奎斯特）归伴奏
  var MARGIN = 32;                          // 每段两头各丢 32 帧：卷积在边界上补零，边上的掩码不可信
  var STEP = FRAMES - 2 * MARGIN;           // 每段留用 448 帧
  var SPAN = (FRAMES - 1) * HOP + N;        // 一段读进来的样点数（约 11.96 秒）
  var KEEP = STEP * HOP;                    // 一段留用的样点数（约 10.40 秒）
  var KEEP_FROM = (MARGIN + 2) * HOP;       // 留用部分在这一段里的起点：它用到的帧左右都还有约 30 帧的余量
  var OLA = 2 / 3;                          // 周期 Hann 窗平方、四分之一帧移叠加的和是 1.5

  // 统计用的频带：人声的主要能量所在（约 100 Hz–8 kHz）
  var BIN_HZ = SR / N;
  var STAT_LO = Math.round(100 / BIN_HZ), STAT_HI = Math.round(8000 / BIN_HZ);

  /**
   * 把 nSamples 个样点切成段。第 k 段负责输出歌曲的 [k·KEEP, (k+1)·KEEP)，
   * 为此要读进 [k·KEEP − KEEP_FROM, +SPAN)，超出歌曲两头的部分补零。
   * @returns {{index:number, readFrom:number, outFrom:number, outLen:number}[]}
   */
  function plan(nSamples) {
    var out = [];
    for (var k = 0, at = 0; at < nSamples; k++, at += KEEP) {
      out.push({ index: k, readFrom: at - KEEP_FROM, outFrom: at, outLen: Math.min(KEEP, nSamples - at) });
    }
    return out;
  }

  /** 从整首歌的一个声道里取出一段（越界补零），长度固定 SPAN */
  function readSpan(channel, readFrom) {
    var out = new Float32Array(SPAN);
    var a = Math.max(0, readFrom), b = Math.min(channel.length, readFrom + SPAN);
    if (b > a) out.set(channel.subarray(a, b), a - readFrom);
    return out;
  }

  // ---------- FFT（2 的幂，原地，复数） ----------

  function FftPlan(n) {
    var bits = Math.round(Math.log2(n));
    if (1 << bits !== n) throw new Error('FFT 长度必须是 2 的幂');
    this.n = n;
    this.rev = new Uint32Array(n);
    for (var i = 0; i < n; i++) {
      var r = 0;
      for (var b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (var k = 0; k < n / 2; k++) { this.cos[k] = Math.cos(2 * Math.PI * k / n); this.sin[k] = Math.sin(2 * Math.PI * k / n); }
  }
  /** 正变换（inverse 为真时做反变换，不除以 n） */
  FftPlan.prototype.run = function (re, im, inverse) {
    var n = this.n, rev = this.rev, cos = this.cos, sin = this.sin, i, j, t;
    for (i = 0; i < n; i++) {
      j = rev[i];
      if (j > i) { t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (var size = 2; size <= n; size <<= 1) {
      var half = size >> 1, stride = n / size;
      for (var start = 0; start < n; start += size) {
        for (var k = 0, tw = 0; k < half; k++, tw += stride) {
          var wr = cos[tw], wi = inverse ? sin[tw] : -sin[tw];
          var a = start + k, b = a + half;
          var xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
  };

  /** 一段的短时傅里叶变换：FRAMES 帧 × HALF 个频点，实部虚部分开存 */
  function Stft() {
    this.fft = new FftPlan(N);
    this.win = new Float64Array(N);
    for (var i = 0; i < N; i++) this.win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
    this.re = new Float64Array(N);
    this.im = new Float64Array(N);
  }
  /** span：SPAN 个样点 → {re, im}，各是 Float32Array(FRAMES × HALF) */
  Stft.prototype.forward = function (span, outRe, outIm) {
    var re = this.re, im = this.im, win = this.win, fft = this.fft;
    for (var t = 0; t < FRAMES; t++) {
      var off = t * HOP, base = t * HALF, i;
      for (i = 0; i < N; i++) { re[i] = span[off + i] * win[i]; im[i] = 0; }
      fft.run(re, im, false);
      for (i = 0; i < HALF; i++) { outRe[base + i] = re[i]; outIm[base + i] = im[i]; }
    }
  };
  /**
   * 反变换并叠加，只算留用部分需要的那些帧，返回这一段里 [from, from + len) 的样点。
   * 调用方保证这一段样点用到的四帧都在 FRAMES 之内（plan() 给的范围满足）
   */
  Stft.prototype.inverse = function (inRe, inIm, from, len) {
    var re = this.re, im = this.im, win = this.win, fft = this.fft;
    var out = new Float32Array(len);
    var t0 = Math.max(0, Math.ceil((from - N + 1) / HOP)), t1 = Math.min(FRAMES - 1, Math.floor((from + len - 1) / HOP));
    for (var t = t0; t <= t1; t++) {
      var base = t * HALF, i;
      re[0] = inRe[base]; im[0] = inIm[base];
      for (i = 1; i < HALF - 1; i++) {
        re[i] = inRe[base + i]; im[i] = inIm[base + i];
        re[N - i] = re[i]; im[N - i] = -im[i];
      }
      re[N / 2] = inRe[base + N / 2]; im[N / 2] = inIm[base + N / 2];
      fft.run(re, im, true);
      var off = t * HOP - from;
      var a = Math.max(0, -off), b = Math.min(N, len - off);
      for (i = a; i < b; i++) out[off + i] += re[i] * win[i];
    }
    var g = OLA / N;
    for (var k = 0; k < len; k++) out[k] *= g;
    return out;
  };

  /**
   * 一段的全流程。用法：
   *   job.load(spanL, spanR)          变换，填好 job.input（喂给模型：[1, 2, FRAMES, BINS] 的幅度）
   *   mask = 模型(job.input)          由调用方跑（Worker 里是 onnxruntime，测试里可以是任何函数）
   *   out = job.finish(mask, outLen)  套掩码、反变换，返回 {left, right, stats}
   * 同一个 job 可以反复用，缓冲区不重新分配
   */
  function SegmentJob() {
    this.stft = new Stft();
    this.re = [new Float32Array(FRAMES * HALF), new Float32Array(FRAMES * HALF)];
    this.im = [new Float32Array(FRAMES * HALF), new Float32Array(FRAMES * HALF)];
    this.input = new Float32Array(2 * FRAMES * BINS);
  }
  SegmentJob.prototype.load = function (spanL, spanR) {
    var spans = [spanL, spanR], input = this.input;
    for (var c = 0; c < 2; c++) {
      var re = this.re[c], im = this.im[c];
      this.stft.forward(spans[c], re, im);
      var o = c * FRAMES * BINS;
      for (var t = 0; t < FRAMES; t++) {
        var src = t * HALF, dst = o + t * BINS;
        for (var f = 0; f < BINS; f++) {
          var a = re[src + f], b = im[src + f];
          input[dst + f] = Math.sqrt(a * a + b * b) * SCALE;
        }
      }
    }
    return input;
  };
  /**
   * @param {Float32Array} mask [1, 2, FRAMES, BINS]，0–1
   * @param {number} outLen 这一段要交出多少样点（最后一段不足 KEEP）
   * stats：留用部分逐帧的三个数（100 Hz–8 kHz 内）：
   *   mix[t]   混音能量；voc[t] 判给人声的能量（掩码平方加权）；amb[t] 掩码在 0.25–0.75 之间、两边都拿不准的能量
   */
  SegmentJob.prototype.finish = function (mask, outLen) {
    var first = KEEP_FROM / HOP, frames = Math.ceil(outLen / HOP);
    var mix = new Float32Array(frames), voc = new Float32Array(frames), amb = new Float32Array(frames);
    for (var c = 0; c < 2; c++) {
      var re = this.re[c], im = this.im[c], o = c * FRAMES * BINS;
      for (var t = 0; t < FRAMES; t++) {
        var src = t * HALF, m0 = o + t * BINS, k = t - first, counted = k >= 0 && k < frames;
        for (var f = 0; f < BINS; f++) {
          var m = mask[m0 + f];
          if (!(m >= 0)) m = 0; else if (m > 1) m = 1;   // NaN 也归零
          if (counted && f >= STAT_LO && f < STAT_HI) {
            var e = re[src + f] * re[src + f] + im[src + f] * im[src + f];
            mix[k] += e; voc[k] += e * m * m;
            if (m > 0.25 && m < 0.75) amb[k] += e;
          }
          re[src + f] *= m; im[src + f] *= m;
        }
        re[src + BINS] = 0; im[src + BINS] = 0;
      }
    }
    return {
      left: this.stft.inverse(this.re[0], this.im[0], KEEP_FROM, outLen),
      right: this.stft.inverse(this.re[1], this.im[1], KEEP_FROM, outLen),
      stats: { mix: mix, voc: voc, amb: amb }
    };
  };

  // ---------- 模型容器 ----------
  // 'S2PM' | u32 版本 | u32 头部 JSON 字节数 | 头部 JSON | 载荷（偏移都相对载荷起点）。格式说明见 tools/build_models.py

  /** @param {Uint8Array} bytes @returns {{header:object, payload:Uint8Array, graph:Uint8Array}} */
  function parseContainer(bytes) {
    if (!bytes || bytes.length < 16 || bytes[0] !== 0x53 || bytes[1] !== 0x32 || bytes[2] !== 0x50 || bytes[3] !== 0x4d) throw new Error('不是分离模型文件');
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var version = dv.getUint32(4, true), hlen = dv.getUint32(8, true);
    if (version !== 1) throw new Error('分离模型的版本不认识：' + version);
    if (12 + hlen > bytes.length) throw new Error('分离模型文件不完整');
    var text = '';
    for (var i = 0; i < hlen; i++) text += String.fromCharCode(bytes[12 + i]);
    var header = JSON.parse(text);
    var payload = bytes.subarray(12 + hlen);
    var g = header.graph;
    if (!g || g.off + g.len > payload.length) throw new Error('分离模型文件不完整');
    return { header: header, payload: payload, graph: payload.subarray(g.off, g.off + g.len) };
  }

  /**
   * 把容器里的权重还原成 onnxruntime 要的那份外部数据（float32，小端）。
   * 卷积权重是逐输出通道的 8 位对称线性量化：值 = 整数 × 这个通道的步长；其余张量本来就是 float32
   * @returns {Uint8Array} header.external.bytes 个字节
   */
  function expandWeights(model) {
    var header = model.header, payload = model.payload;
    var out = new Float32Array(header.external.bytes / 4);
    header.tensors.forEach(function (t) {
      var n = t.dims.reduce(function (a, b) { return a * b; }, 1), at = t.off / 4;
      if (at + n > out.length) throw new Error('分离模型的权重表越界：' + t.name);
      if (t.q) {
        var ax = t.q.axis, ch = t.dims[ax];
        var q = new Int8Array(payload.buffer, payload.byteOffset + t.q.dataOff, n);
        var sdv = new DataView(payload.buffer, payload.byteOffset + t.q.scaleOff, ch * 4);
        // 这个通道轴之后每个通道占多少个元素，之前重复多少轮
        var inner = 1;
        for (var d = ax + 1; d < t.dims.length; d++) inner *= t.dims[d];
        for (var i = 0; i < n; i++) out[at + i] = q[i] * sdv.getFloat32((Math.floor(i / inner) % ch) * 4, true);
      } else {
        var fdv = new DataView(payload.buffer, payload.byteOffset + t.f.dataOff, n * 4);
        for (var j = 0; j < n; j++) out[at + j] = fdv.getFloat32(j * 4, true);
      }
    });
    return new Uint8Array(out.buffer);
  }

  var api = {
    SR: SR, N: N, HOP: HOP, BINS: BINS, FRAMES: FRAMES, HALF: HALF, SCALE: SCALE, MARGIN: MARGIN, STEP: STEP, SPAN: SPAN, KEEP: KEEP, KEEP_FROM: KEEP_FROM,
    plan: plan, readSpan: readSpan, FftPlan: FftPlan, Stft: Stft, SegmentJob: SegmentJob, parseContainer: parseContainer, expandWeights: expandWeights
  };
  root.TheOne = root.TheOne || {};
  root.TheOne.sepcore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
