/*
 * THE ONE — Song2Prompt 声音类别识别：喂给模型之前的那一半
 *
 * 用的是 CED-tiny（Apache-2.0，在 AudioSet 上训练的 527 类标签器）。它吃 16 kHz、10 秒一窗的 64 维 mel 分贝谱。
 * 这里把页面里 22.05 kHz 的音频变成它要的输入，每一步都和它训练时的做法对齐：
 *   resample()  22.05 kHz → 16 kHz（320/441 的有理数倍重采样，Kaiser 窗 sinc）
 *   melDb()     512 点周期 Hann 窗、帧移 160、kaiser 式 mel 滤波器组（0–8 kHz，64 个）、功率取分贝、相对最大值截到 −120 dB
 * 纯计算，Worker 和 Node 测试共用，不联网。
 */
(function (root) {
  'use strict';
  var T = root.TheOne = root.TheOne || {};
  var core = T.sepcore || (typeof require !== 'undefined' ? require('./sepcore.js') : null);

  var SR_IN = 22050, SR = 16000;
  var L = 320, M = 441;                               // 16000 / 22050 = 320 / 441
  var ZEROS = 24, ROLLOFF = 0.94, BETA = 8.6;
  var HALF = ZEROS * M;                               // 原型滤波器（在 22050×320 Hz 的网格上）的半长
  var WINDOW_SECONDS = 10;
  var IN_SAMPLES = SR_IN * WINDOW_SECONDS, OUT_SAMPLES = SR * WINDOW_SECONDS;
  var N = 512, HOP = 160, BINS = 64, FRAMES = 1000, F_MAX = 8000, TOP_DB = 120;

  function bessel0(x) {
    var sum = 1, term = 1, q = x * x / 4;
    for (var k = 1; k < 60; k++) { term *= q / (k * k); sum += term; if (term < 1e-12 * sum) break; }
    return sum;
  }

  var proto = null;
  function prototype() {
    if (proto) return proto;
    var len = 2 * HALF + 1, h = new Float64Array(len), fc = ROLLOFF / M, i0b = bessel0(BETA);
    for (var i = 0; i < len; i++) {
      var n = i - HALF, x = fc * n;
      var sinc = n === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      var r = 2 * i / (len - 1) - 1;
      h[i] = L * fc * sinc * bessel0(BETA * Math.sqrt(Math.max(0, 1 - r * r))) / i0b;
    }
    proto = h;
    return h;
  }

  /** 22.05 kHz → 16 kHz。输出第 k 个样点对应输入的位置 k·441/320 */
  function resample(x) {
    var h = prototype(), nOut = Math.floor(x.length * L / M), out = new Float32Array(nOut), n = x.length;
    for (var k = 0; k < nOut; k++) {
      var u = k * M, j = Math.ceil((u - HALF) / L), idx = u - j * L + HALF, s = 0;
      for (; idx >= 0; j++, idx -= L) if (j >= 0 && j < n) s += x[j] * h[idx];
      out[k] = s;
    }
    return out;
  }

  var bank = null;
  function melScale(f) { return 1127 * Math.log(1 + f / 700); }
  /** 每个 mel 滤波器存成 {from, weights}：只覆盖它不为零的那几个频点 */
  function filterbank() {
    if (bank) return bank;
    var nb = N / 2, lo = melScale(0), hi = melScale(F_MAX), d = (hi - lo) / (BINS + 1), mel = new Float64Array(nb), i;
    for (i = 0; i < nb; i++) mel[i] = melScale(i * SR / N);
    bank = [];
    for (var b = 0; b < BINS; b++) {
      var l = lo + b * d, c = l + d, r = c + d, from = -1, w = [];
      for (i = 0; i < nb; i++) {
        if (mel[i] > l && mel[i] < r) {
          if (from < 0) from = i;
          w.push(mel[i] <= c ? (mel[i] - l) / (c - l) : (r - mel[i]) / (r - c));
        }
      }
      bank.push({ from: Math.max(0, from), weights: new Float64Array(w) });
    }
    return bank;
  }

  var fft = null, win = null;
  /**
   * 16 kHz 的一窗音频 → 模型输入：Float32Array(64 × frames)，按 [mel][时间] 排。
   * 帧以 160t + 80 为中心，超出两头的部分镜像（和 kaldi 的 snip_edges=false 一致）
   */
  function melDb(x, frames) {
    frames = frames || FRAMES;
    if (!fft) {
      fft = new core.FftPlan(N);
      win = new Float64Array(N);
      for (var q = 0; q < N; q++) win[q] = 0.5 - 0.5 * Math.cos(2 * Math.PI * q / N);
    }
    var fb = filterbank(), n = x.length, re = new Float64Array(N), im = new Float64Array(N), pw = new Float64Array(N / 2);
    var out = new Float32Array(BINS * frames), peak = -Infinity, i;
    for (var t = 0; t < frames; t++) {
      var off = HOP * t + HOP / 2 - N / 2;
      for (i = 0; i < N; i++) {
        var k = off + i;
        if (k < 0) k = -k - 1;
        if (k >= n) k = 2 * n - 1 - k;
        re[i] = k >= 0 && k < n ? x[k] * win[i] : 0;
        im[i] = 0;
      }
      fft.run(re, im, false);
      for (i = 0; i < N / 2; i++) pw[i] = re[i] * re[i] + im[i] * im[i];
      for (var b = 0; b < BINS; b++) {
        var f = fb[b], e = 0;
        for (i = 0; i < f.weights.length; i++) e += pw[f.from + i] * f.weights[i];
        var v = 10 * Math.log10(Math.max(e, 1e-10));
        out[b * frames + t] = v;
        if (v > peak) peak = v;
      }
    }
    var floor = peak - TOP_DB;
    for (i = 0; i < out.length; i++) if (out[i] < floor) out[i] = floor;
    return out;
  }

  /** 22.05 kHz 的一窗（10 秒，不足补零）→ 模型输入 */
  function features(window22) {
    var x = window22;
    if (x.length !== IN_SAMPLES) {
      var padded = new Float32Array(IN_SAMPLES);
      padded.set(x.subarray(0, Math.min(x.length, IN_SAMPLES)));
      x = padded;
    }
    var y = resample(x);
    if (y.length !== OUT_SAMPLES) { var z = new Float32Array(OUT_SAMPLES); z.set(y.subarray(0, Math.min(y.length, OUT_SAMPLES))); y = z; }
    return melDb(y, FRAMES);
  }

  /** 一首歌要打标签的窗：10 秒一窗、每 5 秒一个；最后一窗贴着结尾 */
  function windows(nSamples, hopSeconds) {
    var hop = Math.round((hopSeconds || 5) * SR_IN), out = [];
    if (nSamples <= IN_SAMPLES) return [0];
    for (var s = 0; s + IN_SAMPLES <= nSamples; s += hop) out.push(s);
    if (out[out.length - 1] + IN_SAMPLES < nSamples) out.push(nSamples - IN_SAMPLES);
    return out;
  }

  var api = {
    SR_IN: SR_IN, SR: SR, WINDOW_SECONDS: WINDOW_SECONDS, IN_SAMPLES: IN_SAMPLES, OUT_SAMPLES: OUT_SAMPLES, BINS: BINS, FRAMES: FRAMES,
    resample: resample, melDb: melDb, features: features, windows: windows
  };
  T.tagcore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
