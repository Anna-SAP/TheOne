/*
 * THE ONE — Song2Prompt 空间与时间处理听写
 *
 * listen.js 量节拍、鼓型、和声、段落；melody.js 听主旋律；timbre.js 听是什么乐器。
 * 这里回答“声音被怎么处理、在时间上怎么安排”：
 *   空间       混响有多长（盲估衰减时间）、有多湿；有没有跟速度同步的回声；不同声部的声场宽度
 *   质感       安静处的底噪（嘶声）、不在节拍格子上的细碎爆点（黑胶噼啪）、高频被截掉的 lo-fi 顶端
 *              （磁带式的音高晃动 wobble 还没有可靠的测法，固定报 null）
 *   时间       滤波扫频、段落前的上升音效、段落前的断点 / 急停、开头怎么进、结尾怎么收
 *   每段       各频段 / 持续音 / 打击乐的电平、宽度、明暗、起音密度
 *
 * 只认测量：每一项都给出带数字的中文依据；证据不够就报 null / 空，不猜。
 *
 * 混响读数的限度（合成验证过）：稀疏的干声 + 指数噪声混响，RT 0.4 / 1.2 / 2.5 秒读成 0.39 / 1.15–1.19 / 2.38–2.46；
 * 密集编曲里尾巴只露出 8–10 dB 就被下一个音盖住，读到的是前段衰减，会读短（2.5 秒的混响读成 0.7–0.8 秒），
 * 这时 lowerBound = true。乐器自己的收尾也会读成 0.5 秒左右的“房间”，所以非干声的类型要立体声旁证
 * （尾巴的侧声道占比比原声高 5 个百分点以上）；单声道只在尾巴露得够长时才下结论。
 * 只做测量，不依赖 DOM，浏览器和 Node 都能跑，不联网。
 */
