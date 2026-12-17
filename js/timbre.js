/*
 * THE ONE — Song2Prompt 配器听写
 *
 * listen.js 量的是节拍、鼓型、和声、段落；melody.js 听主旋律。这里回答“是什么在响”：
 *   乐器家族   钢琴（琴弦的非谐和）、失真吉他（中频、音箱高频滚降、闷音和放响的五度和弦）、铺底（整小节撑住的和弦音）、
 *              合成器领奏（要 melody：音高平、长音撑得住、电平不动）
 *   短音音色   方波感的电子短句（奇次谐波突出、音高呈阶梯变化），以及再次出现的位置
 *   贝斯       超低频长音 / 合成器贝斯 / 拨弦式贝斯，滑音多不多，跟不跟和弦根音，是不是行走低音、持续低音，音区
 *   打击乐细节 拍手还是军鼓、段落开头有没有镲片、段落结尾有没有加花、踩镲有没有比十六分更密的滚奏
 *
 * 只认声学证据，证据不够就不报：宁可漏掉，也不把吉他说成钢琴。
 * 试过但在真实曲目上分不开、已经拿掉的：扫弦时差（真实录音里 20–50 ms 的抖动示例里也有）、琶音格子、
 * 单个分音的衰减斜率（混响、延音踏板、拍频把它们都变成一个样）、弦乐 / 电钢 / 风琴 / 木管的区分。
 * 每一层都给出 0–1 的置信度（≥ 0.65 可以直说，0.45–0.65 用含糊的说法，更低不报）和带测量数字的中文依据；
 * 不认识具体型号、音色库、插件。只做测量，不依赖 DOM，浏览器和 Node 都能跑，不联网、不开 Worker。
 */