(function (root) {
  'use strict';

  var SR = 22050;

  // ---------- 小工具 ----------

  function tick() {
    return new Promise(function (resolve) {
      if (typeof setImmediate === 'function') setImmediate(resolve);
      else setTimeout(resolve, 0);
    });
  }
  function mod(a, m) { return ((a % m) + m) % m; }
  function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }
  function fin(x, d) { return typeof x === 'number' && isFinite(x) ? x : d; }
  function r1(x) { return Math.round(x * 10) / 10; }
  function r2(x) { return Math.round(x * 100) / 100; }
  function r3(x) { return Math.round(x * 1000) / 1000; }
  function db(p) { return 10 * Math.log10(p + 1e-12); }
  function mean(arr) { var s = 0; for (var i = 0; i < arr.length; i++) s += arr[i]; return arr.length ? s / arr.length : 0; }
  function percentile(arr, p) {
    if (!arr.length) return 0;
    var a = Array.prototype.slice.call(arr).sort(function (x, y) { return x - y; });
    var i = (a.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
    return a[lo] + (a[hi] - a[lo]) * (i - lo);
  }
  function median(arr) { return percentile(arr, 0.5); }
  /** 最小二乘直线：y = k·x + c，返回 {k, c, r2} */
  function linfit(xs, ys) {
    var n = xs.length;
    if (n < 2) return { k: 0, c: n ? ys[0] : 0, r2: 0 };
    var sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0;
    for (var i = 0; i < n; i++) { sx += xs[i]; sy += ys[i]; sxx += xs[i] * xs[i]; sxy += xs[i] * ys[i]; syy += ys[i] * ys[i]; }
    var vx = n * sxx - sx * sx, vy = n * syy - sy * sy, cv = n * sxy - sx * sy;
    var k = vx > 0 ? cv / vx : 0;
    return { k: k, c: (sy - k * sx) / n, r2: vx > 0 && vy > 0 ? cv * cv / (vx * vy) : 0 };
  }

  // ---------- FFT ----------

  var fftCache = {};
  function tables(n) {
    if (fftCache[n]) return fftCache[n];
    var bits = Math.round(Math.log2(n));
    var rev = new Uint32Array(n), win = new Float64Array(n), tw = [];
    for (var i = 0; i < n; i++) {
      var r = 0;
      for (var b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
      rev[i] = r;
    }
    // 每一级自己的旋转因子连续存放（前两级是 ±1、±i，直接展开）
    for (var size = 8; size <= n; size <<= 1) {
      var h = size >> 1, c = new Float64Array(h), s = new Float64Array(h);
      for (var k = 0; k < h; k++) { c[k] = Math.cos(2 * Math.PI * k / size); s[k] = Math.sin(2 * Math.PI * k / size); }
      tw.push([c, s]);
    }
    for (var w = 0; w < n; w++) win[w] = 0.5 - 0.5 * Math.cos(2 * Math.PI * w / n);
    return (fftCache[n] = { n: n, rev: rev, tw: tw, win: win });
  }
  /** 原地复数 FFT（n ≥ 4，2 的幂） */
  function fft(re, im, T) {
    var n = T.n, rev = T.rev, i, t;
    for (i = 0; i < n; i++) {
      var j = rev[i];
      if (j > i) { t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (var st = 0; st < n; st += 4) {
      var a0r = re[st], a0i = im[st], a1r = re[st + 1], a1i = im[st + 1], a2r = re[st + 2], a2i = im[st + 2], a3r = re[st + 3], a3i = im[st + 3];
      var b0r = a0r + a1r, b0i = a0i + a1i, b1r = a0r - a1r, b1i = a0i - a1i, b2r = a2r + a3r, b2i = a2i + a3i, b3r = a2r - a3r, b3i = a2i - a3i;
      re[st] = b0r + b2r; im[st] = b0i + b2i; re[st + 2] = b0r - b2r; im[st + 2] = b0i - b2i;
      re[st + 1] = b1r + b3i; im[st + 1] = b1i - b3r; re[st + 3] = b1r - b3i; im[st + 3] = b1i + b3r;
    }
    for (var size = 8, si = 0; size <= n; size <<= 1, si++) {
      var half = size >> 1, c = T.tw[si][0], s = T.tw[si][1];
      for (var s0 = 0; s0 < n; s0 += size) {
        for (var k = 0; k < half; k++) {
          var a = s0 + k, b = a + half, cr = c[k], ci = s[k];
          var xr = re[b] * cr + im[b] * ci, xi = im[b] * cr - re[b] * ci;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
  }

  // ---------- 滤波 ----------

  function biquadInPlace(x, c) {
    var x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (var i = 0; i < x.length; i++) {
      var xi = x[i], v = c[0] * xi + c[1] * x1 + c[2] * x2 - c[3] * y1 - c[4] * y2;
      x2 = x1; x1 = xi; y2 = y1; y1 = v; x[i] = v;
    }
    return x;
  }
  function highpass(f0) {
    var w = 2 * Math.PI * f0 / SR, al = Math.sin(w) / (2 * Math.SQRT1_2), c = Math.cos(w), a0 = 1 + al;
    return [(1 + c) / 2 / a0, -(1 + c) / a0, (1 + c) / 2 / a0, -2 * c / a0, (1 - al) / a0];
  }

  // ---------- 1. 帧特征：中 / 侧两路一起做一次复数 FFT（m + i·s） ----------

  var N = 512, HOP = 256;
  var BAND_LO = 250, NB = 10;                 // 250 Hz–8 kHz，半倍频程一带（盲估混响用）
  var BAND_EDGES = [];
  for (var be = 0; be <= NB; be++) BAND_EDGES.push(BAND_LO * Math.pow(2, be / 2));

  /**
   * 每 11.6 ms 一帧（与 listen.js 的第一遍同一帧率）：中声道的分带能量、2 kHz 上下的能量、85% 高频滚降点、
   * 中 / 侧两路在 150 Hz–4 kHz 与 4 kHz 以上的能量。逐频点只做加法，不取对数，省时间
   */
  async function frameFeatures(m, s, onProgress) {
    var T = tables(N), half = N >> 1, binHz = SR / N, fps = SR / HOP;
    var n = Math.max(0, Math.floor((m.length - N) / HOP) + 1);
    var re = new Float64Array(N), im = new Float64Array(N), win = T.win;
    var pM = new Float64Array(half + 1);
    function kb(f) { return clamp(Math.round(f / binHz), 1, half); }
    var bandOf = new Int8Array(half + 1).fill(-1);
    for (var k = 1; k <= half; k++) {
      var f = k * binHz;
      if (f >= BAND_EDGES[0] && f < BAND_EDGES[NB]) bandOf[k] = Math.min(NB - 1, Math.floor(Math.log2(f / BAND_LO) * 2));
    }
    var K150 = kb(150), K2k = kb(2000), K4k = kb(4000), KTOP = kb(10500), K250 = kb(250);
    var bands = new Float32Array(n * NB), sBands = new Float32Array(n * NB), lo = new Float32Array(n), below = new Float32Array(n), above = new Float32Array(n);
    var tot = new Float32Array(n), air = new Float32Array(n), roll = new Float32Array(n);
    var mBody = new Float32Array(n), sBody = new Float32Array(n), sAir = new Float32Array(n), airFlat = new Float32Array(n);
    var norm = 16 / (N * N), hasS = !!s, ltas = new Float64Array(half + 1);
    for (var fr = 0; fr < n; fr++) {
      var off = fr * HOP;
      if (hasS) for (var i = 0; i < N; i++) { re[i] = m[off + i] * win[i]; im[i] = s[off + i] * win[i]; }
      else for (var i2 = 0; i2 < N; i2++) { re[i2] = m[off + i2] * win[i2]; im[i2] = 0; }
      fft(re, im, T);
      var row = fr * NB, lsum = 0, bsum = 0, asum = 0, mb = 0, sb = 0, sa = 0, ma = 0, body = 0, lgA = 0, doFl = (fr & 3) === 0;
      for (var b = 1; b < KTOP; b++) {
        var j = N - b, ar = re[b], ai = im[b], br = re[j], bi = im[j];
        var pm = ((ar + br) * (ar + br) + (ai - bi) * (ai - bi)) * 0.25 * norm;
        pM[b] = pm; ltas[b] += pm;
        var bk = bandOf[b];
        if (b < K250) lsum += pm;
        if (b < K2k) bsum += pm; else asum += pm;
        if (b >= K150) {
          body += pm;
          var ps = ((ai + bi) * (ai + bi) + (ar - br) * (ar - br)) * 0.25 * norm;
          if (b < K4k) { mb += pm; sb += ps; } else { ma += pm; sa += ps; if (doFl) lgA += Math.log(pm + 1e-20); }
          if (bk >= 0) { bands[row + bk] += pm; sBands[row + bk] += ps; }
        } else if (bk >= 0) bands[row + bk] += pm;
      }
      lo[fr] = lsum; below[fr] = bsum; above[fr] = asum; tot[fr] = bsum + asum; air[fr] = ma;
      // 4 kHz 以上的谱平坦度（几何均值 / 算术均值）：噪声接近 1，泛音一根根的乐音接近 0。
      // 只拿来取一段时间的中位数，每 4 帧（46 ms）算一次就够，省下逐频点的对数；没算的帧记 −1
      airFlat[fr] = !doFl ? -1 : ma > 1e-16 * (KTOP - K4k) ? Math.min(1, Math.exp(lgA / (KTOP - K4k)) / (ma / (KTOP - K4k))) : 0;
      mBody[fr] = mb; sBody[fr] = sb; sAir[fr] = sa;
      // 85% 滚降点（150 Hz 以上），记 log2(Hz)
      var cum = 0, rk = KTOP - 1, lim = 0.85 * body;
      if (body > 0) for (var q = K150; q < KTOP; q++) { cum += pM[q]; if (cum >= lim) { rk = q; break; } }
      roll[fr] = Math.log2(rk * binHz);
      if ((fr & 2047) === 2047) { if (onProgress) onProgress(fr / n); await tick(); }
    }
    for (var z = 0; z <= half; z++) ltas[z] /= Math.max(1, n);
    return {
      fps: fps, t0: N / 2 / SR, n: n, nb: NB, bandEdges: BAND_EDGES, binHz: binHz, ltas: ltas,
      bands: bands, sBands: sBands, lo: lo, below: below, above: above, tot: tot, air: air, roll: roll,
      mBody: mBody, sBody: sBody, sAir: sAir, airFlat: airFlat, stereo: hasS
    };
  }

  // ---------- 2. 混响：盲估衰减时间 ----------
  //
  // 原理：声音停下以后，能量掉得再快也快不过混响允许的速度。每个半倍频程带里找“自由衰减段”
  // （从一个峰往下走，直到出现新的起音——比段内最低点抬起 3 dB——或者落到底噪），
  // 用折线拟合分开“原声停下的陡降”和“尾巴”：尾巴的斜率（dB/秒）换算成衰减 60 dB 要多久。
  // 原声自己衰减得比混响慢（钢琴延音）会读长，原声陡降没拆干净会读短：取尾巴长度加权的对数众数，
  // 两头的偏差都压得住。前后两半首各估一次，差得多就不下结论。

  var REV_B0 = 2;              // 500 Hz 以上的带（低频带里频点太少，底鼓 / 贝斯的自然衰减会混进来）
  var REV_SM = 2;              // 包络平滑 ±2 帧（58 ms）
  var REV_RISE = 3;            // 比段内最低点抬起 3 dB 算新起音
  var REV_LATE_FR = 6;         // 尾巴至少 6 帧（70 ms）
  var REV_LATE_DB = 6;         // 尾巴至少跨 6 dB
  var REV_DECOR_DRY = 0.06;    // 立体声尾巴“散开”不到 6 个百分点才认干声
  var REV_DECOR_WET = 0.05;    // 至少散开 5 个百分点才认有混响（合成立体声混响 0.26–0.47，乐器余音 / 密集编曲 0–0.03）

  /** 一个频带的包络（±REV_SM 帧滑动平均后的 dB） */
  function bandEnvDb(F, b, out) {
    var n = F.n, NB = F.nb, acc = 0, cnt = 0, lo = 0, hi = -1;
    for (var t = 0; t < n; t++) {
      while (hi < Math.min(n - 1, t + REV_SM)) { hi++; acc += F.bands[hi * NB + b]; cnt++; }
      while (lo < t - REV_SM) { acc -= F.bands[lo * NB + b]; lo++; cnt--; }
      out[t] = db(Math.max(0, acc) / cnt);
    }
    return out;
  }

  /** 段 [a, b) 上的直线拟合（x = 帧号），前缀和给出 O(1) 的斜率与残差平方和 */
  function segFit(P, a, b) {
    var n = b - a, sx = P.x[b] - P.x[a], sy = P.y[b] - P.y[a], sxx = P.xx[b] - P.xx[a], sxy = P.xy[b] - P.xy[a], syy = P.yy[b] - P.yy[a];
    var vx = sxx - sx * sx / n, vy = syy - sy * sy / n, cv = sxy - sx * sy / n;
    var k = vx > 0 ? cv / vx : 0, e = Math.max(0, vy - (vx > 0 ? cv * cv / vx : 0));
    return { k: k, sse: e, r2: vx > 0 && vy > 0 ? cv * cv / (vx * vy) : 0 };
  }

  /** 所有频带的自由衰减段：[{b, t, L, kind: 'kink'|'line'|'short', rt, early, late}] */
  function decaySegments(F, t0, t1) {
    var n = F.n, fps = F.fps, res = [], E = new Float32Array(n);
    var maxL = Math.round(3 * fps);
    var P = { x: new Float64Array(maxL + 2), y: new Float64Array(maxL + 2), xx: new Float64Array(maxL + 2), xy: new Float64Array(maxL + 2), yy: new Float64Array(maxL + 2) };
    var a0 = Math.max(1, t0 || 0), a1 = Math.min(n, t1 || n);
    for (var b = REV_B0; b < F.nb; b++) {
      bandEnvDb(F, b, E);
      var sorted = Float32Array.prototype.slice.call(E, a0, a1).sort();
      if (sorted.length < 50) continue;
      var floor = sorted[Math.floor(0.05 * sorted.length)], top = sorted[Math.floor(0.98 * sorted.length)];
      var t = a0;
      while (t < a1 - 4) {
        if (!(E[t] >= E[t - 1] && E[t] >= E[t + 1]) || E[t] < floor + 20 || E[t] < top - 45) { t++; continue; }
        var j = t, mn = E[t], jm = t;
        while (j + 1 < a1 && E[j + 1] < mn + REV_RISE && E[j + 1] > floor + 3 && j - t < maxL) { j++; if (E[j] < mn) { mn = E[j]; jm = j; } }
        j = jm;
        var L = j - t + 1, drop = E[t] - mn;
        if (drop >= 10 && L >= 3) {
          P.x[0] = P.y[0] = P.xx[0] = P.xy[0] = P.yy[0] = 0;
          for (var i = 0; i < L; i++) {
            var y = E[t + i];
            P.x[i + 1] = P.x[i] + i; P.y[i + 1] = P.y[i] + y; P.xx[i + 1] = P.xx[i] + i * i; P.xy[i + 1] = P.xy[i] + i * y; P.yy[i + 1] = P.yy[i] + y * y;
          }
          var whole = segFit(P, 0, L), best = null;
          for (var k = 1; k + REV_LATE_FR <= L; k++) {
            var f1 = segFit(P, 0, k + 1), f2 = segFit(P, k, L), e = f1.sse + f2.sse;
            if (!best || e < best.e) best = { k: k, e: e, f2: f2 };
          }
          var rec = null;
          if (best && best.f2.k < 0 && best.f2.r2 >= 0.8 && E[t + best.k] - mn >= REV_LATE_DB && best.e < 0.6 * whole.sse)
            rec = { kind: 'kink', slope: best.f2.k * fps, early: E[t] - E[t + best.k], late: E[t + best.k] - mn, kf: best.k };
          else if (whole.k < 0 && whole.r2 >= 0.8 && L >= REV_LATE_FR) rec = { kind: 'line', slope: whole.k * fps, early: 0, late: drop };
          else if (L <= 4) rec = { kind: 'short', slope: -drop * fps / L, early: drop, late: 0 };
          if (rec && rec.kind === 'kink' && F.stereo) {
            // 尾巴比原声更“散”：混响（立体声）的尾巴左右不相干，侧声道占比比原声停下前高；干声自己的衰减左右一致
            var NBf = F.nb, kk = t + best.k, sp0 = 0, mp0 = 0, sp1 = 0, mp1 = 0;
            for (var u = Math.max(0, t - 2); u <= t; u++) { sp0 += F.sBands[u * NBf + b]; mp0 += F.bands[u * NBf + b]; }
            for (var u2 = kk; u2 <= j; u2++) { sp1 += F.sBands[u2 * NBf + b]; mp1 += F.bands[u2 * NBf + b]; }
            rec.decor = (sp1 / (sp1 + mp1 || 1)) - (sp0 / (sp0 + mp0 || 1));
          }
          if (rec) {
            rec.b = b; rec.t = t; rec.L = L;
            rec.rt = rec.slope < 0 ? Math.min(20, -60 / rec.slope) : 20;
            res.push(rec);
          }
        }
        t = j + 1;
      }
    }
    return res;
  }

  /** 对数衰减时间的加权核密度众数；share = 众数 ±0.5 八度内的权重占比 */
  function rtMode(segs, weight) {
    var G = 141, dens = new Float64Array(G), W = 0;
    segs.forEach(function (s) {
      var l = Math.log2(s.rt), w = weight(s);
      W += w;
      var g0 = Math.max(0, Math.floor((l - 1 + 4) / 0.05)), g1 = Math.min(G - 1, Math.ceil((l + 1 + 4) / 0.05));
      for (var g = g0; g <= g1; g++) { var d = (-4 + 0.05 * g - l) / 0.25; dens[g] += w * Math.exp(-0.5 * d * d); }
    });
    var bi = 0;
    for (var g2 = 1; g2 < G; g2++) if (dens[g2] > dens[bi]) bi = g2;
    var lm = -4 + 0.05 * bi, near = 0;
    segs.forEach(function (s) { if (Math.abs(Math.log2(s.rt) - lm) <= 0.5) near += weight(s); });
    return { rt: Math.pow(2, lm), share: W > 0 ? near / W : 0, n: segs.length };
  }

  function lateWeight(s) { return Math.min(20, Math.max(1, s.late)); }

  function rtEstimate(segs) {
    var kink = segs.filter(function (s) { return s.kind === 'kink'; });
    if (segs.length < 30) return null;
    var m = kink.length >= 30 ? rtMode(kink, lateWeight) : rtMode(segs, lateWeight);
    m.kinks = kink.length;
    return m;
  }

  var REV_CLASS = [
    { id: 'dry', max: 0.3, zh: '干声' }, { id: 'room', max: 0.8, zh: '房间' }, { id: 'plate', max: 1.6, zh: '板式' },
    { id: 'hall', max: 3.2, zh: '大厅' }, { id: 'huge', max: Infinity, zh: '超大空间' }
  ];
  function revClass(rt) { for (var i = 0; i < REV_CLASS.length; i++) if (rt < REV_CLASS[i].max) return REV_CLASS[i]; return REV_CLASS[REV_CLASS.length - 1]; }

  function reverbOf(F) {
    var none = { rt: null, class: null, wet: null, tailDb: null, diffuse: null, lowerBound: false, conf: 0, why: '能清楚看到“声音停下后怎么衰减”的地方太少，没法估混响' };
    if (F.n < F.fps * 8) return none;
    var segs = decaySegments(F, 0, F.n);
    var all = rtEstimate(segs);
    if (!all) return none;
    var h = Math.floor(F.n / 2);
    var A = rtEstimate(segs.filter(function (s) { return s.t < h; })), B = rtEstimate(segs.filter(function (s) { return s.t >= h; }));
    var spread = A && B ? Math.abs(Math.log2(A.rt / B.rt)) : 1;
    // 中频（500 Hz–2 kHz）和高频（2–8 kHz）各估一次：一边是持续音的尾巴、一边常是镲片，差得多说明整体读数不可信
    var segM = segs.filter(function (s) { return s.b < 6; }), segH = segs.filter(function (s) { return s.b >= 6; });
    var gM = rtEstimate(segM), gH = rtEstimate(segH);
    var bandSpread = gM && gH && gM.kinks >= 30 && gH.kinks >= 30 ? Math.abs(Math.log2(gM.rt / gH.rt)) : 0;
    var rt = all.rt, oneBand = null;
    // 一个频段读得长、尾巴露得清楚（转折段 ≥ 30 处、尾巴中位露出 15 dB 以上）、而且尾巴左右不相干（立体声混响的旁证），
    // 另一个频段读得短：长混响把那个频段的底子垫高了（持续的和声音都在中频，尾巴叠成一层床），
    // 只看得到原声自己的陡降，读短的是它。这时用读得长的那个频段，不因为两边对不上就不下结论。
    // 镲片自己的长衰减也会在高频读出很长的“尾巴”，但它左右一致（侧声道占比不变），过不了左右不相干这一条
    if (bandSpread > 0.6 && F.stereo) {
      var gL = gM.rt > gH.rt ? gM : gH, sL = gL === gM ? segM : segH;
      var tL = sL.filter(function (s) { return s.kind === 'kink' && Math.abs(Math.log2(s.rt / gL.rt)) <= 0.5; });
      var dL = tL.filter(function (s) { return typeof s.decor === 'number'; });
      var lateL = tL.length ? median(tL.map(function (s) { return s.late; })) : 0;
      var decL = dL.length >= 10 ? median(dL.map(function (s) { return s.decor; })) : null;
      if (gL.kinks >= 30 && tL.length >= 15 && lateL >= 15 && decL !== null && decL >= REV_DECOR_WET) {
        oneBand = { band: gL === gM ? 'mid' : 'high', rt: gL.rt, share: gL.share, short: (gL === gM ? gH : gM).rt, late: lateL, decor: decL };
        rt = gL.rt;
      }
    }
    var cls = revClass(rt);
    // 尾巴：和众数相差不到半个八度的转折段，原声停下时的陡降（dB）
    var tails = segs.filter(function (s) { return s.kind === 'kink' && Math.abs(Math.log2(s.rt / rt)) <= 0.5; });
    // 湿度只看“整段音乐停下”的尾巴（陡降 + 尾巴合计跨 20 dB 以上），否则别的声部还在响，陡降读小、湿度读大
    var iso = tails.filter(function (s) { return s.early + s.late >= 20; });
    var early = iso.length >= 10 ? median(iso.map(function (s) { return s.early; })) : null;
    // 尾巴平均只露出不到 15 dB 就被下一个音盖住：读到的是前段衰减，真实混响可能更长（密集编曲里会读短）
    var lateMed = tails.length ? median(tails.map(function (s) { return s.late; })) : 0;
    var share = oneBand ? oneBand.share : all.share;
    var reliable = share >= 0.3 && spread <= 0.6 && (bandSpread <= 0.6 || !!oneBand) && tails.length >= 15;
    // 立体声的旁证：真混响的尾巴左右不相干（侧声道占比比原声停下前高）；乐器自己的余音、密集编曲里
    // 被下一个音盖住的“假尾巴”左右一致。整首几乎没有侧声道（单声道混音）时这条旁证用不上
    var sS = 0, sM = 0;
    for (var q = 0; q < F.n; q++) { sS += F.sBody[q]; sM += F.mBody[q]; }
    var sideShare = sS + sM > 0 ? sS / (sS + sM) : 0, stereoOK = F.stereo && sideShare >= 0.01;
    var dTails = tails.filter(function (s) { return typeof s.decor === 'number'; });
    var decor = stereoOK && dTails.length >= 10 ? median(dTails.map(function (s) { return s.decor; })) : null;
    // 没有立体声旁证时（单声道），只在尾巴露得够长（中位 12 dB 以上）时才认有混响：密集编曲里 8 dB 左右的短尾巴可能只是乐器自己的收尾
    var dryOK = !stereoOK || decor === null || decor < REV_DECOR_DRY;
    var wetOK = stereoOK ? decor !== null && decor >= REV_DECOR_WET : lateMed >= 12;
    var classOK = reliable && (cls.id === 'dry' ? dryOK : wetOK);
    var out = {
      rt: r2(rt), class: classOK ? cls.id : null,
      wet: classOK && cls.id !== 'dry' && early !== null ? r2(clamp(Math.pow(10, -early / 10), 0, 1)) : null,
      tailDb: classOK && cls.id !== 'dry' && early !== null ? r1(-early) : null,
      diffuse: decor === null ? null : r3(decor),
      lowerBound: classOK && cls.id !== 'dry' && lateMed < 15,
      conf: r2(clamp(oneBand ? 0.8 * share * (1 - spread / 1.5) : all.share * (1 - Math.max(spread, bandSpread) / 1.5), 0, 1)),
      why: ''
    };
    var halfTxt = A && B ? '前后两半首各估 ' + A.rt.toFixed(2) + ' / ' + B.rt.toFixed(2) + ' 秒' : '';
    if (gM && gH && bandSpread > 0.6) halfTxt += (halfTxt ? '，' : '') + '中频读 ' + gM.rt.toFixed(2) + ' 秒、高频读 ' + gH.rt.toFixed(2) + ' 秒'
      + (oneBand ? '；' + (oneBand.band === 'mid' ? '中频' : '高频') + '的尾巴露出 ' + Math.round(oneBand.late) + ' dB、左右不相干（侧声道占比高 ' + Math.round(oneBand.decor * 100) + ' 个百分点），'
        + (oneBand.band === 'mid' ? '高频' : '中频') + '读短是长尾巴把底子垫高、只看得到原声的陡降，按读得长的算' : '');
    var decTxt = decor === null ? '' : '；尾巴的侧声道占比比原声高 ' + Math.round(decor * 100) + ' 个百分点';
    // 短衰减也可能只是乐器制音。读数分散时不据此断言整首是干声。
    if (cls.id === 'dry' && out.conf < 0.5 && classOK) {
      out.class = null;
      out.why = '常见的衰减时间约为 ' + rt.toFixed(2) + ' 秒，置信度 ' + out.conf.toFixed(2) + '，无法据此确定全曲的干湿程度';
    } else if (classOK) {
      out.why = '从 ' + all.n + ' 处“声音停下后的自由衰减”里量尾巴的斜率，最集中的是衰减 60 dB 约 ' + rt.toFixed(2) + ' 秒（' + Math.round(share * 100) + '% 落在它前后半个八度内，' + halfTxt + '）';
      out.why += decTxt + (cls.id === 'dry' ? '：尾巴在 ' + Math.round(lateMed) + ' dB 的可见范围内掉得很快，几乎没有混响，干声'
        : '：' + cls.zh + '级的混响' + (early !== null ? '，整段停下时尾巴比原声低约 ' + Math.round(early) + ' dB' : '')
          + (out.lowerBound ? '（尾巴平均只露出 ' + Math.round(lateMed) + ' dB 就被下一个音盖住，真实混响可能更长）' : ''));
    } else if (reliable) {
      out.why = '衰减时间读数稳定（约 ' + rt.toFixed(2) + ' 秒），但' + (cls.id === 'dry'
        ? '尾巴左右明显不一致（侧声道占比高出 ' + Math.round(decor * 100) + ' 个百分点），像是有一层很短的立体声空间，不算干声'
        : (stereoOK ? '尾巴左右几乎一致' + (decor !== null ? '（侧声道占比只高 ' + Math.round(decor * 100) + ' 个百分点）' : '') + '，这段衰减更像乐器自己的余音或被下一个音盖住'
          : '单声道没有左右可作旁证，尾巴平均只露出 ' + Math.round(lateMed) + ' dB，分不清是混响还是乐器自己的收尾') + '，不下混响类型的结论');
    } else {
      out.why = '衰减时间读数不稳（众数 ' + rt.toFixed(2) + ' 秒，只有 ' + Math.round(all.share * 100) + '% 落在它附近' + (halfTxt ? '，' + halfTxt : '') + '），不下混响类型的结论';
    }
    out._est = { all: all, a: A, b: B, mid: gM, high: gH, oneBand: oneBand, spread: r2(spread), bandSpread: r2(bandSpread), tails: tails.length, iso: iso.length, lateMed: lateMed, early: early, reliable: reliable, sideShare: r3(sideShare), decor: decor, dTails: dTails.length };
    return out;
  }

  // ---------- 3. 质感：黑胶式噼啪、底噪、高频截止 ----------

  var CK_BLOCK = 16;   // 0.73 ms 一块

  /**
   * 细碎爆点：3 kHz 以上的单块能量尖峰，比它前后 4–20 ms 的背景都高 14 dB 以上，并且 2 ms 内就退下去
   * （镲片、军鼓起音之后有尾巴，后面的背景高，过不了）。返回每个爆点的时间（秒）
   */
  function clicksOf(mono) {
    var x = Float32Array.from(mono), hp = highpass(3000);
    biquadInPlace(x, hp); biquadInPlace(x, hp);
    var nb = Math.floor(x.length / CK_BLOCK), e = new Float64Array(nb), P = new Float64Array(nb + 1);
    for (var j = 0; j < nb; j++) {
      var acc = 0, o = j * CK_BLOCK;
      for (var i = 0; i < CK_BLOCK; i++) acc += x[o + i] * x[o + i];
      e[j] = acc; P[j + 1] = P[j] + acc;
    }
    var out = [], NEAR = 3, BG0 = 6, BG1 = 28;
    // 背景得是一层真实的底子（黑胶的表面噪声、磁带嘶声）：比全曲高频的响处（90 分位）低 90 dB 以上的，是数字静音，
    // 采样结尾“咔”地掉进绝对的零、剪辑点的直角在那上面个个都是尖峰，不是噼啪
    var loud = 0;
    if (nb > 0) { var srt = Float64Array.prototype.slice.call(e).sort(); loud = srt[Math.floor(0.9 * (nb - 1))]; }
    var bgMin = Math.max(1e-14, loud * 1e-9);
    for (var k = BG1; k < nb - BG1; k++) {
      var v = e[k];
      if (v <= 0 || v < e[k - 1] || v < e[k + 1]) continue;
      var isMax = true;
      for (var q = k - 8; q <= k + 8; q++) if (q !== k && e[q] > v) { isMax = false; break; }
      if (!isMax) continue;
      var before = (P[k - BG0] - P[k - BG1]) / (BG1 - BG0), after = (P[k + BG1 + 1] - P[k + BG0 + 1]) / (BG1 - BG0);
      if (Math.max(before, after) < bgMin) continue;
      var bg = Math.max(before, after, 1e-14);
      var spike = v + Math.max(e[k - 1], e[k + 1]);
      if (spike < 25 * bg) continue;
      if (e[k - NEAR] > 0.2 * v || e[k + NEAR] > 0.2 * v) continue;
      out.push((k + 0.5) * CK_BLOCK / SR);
      k += 8;
    }
    return out;
  }

  /**
   * 底噪、噼啪、高频截止
   *   hiss：安静段落（比全曲中位电平低 25 dB 以上、但不是数字静音）里 4 kHz 以上的电平，相对全曲中位电平（dB）；
   *         只有安静段落够长（≥ 1 秒）、而且这层底子稳定（四分位距 ≤ 6 dB）才报
   *   crackle：不在十六分格子上的细碎爆点，每秒个数；每秒不到 1.5 个、或者大多落在格子上（那是打击乐）就是 null
   *   lofi：长期平均频谱在 7 kHz 以下有一道陡坡（半个八度内掉 15 dB 以上，比正常的高频滚降陡得多）
   */
  function noiseOf(F, Lv, body, mono, ctx) {
    var out = { hiss: null, crackle: null, lofi: false, cutoffHz: null, topDrop: null, clicks: 0, why: '' }, notes = [];
    // 底噪
    var quiet = [], silent = 0;
    for (var t = 0; t < F.n; t++) {
      if (F.tot[t] < 1e-11) { silent++; continue; }
      if (Lv[t] <= body - 25) quiet.push(t);
    }
    if (quiet.length >= F.fps) {
      var airDb = quiet.map(function (q) { return db(F.air[q]); });
      var iqr = percentile(airDb, 0.75) - percentile(airDb, 0.25), lvl = median(airDb) - body;
      if (iqr <= 6 && lvl > -70) {
        out.hiss = r1(lvl);
        notes.push('安静处（共 ' + (quiet.length / F.fps).toFixed(1) + ' 秒）4 kHz 以上有一层稳定的底子，比全曲中位电平低 ' + Math.round(-lvl) + ' dB');
      }
    }
    if (out.hiss === null && silent >= F.fps) notes.push('有 ' + (silent / F.fps).toFixed(1) + ' 秒数字静音，底噪干净');
    // 噼啪
    var clicks = clicksOf(mono), dur = mono.length / SR;
    var beats = ctx.beats || [], bp = ctx.bpm > 0 ? 60 / ctx.bpm : 0, onGrid = 0, phHist = new Float64Array(32), nPh = 0;
    if (bp && beats.length > 1) {
      var bi = 0;
      clicks.forEach(function (tt) {
        while (bi + 1 < beats.length && beats[bi + 1] <= tt) bi++;
        var b0 = beats[bi], b1 = bi + 1 < beats.length ? beats[bi + 1] : b0 + bp, len = Math.max(0.05, b1 - b0);
        var ph = (tt - b0) / len * 4, d = Math.abs(ph - Math.round(ph)) * len / 4;
        if (d < 0.015) onGrid++;
        if (tt >= beats[0]) { phHist[Math.floor(clamp((tt - b0) / len, 0, 0.9999) * 32)]++; nPh++; }
      });
    }
    // 噼啪是随机的：一拍里分 32 格，随机的爆点每格只占 3%，相邻三格合起来一成左右。
    // 四成以上挤在同一处（相邻三格）是跟着节拍走的东西——鼓的采样结尾、循环的接缝，不是黑胶
    var lockShare = 0;
    if (nPh >= 20) for (var hb = 0; hb < 32; hb++) lockShare = Math.max(lockShare, (phHist[(hb + 31) % 32] + phHist[hb] + phHist[(hb + 1) % 32]) / nPh);
    var chance = bp ? Math.min(1, 0.03 / (bp / 4)) : 0, gridShare = clicks.length ? onGrid / clicks.length : 0;
    var offRate = dur > 0 ? (clicks.length - onGrid) / dur : 0;
    out.clicks = r2(dur > 0 ? clicks.length / dur : 0);
    if (clicks.length >= 20 && offRate >= 1.5 && bp && lockShare >= 0.4) {
      notes.push('有每秒 ' + r1(clicks.length / dur) + ' 个不到 2 毫秒的高频尖峰，但 ' + Math.round(lockShare * 100) + '% 落在一拍里的同一个位置：跟着节拍走（采样结尾、循环接缝），不是黑胶噼啪');
    } else if (clicks.length >= 20 && offRate >= 1.5 && (!bp || gridShare <= Math.max(0.35, 2 * chance))) {
      out.crackle = r1(offRate);
      notes.push('每秒约 ' + out.crackle + ' 个不在节拍格子上的细碎爆点（不到 2 毫秒的高频尖峰）：像黑胶噼啪声');
    }
    // 高频截止
    var cut = topCutoff(F);
    if (cut) {
      out.topDrop = r1(cut.drop);
      if (cut.drop >= 22 && cut.knee >= 10) {
        out.cutoffHz = cut.hz;
        out.lofi = cut.hz <= 4000;
        notes.push('长期频谱在 ' + (cut.hz / 1000).toFixed(1) + ' kHz 附近有个拐点，再往上一个八度掉了 ' + Math.round(cut.drop) + ' dB（正常混音只掉 6–12 dB）：'
          + (out.lofi ? '高频被截掉，lo-fi 式的闷顶' : '顶端被滤得很干净，偏暗'));
      }
    }
    out.why = notes.join('；');
    return out;
  }

  /**
   * 高频截止：长期平均频谱上，[f/√2, f] 和 [f·√2, 2f] 两段的平均电平差（中间隔半个八度）。
   * 正常的混音一个八度掉 6–12 dB；低通滤过的（lo-fi 式闷顶）在截止点上方掉 20 dB 以上
   */
  function topCutoff(F) {
    var L = F.ltas, binHz = F.binHz, top = Math.floor(10500 / binHz);
    function avg(f0, f1) {
      var a = Math.max(1, Math.round(f0 / binHz)), b = Math.min(top, Math.max(a + 1, Math.round(f1 / binHz))), s = 0;
      for (var k = a; k < b; k++) s += L[k];
      return db(s / Math.max(1, b - a));
    }
    // 低通越往上掉得越狠：判定看最大落差，报告的截止频率取落差刚到 20 dB 的地方（接近 -3 dB 拐点，偏高 10–15%）
    // 拐点：最大落差比低一个八度处的落差大 10 dB 以上（滤波器的“膝盖”）；天生偏暗的录音（钢琴）落差是慢慢变大的
    var best = null, first = null, drops = [];
    for (var f = 1000; f <= 5700; f *= Math.pow(2, 1 / 6)) {
      var drop = avg(f / Math.SQRT2, f) - avg(f * Math.SQRT2, Math.min(2 * f, 10500));
      drops.push({ f: f, d: drop });
      if (f < 1990) continue;
      if (!best || drop > best.drop) best = { hz: Math.round(f), drop: drop, i: drops.length - 1 };
      if (first === null && drop >= 20) first = Math.round(f);
    }
    if (!best) return null;
    best.knee = best.drop - drops[Math.max(0, best.i - 6)].d;
    if (first !== null) best.hz = first;
    return best;
  }

  // ---------- 公共：电平、帧号、起音 ----------

  function frameAt(F, t) { return clamp(Math.round((t - F.t0) * F.fps), 0, Math.max(0, F.n - 1)); }
  function timeAt(F, fr) { return F.t0 + fr / F.fps; }

  /** 功率序列做 ±h 帧滑动平均后取 dB */
  function smoothDb(arr, h) {
    var n = arr.length, out = new Float32Array(n), acc = 0, lo = 0, hi = -1;
    for (var t = 0; t < n; t++) {
      while (hi < Math.min(n - 1, t + h)) { hi++; acc += arr[hi]; }
      while (lo < t - h) { acc -= arr[lo]; lo++; }
      out[t] = db(Math.max(0, acc) / (hi - lo + 1));
    }
    return out;
  }
  function meanOf(arr, a, b) { var s = 0; for (var i = a; i < b; i++) s += arr[i]; return b > a ? s / (b - a) : 0; }

  // ---------- 回声（延迟效果器） ----------
  //
  // 只在“清楚”的地方认：一个响的音之后，同样音色的副本按固定间隔 d 出现至少两次、一次比一次轻，
  // 中间没有别的同样响的音。密集编曲里几乎每个格点都有音，过不了“干净”这一关，宁可不报。

  var ECHO_SNAP = [0.25, 1 / 3, 0.375, 0.5, 2 / 3, 0.75, 1, 1.5, 2];

  function bandProfile(F, fr) {
    var v = [], NB = F.nb;
    for (var b = 0; b < NB; b++) v.push(db(F.bands[fr * NB + b]));
    return v;
  }
  function corr(a, b) {
    var ma = mean(a), mb = mean(b), sab = 0, saa = 0, sbb = 0;
    for (var i = 0; i < a.length; i++) { var x = a[i] - ma, y = b[i] - mb; sab += x * y; saa += x * x; sbb += y * y; }
    return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : 0;
  }

  function echoOf(F, onsets, body, bpm) {
    var n = F.n, E = smoothDb(F.tot, 1), fps = F.fps;
    var pk = onsets.map(function (o) {
      var m = o; for (var u = o; u < Math.min(n, o + 4); u++) if (E[u] > E[m]) m = u;
      return { o: o, f: m, P: E[m] };
    });
    var dMin = Math.round(0.1 * fps), dMax = Math.round(1.1 * fps), cands = [];
    for (var i = 0; i < pk.length; i++) {
      var s = pk[i];
      if (s.P < body - 12) continue;
      var after = [];
      for (var j = i + 1; j < pk.length && pk[j].o - s.o <= 2 * dMax + 2; j++) after.push(pk[j]);
      var best = null;
      after.forEach(function (c1) {
        var d = c1.o - s.o;
        if (d < dMin || d > dMax) return;
        var c2 = null;
        after.forEach(function (x) { if (Math.abs(x.o - (s.o + 2 * d)) <= 1 && (!c2 || x.P > c2.P)) c2 = x; });
        if (!c2) return;
        var a1 = s.P - c1.P, a2 = c1.P - c2.P;
        if (a1 < 2 || a1 > 18 || a2 < 1 || a2 > 12 || Math.abs(a1 - a2) > 4) return;
        // 中间不能有别的同样响的音（否则是编曲里的音，不是回声）
        var dirty = after.some(function (x) { return x !== c1 && x !== c2 && x.o < c2.o + 2 && x.P >= c2.P - 3; });
        if (dirty) return;
        // 副本之间要真的落下去（不是一个长音上的抖动）
        var dip1 = Infinity, dip2 = Infinity;
        for (var u = s.f + 1; u < c1.o; u++) dip1 = Math.min(dip1, E[u]);
        for (var u2 = c1.f + 1; u2 < c2.o; u2++) dip2 = Math.min(dip2, E[u2]);
        if (c1.P - dip1 < 6 || c2.P - dip2 < 4) return;
        if (corr(bandProfile(F, s.f), bandProfile(F, c1.f)) < 0.8) return;
        if (!best || c1.P > best.c1.P) best = { d: d, c1: c1, att: (a1 + a2) / 2 };
      });
      if (best) cands.push({ t: s.o, d: best.d, att: best.att });
    }
    if (cands.length < 4) return null;
    // 最多的间隔（±1.5 帧）
    var top = null;
    cands.forEach(function (c) {
      var g = cands.filter(function (x) { return Math.abs(x.d - c.d) <= 1.5; });
      var times = [], last = -1e9;
      g.slice().sort(function (x, y) { return x.t - y.t; }).forEach(function (x) { if (x.t - last >= fps) { times.push(x.t); last = x.t; } });
      if (!top || times.length > top.k) top = { k: times.length, g: g };
    });
    if (top.k < 4 || top.g.length < 0.5 * cands.length) return null;
    var sec = median(top.g.map(function (x) { return x.d; })) / fps, att = median(top.g.map(function (x) { return x.att; }));
    var beats = null, snapTxt = '';
    if (bpm) {
      var raw = sec * bpm / 60, bestS = null;
      ECHO_SNAP.forEach(function (v) { var e = Math.abs(raw / v - 1); if (e <= 0.06 && (!bestS || e < bestS.e)) bestS = { v: v, e: e }; });
      if (bestS) { beats = r3(bestS.v); snapTxt = '，正好是' + ({ 0.25: '十六分音符', 0.333: '八分三连音', 0.375: '附点十六分', 0.5: '八分音符', 0.667: '四分三连音', 0.75: '附点八分', 1: '一拍', 1.5: '附点四分', 2: '两拍' })[r3(bestS.v)] + '（' + r3(bestS.v) + ' 拍）'; }
      else snapTxt = '，约 ' + raw.toFixed(2) + ' 拍，不和速度对齐';
    }
    return {
      beats: beats, sec: r2(sec), fbDb: r1(-att), n: top.k,
      why: top.k + ' 处“一个音停下后，同样音色的副本隔 ' + Math.round(sec * 1000) + ' ms 出现、每次轻约 ' + Math.round(att) + ' dB”' + snapTxt
    };
  }

  /** 全曲的“正常电平”：逐小节平均功率的中位数（dB） */
  function bodyLevel(F, bars) {
    var vals = [];
    (bars || []).forEach(function (bar) {
      var a = frameAt(F, bar.t0), b = frameAt(F, bar.t1);
      if (b > a) vals.push(db(meanOf(F.tot, a, b)));
    });
    if (vals.length < 4) {
      vals = [];
      var step = Math.max(1, Math.round(F.fps));
      for (var a2 = 0; a2 + step <= F.n; a2 += step) vals.push(db(meanOf(F.tot, a2, a2 + step)));
    }
    vals = vals.filter(function (v) { return v > -100; });
    return vals.length ? median(vals) : -100;
  }

  /**
   * 和电平无关的起音：任一频带（250 Hz 以下那一带也算）在 3 帧内抬起 ≥ 6 dB、抬起后比这一带的底子高 10 dB 以上；
   * 50 ms 内只记一次。淡出、淡入的小声处也认得出“还有新的音在进来”
   */
  function riseOnsets(F) {
    var n = F.n, NB = F.nb, hits = new Uint8Array(n), E = new Float32Array(n);
    for (var b = -1; b < NB; b++) {
      for (var t = 0; t < n; t++) E[t] = db(b < 0 ? F.lo[t] : F.bands[t * NB + b]);
      var floor = percentile(E.filter(function (v) { return v > -100; }), 0.1);
      for (var t2 = 3; t2 < n; t2++) {
        if (E[t2] < floor + 10) continue;
        var m = Math.min(E[t2 - 1], E[t2 - 2], E[t2 - 3]);
        if (E[t2] - m >= 6 && E[t2] >= E[t2 - 1]) hits[t2] = 1;
      }
    }
    var out = [], last = -1e9, gap = Math.round(0.05 * F.fps);
    for (var t3 = 0; t3 < n; t3++) if (hits[t3] && t3 - last >= gap) { out.push(t3); last = t3; }
    return out;
  }

  /** listen.js 起音包络上的峰（自适应门限），返回秒 */
  function pickOnsets(A) {
    var O = A.onset, n = A.n || O.length, W = Math.round(0.4 * A.fps), out = [];
    if (!n) return out;
    var P = new Float64Array(n + 1);
    for (var i = 0; i < n; i++) P[i + 1] = P[i] + O[i];
    var gfloor = 0.08 * percentile(O, 0.95), gap = Math.round(0.05 * A.fps), last = -1e9;
    for (var t = 2; t < n - 2; t++) {
      var v = O[t];
      if (v <= gfloor || v < O[t - 1] || v < O[t + 1] || v < O[t - 2] || v < O[t + 2]) continue;
      var a = Math.max(0, t - W), b = Math.min(n, t + W + 1), m = (P[b] - P[a]) / (b - a);
      if (v < 1.4 * m || t - last < gap) continue;
      out.push(A.t0 + t / A.fps); last = t;
    }
    return out;
  }

  // ---------- 4. 时间上的处理：断点、扫频、上升音效 ----------

  /** 段落前的断点 / 急停：段落开头前后，电平比两边都低 15 dB 以上、持续至少约一拍 */
  function gapsOf(F, Ls, sections, bp, barLen) {
    var out = [];
    for (var i = 1; i < sections.length; i++) {
      var st = sections[i].start;
      var refB = median(Array.prototype.slice.call(Ls, frameAt(F, st - 3 * barLen), frameAt(F, st - barLen)));
      var refA = median(Array.prototype.slice.call(Ls, frameAt(F, st + 0.25 * bp), frameAt(F, st + barLen)));
      if (!isFinite(refB) || !isFinite(refA)) continue;
      var thr = Math.min(refB, refA) - 15;
      var w0 = frameAt(F, st - barLen - bp), w1 = frameAt(F, st + 0.5 * bp), best = null;
      for (var t = w0; t <= w1; t++) {
        if (Ls[t] > thr) continue;
        var j = t;
        while (j + 1 < F.n && Ls[j + 1] <= thr) j++;
        var t0 = timeAt(F, t), t1 = timeAt(F, j + 1), dur = t1 - t0;
        if (dur >= Math.max(0.75 * bp, 0.25) && t1 >= st - barLen && t1 <= st + bp && (!best || dur > best.dur)) {
          var depth = Math.min(refB, refA) - meanOf(Ls, t, j + 1);
          best = { t: r2(t0), dur: r2(dur), before: i, depth: r1(Math.min(60, depth)) };
        }
        t = j;
      }
      if (best) out.push(best);
    }
    return out;
  }

  // 低通的“断崖”：每小节 12 个频带（250 Hz 以下 / 250 Hz–8 kHz 每半个八度 / 8 kHz 以上）相对全曲中位的电平。
  // 低通滤过的小节：低频不变，到截止点开始一路往下掉，再往上一个八度至少掉 15 dB、两个八度掉 24 dB，
  // 而且越往上越低（只是少了踩镲的小节，高频掉一截就平了，不是一路往下）
  var CUT_EDGES = [43, 250, 354, 500, 707, 1000, 1414, 2000, 2828, 4000, 5657, 8000];

  function barSpectra(F, bars) {
    var NB = F.nb;
    return bars.map(function (bar) {
      var a = frameAt(F, bar.t0), b = Math.max(a + 1, frameAt(F, bar.t1)), v = new Float64Array(12);
      for (var t = a; t < b; t++) {
        v[0] += F.lo[t];
        var top = F.air[t];
        for (var k = 0; k < NB; k++) { v[k + 1] += F.bands[t * NB + k]; if (k >= 8) top -= F.bands[t * NB + k]; }
        v[11] += Math.max(0, top);
      }
      return Array.prototype.map.call(v, function (x) { return db(x / (b - a)); });
    });
  }

  /** 每小节的低通截止点：{hz, lp: true} 低通、{hz: 10500, lp: false} 全开、null 看不出 */
  function barCutoffs(F, bars, Lv, body) {
    var S = barSpectra(F, bars), ref = [];
    for (var k = 0; k < 12; k++) {
      var col = [];
      S.forEach(function (row, i) { if (barLevel(F, Lv, bars[i]) >= body - 20) col.push(row[k]); });
      ref.push(col.length ? percentile(col, 0.75) : 0);   // 参照取“开着的”小节：滤过的小节占一半时中位数会被拖低
    }
    return S.map(function (row, i) {
      if (barLevel(F, Lv, bars[i]) < body - 20) return null;
      var R = row.map(function (v, k) { return v - ref[k]; }), lo = R[0];
      if (lo < -10) return null;
      var i0 = -1;
      for (var k2 = 1; k2 < 12; k2++) if (R[k2] < lo - 6) { i0 = k2; break; }
      if (i0 < 0) return { hz: 10500, lp: false };
      for (var k3 = i0; k3 + 1 < 12; k3++) if (R[k3 + 1] > R[k3] + 3) return null;
      if (R[Math.min(11, i0 + 2)] > lo - 15 || R[Math.min(11, i0 + 4)] > lo - 24) return null;
      return { hz: CUT_EDGES[i0], lp: true };
    });
  }
  function barLevel(F, Lv, bar) {
    var a = frameAt(F, bar.t0), b = Math.max(a + 1, frameAt(F, bar.t1));
    return db(meanOf(F.tot, a, b));
  }

  /**
   * 滤波扫频：连续 ≥ 4 小节，低通截止点朝一个方向稳步走了 1.5 个八度以上（直线拟合 R² ≥ 0.75、
   * 七成以上的小节同向、没有哪一步占掉一半），而且至少 3 个小节看得到低通的断崖
   */
  function sweepsOf(cuts, bars, sections) {
    var nb = bars.length, cands = [];
    for (var a = 0; a < nb; a++) {
      for (var w = 4; w <= 16 && a + w <= nb; w++) {
        var xs = [], ys = [], ok = true, lp = 0;
        for (var i = a; i < a + w; i++) {
          if (!cuts[i]) { ok = false; break; }
          xs.push(i - a); ys.push(Math.log2(cuts[i].hz)); if (cuts[i].lp) lp++;
        }
        if (!ok) break;
        if (lp < 3) continue;
        var f = linfit(xs, ys), total = f.k * (w - 1);
        if (Math.abs(total) < 1.5 || f.r2 < 0.75) continue;
        var dir = total > 0 ? 1 : -1, same = 0, maxStep = 0;
        for (var j = 1; j < w; j++) {
          var d = (ys[j] - ys[j - 1]) * dir;
          if (d > -0.05) same++;
          if (d > maxStep) maxStep = d;
        }
        if (same < 0.7 * (w - 1) || maxStep > 0.5 * Math.abs(total)) continue;
        cands.push({ a: a, b: a + w, dir: dir, total: total, lo: Math.min.apply(null, ys), hi: Math.max.apply(null, ys), score: Math.abs(total) * f.r2 + 0.01 * w });
      }
    }
    cands.sort(function (x, y) { return y.score - x.score; });
    var taken = new Uint8Array(nb), out = [];
    cands.forEach(function (c) {
      for (var i = c.a; i < c.b; i++) if (taken[i]) return;
      for (var i2 = c.a; i2 < c.b; i2++) taken[i2] = 1;
      var t0 = bars[c.a].t0, t1 = bars[c.b - 1].t1;
      out.push({ t0: r2(t0), t1: r2(t1), dir: c.dir > 0 ? 'open' : 'close', section: sectionAt(sections, (t0 + t1) / 2), oct: r1(Math.abs(c.total)), bars: c.b - c.a, fromHz: Math.round(Math.pow(2, c.dir > 0 ? c.lo : c.hi)), toHz: Math.round(Math.pow(2, c.dir > 0 ? c.hi : c.lo)) });
    });
    return out.sort(function (x, y) { return x.t0 - y.t0; });
  }

  function sectionAt(sections, t) {
    for (var i = 0; i < sections.length; i++) if (t >= sections[i].start && t < sections[i].end) return i;
    return Math.max(0, sections.length - 1);
  }

  /**
   * 上升音效：段落开头前 1–8 小节，4 kHz 以上的“底子”（每拍里 20% 分位的电平——连续的噪声抬它，
   * 一下一下的镲不怎么抬）逐拍稳步抬升 ≥ 6 dB，直线拟合 R² ≥ 0.7，没有哪一拍占掉一半
   */
  var RISER_TILT = 6;   // 高频比 2 kHz 以下多抬 6 dB 以上
  var RISER_FLOOR = 25; // 高频底子低于全曲中位 25 dB 的一律按 −25 dB 算：近乎数字静音的底子随便动一下就是几十 dB，不能当“抬升”
  // 上升音效要像噪声：抬到顶的那半段 4 kHz 以上平坦度的中位数。语料里真的噪声上升音效 0.31–0.47
  // （house 两处、techno、synthwave、cinematic），扫弦 / 人声（male-folk）、弦乐、古风、dnb 的渐强乐句只有 0.04–0.06
  var RISER_NOISE = 0.2;
  var RISER_BODY = 4;   // 2 kHz 以下最多跟着抬 4 dB：上升音效是叠在一层稳定的底子上的效果声，整体一起变响的是渐强 / 推子
  function risersOf(F, sections, beats, meter, airMed, isLp, fades) {
    var out = [];
    if (!beats || beats.length < 8) return out;
    var airDb = new Float32Array(F.n), floorMin = airMed - RISER_FLOOR;
    for (var t = 0; t < F.n; t++) airDb[t] = db(F.air[t]);
    function beatFloor(k) {
      var a = frameAt(F, beats[k]), b = frameAt(F, beats[k + 1]), v = [];
      for (var q = a; q < b; q++) v.push(airDb[q]);
      return v.length ? Math.max(floorMin, percentile(v, 0.2)) : NaN;
    }
    // 窗口一半以上落在开头淡入、结尾淡出里：整首在被推子推着走，高频底子跟着变，不是上升音效
    // （上升音效正好推进淡出的尾段时，窗口只擦到淡出的边，不算）
    function inFade(ta, tb) { return (fades || []).some(function (f) { return Math.min(f[1], tb) - Math.max(f[0], ta) > 0.5 * (tb - ta); }); }
    function beatBody(k) { var a = frameAt(F, beats[k]), b = frameAt(F, beats[k + 1]); return b > a ? db(meanOf(F.below, a, b)) : NaN; }
    for (var i = 1; i < sections.length; i++) {
      // 前后两段是同一种段落（主歌接主歌）：写出来的曲式里是同一段，中间不算进入新段落，不找上升音效
      if (sections[i].role && sections[i].role === sections[i - 1].role) continue;
      var st = sections[i].start, kb = -1;
      for (var k = 0; k < beats.length; k++) if (Math.abs(beats[k] - st) < 0.5 * (beats[Math.min(k + 1, beats.length - 1)] - beats[Math.max(0, k - 1)]) / 2 + 0.03) { kb = k; break; }
      if (kb < 4) continue;
      var best = null;
      [0, 1].forEach(function (endOff) {
        var kEnd = kb - endOff;
        [1, 2, 4, 8].forEach(function (mBars) {
          var len = mBars * meter, k0 = kEnd - len;
          if (k0 < 0 || len < 4) return;
          if (sections[i - 1] && beats[k0] < sections[i - 1].start - 0.01 && mBars > 1) return;
          var xs = [], ys = [];
          for (var q = k0; q < kEnd; q++) { var v = beatFloor(q); if (!(v === v)) return; xs.push(q - k0); ys.push(v); }
          var f = linfit(xs, ys), rise = f.k * (len - 1);
          if (rise < 6 || f.r2 < 0.7) return;
          // 一路往上走，不是一步跳上去再平着：
          //   一小节的窗：六成以上的拍比前一拍高 0.5 dB 以上，中途没有比已到过的最高点回落 3 dB 的坑；
          //   更长的窗：每个一小节的小窗都至少再抬 0.5 dB（最多两成例外）——踩镲、乐器在中途进来然后平着走
          //   （台阶）、前面一大段没声再突然冒出来，都有成片的平台。逐拍的读数本身有 ±2 dB 的起伏，不按拍拍上升要求；
          var maxStep = 0, ups = 0, dip = false, top = -1e9, flatW = 0, nW = 0;
          for (var j = 0; j < ys.length; j++) {
            if (j) { maxStep = Math.max(maxStep, ys[j] - ys[j - 1]); if (ys[j] - ys[j - 1] >= 0.5) ups++; }
            if (ys[j] < top - 3) dip = true;
            top = Math.max(top, ys[j]);
            if (j >= meter) { nW++; if (ys[j] - ys[j - meter] < 0.5) flatW++; }
          }
          var shapeOK = mBars === 1 ? !dip && ups >= 0.6 * (ys.length - 1) : flatW <= 0.2 * nW;
          // 小节里面也在抬：每小节从第 2 拍到最后一拍抬的加起来，至少占总抬升的两成（直线上升占一半）。
          // Pad、和弦换和弦时高频一小节一跳（台阶），跳都落在小节头的一两拍上，小节里面是平的
          var inBar = 0, nIn = 0;
          if (meter >= 3) {
            for (var j2 = 0; j2 + meter - 2 < ys.length; j2++) if (mod(k0 + j2 - kb, meter) === 1) { inBar += ys[j2 + meter - 2] - ys[j2]; nIn++; }
            // 提前一拍收尾的一小节窗凑不满“第 2 拍到最后一拍”（以前这种窗永远是 0，一小节的上升音效接一拍空白全被拦掉）：
            // 改看窗里落在第 3 拍及以后的那几步
            if (!nIn) for (var j3 = 1; j3 < ys.length; j3++) if (mod(k0 + j3 - kb, meter) >= 2) inBar += ys[j3] - ys[j3 - 1];
          }
          if (meter >= 3 && inBar < 0.2 * rise) shapeOK = false;
          if (maxStep > 0.5 * rise || ys[ys.length - 1] < airMed - 10 || !shapeOK) return;
          // 上升音效是高频单独往上走；整个乐队一起渐强（管弦乐的渐强）2 kHz 以下也跟着抬，不算
          var bx = [], by = [];
          for (var q2 = k0; q2 < kEnd; q2++) { var w = beatBody(q2); if (w === w) { bx.push(q2 - k0); by.push(w); } }
          var bodyRise = bx.length >= 3 ? linfit(bx, by).k * (len - 1) : 0;
          if (rise - bodyRise < RISER_TILT || bodyRise > RISER_BODY || inFade(beats[k0], beats[kEnd])) return;
          // 拟合最好的那个窗（差不多好时取长的）：前面平着的小节不算进上升音效
          if (!best || f.r2 > best.r2 + 0.05 || (f.r2 > best.r2 - 0.05 && len > best.len)) best = { len: len, t0: beats[k0], t1: beats[kEnd], rise: rise, r2: f.r2, bodyRise: bodyRise };
        });
      });
      // 同一段时间里有低通在打开（滤波扫频把整片高频一起抬起来），那是扫频，不另算上升音效
      if (best && isLp && isLp(best.t0, best.t1)) best = null;
      // 上升音效是噪声：抬到顶的那半段，4 kHz 以上的谱平坦度（中位）要到 RISER_NOISE。
      // 扫弦、人声、弦乐一句一句渐强时高频也会单独往上走，可那是一根根泛音，平坦度只有噪声的几分之一
      if (best) {
        var fa = frameAt(F, 0.5 * (best.t0 + best.t1)), fb = frameAt(F, best.t1), fl = [];
        for (var q3 = fa; q3 < fb; q3++) if (F.airFlat[q3] >= 0 && airDb[q3] > floorMin) fl.push(F.airFlat[q3]);
        best.noise = fl.length ? median(fl) : 0;
        if (best.noise < RISER_NOISE) best = null;
      }
      if (best) out.push({ t0: r2(best.t0), t1: r2(best.t1), section: i, rise: r1(best.rise), bodyRise: r1(best.bodyRise), bars: best.len / meter, noise: r2(best.noise) });
    }
    return out;
  }

  // ---------- 5. 开头、结尾 ----------

  /** 0.5 秒一块的电平（dB） */
  function blockLevels(F, sec) {
    var step = Math.max(1, Math.round(sec * F.fps)), out = [];
    for (var a = 0; a + step <= F.n; a += step) out.push({ t0: timeAt(F, a), t1: timeAt(F, a + step), v: db(meanOf(F.tot, a, a + step)) });
    return out;
  }

  function countIn(onsets, F, ta, tb) {
    var c = 0;
    onsets.forEach(function (o) { var t = timeAt(F, o); if (t >= ta && t < tb) c++; });
    return c;
  }

  // 短音本身可能占去最后起音后的大部分时间。只检验低于峰值 10 dB 之后
  // 的包络，要求连续走低，排除硬切被平滑窗拖长、先降一级再保持的底噪。
  function shortDecay(F, Ls, lastOn, e, pk) {
    var a = e;
    while (a > lastOn && Ls[a - 1] <= pk - 10) a--;
    var sec = (e - a) / F.fps;
    if (sec < 0.22 || Ls[a] - Ls[e] < 14) return null;
    var xs = [], ys = [];
    for (var t = a; t <= e; t++) { xs.push(t - a); ys.push(Ls[t]); }
    var fit = linfit(xs, ys), mid = Math.round((a + e) / 2);
    if (fit.k >= 0 || fit.r2 < 0.8 || Ls[a] - Ls[mid] < 3 || Ls[mid] - Ls[e] < 3) return null;
    return { sec: r2(sec), drop: Math.round(Ls[a] - Ls[e]) };
  }

  /**
   * 结尾：
   *   fade   最后 ≥ 4 秒电平一路往下、掉 15 dB 以上，中间还在不断有新的起音（音乐在继续，只是被推小）
   *   ringout 最后一下响完就没有新的起音了，延响 ≥ 1.5 秒或能测出更短的连续衰减
   *   cold   最后一下之后 1.5 秒内就没声了，无明确衰减段（急停）
   *   loop   文件结束时还在正常电平上（没有收尾，直接截断）
   */
  var LOW_A = 10, LOW_B = 28;    // 淡出的“小声段”：比起点低 10–28 dB
  function endingOf(F, Ls, body, onsets, duration) {
    var n = F.n;
    if (n < F.fps * 4) return { kind: 'cold', sec: 0, level: null, why: '太短，看不出怎么收尾' };
    // 结尾有一层稳定的底子（底噪、房间声）：最后 1.5 秒每 0.5 秒的电平相差不到 3 dB、比正常低 25 dB 以上，就以它上面 6 dB 为“没声了”
    var blk = blockLevels(F, 0.5), endThr = body - 45;
    var lastB = blk.slice(-3).map(function (b) { return b.v; });
    if (lastB.length === 3 && Math.max.apply(null, lastB) - Math.min.apply(null, lastB) <= 3 && Math.max.apply(null, lastB) <= body - 25) endThr = Math.max(endThr, Math.max.apply(null, lastB) + 6);
    var e = n - 1;
    while (e > 0 && Ls[e] < endThr) e--;
    var tE = timeAt(F, e);
    var lastDb = db(meanOf(F.tot, Math.max(0, n - Math.round(1.1 * F.fps)), Math.max(1, n - Math.round(0.1 * F.fps)))) - body;
    // 淡出：2 秒平滑电平在结尾 45 秒内的最大值，最后一次还在它 1.5 dB 以内的地方算起点；
    // 要一路往下（平滑电平不回升 3 dB 以上），前三分之一、中间三分之一都在往下走（先降一截再平着走的是安静的尾段，不是淡出），
    // 前七成时间里一直有新起音
    var L2 = smoothDb(F.tot, Math.round(F.fps));
    var w0 = Math.max(0, frameAt(F, tE - 45)), top = -1e9;
    for (var t = w0; t <= e; t++) if (L2[t] > top) top = L2[t];
    var s = e;
    while (s > w0 && L2[s] < top - 1.5) s--;
    var tS = timeAt(F, s), fadeLen = tE - tS;
    if (fadeLen >= 4 && top - Ls[e] >= 15 && top >= body - 6) {
      // 形状：每 0.25 秒取一点（到比起点低 30 dB 为止），和两种推子曲线比——dB 上的直线、振幅上的直线（越到后面掉得越快）。
      // 先降一截再平着走、或者一级一级往下掉（安静的尾段、一层层撤掉乐器）都贴不上
      var xs = [], ys = [], step = Math.max(1, Math.round(0.25 * F.fps));
      for (var q = s; q <= e; q += step) { if (L2[q] < top - 30) break; xs.push(timeAt(F, q) - tS); ys.push(L2[q] - top); }
      var res = 1e9, model = '';
      if (xs.length >= 12) {
        var lf = linfit(xs, ys), r = 0;
        for (var i0 = 0; i0 < xs.length; i0++) { var dd = ys[i0] - (lf.k * xs[i0] + lf.c); r += dd * dd; }
        res = Math.sqrt(r / xs.length); model = 'dB';
        var span = xs[xs.length - 1];
        for (var T = span * 1.01; T <= span * 4; T *= 1.05) {
          var r2s = 0;
          for (var i1 = 0; i1 < xs.length; i1++) { var d2 = ys[i1] - 20 * Math.log10(Math.max(1e-3, 1 - xs[i1] / T)); r2s += d2 * d2; }
          r2s = Math.sqrt(r2s / xs.length);
          if (r2s < res) { res = r2s; model = 'amp'; }
        }
      }
      // 三等分：每一段都在往下走（振幅直线的推子前三分之一也有 3 dB 多）
      var thirds = [0, 0, 0];
      if (xs.length >= 12) for (var k3 = 0; k3 < 3; k3++) thirds[k3] = ys[Math.round(k3 * (ys.length - 1) / 3)] - ys[Math.round((k3 + 1) * (ys.length - 1) / 3)];
      // 没有平台：1 秒平滑的电平，每个 3 秒窗都至少再降 0.5 dB（最多一成的窗例外）；一级一级撤乐器、先降一截再平着走的过不了
      var L1 = smoothDb(F.tot, Math.round(0.5 * F.fps)), w3 = Math.round(3 * F.fps), win = 0, bad = 0;
      for (var q2 = s; q2 + w3 <= e && L1[q2] >= top - 30; q2 += Math.round(0.5 * F.fps)) { win++; if (L1[q2] - L1[q2 + w3] < 0.5) bad++; }
      var steady = thirds[0] >= 1.5 && thirds[1] >= 2 && thirds[2] >= 3 && win >= 3 && bad <= 0.1 * win;
      var active = countIn(onsets, F, tS, tS + 0.7 * fadeLen) / Math.max(0.5, 0.7 * fadeLen);
      // 推到很小声（比起点低 10–28 dB）的那一截里还在不断有新的音：真淡出；最后一下响完自己衰减的是余音
      var lowFr = 0, lowOn = 0, onSet = {};
      onsets.forEach(function (o) { onSet[o] = 1; });
      for (var q3 = s; q3 <= e; q3++) if (L1[q3] <= top - LOW_A && L1[q3] >= top - LOW_B) { lowFr++; if (onSet[q3]) lowOn++; }
      var lowRate = lowFr >= F.fps ? lowOn / (lowFr / F.fps) : 0;
      if (res <= 2.5 && steady && active >= 0.5 && lowRate >= 1.5) {
        return { kind: 'fade', sec: r1(fadeLen), level: null, _span: [tS, tE], why: '最后 ' + fadeLen.toFixed(1) + ' 秒电平平滑地一路往下掉了 ' + Math.round(top - Ls[e]) + ' dB（和推子曲线只差 ' + res.toFixed(1) + ' dB），推到比原来低 10–28 dB 时每秒还有 ' + lowRate.toFixed(1) + ' 个新起音：音乐没停，是被推小的淡出' };
      }
    }
    if (lastDb >= -8 && duration - tE < 0.5) {
      return { kind: 'loop', sec: 0, level: r1(lastDb), why: '文件最后一秒还在正常电平上（比全曲中位电平只低 ' + Math.max(0, Math.round(-lastDb)) + ' dB），没有收尾，像是循环到一半截断' };
    }
    // 最后一个听得见的起音之后还响了多久
    var lastOn = -1;
    for (var i = onsets.length - 1; i >= 0; i--) if (onsets[i] <= e - 2 && Ls[onsets[i]] >= body - 30) { lastOn = onsets[i]; break; }
    if (lastOn < 0) return { kind: 'cold', sec: 0, level: null, why: '结尾找不到清楚的最后一下' };
    var tL = timeAt(F, lastOn), decay = Math.max(0, tE - tL);
    var pk = -1e9;
    for (var u = lastOn; u < Math.min(n, lastOn + Math.round(0.2 * F.fps)); u++) pk = Math.max(pk, Ls[u]);
    var lvl = r1(pk - body), soft = pk < body - 12 ? '（最后一下本身就轻，比正常低 ' + Math.round(body - pk) + ' dB）' : '';
    if (decay >= 1.5) {
      // 区分“长音延响”和“突然收住、只剩很轻的尾巴”。不据此猜混响器类型。
      var span = Math.round(0.25 * F.fps);
      var before = db(meanOf(F.tot, Math.max(0, lastOn - span), lastOn));
      var after = db(meanOf(F.tot, lastOn + span, lastOn + 2 * span));
      var fastStop = before >= body - 6 && lvl >= -6 && before - after >= 15 && decay <= 4;
      return { kind: 'ringout', sec: r1(decay), level: lvl, fastStop: fastStop, why: '最后一下在 ' + tL.toFixed(1) + ' 秒' + soft + '，之后不再有新的起音，余音衰减了 ' + decay.toFixed(1) + ' 秒'
        + (fastStop ? '，收住后 0.25–0.5 秒的电平已比收住前低 ' + Math.round(before - after) + ' dB' : '')
        + (decay > 6 ? '（这么长的尾巴可能是延音、长混响，也可能是对最后一个长音做了淡出，分不清）' : '') };
    }
    var tail = shortDecay(F, Ls, lastOn, e, pk);
    if (tail) {
      return { kind: 'ringout', sec: r1(decay), level: lvl, fastStop: false, shortTail: true, tailSec: tail.sec,
        why: '最后一下在 ' + tL.toFixed(1) + ' 秒' + soft + '，之后没有新的起音，低于峰值 10 dB 后又用 ' +
          tail.sec + ' 秒衰减了 ' + tail.drop + ' dB，留下短余响' };
    }
    return { kind: 'cold', sec: r1(decay), level: lvl, why: '最后一下' + soft + '之后 ' + decay.toFixed(1) + ' 秒内就没声了：干脆收住' };
  }

  /**
   * 开头：
   *   fadein   从无到有 ≥ 2.5 秒一路抬上来，中间一直有起音（音乐被推子推进来）
   *   filtered 第一段比全曲暗一个八度以上、低频还在：被低通滤过的开头
   *   sparse   第一段明显更空：整体小 5 dB 以上，或者打击乐 / 低频 / 高频里有一层缺了（低 8 dB 以上）
   *   cold     不是前奏，一开口就是正常电平
   *   full     有前奏，但编配已经是满的
   */
  var FADE_DEFICIT = 15, FADE_RISE = 12;
  function introOf(F, Ls, body, onsets, sections, per, cuts, bars) {
    var n = F.n;
    var headFloor = percentile(Array.prototype.slice.call(Ls, 0, Math.min(n, Math.round(2 * F.fps))), 0.1);
    var thr = Math.max(body - 45, headFloor + 6), s = 0;
    while (s < n - 1 && Ls[s] < thr) s++;
    var tS = timeAt(F, s);
    // 淡入从哪儿量起：开头 2 秒的底子（底噪）比正常低 30 dB 以上时跳过它；底子本身就是淡入的前一截（从 −20 dB 推起）时不跳
    var sF = 0, thrF = Math.max(body - 45, Math.min(headFloor + 6, body - 30));
    while (sF < n - 1 && Ls[sF] < thrF) sF++;
    var tF = timeAt(F, sF);
    // 淡入：从第一块听得见的电平（比正常低 FADE_DEFICIT dB 以上）一路抬到正常（差 4 dB 以内），
    // 抬了 FADE_RISE dB 以上、用时 ≥ 2.5 秒；形状要贴得上一条推子曲线（dB 上的直线或振幅上的直线，R² ≥ 0.8），
    // 没有哪一块独占三成五以上的抬升、没有回落 3 dB 的坑、期间一直有起音。
    // 先安静地平着走、再一步跳到乐队全进（4 小节 Pad 再全编、原声吉他前奏）贴不上推子曲线，也会有一大步：不算淡入
    var blk = blockLevels(F, 0.5).filter(function (b) { return b.t0 >= tF - 0.25; });
    var k4 = -1;
    for (var k = 0; k < blk.length; k++) if (blk[k].v >= body - 4) { k4 = k; break; }
    if (k4 >= 3) {
      var deficit = body - blk[0].v, riseDb = blk[k4].v - blk[0].v, riseSec = blk[k4].t0 - blk[0].t0, maxStep = 0, dips = 0, mx = -1e9;
      var xs = [], ysDb = [], ysAmp = [];
      for (var q = 0; q <= k4; q++) {
        // 第一步不算：振幅上直线的推子（最常见的淡入）一开头在 dB 上抬得最猛，第一块又常只盖住半块声音
        if (q > 1) maxStep = Math.max(maxStep, blk[q].v - blk[q - 1].v);
        if (blk[q].v < mx - 3) dips++;
        mx = Math.max(mx, blk[q].v);
        xs.push(blk[q].t0); ysDb.push(blk[q].v); ysAmp.push(Math.pow(10, (blk[q].v - body) / 20));
      }
      // 没有平台：每 2 秒（4 块）至少再抬 0.5 dB，最多一成半的窗例外。安静地平着走一段、再一步跳到全编的前奏过不了
      var winN = 0, flatN = 0;
      for (var q2 = 0; q2 + 4 <= k4; q2++) { winN++; if (blk[q2 + 4].v - blk[q2].v < 0.5) flatN++; }
      var fitR2 = Math.max(linfit(xs, ysDb).r2, linfit(xs, ysAmp).r2);
      var act = countIn(onsets, F, blk[0].t0, blk[k4].t0) / Math.max(0.5, riseSec);
      if (deficit >= FADE_DEFICIT && riseDb >= FADE_RISE && riseSec >= 2.5 && fitR2 >= 0.8 && maxStep <= Math.min(9, 0.35 * riseDb) && flatN <= 0.15 * winN && dips === 0 && act >= 0.5) {
        return { kind: 'fadein', _span: [blk[0].t0, blk[k4].t0], why: '开头 ' + riseSec.toFixed(1) + ' 秒里电平从比正常低 ' + Math.round(deficit) + ' dB 一路抬到正常（共抬 ' + Math.round(riseDb) + ' dB，和推子曲线的贴合度 R² ' + fitR2.toFixed(2) + '），每 0.5 秒最多抬 ' + maxStep.toFixed(1) + ' dB，期间一直有起音：淡入' };
      }
    }
    if (!sections.length) return { kind: 'full', why: '' };
    var s0 = sections[0], p0 = per[0], songLen = sections[sections.length - 1].end;
    var multi = sections.length >= 2 && (s0.end - s0.start) <= 0.5 * songLen;
    if (multi) {
      // 低通开头：第一段一半以上的小节有 2.8 kHz 以下的低通断崖
      var inBars = [], lpBars = [];
      bars.forEach(function (bar, i) { if (bar.t1 <= s0.end + 0.01 && bar.t0 >= s0.start - 0.01) { inBars.push(i); if (cuts[i] && cuts[i].lp && cuts[i].hz <= 2828) lpBars.push(cuts[i].hz); } });
      if (inBars.length >= 2 && lpBars.length >= 0.5 * inBars.length) {
        return { kind: 'filtered', why: '第一段 ' + inBars.length + ' 小节里有 ' + lpBars.length + ' 小节在约 ' + Math.round(median(lpBars)) + ' Hz 以上一路往下掉（再高一个八度低 15 dB 以上），低频却还在：被低通滤过的开头' };
      }
      var thin = [];
      if (p0.level <= -5) thin.push('整体小 ' + Math.round(-p0.level) + ' dB');
      if (p0.levels.perc !== null && p0.levels.perc <= -8) thin.push('打击乐低 ' + Math.round(-p0.levels.perc) + ' dB');
      var lowEnd = p0.levels.sub !== null ? Math.max(p0.levels.sub, p0.levels.low) : p0.levels.low;
      if (lowEnd !== null && lowEnd <= -8) thin.push('低频低 ' + Math.round(-lowEnd) + ' dB');
      if (p0.levels.high !== null && p0.levels.high <= -8) thin.push('高频低 ' + Math.round(-p0.levels.high) + ' dB');
      if (thin.length) return { kind: 'sparse', why: '第一段比全曲' + thin.join('、') + '：开头编配更空' };
    }
    // 合成器起音也会抬高打击乐频带。总电平接近正文时，仍须尊重已辨明的主鼓入口。
    if (s0.role === 'intro' && s0.drums < 0.35 && sections.some(function (s) { return s.drums >= 0.65; })) {
      return { kind: 'sparse', why: '前奏鼓活跃度只有 ' + r2(s0.drums) + '，主鼓在后续段落才进入' };
    }
    var firstLoud = -1;
    for (var t = s; t < Math.min(n, s + Math.round(1.5 * F.fps)); t++) if (Ls[t] >= body - 4) { firstLoud = t; break; }
    if (s0.role !== 'intro' && firstLoud >= 0) {
      return { kind: 'cold', why: '一开始 ' + (timeAt(F, firstLoud) - tS).toFixed(1) + ' 秒内就到了正常电平，没有前奏，直接进' };
    }
    return { kind: 'full', why: s0.role === 'intro' ? '前奏的电平和各层都接近全曲正常水平：开头就是满编' : '开头没有淡入、滤波或变空的迹象' };
  }

  function fmtDb(v) { return (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(1) + ' dB'; }

  // ---------- 6. 声场宽度、每段 ----------

  /** 车道（listen.js 第一遍）在 [ta, tb) 上的帧范围 */
  function laneRange(A, ta, tb) {
    var a = clamp(Math.round((ta - A.t0) * A.fps), 0, A.n), b = clamp(Math.round((tb - A.t0) * A.fps), 0, A.n);
    return [a, Math.max(a, b)];
  }

  function widthOf(F, A, Lv, body) {
    if (!F.stereo) return { harm: null, perc: null, lead: null };
    var hs = 0, ht = 0, ps = 0, pt = 0;
    for (var t = 0; t < F.n; t++) {
      if (Lv[t] < body - 20) continue;
      var h = 1, p = 0;
      if (A) {
        var fa = clamp(Math.round((timeAt(F, t) - A.t0) * A.fps), 0, A.n - 1);
        h = A.harmE[fa]; p = A.percE[fa];
      }
      if (h >= 2 * p) { hs += F.sBody[t]; ht += F.sBody[t] + F.mBody[t]; }
      if (A && p >= h) { ps += F.sAir[t]; pt += F.sAir[t] + F.air[t]; }
    }
    return { harm: ht > 0 ? r2(hs / ht) : null, perc: pt > 0 ? r2(ps / pt) : null, lead: null };
  }

  var LEVEL_KEYS = ['sub', 'low', 'harm', 'perc', 'high'];

  function perSectionOf(F, A, sections, bars, Lv, body, density) {
    // 每层：逐小节 dB 的中位数做基准
    var lanes = A ? { sub: A.sub, low: A.low, harm: A.harmE, perc: A.percE, high: A.high } : null;
    function laneMean(key, ta, tb) {
      if (lanes) { var r = laneRange(A, ta, tb); return r[1] > r[0] ? meanOf(lanes[key], r[0], r[1]) : 0; }
      var a = frameAt(F, ta), b = frameAt(F, tb);
      if (key === 'low') return meanOf(F.lo, a, b);
      if (key === 'high') return meanOf(F.above, a, b);
      return null;
    }
    var ref = {};
    LEVEL_KEYS.forEach(function (key) {
      var v = bars.map(function (bar) { var m = laneMean(key, bar.t0, bar.t1); return m === null ? null : db(m); }).filter(function (x) { return x !== null && x > -110; });
      ref[key] = v.length ? median(v) : null;
    });
    var bSum = 0, aSum = 0;
    for (var t = 0; t < F.n; t++) { bSum += F.below[t]; aSum += F.above[t]; }
    var songBright = db(aSum) - db(bSum);
    return sections.map(function (sec) {
      var levels = {};
      LEVEL_KEYS.forEach(function (key) {
        var m = laneMean(key, sec.start, sec.end);
        levels[key] = m === null || ref[key] === null ? null : r1(clamp(db(m) - ref[key], -60, 30));
      });
      var a = frameAt(F, sec.start), b = Math.max(a + 1, frameAt(F, sec.end));
      var sb = 0, ab = 0, ss = 0, st = 0;
      for (var q = a; q < b; q++) {
        sb += F.below[q]; ab += F.above[q];
        ss += F.sBody[q] + F.sAir[q]; st += F.sBody[q] + F.sAir[q] + F.mBody[q] + F.air[q];
      }
      var secs = Math.max(0.5, sec.end - sec.start), cnt = 0;
      density.forEach(function (o) { if (o >= sec.start && o < sec.end) cnt++; });
      return {
        levels: levels,
        level: r1(clamp(db(meanOf(F.tot, a, b)) - body, -60, 30)),
        width: F.stereo && st > 0 ? r2(ss / st) : null,
        bright: r1(clamp(db(ab) - db(sb) - songBright, -40, 40)),
        density: r2(cnt / secs),
        sweep: null, riserOut: false, gapOut: 0
      };
    });
  }

  // ---------- 主流程 ----------

  function emptyResult(nSec) {
    var per = [];
    for (var i = 0; i < nSec; i++) per.push({ levels: { sub: null, low: null, harm: null, perc: null, high: null }, level: null, width: null, bright: null, density: null, sweep: null, riserOut: false, gapOut: 0 });
    return {
      reverb: { rt: null, class: null, wet: null, tailDb: null, diffuse: null, lowerBound: false, conf: 0, why: '' },
      echo: null,
      width: { harm: null, perc: null, lead: null },
      noise: { hiss: null, crackle: null, lofi: false, cutoffHz: null, topDrop: null, clicks: 0, why: '' },
      wobble: null,
      sweeps: [], risers: [], gaps: [],
      ending: { kind: null, sec: null, level: null, why: '' },
      intro: { kind: null, why: '' },
      perSection: per
    };
  }

  async function run(input, ctx, onProgress) {
    var mono = input && input.mono;
    var nSec = ctx.sections ? ctx.sections.length : 0;
    if (!mono || mono.length < SR * 2) return emptyResult(nSec);
    // 坏文件解出来的 NaN / ±Infinity 样本当 0：一个坏样本就能让后面整条滤波链都变成 NaN，比较全不成立，报出一大堆“噼啪声”
    for (var z = 0; z < mono.length; z++) if (mono[z] - mono[z] !== 0) { mono = Float32Array.from(mono, function (v) { return v - v === 0 ? v : 0; }); break; }
    var chans = input.chans && input.chans.length >= 2 && input.chans[0].length === mono.length ? input.chans : null;
    // 侧声道按单声道同样的增益缩放（mono 已经被 analysis.js 归一过）
    var side = null;
    if (chans) {
      var L = chans[0], R = chans[1], em = 0, en = 0;
      side = new Float32Array(mono.length);
      for (var i = 0; i < mono.length; i++) {
        var lv = L[i], rv = R[i];
        if (lv - lv !== 0) lv = 0;
        if (rv - rv !== 0) rv = 0;
        var mid = (lv + rv) / 2; em += mid * mid; en += mono[i] * mono[i]; side[i] = (lv - rv) / 2;
      }
      var g = em > 0 ? Math.sqrt(en / em) : 1;
      for (var j = 0; j < side.length; j++) side[j] *= g;
    }
    var prog = function (a, b) { return function (x) { if (onProgress) onProgress(a + (b - a) * clamp(x, 0, 1)); }; };
    var F = await frameFeatures(mono, side, prog(0, 0.7));
    await tick();
    var duration = ctx.duration || mono.length / SR;
    var A = ctx.lanes && ctx.lanes.onset && ctx.lanes.n ? ctx.lanes : null;
    var bpm = ctx.bpm > 0 ? ctx.bpm : 0, bp = bpm ? 60 / bpm : 0.5, meter = ctx.meter || 4, barLen = bp * meter;
    var bars = ctx.bars && ctx.bars.length ? ctx.bars : [{ t0: 0, t1: duration }];
    var sections = ctx.sections && ctx.sections.length ? ctx.sections : [{ start: 0, end: duration, role: 'loop', b0: 0, b1: bars.length }];
    var Lv = new Float32Array(F.n);
    for (var t = 0; t < F.n; t++) Lv[t] = db(F.tot[t]);
    var body = bodyLevel(F, bars);
    var Ls = smoothDb(F.tot, 2), Lm = smoothDb(F.tot, 4);

    var reverb = reverbOf(F);
    if (onProgress) onProgress(0.75);
    await tick();
    var noise = noiseOf(F, Lv, body, mono, ctx);
    if (onProgress) onProgress(0.85);
    await tick();

    var onsets = riseOnsets(F);
    var density = A ? pickOnsets(A) : onsets.map(function (o) { return timeAt(F, o); });
    var per = perSectionOf(F, A, sections, bars, Lv, body, density);
    var cuts = barCutoffs(F, bars, Lv, body);
    var sweeps = bpm ? sweepsOf(cuts, bars, sections) : [];
    var airAll = [];
    for (var q = 0; q < F.n; q++) if (Lv[q] >= body - 25) airAll.push(db(F.air[q]));
    var isLp = function (ta, tb) {
      var n0 = 0, lp = 0;
      bars.forEach(function (bar, i) { if (bar.t0 >= ta - 0.05 && bar.t1 <= tb + 0.05) { n0++; if (cuts[i] && cuts[i].lp) lp++; } });
      var sw = sweeps.some(function (x) { return x.dir === 'open' && Math.min(x.t1, tb) - Math.max(x.t0, ta) > 0.5 * (tb - ta); });
      return sw || (n0 > 0 && lp >= 0.5 * n0);
    };
    var ending = endingOf(F, Lm, body, onsets, duration);
    var intro = introOf(F, Lm, body, onsets, sections, per, cuts, bars);
    var fades = [ending._span, intro._span].filter(Boolean);
    delete ending._span; delete intro._span;
    var risers = bpm ? risersOf(F, sections, ctx.beats, meter, airAll.length ? median(airAll) : -100, isLp, fades) : [];
    var gaps = gapsOf(F, Ls, sections, bp, barLen);
    var width = widthOf(F, A, Lv, body);
    var echo = echoOf(F, onsets, body, bpm);

    sweeps.forEach(function (sw) {
      var best = -1, bo = 0;
      sections.forEach(function (sec, i) {
        var o = Math.min(sec.end, sw.t1) - Math.max(sec.start, sw.t0);
        if (o > bo) { bo = o; best = i; }
      });
      if (best >= 0 && per[best]) per[best].sweep = sw.dir;
    });
    risers.forEach(function (r) { if (per[r.section - 1]) per[r.section - 1].riserOut = true; });
    gaps.forEach(function (gp) { if (per[gp.before - 1]) per[gp.before - 1].gapOut = gp.dur; });
    if (onProgress) onProgress(1);

    delete reverb._est;
    return {
      reverb: reverb, echo: echo, width: width, noise: noise, wobble: null,
      sweeps: sweeps, risers: risers, gaps: gaps, ending: ending, intro: intro, perSection: ctx.sections && ctx.sections.length ? per : []
    };
  }

  /** 把结果里的 NaN / Infinity 换成 null（不该出现，兜底） */
  function clean(o) {
    if (typeof o === 'number') return isFinite(o) ? o : null;
    if (Array.isArray(o)) return o.map(clean);
    if (o && typeof o === 'object') { var r = {}; Object.keys(o).forEach(function (k) { r[k] = clean(o[k]); }); return r; }
    return o;
  }

  /**
   * @param {{mono: Float32Array, chans?: Float32Array[]}} input  22050 Hz；mono 是 analysis.js 归一过的单声道
   * @param {{sr, beats, bars, meter, sections, lanes, bpm, duration, lufs}} ctx
   * @returns {Promise<Space>} 出错也不抛，返回一份“什么都没测到”的结果（带 _error）
   */
  async function analyze(input, ctx, onProgress) {
    ctx = ctx || {};
    var nSec = ctx.sections ? ctx.sections.length : 0;
    try {
      return clean(await run(input, ctx, onProgress));
    } catch (e) {
      var o = emptyResult(nSec);
      o._error = String(e && e.stack || e);
      return o;
    }
  }

  var api = {
    analyze: analyze,
    _internals: { frameFeatures: frameFeatures, linfit: linfit, decaySegments: decaySegments, reverbOf: reverbOf, rtMode: rtMode, clicksOf: clicksOf, topCutoff: topCutoff, riseOnsets: riseOnsets, endingOf: endingOf, introOf: introOf, gapsOf: gapsOf, sweepsOf: sweepsOf, barCutoffs: barCutoffs, risersOf: risersOf, smoothDb: smoothDb, bodyLevel: bodyLevel, echoOf: echoOf }
  };
  root.TheOne = root.TheOne || {};
  root.TheOne.space = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