(function (root) {
  'use strict';

  var SR = 22050;
  var NOTE = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];

  // ---------- 小工具 ----------

  function tick() {
    return new Promise(function (resolve) {
      if (typeof setImmediate === 'function') setImmediate(resolve);
      else setTimeout(resolve, 0);
    });
  }
  function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }
  function fin(x, d) { return typeof x === 'number' && isFinite(x) ? x : d; }
  function r1(x) { return Math.round(x * 10) / 10; }
  function r2(x) { return Math.round(x * 100) / 100; }
  function r3(x) { return Math.round(x * 1000) / 1000; }
  function db(p) { return 10 * Math.log10(p + 1e-12); }
  function mod(a, m) { return ((a % m) + m) % m; }
  function mean(arr) { var s = 0; for (var i = 0; i < arr.length; i++) s += arr[i]; return arr.length ? s / arr.length : 0; }
  function percentile(arr, p) {
    if (!arr.length) return 0;
    var a = Array.prototype.slice.call(arr).sort(function (x, y) { return x - y; });
    var i = (a.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
    return a[lo] + (a[hi] - a[lo]) * (i - lo);
  }
  function median(arr) { return percentile(arr, 0.5); }
  /** 按权重的分位数：items = [{v, w}] */
  function wPercentile(items, p) {
    if (!items.length) return 0;
    var a = items.slice().sort(function (x, y) { return x.v - y.v; }), tot = 0, i;
    for (i = 0; i < a.length; i++) tot += a[i].w;
    var acc = 0;
    for (i = 0; i < a.length; i++) { acc += a[i].w; if (acc >= p * tot) return a[i].v; }
    return a[a.length - 1].v;
  }
  /** 最小二乘斜率（y 对 x） */
  function slopeOf(xs, ys, a, b) {
    var n = b - a;
    if (n < 2) return { slope: 0, resid: 0 };
    var sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (var i = a; i < b; i++) { sx += xs[i]; sy += ys[i]; sxx += xs[i] * xs[i]; sxy += xs[i] * ys[i]; }
    var den = n * sxx - sx * sx, k = den > 0 ? (n * sxy - sx * sy) / den : 0, c = (sy - k * sx) / n, e = 0;
    for (var j = a; j < b; j++) { var d = ys[j] - (k * xs[j] + c); e += d * d; }
    return { slope: k, resid: Math.sqrt(e / n) };
  }
  function midiOf(f) { return 69 + 12 * Math.log2(f / 440); }
  function noteName(m) { m = Math.round(m); return NOTE[mod(m, 12)] + (Math.floor(m / 12) - 1); }
  /** 'A♭m' / 'C♯' / 'Bb' → 根音音级；'N' 或认不出 → -1 */
  function chordRoot(name) {
    if (!name || name === 'N') return -1;
    var base = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[name.charAt(0)];
    if (base === undefined) return -1;
    var acc = name.charAt(1);
    if (acc === '♯' || acc === '#') base++;
    else if (acc === '♭' || acc === 'b') base--;
    return mod(base, 12);
  }

  // ---------- FFT（任意 2 的幂长度） ----------

  var fftCache = {};
  function tables(n) {
    if (fftCache[n]) return fftCache[n];
    var bits = Math.round(Math.log2(n));
    var rev = new Uint32Array(n), cs = new Float64Array(n >> 1), sn = new Float64Array(n >> 1), win = new Float64Array(n);
    for (var i = 0; i < n; i++) {
      var r = 0;
      for (var b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
      rev[i] = r;
    }
    for (var k = 0; k < n >> 1; k++) { cs[k] = Math.cos(2 * Math.PI * k / n); sn[k] = Math.sin(2 * Math.PI * k / n); }
    for (var w = 0; w < n; w++) win[w] = 0.5 - 0.5 * Math.cos(2 * Math.PI * w / n);
    return (fftCache[n] = { n: n, rev: rev, cos: cs, sin: sn, win: win });
  }
  function fft(re, im, T) {
    var n = T.n, rev = T.rev, c = T.cos, s = T.sin;
    for (var i = 0; i < n; i++) {
      var j = rev[i];
      if (j > i) { var t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (var size = 2; size <= n; size <<= 1) {
      var half = size >> 1, step = n / size;
      for (var st = 0; st < n; st += size) {
        for (var k = 0, ti = 0; k < half; k++, ti += step) {
          var a = st + k, b = a + half;
          var xr = re[b] * c[ti] + im[b] * s[ti];
          var xi = im[b] * c[ti] - re[b] * s[ti];
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
  }
  /** 一帧加窗 FFT，功率谱写进 pw（长度 n/2+1），满幅正弦 ≈ 1 */
  function powerFrame(x, off, T, re, im, pw) {
    var n = T.n, win = T.win, norm = 16 / (n * n), len = x.length;
    for (var i = 0; i < n; i++) { var j = off + i; re[i] = (j < len ? x[j] : 0) * win[i]; im[i] = 0; }
    fft(re, im, T);
    for (var k = 0; k <= n >> 1; k++) pw[k] = (re[k] * re[k] + im[k] * im[k]) * norm;
  }

  /** 实数 FFT：把 n 点实信号拼成 n/2 点复信号做一次 FFT 再拆开，省一半 */
  var rCache = {};
  function rtables(n) {
    if (rCache[n]) return rCache[n];
    var h = n >> 1, wr = new Float64Array(h + 1), wi = new Float64Array(h + 1);
    for (var k = 0; k <= h; k++) { wr[k] = Math.cos(2 * Math.PI * k / n); wi[k] = Math.sin(2 * Math.PI * k / n); }
    return (rCache[n] = { n: n, T: tables(h), win: tables(n).win, wr: wr, wi: wi });
  }
  function powerFrameR(x, off, R, re, im, pw) {
    var n = R.n, h = n >> 1, win = R.win, norm = 16 / (n * n), len = x.length;
    for (var i = 0; i < h; i++) {
      var j = off + 2 * i;
      re[i] = (j < len ? x[j] : 0) * win[2 * i];
      im[i] = (j + 1 < len ? x[j + 1] : 0) * win[2 * i + 1];
    }
    fft(re, im, R.T);
    pw[0] = (re[0] + im[0]) * (re[0] + im[0]) * norm;
    pw[h] = (re[0] - im[0]) * (re[0] - im[0]) * norm;
    for (var k = 1; k < h; k++) {
      var zr = re[k], zi = im[k], cr = re[h - k], ci = -im[h - k];
      var er = 0.5 * (zr + cr), ei = 0.5 * (zi + ci), or = 0.5 * (zi - ci), oi = -0.5 * (zr - cr);
      var wr = R.wr[k], wi = -R.wi[k];
      var xr = er + wr * or - wi * oi, xi = ei + wr * oi + wi * or;
      pw[k] = (xr * xr + xi * xi) * norm;
    }
  }

  // ---------- 滤波 ----------

  function biquadInto(x, a, b, c, y) {
    var x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (var i = a; i < b; i++) {
      var v = c[0] * x[i] + c[1] * x1 + c[2] * x2 - c[3] * y1 - c[4] * y2;
      x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i - a] = v;
    }
    return y;
  }
  function biquad(x, c) { return biquadInto(x, 0, x.length, c, new Float32Array(x.length)); }
  function lowpass(sr, f0) {
    var w = 2 * Math.PI * f0 / sr, al = Math.sin(w) / (2 * Math.SQRT1_2), c = Math.cos(w), a0 = 1 + al;
    return [(1 - c) / 2 / a0, (1 - c) / a0, (1 - c) / 2 / a0, -2 * c / a0, (1 - al) / a0];
  }
  function highpass(sr, f0) {
    var w = 2 * Math.PI * f0 / sr, al = Math.sin(w) / (2 * Math.SQRT1_2), c = Math.cos(w), a0 = 1 + al;
    return [(1 + c) / 2 / a0, -(1 + c) / a0, (1 + c) / 2 / a0, -2 * c / a0, (1 - al) / a0];
  }
  function bandpass(sr, f0, q) {
    var w = 2 * Math.PI * f0 / sr, al = Math.sin(w) / (2 * q), c = Math.cos(w), a0 = 1 + al;
    return [al / a0, 0, -al / a0, -2 * c / a0, (1 - al) / a0];
  }
  function decimate(x, sr, factor, cutoff) {
    var c = lowpass(sr, cutoff), y = biquad(biquad(x, c), c);
    var n = Math.floor(y.length / factor), out = new Float32Array(n);
    for (var i = 0; i < n; i++) out[i] = y[i * factor];
    return out;
  }

  // ---------- 第一遍：和声频谱（抽到 11.025 kHz，1024 点 ≈ 93 ms，帧移 256 ≈ 23 ms） ----------

  var HS = SR / 2, HN = 1024, HHOP = 256, HBIN = HS / HN, HFPS = HS / HHOP;
  var HK1 = Math.round(5000 / HBIN);        // 存到 5 kHz

  async function harmSpec(x, onProgress) {
    var R = rtables(HN), half = HN >> 1, NB = HK1 + 1;
    var nFr = Math.max(0, Math.floor((x.length - HN) / HHOP) + 1);
    var S = new Float32Array(nFr * NB), fmax = new Float32Array(nFr), flat = new Float32Array(nFr);
    var re = new Float64Array(half), im = new Float64Array(half), pw = new Float64Array(half + 1);
    var k0 = Math.round(75 / HBIN), f0 = Math.round(400 / HBIN), f1 = Math.round(3000 / HBIN);
    for (var fr = 0; fr < nFr; fr++) {
      powerFrameR(x, fr * HHOP, R, re, im, pw);
      var row = fr * NB, mx = -200, ls = 0, ps = 0;
      for (var k = 0; k < NB; k++) {
        var v = 10 * Math.log10(pw[k] + 1e-12);
        S[row + k] = v;
        if (k >= k0 && v > mx) mx = v;
        if (k >= f0 && k < f1) { ls += Math.log(pw[k] + 1e-14); ps += pw[k]; }
      }
      fmax[fr] = mx;
      // 400 Hz–3 kHz 的频谱平坦度：失真吉他把谐波之间的谷填满，干净的乐音谷很深
      flat[fr] = ps > 1e-10 * (f1 - f0) ? Math.min(1, Math.exp(ls / (f1 - f0)) / (ps / (f1 - f0))) : 0;
      if ((fr & 1023) === 1023) { if (onProgress) onProgress(fr / nFr); await tick(); }
    }
    return { S: S, NB: NB, n: nFr, fps: HFPS, t0: HN / 2 / HS, fmax: fmax, flat: flat };
  }

  /**
   * 和声起音事件：某个频点在 70–370 ms 内冒出一个新的谱峰，记下它之后怎么走：
   * 起音快慢、前 0.3 s 和之后的衰减斜率（dB/s）、直线拟合的残差、一直是不是谱峰。
   * 击弦 / 拨弦：起音快，之后按指数（dB 上是直线）一路往下掉；持续音：起音后有平台；慢起音：Pad、弦乐。
   */
  var EV_LO = 190, EV_HI = 4000, TR_MAX = 52;
  function harmEvents(SP) {
    var S = SP.S, NB = SP.NB, n = SP.n, fps = SP.fps, ev = [];
    var kLo = Math.round(EV_LO / HBIN), kHi = Math.round(EV_HI / HBIN);
    var gRef = percentile(SP.fmax, 0.95);
    var vals = new Float32Array(TR_MAX + 1), xs = new Float32Array(TR_MAX + 1);
    var last = new Int32Array(NB).fill(-100);
    for (var q = 0; q <= TR_MAX; q++) xs[q] = q / fps;
    function at(t, k) { var r = t * NB; return Math.max(S[r + k - 1], S[r + k], S[r + k + 1]); }
    for (var t = 16; t < n - 10; t++) {
      var row = t * NB, thr = Math.max(SP.fmax[t] - 30, gRef - 50);
      for (var k = kLo; k <= kHi; k++) {
        var v = S[row + k];
        if (v < thr - 6 || v < S[row + k - 1] || v < S[row + k + 1]) continue;
        // 起音：3 帧内抬 9 dB（快），或者 10 帧内抬 15 dB 且还在往上走（慢起音）；同一频点 ±1 在 6 帧内只记一次
        var r3 = v - at(t - 3, k), r10 = v - at(t - 10, k);
        if (!(r3 >= 9 || (r10 >= 15 && r3 >= 3))) continue;
        if (t - last[k] < 8 || t - last[k - 1] < 8 || t - last[k + 1] < 8) continue;
        last[k] = t;
        // 起音之后 8 帧里最响的那一帧当峰
        var kk = k, tp = t, pv = v;
        for (var j0 = 1; j0 <= 8; j0++) {
          var rr0 = (t + j0) * NB, bi0 = kk, b0 = S[rr0 + kk];
          if (S[rr0 + kk - 1] > b0) { bi0 = kk - 1; b0 = S[rr0 + bi0]; }
          if (S[rr0 + kk + 1] > b0) { bi0 = kk + 1; b0 = S[rr0 + bi0]; }
          if (Math.abs(bi0 - k) > 1) break;
          kk = bi0;
          if (b0 > pv) { pv = b0; tp = t + j0; }
        }
        if (pv < thr) continue;
        var prow = tp * NB;
        // 频率上要突出（谱峰，不是噪声的起伏）
        var side = 0.5 * (Math.max(S[prow + kk - 4], S[prow + kk - 3]) + Math.max(S[prow + kk + 3], S[prow + kk + 4]));
        if (pv - side < 8) continue;
        // 起音时长：从峰往回找，掉到峰值 −15 dB 以下的那一帧
        var atk = 16;
        for (var j = 1; j <= 16 && tp - j >= 0; j++) if (at(tp - j, kk) <= pv - 15) { atk = j; break; }
        // 往后跟：允许 ±1 个频点的漂移，掉 35 dB、重新起音、漂出 2 个频点就停
        var len = 1, pk = 1;
        vals[0] = pv;
        for (var m = 1; m <= TR_MAX && tp + m < n; m++) {
          var rr = (tp + m) * NB, bi = kk, bv2 = S[rr + kk];
          if (S[rr + kk - 1] > bv2) { bi = kk - 1; bv2 = S[rr + bi]; }
          if (S[rr + kk + 1] > bv2) { bi = kk + 1; bv2 = S[rr + bi]; }
          if (bv2 < pv - 35 || Math.abs(bi - k) > 2) break;
          if (m >= 3 && bv2 - Math.min(vals[m - 1], vals[m - 2], vals[m - 3]) >= 6) break;
          if (bv2 >= S[rr + bi - 1] && bv2 >= S[rr + bi + 1]) pk++;
          vals[m] = bv2; kk = bi; len++;
        }
        var e1 = Math.min(len, 14), early = slopeOf(xs, vals, 1, e1), all = slopeOf(xs, vals, 1, len);
        var late = len >= 24 ? slopeOf(xs, vals, 12, len) : null;
        // 抛物线插值的频率
        var la = S[prow + kk - 1], lc = S[prow + kk + 1], vv = S[prow + kk], den = la - 2 * vv + lc;
        var p = den < 0 ? clamp(0.5 * (la - lc) / den, -0.5, 0.5) : 0;
        ev.push({
          t: t, tp: tp, f: (kk + p) * HBIN, k: kk, lv: pv, atk: atk, len: len, pk: pk / len,
          early: early.slope, late: late ? late.slope : null, slope: all.slope, resid: all.resid,
          drop: vals[0] - vals[len - 1]
        });
      }
    }
    return ev;
  }

  /** 同一时刻（±3 帧）冒出来的事件归成一簇；簇里按泛音关系归成音 */
  function clusterEvents(ev) {
    var cl = [], i = 0;
    while (i < ev.length) {
      var j = i, t0 = ev[i].t;
      while (j < ev.length && ev[j].t - t0 <= 2) j++;
      var members = ev.slice(i, j).sort(function (a, b) { return a.f - b.f; });
      var notes = [];
      members.forEach(function (e) {
        var isH = false;
        for (var q = 0; q < notes.length && !isH; q++) {
          var r = e.f / notes[q].f, h = Math.round(r);
          if (h >= 2 && h <= 12 && Math.abs(r - h) / h < 0.025) isH = true;
        }
        if (!isH) notes.push(e);
      });
      var pcs = {};
      notes.forEach(function (e) { pcs[mod(Math.round(midiOf(e.f)), 12)] = 1; });
      cl.push({ t: t0, ev: members, notes: notes, nPc: Object.keys(pcs).length });
      i = j;
    }
    return cl;
  }

  // ---------- 第二遍：粗频带（22.05 kHz，512 点，帧移 512 ≈ 23 ms）：音箱断崖、高频镲片 ----------

  var BN = 512, BHOP = 512;
  var BANDS = [[100, 300], [300, 700], [700, 1500], [1500, 3200], [3200, 5000], [5000, 8000], [8000, 11000]];
  async function bandSpec(mono) {
    var R = rtables(BN), half = BN >> 1, binHz = SR / BN, nb = BANDS.length;
    var nFr = Math.max(0, Math.floor((mono.length - BN) / BHOP) + 1);
    var E = new Float32Array(nFr * nb), re = new Float64Array(half), im = new Float64Array(half), pw = new Float64Array(half + 1);
    var lim = BANDS.map(function (b) { return [Math.max(1, Math.round(b[0] / binHz)), Math.min(half, Math.round(b[1] / binHz))]; });
    for (var fr = 0; fr < nFr; fr++) {
      powerFrameR(mono, fr * BHOP, R, re, im, pw);
      for (var b = 0; b < nb; b++) {
        var s = 0;
        for (var k = lim[b][0]; k < lim[b][1]; k++) s += pw[k];
        E[fr * nb + b] = db(s);
      }
      if ((fr & 2047) === 2047) await tick();
    }
    return { E: E, nb: nb, n: nFr, fps: SR / BHOP, t0: BN / 2 / SR };
  }

  /** 每个频带沿时间取 9 帧（≈ 200 ms）中值：留下持续的部分（镲片、鼓头的瞬态被压掉） */
  function sustainedBands(BS) {
    var n = BS.n, nb = BS.nb, E = BS.E, H = new Float32Array(n * nb), buf = new Float64Array(9);
    for (var b = 0; b < nb; b++) {
      for (var t = 0; t < n; t++) {
        var l = 0;
        for (var j = Math.max(0, t - 4); j <= Math.min(n - 1, t + 4); j++) {
          var v = E[j * nb + b], q = l - 1;
          while (q >= 0 && buf[q] > v) { buf[q + 1] = buf[q]; q--; }
          buf[q + 1] = v; l++;
        }
        H[t * nb + b] = buf[l >> 1];
      }
    }
    return H;
  }

  // ---------- 第三遍：低音（抽到 2.76 kHz，512 点 ≈ 186 ms，帧移 64 ≈ 23 ms） ----------

  var LS = HS / 4, LN = 512, LHOP = 64, LBIN = LS / LN, LFPS = LS / LHOP;
  var GL_TRANSIT = 5, GL_GAP = 0.6;

  async function bassTrack(x11, tuning) {
    var x = decimate(x11, HS, 4, 1000);
    var R = rtables(LN), half = LN >> 1, nFr = Math.max(0, Math.floor((x.length - LN) / LHOP) + 1);
    var re = new Float64Array(half), im = new Float64Array(half), pw = new Float64Array(half + 1);
    var f0 = new Float32Array(nFr), a0 = new Float32Array(nFr), hr = new Float32Array(nFr), bandE = new Float32Array(nFr), subE = new Float32Array(nFr);
    var k0 = Math.max(2, Math.floor(28 / LBIN)), k1 = Math.ceil(260 / LBIN), kS = Math.round(60 / LBIN);
    function amp(f) { // 某频率处的幅度（最近两个频点取大）
      var k = f / LBIN, a = Math.floor(k);
      if (a < 1 || a + 1 > half) return 0;
      return Math.sqrt(Math.max(pw[a], pw[a + 1]));
    }
    for (var fr = 0; fr < nFr; fr++) {
      powerFrameR(x, fr * LHOP, R, re, im, pw);
      var mx = 0, be = 0, se = 0;
      for (var k = k0; k <= k1; k++) { if (pw[k] > mx) mx = pw[k]; be += pw[k]; if (k <= kS) se += pw[k]; }
      bandE[fr] = db(be); subE[fr] = db(se);
      f0[fr] = 0; a0[fr] = -120; hr[fr] = 0;
      if (mx <= 1e-10) continue;
      // 最低的那个够响的谱峰当基频（低音线通常是最低的稳定音），抛物线插值
      for (var q = k0; q <= k1; q++) {
        var v = pw[q];
        if (v < 0.3 * mx || v < pw[q - 1] || v < pw[q + 1]) continue;
        var la = Math.log(pw[q - 1] + 1e-20), lb = Math.log(v + 1e-20), lc = Math.log(pw[q + 1] + 1e-20);
        var den = la - 2 * lb + lc, p = den < 0 ? clamp(0.5 * (la - lc) / den, -0.5, 0.5) : 0;
        var f = (q + p) * LBIN, a1 = Math.sqrt(v), h = 0;
        for (var hh = 2; hh <= 6 && hh * f < 0.9 * LS / 2; hh++) { var ah = amp(hh * f); h += ah * ah; }
        f0[fr] = f; a0[fr] = 20 * Math.log10(a1 + 1e-12); hr[fr] = db(h) - db(a1 * a1);
        break;
      }
    }
    return { f0: f0, a0: a0, hr: hr, bandE: bandE, subE: subE, n: nFr, fps: LFPS, t0: LN / 2 / LS, tuning: tuning };
  }

  /**
   * 按位记：底鼓起音（底鼓那一路的局部峰，95 分位的一半以上）之后 120 ms 内的低音帧 |1，250 ms 内 |2；
   * 军鼓起音后 150 ms 内 |4：军鼓、通通鼓的鼓身也有 150–250 Hz 的音高
   */
  function kickMaskOf(A, BT) {
    var mask = new Uint8Array(BT.n), ref = 0.5 * percentile(A.kick, 0.95), sRef = 0.5 * percentile(A.snare, 0.95);
    for (var g = 3; g < A.n - 3; g++) {
      var w = A.snare[g];
      if (w < sRef || w < A.snare[g - 1] || w < A.snare[g + 1] || w < A.snare[g - 2] || w < A.snare[g + 2]) continue;
      var ts = A.t0 + g / A.fps, sa = Math.max(0, Math.floor(frameOf(BT, ts - 0.03))), sb = Math.min(BT.n - 1, Math.ceil(frameOf(BT, ts + 0.15)));
      for (var q3 = sa; q3 <= sb; q3++) mask[q3] |= 4;
    }
    for (var f = 3; f < A.n - 3; f++) {
      var v = A.kick[f];
      if (v < ref || v < A.kick[f - 1] || v < A.kick[f + 1] || v < A.kick[f - 2] || v < A.kick[f + 2] || v < A.kick[f - 3] || v < A.kick[f + 3]) continue;
      var t = A.t0 + f / A.fps, a = Math.max(0, Math.floor(frameOf(BT, t - 0.03))), b = Math.min(BT.n - 1, Math.ceil(frameOf(BT, t + 0.12)));
      for (var q = a; q <= b; q++) mask[q] |= 1;
      // 底鼓的音高扫到底（40–60 Hz）要 100–200 ms：从这里开始的音另记一笔
      var b2 = Math.min(BT.n - 1, Math.ceil(frameOf(BT, t + 0.25)));
      for (var q2 = a; q2 <= b2; q2++) mask[q2] |= 2;
    }
    return mask;
  }

  /** 低音帧 → 音符：取整后的音高连续 ≥ 3 帧（70 ms），同音高重新起音（+6 dB）也切开 */
  function bassNotes(BT, kickMask) {
    var n = BT.n, ref = percentile(BT.bandE, 0.9), notes = [], cur = null;
    var mid = new Float32Array(n);
    for (var t = 0; t < n; t++) mid[t] = BT.f0[t] > 0 && BT.bandE[t] >= ref - 24 ? midiOf(BT.f0[t]) - BT.tuning / 100 : -1;
    function close() {
      if (cur && cur.t1 - cur.t0 + 1 >= 3) {
        // 底鼓的低频（音高往下扫到 40–60 Hz 的那一下）不算低音音符：短于 0.3 s、低于 C♯3、大半帧都在底鼓起音后 120 ms 以内的
        // 记成鼓身候选（kickShort），和下面的鼓身一起看音高稳不稳——断奏的贝斯正好踩在底鼓上也是这个样子
        var kk = 0, len = cur.t1 - cur.t0 + 1;
        if (kickMask) for (var q = cur.t0; q <= cur.t1; q++) if (kickMask[q] & 1) kk++;
        cur.kickShort = kk > 0.6 * len && len < 0.3 * BT.fps && cur.midi < 49;
        notes.push(cur);
      }
      cur = null;
    }
    for (var i = 0; i < n; i++) {
      var m = mid[i];
      if (m < 0) { close(); continue; }
      var r = Math.round(m);
      var reatk = cur && i >= 2 && BT.a0[i] - Math.min(BT.a0[i - 1], BT.a0[i - 2]) >= 6;
      if (cur && Math.abs(m - cur.midi) < 0.6 && !reatk) { cur.t1 = i; continue; }
      close();
      cur = { midi: r, t0: i, t1: i };
    }
    close();
    // 每个音：时长、衰减（从最响那帧往后的直线斜率，dB/s）、谐波比（2–6 次谐波对基频，dB，中位）
    var xs = [];
    for (var q = 0; q < 400; q++) xs.push(q / BT.fps);
    notes.forEach(function (nt) {
      var a = nt.t0, b = nt.t1 + 1, pk = a;
      for (var j = a; j < b; j++) if (BT.a0[j] > BT.a0[pk]) pk = j;
      var ys = [], hs = [];
      for (var j2 = pk; j2 < b && ys.length < 400; j2++) ys.push(BT.a0[j2]);
      for (var j3 = a; j3 < b; j3++) hs.push(BT.hr[j3]);
      var xx = xs.slice(0, ys.length), s = ys.length >= 8 ? slopeOf(xx, ys, 0, ys.length) : null;
      nt.dur = (b - a) / BT.fps;
      nt.decay = s ? s.slope : null;
      nt.hr = median(hs);
      nt.lv = BT.a0[pk];
      nt.ts = BT.t0 + a / BT.fps; nt.te = BT.t0 + b / BT.fps;
      // 鼓身：在底鼓起音后 250 ms 内开始、低于 C♯3，或者在军鼓起音处开始；每秒掉 30 dB 以上（贝斯拨弦一般每秒掉 5–20 dB）
      var km = kickMask ? kickMask[a] : 0;
      nt.kickTail = nt.kickShort || !!((((km & 3) && nt.midi < 49) || (km & 4)) && (nt.decay !== null ? nt.decay <= -30 && nt.dur < 0.6 : nt.dur < 0.2));
      // 音高稳不稳：≥ 8 帧、后三分之一比前三分之一差不到 10 音分、整体标准差不到 8 音分。
      // 底鼓的尾巴音高一路往下扫（实测头尾差 12–30 音分、标准差 8–15），军鼓鼓身不到 8 帧；落在鼓点上的短贝斯音是平的（头尾差 0–7 音分）
      var c = [];
      for (var j4 = a; j4 < b; j4++) if (BT.f0[j4] > 0) c.push(1200 * Math.log2(BT.f0[j4]));
      var k3 = Math.max(1, Math.floor(c.length / 3)), hd = 0, tl = 0, mc = mean(c), vc = 0;
      for (var j5 = 0; j5 < k3 && j5 < c.length; j5++) { hd += c[j5]; tl += c[c.length - 1 - j5]; }
      c.forEach(function (x) { vc += (x - mc) * (x - mc); });
      nt.stable = c.length >= 8 && Math.abs(tl - hd) / k3 <= 10 && Math.sqrt(vc / c.length) <= 8;
    });
    // 鼓身候选里音高稳的留下（短促的贝斯正好和底鼓、军鼓一起打）。但留下的要是七成以上都在同一个音高上，
    // 那是调过音的底鼓尾巴（不跟和弦走），照样丢
    var keep = notes.filter(function (nt) { return nt.kickTail && nt.stable; });
    if (keep.length) {
      var cnt = {}, top = 0;
      keep.forEach(function (nt) { cnt[nt.midi] = (cnt[nt.midi] || 0) + 1; if (cnt[nt.midi] > top) top = cnt[nt.midi]; });
      if (top >= 0.7 * keep.length) keep.forEach(function (nt) { nt.stable = false; });
    }
    return notes.filter(function (nt) { return !nt.kickTail || nt.stable; });
  }

  // ---------- 拍子 / 小节的辅助 ----------

  function frameOf(P, t) { return (t - P.t0) * P.fps; }
  function maxNear(arr, P, t, rad) {
    var c = Math.round(frameOf(P, t)), m = 0;
    for (var i = Math.max(0, c - rad); i <= Math.min(arr.length - 1, c + rad); i++) if (arr[i] > m) m = arr[i];
    return m;
  }
  function meanRange(arr, P, ta, tb) {
    var a = clamp(Math.ceil(frameOf(P, ta)), 0, arr.length), b = clamp(Math.ceil(frameOf(P, tb)), 0, arr.length), s = 0;
    for (var i = a; i < b; i++) s += arr[i];
    return b > a ? s / (b - a) : 0;
  }
  function maxRange(arr, P, ta, tb) {
    var a = clamp(Math.floor(frameOf(P, ta)), 0, arr.length), b = clamp(Math.ceil(frameOf(P, tb)), 0, arr.length), m = -Infinity;
    for (var i = a; i < b; i++) if (arr[i] > m) m = arr[i];
    return m;
  }
  /** 小节 → 起始拍号、每拍的时间 */
  function barGrid(bars, beats, meter) {
    var bi = 0;
    return bars.map(function (bar) {
      while (bi + 1 < beats.length && Math.abs(beats[bi + 1] - bar.t0) < Math.abs(beats[bi] - bar.t0)) bi++;
      var bt = [];
      for (var j = 0; j <= meter; j++) {
        var i = bi + j;
        bt.push(i < beats.length ? beats[i] : bar.t0 + (bar.t1 - bar.t0) * j / meter);
      }
      return { i0: bi, beatT: bt };
    });
  }
  function stepTimes(g, meter, sub) {
    var out = [];
    for (var j = 0; j < meter; j++) for (var s = 0; s < sub; s++) out.push(g.beatT[j] + (g.beatT[j + 1] - g.beatT[j]) * s / sub);
    return out;
  }
  function barIndexAt(bars, t) {
    var lo = 0, hi = bars.length - 1;
    if (!bars.length || t < bars[0].t0) return -1;
    while (lo < hi) { var m = (lo + hi + 1) >> 1; if (bars[m].t0 <= t) lo = m; else hi = m - 1; }
    return t < bars[lo].t1 ? lo : -1;
  }

  // 真正的 analyze 在下面
  async function run(input, ctx, onProgress, opts) {
    var prog = function (a, b) { return function (x) { if (onProgress) onProgress(a + (b - a) * clamp(x, 0, 1)); }; };
    var chans = input && input.chans ? input.chans : (input && input.channels ? input.channels : null);
    var mono = input && input.mono;
    if (!mono && chans && chans.length) {
      mono = new Float32Array(chans[0].length);
      for (var c = 0; c < chans.length; c++) for (var i = 0; i < mono.length; i++) mono[i] += chans[c][i] / chans.length;
    }
    var nSec = ctx.sections ? ctx.sections.length : 0;
    if (!mono || mono.length < 10 * SR) return emptyResult(nSec, 'short');
    var ss = 0;
    for (var q = 0; q < mono.length; q += 7) ss += mono[q] * mono[q];
    if (Math.sqrt(ss / Math.ceil(mono.length / 7)) < 1e-4) return emptyResult(nSec, 'silence');
    var duration = mono.length / SR;

    // 小节：没有拍子网格时按 2 秒一块
    var meter = ctx.meter || 4, beats = ctx.beats || [], bars = (ctx.bars || []).filter(function (b) { return b.t1 > b.t0; });
    var hasGrid = !!(ctx.bpm > 0 && bars.length >= 4 && beats.length >= 8);
    if (!bars.length) { for (var tb = 0; tb + 1 <= duration; tb += 2) bars.push({ t0: tb, t1: Math.min(duration, tb + 2) }); }
    var grid = hasGrid ? barGrid(bars, beats, meter) : null;

    var x11 = decimate(mono, SR, 2, 4500);
    if (onProgress) onProgress(0.03);
    await tick();
    var SP = await harmSpec(x11, prog(0.03, 0.45));
    var ev = harmEvents(SP);
    var clusters = clusterEvents(ev);
    if (onProgress) onProgress(0.55);
    await tick();
    var BS = await bandSpec(mono);
    var H = sustainedBands(BS);
    if (onProgress) onProgress(0.65);
    await tick();
    var tuning = fin(ctx.tuning, null);
    if (tuning === null) tuning = estimateTuning(SP);
    var BT = await bassTrack(x11, tuning);
    var A = ctx.lanes && ctx.lanes.n ? ctx.lanes : null;
    var kickMask = A && ctx.pattern ? kickMaskOf(A, BT) : null;
    BT.kickMask = kickMask;
    var bnotes = bassNotes(BT, kickMask);
    if (onProgress) onProgress(0.8);
    await tick();

    var env = {
      ctx: ctx, mono: mono, chans: chans, duration: duration, bars: bars, beats: beats, meter: meter, hasGrid: hasGrid, grid: grid,
      SP: SP, ev: ev, clusters: clusters, BS: BS, H: H, BT: BT, bnotes: bnotes, A: A, tuning: tuning
    };
    var out = detect(env);
    if (opts && opts.debug) out._env = env;
    if (onProgress) onProgress(1);
    return out;
  }

  /** 调音偏差（音分）：谱峰离十二平均律差多少，按幅度做圆周平均 */
  function estimateTuning(SP) {
    var cs = 0, sn = 0, S = SP.S, NB = SP.NB;
    var k0 = Math.round(100 / HBIN), k1 = Math.round(2000 / HBIN);
    for (var t = 0; t < SP.n; t += 8) {
      var row = t * NB, thr = SP.fmax[t] - 20;
      for (var k = k0; k <= k1; k++) {
        var v = S[row + k];
        if (v < thr || v < S[row + k - 1] || v < S[row + k + 1]) continue;
        var la = S[row + k - 1], lc = S[row + k + 1], den = la - 2 * v + lc, p = den < 0 ? clamp(0.5 * (la - lc) / den, -0.5, 0.5) : 0;
        var semi = midiOf((k + p) * HBIN), dev = semi - Math.round(semi), w = Math.pow(10, (v - SP.fmax[t]) / 20);
        cs += w * Math.cos(2 * Math.PI * dev); sn += w * Math.sin(2 * Math.PI * dev);
      }
    }
    return cs || sn ? Math.atan2(sn, cs) / (2 * Math.PI) * 100 : 0;
  }

  // ---------- 钢琴：同一时刻起音的分音被拉宽（非谐和） ----------

  /**
   * 钢琴弦又粗又硬，第 h 个分音比 h 倍基频高约 1731·B·(h²−1)/2 音分（中音区 B ≈ 3e-4–1e-3）；
   * 合成器、人声、管乐、弦乐、尼龙弦的分音基本在整数倍上。只用同一时刻冒出来的事件当分音，
   * 离同一簇里别的音的某个泛音 3% 以内的（和弦音撞车）不用。每个音拟合一个 B，看全曲的分布往正的一侧偏了多少。
   */
  function inharmonicity(clusters) {
    var Bs = [];
    clusters.forEach(function (c) {
      c.notes.forEach(function (nt) {
        if (nt.f > 1200) return;
        var xs = [], ys = [];
        c.ev.forEach(function (e) {
          if (e === nt || e.lv < nt.lv - 30) return;
          var r = e.f / nt.f, h = Math.round(r);
          if (h < 2 || h > 16) return;
          var dev = 1200 * Math.log2(r / h);
          if (Math.abs(dev) > 45) return;
          for (var q = 0; q < c.notes.length; q++) {
            var o = c.notes[q];
            if (o === nt) continue;
            var rr = e.f / o.f, hh = Math.round(rr);
            if (hh >= 1 && hh <= 16 && Math.abs(rr / hh - 1) < 0.03) return;
          }
          xs.push(h * h - 1); ys.push(dev);
        });
        if (xs.length < 3) return;
        Bs.push({ B: 2 * slopeOf(xs, ys, 0, xs.length).slope / 1731, t: c.t });
      });
    });
    var n = Bs.length, hi = 0, lo = 0;
    Bs.forEach(function (b) { if (b.B > 1.5e-4) hi++; else if (b.B < 0.5e-4) lo++; });
    return { n: n, hi: n ? hi / n : 0, lo: n ? lo / n : 0, diff: n ? (hi - lo) / n : 0, med: n ? median(Bs.map(function (b) { return b.B; })) : 0, notes: Bs };
  }

  // ---------- 失真吉他：中频被填满 + 音箱的高频断崖 ----------

  /**
   * 每两帧取一次“沿时间 7 点中值”的频谱（±140 ms，鼓的瞬态被压掉），量 400 Hz–3 kHz 的平坦度：
   * 失真把谐波之间的谷填满（0.4 以上），干净的琴、人声、Pad 谷很深（0.1 以下）。
   * 再看持续部分 8–11 kHz 比 1.5–3.2 kHz 低多少：吉他音箱在 5 kHz 以上断崖式滚降，超级锯齿波、噪声合成器不会。
   */
  function distortionBars(env) {
    var SP = env.SP, S = SP.S, NB = SP.NB, n = SP.n, bars = env.bars;
    var k0 = Math.round(400 / HBIN), k1 = Math.round(3000 / HBIN), W = 3, STEP = 2;
    var ref = percentile(SP.fmax, 0.5), col = new Float64Array(2 * W + 1);
    var hf = new Float32Array(n).fill(-1);
    for (var t = W * STEP; t + W * STEP < n; t += 4) {
      if (SP.fmax[t] < ref - 12) continue;
      var ls = 0, ps = 0, cnt = 0;
      for (var k = k0; k < k1; k++) {
        var l = 0;
        for (var j = -W; j <= W; j++) col[l++] = S[(t + j * STEP) * NB + k];
        for (var a = 1; a < l; a++) { var v = col[a], b = a - 1; while (b >= 0 && col[b] > v) { col[b + 1] = col[b]; b--; } col[b + 1] = v; }
        var pw = Math.pow(10, col[W] / 10);
        ls += Math.log(pw + 1e-14); ps += pw; cnt++;
      }
      hf[t] = ps > 0 ? Math.min(1, Math.exp(ls / cnt) / (ps / cnt)) : 0;
    }
    var BS = env.BS, H = env.H, nb = BS.nb, eTot = new Float32Array(BS.n);
    for (var q = 0; q < BS.n; q++) { var e = 0; for (var bb = 0; bb < nb; bb++) e += Math.pow(10, H[q * nb + bb] / 10); eTot[q] = db(e); }
    var eRef = percentile(eTot, 0.5);
    return bars.map(function (bar) {
      var fa = clamp(Math.ceil(frameOf(SP, bar.t0)), 0, n), fb = clamp(Math.floor(frameOf(SP, bar.t1)), 0, n), vals = [];
      for (var t2 = fa; t2 < fb; t2++) if (hf[t2] >= 0) vals.push(hf[t2]);
      var ga = clamp(Math.ceil(frameOf(BS, bar.t0)), 0, BS.n), gb = clamp(Math.floor(frameOf(BS, bar.t1)), 0, BS.n), cl = [];
      for (var g = ga; g < gb; g++) if (eTot[g] >= eRef - 6) cl.push(H[g * nb + 6] - H[g * nb + 3]);
      var flat = vals.length >= 4 ? median(vals) : null, cliff = cl.length >= 4 ? median(cl) : null;
      var act = flat === null || cliff === null ? 0 : Math.min(clamp((flat - 0.25) / 0.15, 0, 1), clamp((-12 - cliff) / 6, 0, 1));
      // 低通噪声同样可能中频平坦、高频滚降。还要常有清楚的低音谱峰（约 75–640 Hz）。
      if (act >= 0.5) {
        var pitched = 0;
        for (var fr = fa; fr < fb; fr++) {
          if (hf[fr] < 0) continue;
          var row = fr * NB;
          for (var k2 = 7; k2 < 60; k2++) {
            var x = row + k2, lv = S[x];
            if (lv < SP.fmax[fr] - 12 || lv < S[x - 1] || lv < S[x + 1]) continue;
            if (lv - 0.5 * (Math.max(S[x - 3], S[x - 2]) + Math.max(S[x + 2], S[x + 3])) >= 14) { pitched++; break; }
          }
        }
        if (pitched < vals.length * 0.2) act = 0;
      }
      return { flat: flat, cliff: cliff, act: act };
    });
  }

  /**
   * 镲片盖住音箱的高频滚降时，另找短促闷音和持续强力和弦成段交替的证据。
   * 根音 f、五度 1.5f、八度 2f、共用分音 3f 要同时成峰。过载互调还会在 2.5f、3.5f
   * 产生分音，干净的五度和弦通常没有。低八度贝斯也有这些泛音，所以只在 f/2 很弱、
   * 起音时高频已滚降、低音还在而上中频迅速消退的地方认闷音，不从整首的平坦度推断奏法。
   */
  function guitarRiff(env, dist) {
    var SP = env.SP, S = SP.S, NB = SP.NB, E = env.BS.E, H = env.H, nb = env.BS.nb;
    var ref = percentile(SP.fmax, 0.9), tune = (env.tuning || 0) / 100;
    var lastBin = Math.ceil(170 * 3.5 / HBIN) + 2, freq = new Float64Array(lastBin + 1);
    function peak(row, hz) {
      var k = Math.round(hz / HBIN);
      for (var j = k - 1; j <= k + 1; j++) {
        if (Math.abs(freq[j] - hz) <= Math.max(3, hz * 0.015)) return S[row + j];
      }
      return -200;
    }
    var info = env.bars.map(function (bar) {
      var a = clamp(Math.ceil(frameOf(SP, bar.t0)), 0, SP.n), b = clamp(Math.ceil(frameOf(SP, bar.t1)), 0, SP.n);
      var notes = {}, best = { n: 0, inter: 0, hits: 0 }, low = [], mid = [];
      for (var t = a; t < b; t++) {
        // 两套频谱帧移相同，短窗中心约晚一帧才和长窗对齐。
        var g = (t + 1) * nb, row = t * NB, mx = SP.fmax[t];
        low.push(H[g]); mid.push(Math.max(H[g + 2], H[g + 3]));
        if (mx < ref - 30 || mx < -85) continue;
        // 只对低频谱峰插值，避开相邻的 FFT 格子重复计数。
        for (var j = 5; j <= lastBin; j++) {
          var v = S[row + j], l = S[row + j - 1], r = S[row + j + 1];
          freq[j] = v >= mx - 30 && v >= l && v > r ? (j + 0.5 * (l - r) / (l + r - 2 * v)) * HBIN : 0;
        }
        for (var k = 6; k <= 16; k++) {
          if (freq[k] < 66 || freq[k] > 170 || S[row + k] < mx - 16) continue;
          var midi = midiOf(freq[k]) - tune, m = Math.round(midi);
          if (Math.abs(midi - m) > 0.42) continue;
          var f = 440 * Math.pow(2, (m + tune - 69) / 12);
          if (peak(row, 1.5 * f) < mx - 18 || peak(row, 2 * f) < mx - 18 || peak(row, 3 * f) < mx - 20) continue;
          var note = notes[m] || (notes[m] = { m: m, n: 0, inter: 0, hits: 0, last: -10 });
          note.n++;
          if (note.n > best.n) best = note;
          var i5 = peak(row, 2.5 * f), i7 = peak(row, 3.5 * f);
          if (Math.max(i5, i7) < mx - 23) break;
          note.inter++;
          var sub = row + Math.round(0.5 * f / HBIN);
          if (Math.max(S[sub - 1], S[sub], S[sub + 1]) >= mx - 18) break;
          // 约 93 ms 内 700 Hz–3.2 kHz 至少掉 10 dB，且不是一次鼓或镲片的起音。
          var end = Math.max(E[g + 2], E[g + 3]), attack = end, at = g;
          for (var p = g - nb; p >= Math.max(0, g - 4 * nb); p -= nb) {
            var level = Math.max(E[p + 2], E[p + 3]);
            if (level > attack) { attack = level; at = p; }
          }
          if (attack - end >= 10 && attack >= mx - 15 && end <= mx - 12 &&
              E[at + 6] <= E[at + 3] - 16 && E[at + 5] <= E[at + 3] - 9) {
            if (t - note.last >= 6) note.hits++;
            note.last = t;
          }
          break;
        }
      }
      // 小节里重复证据最多的同一个根音，不能用散落在不同音高的偶合凑数。
      var floor = percentile(mid, 0.2);
      return { note: best, frames: b - a, rel: floor - median(low), spread: percentile(mid, 0.8) - floor };
    });
    var muted = [], open = [], hits = 0, roots = {}, common = {}, art = info.map(function () { return null; });
    info.forEach(function (b, i) {
      var q = b.note;
      if (q.hits && q.n >= 6 && q.inter >= 3 && b.rel < -20) {
        art[i] = 'muted'; muted.push(b.rel); hits += q.hits; roots[q.m] = true;
      }
    });
    if (muted.length < 3 || hits < 5 || Object.keys(roots).length < 2) return null;
    var base = median(muted);
    info.forEach(function (b, i) {
      var q = b.note, d = dist[i];
      // 放响段允许镲片抬高 8 kHz 以上，仍须中频有厚度、稳定，且同一组五度分音多次出现。
      if (art[i] || q.n < 5 || q.inter < 3 || b.rel < base + 8 || b.spread > 9 ||
          d.cliff === null || d.cliff > -4 || d.flat < 0.1 || d.flat > 0.7) return;
      if (d.flat < 0.24 && q.inter < b.frames * 0.15) return;
      art[i] = 'open'; open.push(b.rel);
      if (roots[q.m]) common[q.m] = true;
    });
    if (open.length < 4 || Object.keys(common).length < 2) return null;
    // 混音里能复认五度和弦，但奏法被人声或鼓盖掉的小节，只记乐器活跃，不猜闷音或放响。
    var act = info.map(function (b, i) {
      if (art[i]) return 1;
      var q = b.note;
      return Math.max(dist[i].act, roots[q.m] && q.n >= Math.max(4, b.frames * 0.06) ? 0.6 : 0);
    });
    // 保留原先的频谱读数，按放响小节统计；镲片混入后这些小节的滚降本身并不强。
    var ringing = dist.filter(function (d, i) { return art[i] === 'open'; });
    return { act: act, evidence: {
      flatness: r2(median(ringing.map(function (d) { return d.flat; }))),
      cliffDb: r1(median(ringing.map(function (d) { return d.cliff; }))),
      mutedRiff: true, articulation: art, mutedBars: muted.length, openBars: open.length,
      mutedHits: hits, midLiftDb: r1(median(open) - base) } };
  }

  // ---------- 铺底：整小节撑住、不衰减、中途不再起音的和弦音 ----------

  /**
   * 每个小节、每个频点取逐帧电平的中位数（±1 个频点取大，扛得住失谐合唱的拍频），挑出谱峰，按泛音关系归成音。
   * 一个音算“撑住”：小节后 30% 的中位电平和前 30% 差不到 3 dB（钢琴、吉他踩着延音也会掉 5 dB 以上）。
   * 130 Hz 以上撑住的音级有 3 个以上，这一小节就有铺底。
   */
  function padBars(env, bassLine) {
    var SP = env.SP, S = SP.S, NB = SP.NB, n = SP.n;
    var kL = Math.max(3, Math.round(40 / HBIN)), k1 = Math.round(2000 / HBIN);
    var colBuf = new Float64Array(512), sc = new Float64Array(512), med = new Float32Array(NB), e1 = new Float32Array(NB), e2 = new Float32Array(NB), mp = new Float32Array(NB);
    function medOf(a, b) { // colBuf[a..b) 的中位数（拷进类型化数组按数值排序）
      var len = b - a, w = sc.subarray(0, len);
      for (var i = 0; i < len; i++) w[i] = colBuf[a + i];
      w.sort();
      return w[len >> 1];
    }
    // 撑住的分音按八分音符 / 四分音符的相位叠起来（整首所有候选小节一起平均，失谐合唱的拍频互相抵掉，只剩跟着拍子走的起伏）
    var acc = { e: { sum: new Float64Array(FOLD_NP), cnt: new Float64Array(FOLD_NP) }, q: { sum: new Float64Array(FOLD_NP), cnt: new Float64Array(FOLD_NP) } };
    var out = env.bars.map(function (bar) {
      var fa = Math.max(0, Math.round(frameOf(SP, bar.t0)) + 1), fb = Math.min(n, Math.round(frameOf(SP, bar.t1)) - 1), L = Math.min(512, fb - fa);
      if (L < 12) return { pcs: 0, act: 0 };
      var L3 = Math.max(3, Math.floor(L * 0.3)), mx = -999;
      for (var k = kL - 2; k <= k1 + 4; k++) {
        for (var t = 0; t < L; t++) colBuf[t] = S[(fa + t) * NB + k];
        e1[k] = medOf(0, L3);
        e2[k] = medOf(L - L3, L);
        med[k] = medOf(0, L);
      }
      for (var k2 = kL - 1; k2 <= k1 + 3; k2++) { mp[k2] = Math.max(med[k2 - 1], med[k2], med[k2 + 1]); if (k2 >= kL && k2 <= k1 && mp[k2] > mx) mx = mp[k2]; }
      var pk = [];
      for (var k3 = kL; k3 <= k1; k3++) {
        var v = mp[k3];
        if (v < mx - 30 || v < mp[k3 - 1] || v <= mp[k3 + 1]) continue;
        var side = 0.5 * (Math.max(mp[k3 - 3], mp[k3 - 4] || -999) + Math.max(mp[k3 + 3], mp[k3 + 4]));
        if (v - side < 5) continue;
        var d1 = Math.max(e1[k3 - 1], e1[k3], e1[k3 + 1]), d2 = Math.max(e2[k3 - 1], e2[k3], e2[k3 + 1]);
        pk.push({ f: k3 * HBIN, drop: d2 - d1 });
      }
      var notes = [];
      pk.forEach(function (q) {
        for (var i = 0; i < notes.length; i++) { var r = q.f / notes[i].f, h = Math.round(r); if (h >= 2 && h <= 12 && Math.abs(r - h) / h < 0.03) return; }
        notes.push(q);
      });
      var pcs = {};
      // 撑住：后 30% 和前 30% 的中位电平差不到 3 dB。
      // 试过放宽成“往上涨 6 dB 也算”（慢起音），原声吉他曲目就误报到 0.58，示例反而掉分，所以保持对称的 3 dB
      notes.forEach(function (q) { if (q.f >= 130 && Math.abs(q.drop) <= 3) pcs[mod(Math.round(midiOf(q.f) - env.tuning / 100), 12)] = 1; });
      var np = Object.keys(pcs).length;
      if (np >= 3 && env.hasGrid) {
        // 有单独的贝斯时，落在它泛音上的频点不拿来叠：大三和弦的三个音正好是根音贝斯的 4、5、6 次谐波，
        // 拨弦贝斯每拍重拨、泛音先响后掉，会把下面撑住的铺底也“叠”出起伏
        var hb = [];
        if (bassLine) bassLine.forEach(function (nt) {
          if (nt.te <= bar.t0 || nt.ts >= bar.t1) return;
          var f1 = 440 * Math.pow(2, (nt.midi - 69) / 12) * Math.pow(2, (env.tuning || 0) / 1200);
          for (var h = 1; h <= 16 && h * f1 < 2100; h++) hb.push(h * f1 / HBIN);
        });
        var bins = [];
        notes.forEach(function (q) {
          if (!(q.f >= 130 && Math.abs(q.drop) <= 3)) return;
          var kq = q.f / HBIN;
          for (var i = 0; i < hb.length; i++) if (Math.abs(hb[i] - kq) <= 1.5) return;
          bins.push(Math.round(kq));
        });
        foldInto(env, bar, bins, 2, acc.e);
        foldInto(env, bar, bins, 1, acc.q);
      }
      return { pcs: np, act: clamp((np - 1) / 2, 0, 1), notes: notes };
    });
    // 每拍、每个八分音符都重新扫一下的和弦（扫弦、八分音符的钢琴）整小节看也“撑住”了，但每一下都是先响后掉的：
    // 叠起来的起伏从音头到正中掉 3 dB 以上，这些小节就不是铺底
    var dE = foldDrop(acc.e), dQ = foldDrop(acc.q);
    out.fold = { eighth: dE, beat: dQ };
    if ((dE !== null && dE >= PAD_FOLD) || (dQ !== null && dQ >= PAD_FOLD)) {
      out.forEach(function (p) { if (p.pcs >= 3) { p.pcs = 0; p.act = 0; p.restrum = true; } });
    }
    return out;
  }

  /**
   * 一小节里，给定频点（±1 格取大）的电平按音符的相位叠进 acc：div = 2 按八分音符、1 按四分音符（拍点之间对半分 / 不分），
   * 每个音符切 4 格，各格累计电平（dB，各频点平均）。拍点不够就不叠
   */
  var PAD_FOLD = 3, FOLD_NP = 4;
  function foldInto(env, bar, bins, div, acc) {
    var SP = env.SP, S = SP.S, NB = SP.NB, beats = env.beats;
    if (!bins.length) return;
    var bt = [];
    for (var i = 0; i < beats.length; i++) if (beats[i] >= bar.t0 - 1e-3 && beats[i] < bar.t1 - 1e-3) bt.push(beats[i]);
    if (bt.length < 2) return;
    // 最后一拍的终点：下一拍（没有就按前一拍的长度）
    var nxt = null;
    for (var i2 = 0; i2 < beats.length; i2++) if (beats[i2] >= bar.t1 - 1e-3) { nxt = beats[i2]; break; }
    bt.push(nxt !== null ? nxt : bt[bt.length - 1] + (bt[bt.length - 1] - bt[bt.length - 2]));
    for (var j = 0; j + 1 < bt.length; j++) {
      var h = (bt[j + 1] - bt[j]) / div;
      for (var e = 0; e < div; e++) {
        var ta = bt[j] + e * h, fa = Math.max(1, Math.ceil(frameOf(SP, ta))), fb = Math.min(SP.n - 1, Math.floor(frameOf(SP, ta + h)));
        for (var t = fa; t <= fb; t++) {
          var ph = clamp(Math.floor((SP.t0 + t / SP.fps - ta) / h * FOLD_NP), 0, FOLD_NP - 1), r = t * NB, v = 0;
          for (var b = 0; b < bins.length; b++) { var k = bins[b]; v += Math.max(S[r + k - 1], S[r + k], S[r + k + 1]); }
          acc.sum[ph] += v / bins.length; acc.cnt[ph]++;
        }
      }
    }
  }
  /**
   * 叠好的起伏：“音头”（前两格里高的那格）比“正中”（第 3 格）高多少 dB。不看最后一格：
   * 音符在下一下之前松开（断奏的贝斯、主旋律）、拍点上的鼓都不该算成“先响后掉”。帧太少返回 null
   */
  function foldDrop(acc) {
    for (var p = 0; p < FOLD_NP; p++) if (acc.cnt[p] < 12) return null;
    return Math.max(acc.sum[0] / acc.cnt[0], acc.sum[1] / acc.cnt[1]) - acc.sum[2] / acc.cnt[2];
  }

  // ---------- 低音 ----------

  /**
   * 低音是不是和弦的最低声部：每个 ≥ 0.15 s 的低音音符，取它那段时间和声谱（10.8 Hz 一格）逐格的中位电平，
   * 看低音上方 1.5–7.5 个半音（三度到五度）里有没有另一个谱峰：不比低音低 20 dB 以上、和低音之间有 4 dB 以上的谷。
   * 这个音程里没有低音自己的泛音（最低的泛音在八度上），有峰就是和它一起撑着的和弦音——
   * 铺底、扫弦、钢琴柱式和弦的最低音就是这样；单独的贝斯一般在和弦下面一个八度以上（上面的和弦音多半落在它的泛音上）。
   * 正上方纯五度、而再低八度也有峰的不算：那可能是更低那个音的 3 次谐波，低音读高了八度。
   * 每个判过的音记 nt.cv（true = 和弦音、false = 单独的低音）；返回按时长加权的比例（能判的音不到 5 秒返回 null）
   */
  var CV_LOW = 40;
  function chordVoiceShare(env, notes) {
    var SP = env.SP, S = SP.S, NB = SP.NB, tuneHz = Math.pow(2, (env.tuning || 0) / 1200), tot = 0, close = 0;
    var col = new Float64Array(512), med = new Float32Array(NB);
    notes.forEach(function (nt) {
      if (!(nt.dur >= 0.15)) return;
      // E2 以下不判：这么低的地方编曲里只有贝斯（和它的八度叠音），10.8 Hz 一格也分不出三度（只剩五度一格可看），算单独的低音
      if (nt.midi < CV_LOW) { tot += nt.dur; nt.cv = false; return; }
      var fb = 440 * Math.pow(2, (nt.midi - 69) / 12) * tuneHz, kb = fb / HBIN, kc = Math.round(kb);
      if (kb < 3) return;
      var fa = Math.max(0, Math.ceil(frameOf(SP, nt.ts))), fe = Math.min(SP.n, Math.floor(frameOf(SP, nt.te)), fa + 512);
      if (fe - fa < 4) return;
      var kLo = Math.max(1, Math.floor(kb / 2) - 2), kHi = Math.min(NB - 2, Math.ceil(kb * Math.pow(2, 7.5 / 12)) + 1);
      for (var k = kLo; k <= kHi + 1; k++) {
        var L = 0;
        for (var t = fa; t < fe; t++) col[L++] = S[t * NB + k];
        var w = col.subarray(0, L);
        w.sort();
        med[k] = w[L >> 1];
      }
      var lb = Math.max(med[kc - 1], med[kc], med[kc + 1]);
      var k0 = Math.ceil(Math.max(kb + 2.5, kb * Math.pow(2, 1.5 / 12))), k1 = Math.min(kHi, Math.floor(kb * Math.pow(2, 7.5 / 12)));
      var hit = false, valley = Math.min(med[kc], med[kc + 1]);
      for (var k2 = kc + 1; k2 <= k1 && !hit; k2++) {
        valley = Math.min(valley, med[k2]);
        if (k2 < k0 || med[k2] < med[k2 - 1] || med[k2] <= med[k2 + 1]) continue;
        if (med[k2] < lb - 20 || med[k2] - valley < 4) continue;
        var den = med[k2 - 1] - 2 * med[k2] + med[k2 + 1], p = den < 0 ? clamp(0.5 * (med[k2 - 1] - med[k2 + 1]) / den, -0.5, 0.5) : 0;
        var ratio = (k2 + p) / kb;
        if (Math.abs(ratio - 1.5) < 0.02) {
          var ks = Math.round(kb / 2), sub = Math.max(med[ks - 1] || -999, med[ks], med[ks + 1]);
          if (sub >= lb - 20 && sub >= med[ks - 2] && sub >= med[ks + 2]) continue;
        }
        hit = true;
      }
      tot += nt.dur;
      if (hit) close += nt.dur;
      nt.cv = hit;
    });
    return tot >= 5 ? close / tot : null;
  }

  /** 一组低音区音符的衰减（0.2 s 以上、量得出衰减的音按时长加权的中位数，dB/s）；不到 6 个音返回 null */
  function decayOf(notes) {
    var it = notes.filter(function (nt) { return nt.dur >= 0.2 && nt.decay !== null && nt.decay !== undefined; }).map(function (nt) { return { v: nt.decay, w: nt.dur }; });
    return it.length >= 6 ? wPercentile(it, 0.5) : null;
  }
  /**
   * 钢琴自己的音怎么衰减：起音簇里 400 Hz 以下、够响（离这一帧最响的谱峰 15 dB 以内）、跟得住 12 帧（0.28 s）以上的音，
   * 整段直线拟合的斜率取中位（dB/s）；不到 20 个返回 null。钢琴分音拉得宽才报得出钢琴，这时候起音簇里大半是钢琴的音
   */
  function pianoDecay(env) {
    if (env.pianoDec !== undefined) return env.pianoDec;
    var sl = [];
    env.clusters.forEach(function (c) {
      c.notes.forEach(function (e) { if (e.f < 400 && e.len >= 12 && e.lv >= env.SP.fmax[e.tp] - 15) sl.push(e.slope); });
    });
    env.pianoDec = sl.length >= 20 ? median(sl) : null;
    return env.pianoDec;
  }
  /**
   * 低音线比钢琴自己的音掉得快得多（每秒多掉 DEC_APART dB 以上、而且是两倍以上）：不是同一件乐器。
   * 合成场景里钢琴的音（同一套击弦包络）每秒掉 13–15 dB，钢琴左手的低音也是 15–16 dB，一下一下短促地拨的贝斯是 62–64 dB；
   * 真实的钢琴独奏：萨蒂左手 23 dB 对钢琴的音 18 dB，肖邦圆舞曲左手 5 dB 对 28 dB。差不多快、或者量不出来的一律当成钢琴左手
   */
  var DEC_APART = 25;
  function fasterThan(dLow, dRef) { return dLow !== null && dRef !== null && dLow <= dRef - DEC_APART && dLow <= 2 * dRef; }

  /** 钢琴的低音区下沿：起音簇里最低那个音（190 Hz 以上才看得见）的 10 分位，MIDI */
  function clusterLow(env) {
    var lows = [];
    env.clusters.forEach(function (c) {
      var strong = c.notes.some(function (e) { return e.lv >= env.SP.fmax[e.tp] - 15; });
      if (strong && c.notes.length) lows.push(midiOf(c.notes[0].f));
    });
    return lows.length >= 20 ? percentile(lows, 0.1) : null;
  }

  /**
   * 低音分析。split：已经把和弦的最低声部分出去以后，只拿下面那条线（split.notes）再判一次（只分一层）
   */
  function bassAnalysis(env, split) {
    var BT = env.BT, notes = split ? split.notes : env.bnotes, ctx = env.ctx, dur = env.duration, bars = env.bars;
    env.bassLine = notes;
    var out = { kind: 'none', en: null, zh: null, enSoft: null, zhSoft: null, conf: 0, why: '', glide: 0, roots: null, walking: null, pedal: false, lo: null, hi: null, evidence: {} };
    var tot = 0;
    notes.forEach(function (nt) { tot += nt.dur; });
    var cover = tot / Math.max(1, dur);
    out.evidence.notes = notes.length; out.evidence.cover = r2(cover);
    if (notes.length < 12 || cover < 0.1) {
      out.why = '低音区（30–260 Hz）音高稳定、又不是鼓身的音只占全曲 ' + Math.round(cover * 100) + '%：听不出成形的低音线';
      return out;
    }
    // 噪声、鼓的余响在低音区也会读出一串 70–120 ms 的碎音：成形的低音线大半时间在 0.15 s 以上的音里
    var solidT = 0, solidN = 0;
    notes.forEach(function (nt) { if (nt.dur >= 0.15) { solidT += nt.dur; solidN++; } });
    out.evidence.solid = r2(solidT / Math.max(1e-9, tot));
    if (solidN < 8 || solidT < 0.5 * tot) {
      out.why = '低音区（30–260 Hz）只有零碎的短音（' + Math.round(100 * (1 - solidT / Math.max(1e-9, tot))) + '% 的时长在 0.15 s 以下的音里）：听不出成形的低音线';
      return out;
    }
    var items = notes.map(function (nt) { return { v: nt.midi, w: nt.dur }; });
    out.lo = Math.round(wPercentile(items, 0.05)); out.hi = Math.round(wPercentile(items, 0.95));
    var medMidi = wPercentile(items, 0.5);
    var hrItems = notes.filter(function (nt) { return nt.dur >= 0.15; }).map(function (nt) { return { v: nt.hr, w: nt.dur }; });
    var hr = hrItems.length ? wPercentile(hrItems, 0.5) : 0;
    var decs = notes.filter(function (nt) { return nt.dur >= 0.35 && nt.decay !== null; }).map(function (nt) { return { v: nt.decay, w: nt.dur }; });
    var dec = decs.length >= 6 ? wPercentile(decs, 0.5) : null;
    if (dec === null && split) {
      // 从和弦声部底下分出来的那条线长音不够（一拍一下的断奏，掉下去以后最低的谱峰就换成了铺底）：
      // 用 0.2 s 以上的短音，从最响那帧往后看电平怎么走，十几个音才算数。整条线不这么算——键盘左手的短音也是一路往下掉的
      var decS = notes.filter(function (nt) { return nt.dur >= 0.2 && nt.decay !== null; }).map(function (nt) { return { v: nt.decay, w: nt.dur }; });
      if (decS.length >= 12) dec = wPercentile(decS, 0.5);
    }
    var longT = 0;
    notes.forEach(function (nt) { if (nt.dur >= 0.5) longT += nt.dur; });
    // 长音的音高稳不稳（去掉头尾各 3 帧的标准差，音分）：合成器几乎是一条直线，真贝斯、混音里串进来的东西会晃
    var sds = [];
    notes.forEach(function (nt) {
      if (nt.t1 - nt.t0 + 1 < 10) return;
      var c = [];
      for (var t = nt.t0 + 3; t <= nt.t1 - 3; t++) if (BT.f0[t] > 0) c.push(1200 * Math.log2(BT.f0[t]));
      if (c.length < 4) return;
      var m = mean(c), v = 0;
      c.forEach(function (x) { v += (x - m) * (x - m); });
      sds.push(Math.sqrt(v / c.length));
    });
    var pitchSd = sds.length >= 6 ? median(sds) : null;
    var longShare = longT / tot;

    // 滑音：相邻两个站得住的音（≥ 0.15 s；滑音中途被切出来的碎音夹在中间不算数，两音相隔 ≤ 0.6 s）、相差 2 个半音以上，
    // 看两音之间的音高轨迹从 10% 走到 90% 用了几帧。186 ms 的窗会把硬换音也抹成一段“走过去”的轨迹，
    // 实测正弦超低频 F1–C2 之间 2–5 个半音的硬换音走 2–3 帧（不管差几个半音、有没有底鼓），0.15 s 的滑音走 6 帧、0.3 s 走 12 帧；
    // 所以一路单调、走 GL_TRANSIT 帧（≈ 0.12 s）以上的才算滑过去。0.1 s 以下的短滑音和硬换音分不开，宁可不算
    var trans = 0, glides = 0, anchors = notes.filter(function (nt) { return nt.dur >= 0.15; }), tuneHz = Math.pow(2, BT.tuning / 1200);
    function hzOf(m) { return 440 * Math.pow(2, (m - 69) / 12) * tuneHz; }
    function mAt(t) { return BT.f0[t] > 0 ? midiOf(BT.f0[t]) - BT.tuning / 100 : NaN; }
    for (var i = 0; i + 1 < anchors.length; i++) {
      var a = anchors[i], b = anchors[i + 1], dm = b.midi - a.midi, adm = Math.abs(dm), gap = b.t0 - a.t1 - 1;
      if (adm < 2 || gap > GL_GAP * BT.fps) continue;
      var ta = Math.max(a.t0, a.t1 - 6), tb = Math.min(b.t1, b.t0 + 6), sgn = dm > 0 ? 1 : -1;
      var lo = Math.min(a.midi, b.midi) - 0.7, hi = Math.max(a.midi, b.midi) + 0.7, clean = true;
      var i10 = -1, i90 = -1, back = false, prev = null, mid = 0, fa0 = hzOf(a.midi), fb0 = hzOf(b.midi), wide = Math.abs(fb0 - fa0) >= 4.5 * LBIN;
      for (var t2 = ta; t2 <= tb; t2++) {
        var v2 = mAt(t2), q = (v2 - a.midi) * sgn, fq = BT.f0[t2];
        if (i90 < 0) {
          // 走到之前中间断掉、或者跑到两个音的范围外面（底鼓的音高下扫从上面扫下来）：轨迹不干净。
          // 走到之后的晃动（底鼓的尾巴和低音拍在一起）不管
          if (!(v2 >= lo && v2 <= hi)) { clean = false; break; }
          if (i10 < 0 && q >= 0.1 * adm) i10 = t2;
          if (q >= 0.9 * adm) i90 = t2;
          // 走回头路也不算
          if (i10 >= 0 && i90 < 0 && prev !== null && (v2 - prev) * sgn < -0.3) back = true;
          if (i90 < 0 && (fq - fa0) * sgn >= 1.5 * LBIN && (fb0 - fq) * sgn >= 1.5 * LBIN) mid++;
        } else if (q < 0.5 * adm) back = true; // 到了九成又掉回一半以下：底鼓的音高下扫在跳过去之后又扫一遍
        prev = v2;
      }
      if (i90 < 0) clean = false;
      // 隔得远、轨迹又不干净：是两句之间的休止、夹着别的音，不算一次换音
      if (!clean && gap > 8) continue;
      var kicked = false;
      if (BT.kickMask) for (var kq = Math.max(0, a.t1 - 1); kq <= Math.min(BT.n - 1, b.t0 + 1); kq++) if (BT.kickMask[kq] & 1) kicked = true;
      // 换音处正好有底鼓、轨迹又不干净：分不清，这次换音不算；干干净净走过去的照样判（808 式的滑音常常就落在底鼓上）
      if (kicked && !clean) continue;
      trans++;
      if (!clean) continue;
      // 中途停住：相邻两帧几乎不动（不到 0.1 个半音），或者 4 帧里起伏不到 0.25 个半音——是经过音、台阶、底鼓压出来的平台，
      // 不是滑过去的（0.5 秒滑 5 个半音每帧也要走 0.23 个半音）
      var stair = false;
      for (var t3 = i10; i10 >= 0 && i90 > i10 && t3 < i90 && !stair; t3++) {
        if (t3 > i10 && Math.abs(mAt(t3) - mAt(t3 - 1)) < 0.1) stair = true;
        if (t3 + 3 > i90) continue;
        var w0 = mAt(t3), wl0 = w0, wh0 = w0;
        for (var t4 = t3 + 1; t4 <= t3 + 3; t4++) { var w1 = mAt(t4); wl0 = Math.min(wl0, w1); wh0 = Math.max(wh0, w1); }
        if (wh0 - wl0 < 0.25) stair = true;
      }
      // 两个音相距 4.5 个频点（24 Hz）以上时两个峰分得开，硬换音是直接跳过去的：中途有 2 帧以上离两头都 1.5 个频点就是滑过去的；
      // 分不开的（低音区几个半音之内）看走了多久
      if (!back && !stair && i10 >= 0 && (wide ? mid >= 2 : i90 - i10 >= GL_TRANSIT)) glides++;
    }
    // 换音少的时候用比例的 95% 下界把关：5 次里 5 次都滑（下界 0.57）可以报，3 次里 2 次（下界 0.21）不报
    var gShare = trans ? glides / trans : 0, zz = 1.96, wl = trans ? (gShare + zz * zz / (2 * trans) - zz * Math.sqrt(gShare * (1 - gShare) / trans + zz * zz / (4 * trans * trans))) / (1 + zz * zz / trans) : 0;
    // 换音不多、但单独量到 3 次以上干干净净的滑音、又占了一半以上，也算（trap 那种偶尔一滑的 808 式低音：5 次换音里 3 次滑）
    out.glide = trans >= 6 || (trans >= 4 && wl >= 0.3) || (glides >= 3 && gShare >= 0.5) ? r2(gShare) : 0;
    out.evidence.transitions = trans; out.evidence.glides = glides;

    // 根音：每个低音音符落在的那一拍的和弦根音
    var chords = (ctx.chords || []).filter(function (c) { return c && typeof c.t === 'number'; });
    function chordAt(t) {
      var lo2 = 0, hi2 = chords.length - 1;
      if (!chords.length || t < chords[0].t) return -1;
      while (lo2 < hi2) { var m2 = (lo2 + hi2 + 1) >> 1; if (chords[m2].t <= t) lo2 = m2; else hi2 = m2 - 1; }
      return chordRoot(chords[lo2].c);
    }
    if (chords.length >= 16) {
      var on = 0, all = 0;
      notes.forEach(function (nt) {
        var rt = chordAt((nt.ts + nt.te) / 2);
        if (rt < 0) return;
        all += nt.dur;
        if (mod(nt.midi, 12) === rt) on += nt.dur;
      });
      out.roots = all >= 10 ? r2(on / all) : null;
    }
    // 行走：逐拍的低音音高，相邻两拍差 1–2 个半音的比例
    var beats = ctx.beats || [];
    if (ctx.bpm > 0 && beats.length >= 32) {
      // 每一拍：这一拍有没有新起的低音音符（拍点前后 1/4 拍以内），音高是多少
      var ni = 0, perBeat = [];
      for (var bi = 0; bi + 1 < beats.length; bi++) {
        var bl = beats[bi + 1] - beats[bi], ta = beats[bi] - bl / 4, tb = beats[bi] + bl / 4;
        while (ni < notes.length && notes[ni].ts < ta) ni++;
        // A♯1（58 Hz）以下相邻半音只差半个频点，读出来的“级进”可能只是分辨率不够：不算
        perBeat.push(ni < notes.length && notes[ni].ts <= tb && notes[ni].midi >= 34 ? notes[ni].midi : null);
      }
      // 行走低音：每拍都换一个新音、并且和上一拍差 1–2 个半音（同音反复、跳五度八度都不算）
      var steps = 0, pairs = 0;
      for (var pb = 1; pb < perBeat.length; pb++) {
        if (perBeat[pb] === null || perBeat[pb - 1] === null) continue;
        pairs++;
        var d = Math.abs(perBeat[pb] - perBeat[pb - 1]);
        if (d >= 1 && d <= 2) steps++;
      }
      // 行走低音的前提是“每拍一个新音”：有低音的拍里不到六成是新起的音（长音、切分的低音型），就谈不上行走
      var withBass = 0, newOn = 0;
      for (var pb2 = 0; pb2 < perBeat.length; pb2++) {
        var tm2 = (beats[pb2] + beats[pb2 + 1]) / 2, covered = false;
        for (var q2 = 0; q2 < notes.length && !covered; q2++) if (notes[q2].ts <= tm2 && notes[q2].te >= beats[pb2]) covered = true;
        if (covered || perBeat[pb2] !== null) withBass++;
        if (perBeat[pb2] !== null) newOn++;
      }
      var perBeatNew = withBass ? newOn / withBass : 0;
      out.walking = pairs >= 24 ? (perBeatNew >= 0.6 ? r2(steps / pairs) : 0) : null;
      out.evidence.beatPairs = pairs; out.evidence.newPerBeat = r2(perBeatNew); out.evidence.stepwise = pairs ? r2(steps / pairs) : null;
      // 持续低音：连续 ≥ 4 小节同一个低音音级（每小节占 70% 以上），上面的和弦至少换了一次、三成以上的拍根音不是它
      if (bars.length >= 8 && chords.length >= 16) {
        var barPc = bars.map(function (bar) {
          var w = new Float64Array(12), s = 0;
          notes.forEach(function (nt) {
            var ov = Math.min(nt.te, bar.t1) - Math.max(nt.ts, bar.t0);
            if (ov > 0) { w[mod(nt.midi, 12)] += ov; s += ov; }
          });
          var best = 0;
          for (var q = 1; q < 12; q++) if (w[q] > w[best]) best = q;
          return s >= 0.5 * (bar.t1 - bar.t0) && w[best] >= 0.7 * s ? best : -1;
        });
        var pedalBars = 0, run = 0;
        for (var pbi = 0; pbi <= bars.length; pbi++) {
          if (pbi < bars.length && barPc[pbi] >= 0 && (run === 0 || barPc[pbi] === barPc[pbi - 1])) { run++; continue; }
          if (run >= 4) {
            var b0 = pbi - run, pc = barPc[b0], roots = {}, off = 0, nb2 = 0;
            chords.forEach(function (c) {
              if (c.t < bars[b0].t0 || c.t >= bars[pbi - 1].t1) return;
              var rt2 = chordRoot(c.c);
              if (rt2 < 0) return;
              roots[c.c] = 1; nb2++;
              if (rt2 !== pc) off++;
            });
            if (Object.keys(roots).length >= 2 && nb2 && off / nb2 >= 0.3) pedalBars += run;
          }
          run = pbi < bars.length && barPc[pbi] >= 0 ? 1 : 0;
        }
        out.pedal = pedalBars >= Math.max(4, 0.1 * bars.length);
        out.evidence.pedalBars = pedalBars;
      }
    }

    // 类型
    var sub = BT.subE, band = BT.bandE, sh = [], bandMed = percentile(band, 0.5);
    for (var f = 0; f < BT.n; f += 2) if (band[f] >= bandMed) sh.push(sub[f] - band[f]);
    var subRel = sh.length ? median(sh) : -30;
    out.evidence.hr = r1(hr); out.evidence.decay = dec === null ? null : r1(dec); out.evidence.longShare = r2(longShare);
    out.evidence.median = Math.round(medMidi); out.evidence.subRel = r1(subRel); out.evidence.pitchSd = pitchSd === null ? null : r1(pitchSd);
    var kind, conf;
    if (hr <= -10 && medMidi <= 40) {
      kind = 'sub';
      conf = 0.55 + 0.25 * clamp((-10 - hr) / 8, 0, 1) + 0.15 * clamp((longShare - 0.2) / 0.3, 0, 1);
    } else if (dec !== null && dec <= -8 && hr > -10) {
      kind = 'plucked';
      conf = 0.5 + 0.3 * clamp((-8 - dec) / 10, 0, 1) + 0.1 * clamp((hr + 10) / 10, 0, 1);
    } else if (hr > -4 && (dec === null || dec > -3.5) && (dec !== null || pitchSd !== null)) {
      // 电贝斯压缩之后也撑得住，钢琴左手踩着延音也撑得住：只有泛音很满、电平几乎不掉的才敢说合成器
      kind = 'synth';
      conf = 0.5 + 0.15 * clamp((hr + 4) / 6, 0, 1) + 0.1 * clamp((dec === null ? 1 : dec + 3.5) / 3.5, 0, 1) + (pitchSd !== null && pitchSd <= 3 ? 0.15 : 0);
      if (pitchSd === null || pitchSd > 4) conf = Math.min(conf, 0.6);
    } else {
      kind = null;
      conf = 0;
    }
    var range = noteName(out.lo) + '–' + noteName(out.hi);
    var hrTxt = '2–6 次谐波比基频' + (hr >= 0 ? '高 ' : '低 ') + Math.abs(Math.round(hr)) + ' dB';
    var decTxt = dec === null ? '' : '，长音每秒' + (dec <= 0 ? '衰减 ' : '上升 ') + Math.abs(Math.round(dec)) + ' dB';
    var glTxt = out.glide >= 0.3 ? '，' + out.evidence.transitions + ' 次大跨度换音里 ' + Math.round(out.glide * 100) + '% 是滑过去的' : '';
    // 和弦的最低声部（铺底、扫弦、柱式和弦的低音）不是贝斯：大半时长正上方三到五度就有一起撑着的和弦音；
    // 音区又高（中位 E3 以上）的，三成就够。只看音区会冤枉示例 A 那种 A2–G3 的合成器贝斯（它上面的和弦在一个半八度以外）
    var cv = chordVoiceShare(env, notes);
    out.evidence.chordVoice = cv === null ? null : r2(cv);
    // 两条线混在一起：真贝斯一下一下拨（或者断奏），掉下去以后最低的谱峰换成了铺底、扫弦的最低音。
    // 低音区里没被判成和弦音、又比和弦音的中位低五度以上的那些音单独拿出来再判一次，够成一条低音线就报它
    // samePiano：有钢琴的时候，分出来的这条线还要比钢琴自己起音的音掉得快得多才算另一件乐器——
    // 独奏钢琴的“嘭–嚓–嚓”（左手第一拍一个低音、后面几拍弹和弦）分出来的低音和钢琴一样起音后每秒掉 15 dB，那是钢琴左手，不能凭空多报一条贝斯
    var splitOff = function (minShare, samePiano) {
      if (split || cv === null || cv < 0.25) return null;
      var cvNotes = notes.filter(function (nt) { return nt.cv === true; });
      var cvItems = cvNotes.map(function (nt) { return { v: nt.midi, w: nt.dur }; });
      var cvMed = cvItems.length ? wPercentile(cvItems, 0.5) : medMidi;
      var lower = notes.filter(function (nt) { return nt.cv !== true && nt.midi <= cvMed - 7; });
      var lowT = 0;
      lower.forEach(function (nt) { lowT += nt.dur; });
      if (lower.length < 12 || lowT < minShare * tot) return null;
      var dLow = samePiano ? decayOf(lower) : null, dRef = samePiano ? pianoDecay(env) : null;
      if (samePiano && !fasterThan(dLow, dRef)) return null;
      var res = bassAnalysis(env, { notes: lower, notPiano: !!samePiano });
      if (res.kind === 'none' || !(res.conf >= 0.45)) { env.bassLine = notes; return null; }
      res.evidence.split = { all: notes.length, kept: lower.length, chordVoice: r2(cv), chordMedian: Math.round(cvMed) };
      res.why += '；低音区里另有一条和弦的最低声部（中位 ' + noteName(cvMed) + '，' + pct(cv) + ' 的时长正上方三到五度有和弦音），已经分开，只算它下面这条';
      if (samePiano) {
        res.evidence.split.pianoDecay = r1(dRef); res.evidence.split.lineDecay = r1(dLow);
        res.why += '（钢琴自己起音的音每秒只衰减 ' + Math.abs(Math.round(dRef)) + ' dB，这条线掉得快得多：不是钢琴左手）';
      }
      return res;
    };
    // 钢琴之外另有一条掉得快得多的低音：钢琴起音最低音下面一个八度以外的那些音（至少占三成时长），和钢琴自己起音的音比衰减。
    // 分解和弦的钢琴一直在低音区里，整条线的中位被它拉高、和弦音也不到两成半，上面两条路都分不出来
    var belowPiano = function (pl) {
      if (split || pl === null) return null;
      var lower = notes.filter(function (nt) { return nt.midi <= pl - 12; });
      var lowT = 0;
      lower.forEach(function (nt) { lowT += nt.dur; });
      if (lower.length < 12 || lowT < 0.3 * tot) return null;
      var dLow = decayOf(lower), dRef = pianoDecay(env);
      if (!fasterThan(dLow, dRef)) return null;
      var res = bassAnalysis(env, { notes: lower, notPiano: true });
      if (res.kind === 'none' || !(res.conf >= 0.45)) { env.bassLine = notes; return null; }
      res.evidence.split = { all: notes.length, kept: lower.length, pianoDecay: r1(dRef), lineDecay: r1(dLow) };
      res.why += '；钢琴自己起音的音每秒只衰减 ' + Math.abs(Math.round(dRef)) + ' dB，这条线掉得快得多：不是钢琴左手，是钢琴之外单独的一条低音';
      return res;
    };
    var sp;
    if (cv !== null && (cv >= 0.6 || (medMidi >= 52 && cv >= 0.3))) {
      if ((sp = splitOff(0, env.pianoConf >= 0.45))) return sp;
      out.kind = 'none'; out.conf = 0; out.glide = 0;
      out.why = '低音区 ' + range + ' 的音' + (medMidi >= 52 ? '（中位 ' + noteName(medMidi) + '，比一般的贝斯高）' : '') + '，' + pct(cv) +
        ' 的时长正上方三到五度就有和它一起撑着的和弦音：最低的稳定声部是' + (env.pianoConf >= 0.45 ? '钢琴和弦的低音声部（左手）' : '和弦的低音声部') + '，没有单独的贝斯';
      return out;
    }
    // 不到判成“和弦低音声部”的程度、但也有两三成时长是和弦音：整条线已经像某一类贝斯的，把下面那条单独拿出来
    // （至少占三成时长），类型和音区按它报。整条线说不准类型的不这么做——只细化已有的判断，不凭空多报一条贝斯
    if (kind && (sp = splitOff(0.3))) return sp;
    if (!kind) {
      // 几条规则都够不上（谐波不多不少、长音不怎么掉也不撑住）：音区照报，类型不说
      out.why = '低音区 ' + range + ' 有音，但' + hrTxt + decTxt + '，说不准是哪一类低音';
      return out;
    }
    out.kind = kind; out.conf = r2(clamp(conf, 0, 0.9));
    // 有钢琴：低音区的音多半是钢琴左手。除非低音线在钢琴起音簇的最低音下面一个八度加五度以上（单独的一条低音线）
    var pLow = env.pianoConf >= 0.65 && kind !== 'sub' ? clusterLow(env) : null;
    if (pLow !== null) out.evidence.pianoLow = Math.round(pLow);
    var apart = pLow !== null && medMidi <= pLow - 19, notPiano = !!(split && split.notPiano);
    if (env.pianoConf >= 0.65 && kind !== 'sub' && !apart && !notPiano) {
      if ((sp = belowPiano(pLow))) return sp;
      // 独奏钢琴：低音区的音就是钢琴左手
      out.kind = 'none'; out.conf = r2(env.pianoConf);
      out.why = '低音区 ' + range + ' 的音和钢琴一样起音后衰减（' + hrTxt.replace('2–6 次谐波比基频', '谐波比基频') + decTxt + '）：是钢琴左手，没有单独的贝斯';
      out.glide = 0;
      return out;
    }
    // 808 式的低音：音区在超低频（中位不高于 D2，基频 73 Hz 以下），低音在响的时候 60 Hz 以下占了 28–260 Hz 的大头
    //（只比整段低 6 dB 以内），每个音起音之后拖着往下掉（每秒 8 dB 以上；一直撑住的是合成器长音）。
    // 语料里的电贝斯中位在 F2 上下、60 Hz 以下比整段低 16–18 dB，管弦乐的低音提琴低 14 dB，都到不了这条线
    var deep808 = (kind === 'sub' || kind === 'plucked') && medMidi <= 38 && subRel >= -6 && dec !== null && dec <= -8;
    if (deep808) {
      out.style = '808';
      out.en = out.glide >= 0.3 ? 'gliding 808 bass' : 'deep 808 bass';
      out.zh = out.glide >= 0.3 ? '带滑音的 808 式贝斯' : '低沉的 808 式贝斯';
      out.why = '低音 ' + range + '（中位 ' + noteName(medMidi) + '），低音在响的时候 60 Hz 以下只比 28–260 Hz 整段低 ' + Math.abs(Math.round(subRel)) + ' dB，' + hrTxt + decTxt +
        '：音区在超低频、每个音起音之后拖着往下掉，是 808 式的低音' + glTxt;
    } else if (kind === 'sub') {
      out.en = out.glide >= 0.3 ? 'gliding sub bass' : 'deep sustained sub bass';
      out.zh = out.glide >= 0.3 ? '带滑音的超低频贝斯' : '低沉持续的超低频贝斯';
      out.why = '低音 ' + range + '，' + hrTxt + '（接近正弦）' + decTxt + glTxt;
    } else if (kind === 'plucked') {
      out.en = 'plucky bass'; out.zh = '拨弦感的贝斯';
      out.why = '低音 ' + range + '，' + hrTxt + decTxt + '：起音之后一路往下掉，短促、拨弦式的低音包络' + glTxt;
    } else {
      out.en = 'synth bass'; out.zh = '合成器贝斯';
      out.why = '低音 ' + range + '，' + hrTxt + '（泛音丰富）' + decTxt + '：音头之后电平基本撑住，像合成器' + glTxt;
    }
    if (apart && !notPiano) out.why += '；钢琴起音最低的音在 ' + noteName(pLow) + ' 左右，低音线比它低一个八度加五度以上：是钢琴之外单独的一条低音';
    out.enSoft = out.glide >= 0.3 ? 'gliding bass line' : 'bass line';
    out.zhSoft = out.glide >= 0.3 ? '带滑音的低音线' : '低音线';
    return out;
  }

  // ---------- 打击乐细节 ----------

  /** 每小节 meter×4 格，三路（底鼓 / 军鼓 / 踩镲）各按自己的 95 分位归一，和 listen.js 的鼓型一致 */
  function drumBars(env) {
    var A = env.A, bars = env.bars, grid = env.grid, meter = env.meter;
    if (!A || !grid) return null;
    var lanes = ['kick', 'snare', 'hat'], raw = { kick: [], snare: [], hat: [] }, scale = {};
    bars.forEach(function (bar, i) {
      var ts = stepTimes(grid[i], meter, 4);
      lanes.forEach(function (k) { raw[k].push(ts.map(function (t) { return maxNear(A[k], A, t, 2); })); });
    });
    lanes.forEach(function (k) {
      var all = [];
      raw[k].forEach(function (row) { row.forEach(function (v) { all.push(v); }); });
      scale[k] = percentile(all, 0.95) || 1;
      raw[k] = raw[k].map(function (row) { return row.map(function (v) { return Math.min(1.5, v / scale[k]); }); });
    });
    var act = bars.map(function (_, i) { return (mean(raw.kick[i]) + mean(raw.snare[i]) + mean(raw.hat[i])) / 3; });
    var ref = percentile(act, 0.8) || 1;
    return { rows: raw, act: act.map(function (a) { return a / ref; }), steps: meter * 4 };
  }

  /**
   * 拍手还是军鼓：在反拍的军鼓位置上，把 1 kHz 以上的包络（0.6 ms 平滑）放大看前 40 ms：
   * 拍手是好几层噪声一下一下地叠（间隔 6 ms 以上、中间凹到三成五以下），军鼓是一下起音然后衰减。
   * 判得很严：真实混音里压缩、混响会把凹口填平，宁可漏掉拍手也不把军鼓说成拍手。
   */
  function clapScore(env, DB) {
    var A = env.A, ctx = env.ctx, pat = ctx.pattern, mono = env.mono, bars = env.bars, grid = env.grid, meter = env.meter;
    if (!A || !pat || !pat.grid || !grid || !DB) return null;
    var g = pat.grid.snare || [], steps = [];
    if (pat.backbeat && meter === 4) steps = [4, 12];
    else if (pat.halfTime && meter === 4) steps = [8];
    else {
      var idx = g.map(function (v, i) { return i; }).filter(function (i) { return g[i] >= 0.5; }).sort(function (a, b) { return g[b] - g[a]; });
      steps = idx.slice(0, 2);
    }
    if (!steps.length) return null;
    var sRef = percentile(A.snare, 0.95), hits = [];
    bars.forEach(function (bar, i) {
      if (DB.act[i] < 0.35) return;
      var ts = stepTimes(grid[i], meter, 4);
      steps.forEach(function (s) {
        if (s >= ts.length) return;
        var c = Math.round(frameOf(A, ts[s])), best = -1, bv = 0;
        for (var f = Math.max(0, c - 3); f <= Math.min(A.n - 1, c + 3); f++) if (A.snare[f] > bv) { bv = A.snare[f]; best = f; }
        if (best >= 0 && bv >= 0.4 * sRef) hits.push(A.t0 + best / A.fps);
      });
    });
    if (hits.length < 8) return null;
    var stride = Math.max(1, Math.floor(hits.length / 48)), counts = [];
    var hp = highpass(SR, 1200), pre = Math.round(0.01 * SR), sm = Math.exp(-1 / (0.001 * SR));
    for (var h = 0; h < hits.length; h += stride) {
      var a = Math.round((hits[h] - 0.04) * SR), b = Math.round((hits[h] + 0.07) * SR);
      if (a - pre < 0 || b > mono.length) continue;
      var y = biquad(biquadInto(mono, a - pre, b, hp, new Float32Array(b - a + pre)), hp);
      var e = 0, env2 = [], step = Math.round(0.0005 * SR), mxv = 0, cur = 0, cn = 0;
      for (var i2 = 0; i2 < y.length; i2++) {
        e = sm * e + (1 - sm) * Math.abs(y[i2]);
        if (i2 < pre) continue;
        cur = Math.max(cur, e); cn++;
        if (cn === step) { env2.push(cur); if (cur > mxv) mxv = cur; cur = 0; cn = 0; }
      }
      if (mxv <= 0) continue;
      var on = 0;
      while (on < env2.length && env2[on] < 0.25 * mxv) on++;
      var end = Math.min(env2.length - 1, on + 80), pks = [];
      for (var j = on + 1; j < end; j++) {
        if (env2[j] >= 0.3 * mxv && env2[j] >= env2[j - 1] && env2[j] > env2[j + 1] && env2[j] >= (env2[j - 2] || 0) && env2[j] >= (env2[j + 2] || 0)) pks.push(j);
      }
      // 相邻两个峰：间隔 ≥ 6 ms（12 格），中间的凹口低于两峰中较小者的 35%（混响、压缩下的军鼓尾巴也会起伏，但凹不下去）
      var kept = [];
      pks.forEach(function (p) {
        if (!kept.length) { kept.push(p); return; }
        var q = kept[kept.length - 1];
        var dip = Infinity;
        for (var z = q; z <= p; z++) if (env2[z] < dip) dip = env2[z];
        if (p - q >= 12 && dip <= 0.35 * Math.min(env2[p], env2[q])) kept.push(p);
        else if (env2[p] > env2[q]) kept[kept.length - 1] = p;
      });
      counts.push(kept.length);
    }
    if (counts.length < 6) return null;
    var multi = counts.filter(function (c) { return c >= 3; }).length / counts.length;
    return { score: r2(multi), hits: counts.length, medBursts: median(counts) };
  }

  /**
   * 镲片：段落开头 5 kHz 以上的能量（线性功率按窗口平均，踩镲的一下一下被平均掉）突然抬高，
   * 之后一两秒一路往下掉（镲片的长尾），而不是在新的高度上撑住（那只是新段落的踩镲更响）。
   */
  function crashAt(env, ts, te) {
    var BS = env.BS, E = BS.E, nb = BS.nb;
    function win(band, a, b) {
      var fa = Math.max(0, Math.ceil(frameOf(BS, a))), fb = Math.min(BS.n, Math.ceil(frameOf(BS, b))), s = 0, c = 0;
      for (var f = fa; f < fb; f++) { for (var q = 0; q < band.length; q++) s += Math.pow(10, E[f * nb + band[q]] / 10); c++; }
      return c ? db(s / c) : null;
    }
    if (te - ts < 2.8 || ts < 1.3) return null;
    var HF = [5, 6], MD = [2];
    var pre = win(HF, ts - 1.2, ts - 0.15), atk = win(HF, ts - 0.03, ts + 0.3), mid = win(HF, ts + 0.4, ts + 0.9), late = win(HF, ts + 1.6, Math.min(te, ts + 2.6));
    var mPre = win(MD, ts - 1.2, ts - 0.15), mAtk = win(MD, ts - 0.03, ts + 0.3);
    if (pre === null || atk === null || mid === null || late === null || mPre === null || mAtk === null) return null;
    var jump = atk - pre, fall = atk - late, tail = mid - late, rel = jump - (mAtk - mPre);
    return { yes: jump >= 4 && fall >= 4 && tail >= 1.5 && atk - mid >= 1 && rel >= 2, jump: r1(jump), fall: r1(fall), tail: r1(tail), rel: r1(rel) };
  }

  /** 加花：段落最后一小节的后半，鼓点比这一段平常的同一位置多出两下以上，或者整个变了样 */
  function fillAt(DB, s, meter) {
    var lb = s.b1 - 1;
    if (!DB || lb < 1 || lb >= DB.act.length || DB.act[lb] < 0.35) return null;
    var refBars = [];
    for (var b = Math.max(s.b0, lb - 8); b < lb; b++) if (DB.act[b] >= 0.35) refBars.push(b);
    if (refBars.length < 2) return null;
    var st = DB.steps, h0 = st >> 1, hitsLast = 0, hitsRef = 0, devN = 0, devD = 0;
    for (var p = h0; p < st; p++) {
      var hl = Math.max(DB.rows.kick[lb][p], DB.rows.snare[lb][p]) >= 0.5 ? 1 : 0, hr = 0;
      refBars.forEach(function (rb) { hr += Math.max(DB.rows.kick[rb][p], DB.rows.snare[rb][p]) >= 0.5 ? 1 : 0; });
      hitsLast += hl; hitsRef += hr / refBars.length;
      ['kick', 'snare', 'hat'].forEach(function (k) {
        var ref = 0;
        refBars.forEach(function (rb) { ref += DB.rows[k][rb][p]; });
        ref /= refBars.length;
        devN += Math.abs(DB.rows[k][lb][p] - ref); devD += ref;
      });
    }
    var dev = devD > 0 ? devN / devD : 0;
    return { yes: hitsLast >= hitsRef + 2 || (dev >= 0.8 && hitsLast >= hitsRef + 1), more: r1(hitsLast - hitsRef), dev: r2(dev) };
  }

  /** 踩镲滚奏：踩镲起音连着 4 下以上、间隔一样、比十六分音符还密（三连音十六分、三十二分） */
  function hatRolls(env, DB) {
    var A = env.A, bars = env.bars, grid = env.grid, meter = env.meter;
    if (!A || !grid || !DB) return null;
    // 踩镲起音：98 分位的一半以上，并且比前后 2–3 帧的谷高 2.5 倍（噪声的起伏、混响尾巴不算）
    var thr = 0.5 * percentile(A.hat, 0.98), sRef = percentile(A.snare, 0.95), on = [];
    for (var f = 3; f < A.n - 3; f++) {
      var v = A.hat[f];
      if (v < thr || v < A.hat[f - 1] || v <= A.hat[f + 1] || v < A.hat[f - 2] || v < A.hat[f + 2]) continue;
      if (v >= 2.5 * Math.min(A.hat[f - 3], A.hat[f - 2], A.hat[f + 2], A.hat[f + 3])) on.push(f);
    }
    var runs = 0, runBars = {}, i = 0;
    while (i < on.length) {
      var t = A.t0 + on[i] / A.fps, bi = barIndexAt(bars, t);
      if (bi < 0 || DB.act[bi] < 0.35) { i++; continue; }
      var g = grid[bi], step16 = (g.beatT[meter] - g.beatT[0]) / (meter * 4);
      var j = i + 1, ioi0 = null;
      while (j < on.length) {
        var ioi = (on[j] - on[j - 1]) / A.fps;
        if (ioi < 0.025 || ioi > 0.72 * step16) break;
        if (ioi0 !== null && Math.abs(ioi - ioi0) > 0.25 * ioi0 + 0.6 / A.fps) break;
        if (ioi0 === null) ioi0 = ioi;
        j++;
      }
      var len = j - i;
      if (len >= 4) {
        var sn = 0;
        for (var q = i; q < j; q++) if (A.snare[on[q]] >= 0.5 * sRef) sn++;
        if (sn < len / 2) { runs++; runBars[bi] = 1; }
        i = j;
      } else i++;
    }
    var nb = Object.keys(runBars).length;
    return { yes: runs >= 3 && nb >= 2, runs: runs, bars: nb };
  }

  // ---------- 判定 ----------

  var LAYER_TEXT = {
    piano: { en: 'piano', zh: '钢琴', enSoft: 'struck keys', zhSoft: '击弦键盘音色', role: 'chords' },
    distorted_guitar: { en: 'distorted electric guitars', zh: '失真电吉他', enSoft: 'saturated, distorted midrange', zhSoft: '失真饱和的中频音色', role: 'riff' },
    pad: { en: 'sustained pads', zh: '持续铺底的 Pad', enSoft: 'sustained chordal bed', zhSoft: '持续的和声铺底', role: 'pad' },
    synth_lead: { en: 'synth lead', zh: '合成器主音', enSoft: 'steady-pitched lead line', zhSoft: '音高很平的领奏线', role: 'lead' }
  };

  function pct(x) { return Math.round(x * 100) + '%'; }

  /**
   * 主旋律长音（≥ 0.3 s）在和声谱上的样子：基频或二次谐波那一格（±1 格取大）的电平，
   * sustained = 后 25% 比前 25% 掉得不到 6 dB 的比例（钢琴、古筝的旋律一半以上会掉），
   * still = 中间 50% 的电平标准差不到 1.5 dB 的比例（合成器；手风琴的簧片拍频、人声、弓弦都会起伏）
   */
  function leadShape(env, notes) {
    var SP = env.SP, S = SP.S, NB = SP.NB, tune = Math.pow(2, (env.tuning || 0) / 1200), n = 0, sus = 0, still = 0;
    notes.forEach(function (nt) {
      if (!(nt.t1 - nt.t0 >= 0.3) || typeof nt.midi !== 'number') return;
      var f = 440 * Math.pow(2, (nt.midi - 69) / 12) * tune;
      var fa = Math.round(frameOf(SP, nt.t0)), fb = Math.round(frameOf(SP, nt.t1));
      if (fa < 1 || fb >= SP.n || fb - fa < 10) return;
      var lv = [];
      for (var fr = fa; fr <= fb; fr++) {
        var best = -200;
        for (var h = 1; h <= 2; h++) {
          var k = Math.round(h * f / HBIN);
          if (k < 1 || k + 1 >= NB) continue;
          var r0 = fr * NB;
          best = Math.max(best, S[r0 + k - 1], S[r0 + k], S[r0 + k + 1]);
        }
        lv.push(best);
      }
      var L = lv.length, q = Math.max(2, Math.floor(L / 4));
      var drop = median(lv.slice(L - 1 - q, L - 1)) - median(lv.slice(1, 1 + q));
      var mid = lv.slice(Math.floor(L / 4), Math.ceil(3 * L / 4)), m = mean(mid), v = 0;
      mid.forEach(function (x) { v += (x - m) * (x - m); });
      n++;
      if (drop >= -6) sus++;
      if (Math.sqrt(v / mid.length) <= 1.5) still++;
    });
    return { n: n, sustained: n ? sus / n : 0, still: n ? still / n : 0 };
  }

  /**
   * 方波的三、五次谐波约比基频低 9.5、14 dB，二、四次很弱。混音中先收紧基频范围，
   * 再要求两个奇次分音突出于周围的谱底，排除噪声、正弦、锯齿波和低音的高次泛音。
   * 只描述音色；谐波不能证明具体合成器、游戏机或采样位深。
   */
  function chipLead(env) {
    var SP = env.SP, S = SP.S, NB = SP.NB, tune = env.tuning / 100;
    var ref = Math.max(-85, percentile(SP.fmax, 0.9) - 23), notes = [], last;
    function peak(row, hz, radius) {
      var k = Math.round(hz / HBIN), rad = radius || Math.max(1, Math.round(0.01 * hz / HBIN)), v = -200;
      for (var j = k - rad; j <= k + rad; j++) v = Math.max(v, S[row + j]);
      return v;
    }
    function prominence(row, hz, level) {
      return level - 0.5 * (peak(row, hz - 75, 2) + peak(row, hz + 75, 2));
    }
    for (var t = 0; t < SP.n; t++) {
      if (SP.fmax[t] < ref) continue;
      var row = t * NB, best = null;
      for (var k = Math.ceil(270 / HBIN); k < 900 / HBIN; k++) {
        var v = S[row + k], l = S[row + k - 1], r = S[row + k + 1];
        if (v < SP.fmax[t] - 12 || v < l || v <= r) continue;
        var midi = midiOf((k + 0.5 * (l - r) / (l + r - 2 * v)) * HBIN) - tune;
        var m = Math.round(midi), cents = 100 * Math.abs(midi - m);
        if (cents > 33) continue;
        var f = 440 * Math.pow(2, (m + tune - 69) / 12);
        // 方波低音自身的奇次分音也会组成一列奇次峰，排除基频明显更强的子谐波。
        if (peak(row, 0.5 * f) > v - 4 || peak(row, f / 3) > v + 5 ||
            peak(row, f / 5) > v + 9 || peak(row, f / 7) > v + 12) continue;
        var h3 = peak(row, 3 * f), h5 = peak(row, 5 * f);
        if (v - h3 < 0 || v - h3 > 17 || v - h5 < 2 || v - h5 > 22) continue;
        var h2 = peak(row, 2 * f), h4 = peak(row, 4 * f);
        var gap = (h3 + h5 - h2 - h4) / 2, margin = (h3 + h5) / 2 - Math.max(h2, h4);
        if (gap < 7 || margin < 1) continue;
        var prom = (prominence(row, 3 * f, h3) + prominence(row, 5 * f, h5)) / 2;
        if (prom < 7) continue;
        var score = gap + 0.5 * (prom - Math.abs(v - h3 - 9.5) - Math.abs(v - h5 - 14));
        if (!best || score > best.score) best = { m: m, score: score, gap: gap, cents: cents, level: v, strong: gap >= 10 && margin >= 4 && prom >= 10 };
      }
      if (!best) continue;
      // 一帧只认一个音，允许中间缺一帧。短暂撞上谐波的单帧、持续长音均不作为短句证据。
      if (!last || last.m !== best.m || t - last.end > 2) {
        last = { m: best.m, start: t, frames: 0, strong: 0, cents: 0, gap: 0, level: -200 };
        notes.push(last);
      }
      last.end = t; last.frames++; last.gap += best.gap; last.cents += best.cents;
      last.level = Math.max(last.level, best.level);
      if (best.strong) last.strong++;
    }
    var bars = env.bars.map(function () { return { notes: [], strong: 0, frames: 0 }; });
    notes.forEach(function (q) {
      if (q.frames < 2 || q.end - q.start > SP.fps * 0.4) return;
      var ts = SP.t0 + (q.start + q.end) / (2 * SP.fps), i = barIndexAt(env.bars, ts);
      if (i < 0) return;
      var bar = env.bars[i], b = bars[i];
      q.pos = (ts - bar.t0) / (bar.t1 - bar.t0);
      b.notes.push(q); b.frames += q.frames; b.strong += q.strong;
    });
    var active = bars.map(function (b) { return b.notes.length >= 2 && b.frames >= 5 && b.strong >= 1; });
    var gaps = [], centsAll = [], pitches = {}, nBars = 0, gated = 0;
    var perBar = bars.map(function (b, i) {
      if (!active[i] || !(active[i - 1] || active[i + 1])) return 0;
      nBars++;
      b.notes.forEach(function (q) {
        gaps.push(q.gap / q.frames); centsAll.push(q.cents / q.frames); pitches[q.m] = true;
        // 鼓或人声遮住部分泛音时，长音也会被切成短片段。另查基频前后约 140 ms 是否各有一次低谷。
        var f = 440 * Math.pow(2, (q.m + tune - 69) / 12), before = false, after = false;
        for (var d = 1; d <= 6; d++) {
          if (q.start >= d && peak((q.start - d) * NB, f) < q.level - 6) before = true;
          if (q.end + d < SP.n && peak((q.end + d) * NB, f) < q.level - 6) after = true;
        }
        if (before && after) gated++;
      });
      return r2(clamp((b.frames + b.strong) / 12, 0, 1));
    });
    if (nBars < 3 || gaps.length < 10 || gated < gaps.length * 0.5 || Object.keys(pitches).length < 3 || median(centsAll) > 13) return null;
    var gapDb = r1(median(gaps));
    if (gapDb < 9) return null;
    return {
      conf: r2(clamp(0.65 + 0.02 * (nBars - 3) + 0.01 * (gapDb - 9), 0.65, 0.88)),
      why: nBars + ' 个小节中有 ' + gaps.length + ' 个音高分明的短音，三、五次谐波平均电平比二、四次高 ' +
        gapDb + ' dB（逐音中位数），听感接近方波合成器',
      perBar: perBar, matches: env.hasGrid ? chipMatches(bars, perBar) : [],
      evidence: { bars: nBars, notes: gaps.length, pitches: Object.keys(pitches).length, oddGapDb: gapDb, gated: gated }
    };
  }

  // 比较四小节短句。音高和小节内位置都要接近，逐音一对一匹配，避免只凭音色相同就说旋律回归。
  function chipMatches(bars, perBar) {
    var windows = [], matches = [];
    for (var i = 0; i + 4 <= bars.length; i++) {
      if (perBar[i] < 0.5) continue;
      var notes = [], count = 0;
      for (var j = 0; j < 4; j++) {
        if (perBar[i + j] < 0.5) continue;
        count++;
        bars[i + j].notes.forEach(function (q) { notes.push({ m: q.m, t: j + q.pos }); });
      }
      if (count >= 3 && notes.length >= 7) windows.push({ start: i, notes: notes });
    }
    // 长录音限制回看数量，保留开头的候选来找相隔很远的回归。
    windows.forEach(function (b, bi) {
      for (var ai = 0; ai < bi; ai++) {
        if (ai >= 4 && ai < bi - 64) ai = bi - 64;
        var a = windows[ai];
        if (b.start - a.start < 4) break;
        var pos = 0, hits = 0, pitches = {};
        a.notes.forEach(function (q) {
          while (pos < b.notes.length && b.notes[pos].t < q.t - 0.04) pos++;
          for (var k = pos; k < b.notes.length && b.notes[k].t <= q.t + 0.04; k++) {
            if (q.m !== b.notes[k].m) continue;
            hits++; pitches[q.m] = true; pos = k + 1; break;
          }
        });
        var score = 2 * hits / (a.notes.length + b.notes.length);
        if (hits >= 7 && score >= 0.55 && Object.keys(pitches).length >= 3) matches.push({ a: a.start, b: b.start, score: r2(score) });
      }
    });
    return matches.sort(function (a, b) { return b.score - a.score; }).slice(0, 64);
  }

  function detect(env) {
    var ctx = env.ctx, bars = env.bars, nBar = bars.length, SP = env.SP;
    var layers = [], perBar = {};
    function shareOf(arr) { var c = 0; arr.forEach(function (v) { if (v >= 0.5) c++; }); return arr.length ? c / arr.length : 0; }
    function add(id, conf, act, why, evidence) {
      if (conf < 0.45) return;
      var tx = LAYER_TEXT[id];
      var a = act.map(function (v) { return r2(clamp(v, 0, 1)); });
      perBar[id] = a;
      layers.push({ id: id, en: tx.en, zh: tx.zh, enSoft: tx.enSoft, zhSoft: tx.zhSoft, role: tx.role, conf: r2(conf), share: r2(shareOf(a)), why: why, evidence: evidence });
    }

    // 每小节的新鲜和声起音密度（击弦 / 拨弦类乐器在哪些小节弹）
    var onsetAct = new Float64Array(nBar);
    env.clusters.forEach(function (c) {
      var strong = c.notes.some(function (e) { return e.lv >= SP.fmax[e.tp] - 15; });
      if (!strong) return;
      var bi = barIndexAt(bars, SP.t0 + c.t / SP.fps);
      if (bi >= 0) onsetAct[bi] += 1;
    });
    var oRef = percentile(onsetAct, 0.9) || 1;
    var onsetNorm = Array.prototype.map.call(onsetAct, function (v) { return clamp(v / oRef, 0, 1); });

    // 失真吉他
    var dist = distortionBars(env), distAct = dist.map(function (d) { return d.act; });
    var dShare = shareOf(distAct), dFlat = median(dist.filter(function (d) { return d.act >= 0.5; }).map(function (d) { return d.flat; })),
        dCliff = median(dist.filter(function (d) { return d.act >= 0.5; }).map(function (d) { return d.cliff; }));
    var distN = distAct.filter(function (v) { return v >= 0.5; }).length;
    // 整首要有四分之一以上的小节够格：只在零星几个小节冒头的（Trance 的超级锯齿、Techno 的噪声合成器）不算
    var distConf = distN >= 8 && dShare >= 0.25 ? clamp(0.6 + 0.5 * (dShare - 0.25), 0, 0.9) : 0;
    var riff = guitarRiff(env, dist);
    if (riff) {
      var ge = riff.evidence;
      distAct = riff.act;
      ge.share = r2(shareOf(distAct));
      ge.bars = distAct.filter(function (v) { return v >= 0.5; }).length;
      var riffConf = clamp(0.65 + 0.01 * Math.min(ge.mutedHits - 5, 6) + 0.005 * Math.min(ge.openBars - 4, 12), 0.65, 0.77);
      add('distorted_guitar', Math.max(distConf, riffConf), distAct,
        ge.mutedBars + ' 个小节有 ' + ge.mutedHits + ' 次短促闷音，约 0.1 秒内上中频掉了至少 10 dB，低音仍在。' +
        ge.openBars + ' 个小节有持续的五度和弦，700 Hz–3.2 kHz 相对低音抬高 ' + ge.midLiftDb +
        ' dB。两处都有根音、五度、八度和互调分音，符合过载电吉他的特征', ge);
    } else if (distConf >= 0.45) {
      add('distorted_guitar', distConf, distAct,
        pct(dShare) + ' 的小节中频（400 Hz–3 kHz）的持续部分平坦度 ' + r2(dFlat) + '（干净的琴和人声在 0.1 以下），8 kHz 以上比 1.5–3 kHz 低 ' + Math.round(-dCliff) + ' dB：谐波之间被失真填满，高频是音箱式的断崖',
        { bars: distN, share: r2(dShare), flatness: r2(dFlat), cliffDb: r1(dCliff) });
    }

    // 钢琴（非谐和）
    var inh = inharmonicity(env.clusters);
    var pianoConf = 0;
    if (inh.n >= 30 && inh.diff >= 0.3) pianoConf = clamp(0.5 + 0.8 * (inh.diff - 0.3), 0, 0.9);
    if (dShare >= 0.3) pianoConf = Math.min(pianoConf, 0.5); // 失真的墙里分音读不准
    if (pianoConf >= 0.45) {
      add('piano', pianoConf, onsetNorm,
        '同一时刻起音的分音被拉宽：' + inh.n + ' 个音里 ' + pct(inh.hi) + ' 的非谐和系数 B 超过 1.5×10⁻⁴（中位 ' + r1(inh.med * 1e4) + '×10⁻⁴），只有 ' + pct(inh.lo) + ' 接近整数倍：钢琴琴弦的特征',
        { notes: inh.n, stretched: r2(inh.hi), harmonic: r2(inh.lo), medianB: r3(inh.med * 1e4) });
    }

    // 低音先听：有单独的贝斯，铺底叠起伏的时候要躲开它的泛音
    env.pianoConf = pianoConf;
    var bass = bassAnalysis(env);

    // 铺底
    var pads = padBars(env, bass.kind !== 'none' ? env.bassLine || env.bnotes : null), padAct = pads.map(function (p, i) { return distAct[i] >= 0.5 ? 0 : p.act; });
    var padN = pads.filter(function (p, i) { return p.pcs >= 3 && distAct[i] < 0.5; }).length, padShare = nBar ? padN / nBar : 0;
    // 真实曲目里拨弦吉他踩着延音也能凑到两成多的小节（原声吉他 0.24），所以要三成以上才报
    var padConf = padN >= 8 && padShare >= 0.3 ? clamp(0.5 + (padShare - 0.3), 0, 0.9) : 0;
    if (padConf >= 0.45) {
      add('pad', padConf, padAct,
        pct(padShare) + ' 的小节里有 3 个以上的音级从头撑到尾：后 30% 和前 30% 的电平差不到 3 dB，没有击弦、拨弦那种衰减',
        { bars: padN, share: r2(padShare) });
    }

    // 合成器主音（要 melody）：音高平、没有颤音滑音只说明是“固定音高”的乐器（钢琴、古筝、手风琴也是），
    // 还要长音撑得住（击弦、拨弦的旋律会衰减），才报“音高很平的领奏线”；长音的电平也几乎不动（合成器的包络是死的）才敢说合成器
    var mel = ctx.melody;
    if (mel && mel.present && Array.isArray(mel.notes) && mel.notes.length >= 20) {
      var steady = fin(mel.steady, 0), vib = mel.vibrato ? fin(mel.vibrato.share, 0) : 0, gl = fin(mel.glide, 0), vl = fin(mel.vocalLike, 0);
      var shp = leadShape(env, mel.notes);
      var leadConf = steady >= 0.6 && vib < 0.15 && gl < 0.15 && shp.n >= 12 && shp.sustained >= 0.8 && pianoConf < 0.45 ?
        clamp(0.45 + 0.6 * (steady - 0.6) + 0.5 * (0.15 - vib) - 0.3 * vl, 0, 0.85) : 0;
      if (shp.still < 0.6) leadConf = Math.min(leadConf, 0.6);
      if (leadConf >= 0.45) {
        var la = bars.map(function (bar) {
          var v = 0;
          mel.notes.forEach(function (nt) { var ov = Math.min(nt.t1, bar.t1) - Math.max(nt.t0, bar.t0); if (ov > 0) v += ov; });
          return clamp(2 * v / Math.max(0.1, bar.t1 - bar.t0), 0, 1);
        });
        add('synth_lead', leadConf, la,
          '主旋律 ' + pct(steady) + ' 的长音音高抖动不到 8 音分，颤音只占 ' + pct(vib) + '、滑音 ' + pct(gl) + '；' + shp.n + ' 个长音里 ' + pct(shp.sustained) + ' 从头到尾掉不到 6 dB' +
            (shp.still >= 0.6 ? '，' + pct(shp.still) + ' 的电平起伏不到 1.5 dB：包络是死的，像合成器' : '：音高平、撑得住的领奏'),
          { steady: r2(steady), vibrato: r2(vib), glide: r2(gl), vocalLike: r2(vl), longNotes: shp.n, sustained: r2(shp.sustained), still: r2(shp.still) });
      }
    }
    layers.sort(function (a, b) { return b.conf - a.conf; });

    // 打击乐
    var DB = drumBars(env), secs = ctx.sections || [];
    var drums = !!ctx.pattern && !!DB;
    var perc = { clap: null, crash: null, fills: null, rolls: null, perSection: secs.map(function () { return { crashIn: false, fillOut: false }; }), why: {}, evidence: {} };
    if (drums) {
      var cs = clapScore(env, DB);
      if (cs) {
        perc.clap = cs.score; perc.evidence.clap = cs;
        perc.why.clap = '反拍上 ' + cs.hits + ' 下军鼓位的击打里，' + pct(cs.score) + ' 在 40 ms 内有 3 次以上分开的噪声爆发（中位 ' + cs.medBursts + ' 次）' + (cs.score >= 0.5 ? '：拍手' : '：单次起音，更像军鼓');
      }
      var nCr = 0, dCr = 0, nFi = 0, dFi = 0, crEv = [], fiEv = [];
      secs.forEach(function (s, i) {
        if (i >= 1) {
          var c = crashAt(env, s.start, s.end);
          if (c) { dCr++; crEv.push(c); if (c.yes) { nCr++; perc.perSection[i].crashIn = true; } }
        }
        if (i + 1 < secs.length && typeof s.b0 === 'number' && typeof s.b1 === 'number') {
          var fl = fillAt(DB, s, env.meter);
          if (fl) { dFi++; fiEv.push(fl); if (fl.yes) { nFi++; perc.perSection[i].fillOut = true; } }
        }
      });
      var crYes = crEv.filter(function (c) { return c.yes; }), fiYes = fiEv.filter(function (c) { return c.yes; });
      if (dCr) {
        perc.crash = r2(nCr / dCr);
        perc.why.crash = dCr + ' 个段落开头里 ' + nCr + ' 个有镲片' + (crYes.length ? '：5 kHz 以上比前一秒抬高 ' + Math.round(median(crYes.map(function (c) { return c.jump; }))) + ' dB（中位，比中频抬得多），两秒内落回 ' + Math.round(median(crYes.map(function (c) { return c.fall; }))) + ' dB' : '（要 5 kHz 以上突然抬高 4 dB 以上、两秒内落回 4 dB 以上）');
      }
      if (dFi) {
        perc.fills = r2(nFi / dFi);
        perc.why.fills = dFi + ' 个有鼓的段落结尾里 ' + nFi + ' 个加了花' + (fiYes.length ? '：最后半小节的底鼓 / 军鼓比这一段平时多 ' + r1(median(fiYes.map(function (c) { return c.more; }))) + ' 下（中位），或者鼓型整个变了样' : '（要最后半小节的鼓点比平时多两下以上，或者整个变了样）');
      }
      perc.evidence.crash = crEv; perc.evidence.fills = fiEv;
      var rl = hatRolls(env, DB);
      if (rl) {
        perc.rolls = rl.yes; perc.evidence.rolls = rl;
        perc.why.rolls = rl.yes ? rl.runs + ' 处踩镲连打 4 下以上、比十六分音符还密（分布在 ' + rl.bars + ' 个小节）：滚奏' : '没有比十六分音符更密的踩镲连打';
      }
    }

    return {
      layers: layers, perBar: perBar, bass: bass, perc: perc, chip: chipLead(env) || undefined,
      _evidence: { inharm: { n: inh.n, hi: r2(inh.hi), lo: r2(inh.lo), diff: r2(inh.diff), med: r3(inh.med * 1e4) },
        dist: { share: r2(dShare), bars: distN, flat: r2(dFlat), cliff: r1(dCliff), flatAll: r2(median(dist.map(function (d) { return d.flat; }).filter(function (v) { return v !== null; }))), cliffAll: r1(median(dist.map(function (d) { return d.cliff; }).filter(function (v) { return v !== null; }))) },
        pad: { bars: padN, share: r2(padShare) } }
    };
  }

  function emptyResult(nSec, why) {
    var ps = [];
    for (var i = 0; i < (nSec || 0); i++) ps.push({ crashIn: false, fillOut: false });
    return {
      layers: [], perBar: {},
      bass: { kind: 'none', en: null, zh: null, enSoft: null, zhSoft: null, conf: 0, why: why === 'short' ? '音频太短，没听低音' : why === 'silence' ? '没有声音' : '没有听到稳定的低音线',
        glide: 0, roots: null, walking: null, pedal: false, lo: null, hi: null, evidence: {} },
      perc: { clap: null, crash: null, fills: null, rolls: null, perSection: ps, why: {} }
    };
  }

  /** 输出里不许有 NaN / Infinity：递归换成 null（类型化数组不进输出） */
  function clean(o) {
    if (typeof o === 'number') return isFinite(o) ? o : null;
    if (Array.isArray(o)) return o.map(clean);
    if (o && typeof o === 'object' && !ArrayBuffer.isView(o)) {
      var out = {};
      Object.keys(o).forEach(function (k) { if (k.charAt(0) !== '_') out[k] = clean(o[k]); else out[k] = o[k]; });
      return out;
    }
    return o;
  }

  async function analyze(input, ctx, onProgress, opts) {
    ctx = ctx || {};
    var nSec = ctx.sections ? ctx.sections.length : 0;
    try {
      return clean(await run(input, ctx, onProgress, opts));
    } catch (e) {
      var o = emptyResult(nSec);
      o._error = String(e && e.stack || e);
      return o;
    }
  }

  var api = {
    analyze: analyze,
    _internals: { powerFrame: powerFrame, powerFrameR: powerFrameR, tables: tables, rtables: rtables, harmSpec: harmSpec, harmEvents: harmEvents, clusterEvents: clusterEvents, bassTrack: bassTrack, bassNotes: bassNotes, chordRoot: chordRoot, decimate: decimate,
      inharmonicity: inharmonicity, distortionBars: distortionBars, padBars: padBars, bassAnalysis: bassAnalysis }
  };
  root.TheOne = root.TheOne || {};
  root.TheOne.timbre = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
