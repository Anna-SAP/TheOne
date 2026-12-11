/*
 * THE ONE — Song2Prompt 主旋律听写
 *
 * 从混音里把“最显眼的那条旋律线”（人声或领奏乐器）听出来，量出写提示词、做专业解读要用的细节：
 *   音域       稳健的最低 / 最高音、中位音、跨度，最高音落在哪一段
 *   音程       级进多还是跳进多，最大的跳进有多大
 *   节奏       每秒几个音、多少音落在反拍和十六分的 e / a 上、多少音提前半拍抢进来
 *   乐句       一句多长（秒和小节）、句子的整体走向（上行、下行、拱形……）、动机重复了多少
 *   演唱 / 演奏 颤音（频率、幅度）、滑音、音高稳不稳（合成器 / 修音那种“平”）
 *   音阶       调内音、五声音阶、布鲁斯色彩音各占多少
 *   像不像人声 颤音 + 滑音 + 换气式的乐句 + 人声音区，四项分开给出依据
 *
 * 方法：Salamon & Gómez 2012（Melodia）的简化版。
 *   频谱峰（抛物线插值、等响度加权）→ 10 音分一格的谐波求和显著度（55 Hz–3.9 kHz，10 个谐波，0.8 递减，cos² 核）
 *   → 按连续性把显著度峰连成音高轮廓 → 轮廓特征（长度、显著度、音高、颤音）→ 有声判定、八度错误和离群轮廓剔除
 *   → 每帧取最显著的轮廓 → 用谐波位置精修音高 → 按调音偏差校正、带迟滞地切成音符。
 * 只做测量，不依赖 DOM，浏览器和 Node 都能跑，不联网。
 */
(function (root) {
  'use strict';

  var NOTE = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];

  // 分析参数：先 2 倍抽取到约 11 kHz，1024 点窗（≈93 ms），帧移 128（≈11.6 ms，86 帧/秒）
  var N = 1024, HOP = 128, M = N >> 1;
  var FMIN = 55, NB = 740;                 // 显著度网格：55 Hz 起 10 音分一格，740 格到约 3.9 kHz
  var NH = 10, ALPHA = 0.8;                // 谐波个数、谐波权重递减
  var KPK = 16;                            // 每帧参与求和的频谱峰个数上限（按加权幅度取最大的）
  var NSP = 5;                             // 每帧保留的显著度峰个数
  var PEAK_LO = 50, PEAK_HI = 5000;        // 频谱峰的频率范围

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
  function median(arr) {
    if (!arr.length) return 0;
    var a = arr.slice().sort(function (x, y) { return x - y; }), h = a.length >> 1;
    return a.length & 1 ? a[h] : 0.5 * (a[h - 1] + a[h]);
  }
  function percentile(arr, p) {
    if (!arr.length) return 0;
    var a = arr.slice().sort(function (x, y) { return x - y; });
    var i = (a.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
    return a[lo] + (a[hi] - a[lo]) * (i - lo);
  }
  /** 按时值加权的分位数：items = [{v, w}] */
  function wPercentile(items, p) {
    if (!items.length) return 0;
    var a = items.slice().sort(function (x, y) { return x.v - y.v; }), tot = 0, i;
    for (i = 0; i < a.length; i++) tot += a[i].w;
    if (tot <= 0) return a[a.length >> 1].v;
    var target = p * tot, acc = 0;
    for (i = 0; i < a.length; i++) { acc += a[i].w; if (acc >= target - 1e-9) return a[i].v; }
    return a[a.length - 1].v;
  }
  function noteName(m) { return m === null || m === undefined ? '' : NOTE[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1); }

  // ---------- FFT：512 点复数 FFT 拼出 1024 点实数 FFT ----------

  var fftT = null;
  function tables() {
    if (fftT) return fftT;
    var n = M, bits = Math.round(Math.log2(n));
    var rev = new Uint32Array(n), cs = new Float64Array(n >> 1), sn = new Float64Array(n >> 1);
    for (var i = 0; i < n; i++) {
      var r = 0;
      for (var b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
      rev[i] = r;
    }
    for (var k = 0; k < n >> 1; k++) { cs[k] = Math.cos(2 * Math.PI * k / n); sn[k] = Math.sin(2 * Math.PI * k / n); }
    var win = new Float64Array(N), wsum = 0;
    for (var w = 0; w < N; w++) { win[w] = 0.5 - 0.5 * Math.cos(2 * Math.PI * w / N); wsum += win[w]; }
    // 实数 FFT 拆分用的旋转因子 e^{-2πik/N}
    var tc = new Float64Array(M + 1), ts = new Float64Array(M + 1);
    for (var q = 0; q <= M; q++) { tc[q] = Math.cos(2 * Math.PI * q / N); ts[q] = Math.sin(2 * Math.PI * q / N); }
    return (fftT = { rev: rev, cos: cs, sin: sn, win: win, norm: 2 / wsum, tc: tc, ts: ts });
  }
  function cfft(re, im, T) {
    var n = M, rev = T.rev, c = T.cos, s = T.sin;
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
  /** x[off..off+N) 加 Hann 窗做实数 FFT，幅度谱（正弦峰值≈幅度）写进 mag[k0-1..k1+1] */
  function magFrame(x, off, T, zr, zi, mag, k0, k1) {
    var win = T.win, len = x.length;
    for (var n = 0; n < M; n++) {
      var i0 = off + 2 * n, i1 = i0 + 1;
      zr[n] = (i0 < len ? x[i0] : 0) * win[2 * n];
      zi[n] = (i1 < len ? x[i1] : 0) * win[2 * n + 1];
    }
    cfft(zr, zi, T);
    var tc = T.tc, ts = T.ts, norm = T.norm;
    for (var k = k0 - 1; k <= k1 + 1; k++) {
      var a = k % M, b = (M - k) % M;
      var er = 0.5 * (zr[a] + zr[b]), ei = 0.5 * (zi[a] - zi[b]);
      var or = 0.5 * (zi[a] + zi[b]), oi = -0.5 * (zr[a] - zr[b]);
      var xr = er + tc[k] * or + ts[k] * oi, xi = ei + tc[k] * oi - ts[k] * or;
      mag[k] = Math.sqrt(xr * xr + xi * xi) * norm;
    }
  }

  // ---------- 抽取 ----------

  function lowpass(sr, f0) {
    var w = 2 * Math.PI * f0 / sr, al = Math.sin(w) / (2 * Math.SQRT1_2), c = Math.cos(w), a0 = 1 + al;
    return [(1 - c) / 2 / a0, (1 - c) / a0, (1 - c) / 2 / a0, -2 * c / a0, (1 - al) / a0];
  }
  /** 两级二阶低通后每 D 个取一个 */
  function decimate(x, D, sr) {
    if (D <= 1) return x;
    var c = lowpass(sr, 0.45 * sr / D);
    var n = Math.floor(x.length / D), out = new Float32Array(n);
    var a1 = 0, a2 = 0, y1 = 0, y2 = 0, b1 = 0, b2 = 0, z1 = 0, z2 = 0;
    for (var i = 0, j = 0; i < x.length; i++) {
      var v = x[i];
      if (!(v === v)) v = 0; // NaN 当 0
      var y = c[0] * v + c[1] * a1 + c[2] * a2 - c[3] * y1 - c[4] * y2;
      a2 = a1; a1 = v; y2 = y1; y1 = y;
      var z = c[0] * y + c[1] * b1 + c[2] * b2 - c[3] * z1 - c[4] * z2;
      b2 = b1; b1 = y; z2 = z1; z1 = z;
      if (i % D === 0 && j < n) out[j++] = z;
    }
    return out;
  }

  // ---------- 等响度加权（ISO 226 的 40 phon 曲线取反，1 kHz 为 0 dB） ----------
  // 用 40 phon 而不是更平的 80 phon：低音线的能量几乎全在 200 Hz 以下，按耳朵在中等音量下的灵敏度压下去，
  // 它才不会盖过旋律；人声的基频虽然也被压低，但谐波求和靠 2、3、4 次谐波照样能把基频找回来

  var EL_F = [20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000];
  var EL_DB = [99.85, 93.94, 88.17, 82.63, 77.78, 73.08, 68.48, 64.37, 60.59, 56.7, 53.41, 50.4, 47.58, 44.98, 43.05, 41.34, 40.06, 40.01, 41.82, 42.51, 39.23, 36.51, 35.61, 36.65, 40.01, 45.83, 51.8, 54.28];
  function eqLoud(f) {
    var ref = 40;
    if (f <= EL_F[0]) return Math.pow(10, (ref - EL_DB[0]) / 20);
    for (var i = 1; i < EL_F.length; i++) {
      if (f <= EL_F[i]) {
        var u = Math.log(f / EL_F[i - 1]) / Math.log(EL_F[i] / EL_F[i - 1]);
        return Math.pow(10, (ref - (EL_DB[i - 1] + u * (EL_DB[i] - EL_DB[i - 1]))) / 20);
      }
    }
    return Math.pow(10, (ref - EL_DB[EL_DB.length - 1]) / 20);
  }

  // ---------- 第一步：频谱峰 → 谐波求和显著度 → 每帧几个显著度峰 ----------

  async function salience(y, esr, onProgress) {
    var T = tables(), binHz = esr / N;
    var nFr = Math.max(0, Math.floor((y.length - N) / HOP) + 1);
    var k0 = Math.max(2, Math.ceil(PEAK_LO / binHz)), k1 = Math.min(M - 2, Math.floor(PEAK_HI / binHz));
    var zr = new Float64Array(M), zi = new Float64Array(M), mag = new Float64Array(M + 2), S = new Float64Array(NB);
    var W = new Float64Array(M + 1);
    for (var k = 0; k <= M; k++) W[k] = eqLoud(Math.max(1, k * binHz));
    var L2H = new Float64Array(NH + 1), HW = new Float64Array(NH + 1);
    for (var h = 1; h <= NH; h++) { L2H[h] = 120 * Math.log2(h); HW[h] = Math.pow(ALPHA, h - 1); }
    var KT = new Float64Array(1001); // cos² 核：距离（格）×100 → 权重；10 格 = 1 个半音
    for (var q = 0; q <= 1000; q++) { var dd = q / 1000; KT[q] = Math.pow(Math.cos(dd * Math.PI / 2), 2); }
    var lfMin = Math.log2(FMIN);

    var pkF = new Float32Array(nFr * KPK), pkA = new Float32Array(nFr * KPK), pkN = new Uint8Array(nFr);
    var spB = new Float32Array(nFr * NSP), spS = new Float32Array(nFr * NSP), spN = new Uint8Array(nFr);
    var pitched = new Float32Array(nFr), level = new Float32Array(nFr);
    var topF = new Float64Array(KPK), topA = new Float64Array(KPK);
    var spTb = new Float64Array(NSP), spTs = new Float64Array(NSP);
    var gmax = 0;

    for (var fr = 0; fr < nFr; fr++) {
      magFrame(y, fr * HOP, T, zr, zi, mag, k0, k1);
      var fmax = 0;
      for (k = k0; k <= k1; k++) if (mag[k] > fmax) fmax = mag[k];
      level[fr] = fmax;
      if (fmax > gmax) gmax = fmax;
      if (fmax < 1e-6) continue;
      var thr = fmax * 0.01, nTop = 0, sumA = 0;
      for (k = k0; k <= k1; k++) {
        var m = mag[k];
        if (m <= thr || m <= mag[k - 1] || m < mag[k + 1]) continue;
        var la = Math.log(mag[k - 1] + 1e-12), lb = Math.log(m), lc = Math.log(mag[k + 1] + 1e-12);
        var den = la - 2 * lb + lc, p = den < 0 ? clamp(0.5 * (la - lc) / den, -0.5, 0.5) : 0;
        var a = Math.exp(lb - 0.25 * (la - lc) * p) * W[k], f = (k + p) * binHz;
        sumA += a;
        // 插进按幅度降序的前 KPK 个
        if (nTop < KPK || a > topA[nTop - 1]) {
          var pos = nTop < KPK ? nTop++ : KPK - 1;
          while (pos > 0 && topA[pos - 1] < a) { topA[pos] = topA[pos - 1]; topF[pos] = topF[pos - 1]; pos--; }
          topA[pos] = a; topF[pos] = f;
        }
      }
      if (!nTop) continue;
      pkN[fr] = nTop;
      for (var t = 0; t < nTop; t++) { pkF[fr * KPK + t] = topF[t]; pkA[fr * KPK + t] = topA[t]; }
      // 谐波求和
      S.fill(0);
      for (t = 0; t < nTop; t++) {
        var lf = 120 * (Math.log2(topF[t]) - lfMin), amp = topA[t];
        for (h = 1; h <= NH; h++) {
          var b = lf - L2H[h];
          if (b < -10) break;
          if (b > NB + 9) continue;
          var g = amp * HW[h];
          var j0 = Math.max(0, Math.ceil(b - 9.999)), j1 = Math.min(NB - 1, Math.floor(b + 9.999));
          for (var j = j0; j <= j1; j++) {
            var d = j - b; if (d < 0) d = -d;
            S[j] += g * KT[(d * 100) | 0];
          }
        }
      }
      // 显著度峰：取最大的 NSP 个，抛物线插值到小数格
      var ns = 0, smax = 0;
      for (j = 1; j < NB - 1; j++) {
        var s = S[j];
        if (s <= S[j - 1] || s < S[j + 1] || s <= 0) continue;
        if (s > smax) smax = s;
        if (ns < NSP || s > spTs[ns - 1]) {
          var ps = ns < NSP ? ns++ : NSP - 1;
          var dn = S[j - 1] - 2 * s + S[j + 1], off = dn < 0 ? clamp(0.5 * (S[j - 1] - S[j + 1]) / dn, -0.5, 0.5) : 0;
          while (ps > 0 && spTs[ps - 1] < s) { spTs[ps] = spTs[ps - 1]; spTb[ps] = spTb[ps - 1]; ps--; }
          spTs[ps] = s; spTb[ps] = j + off;
        }
      }
      spN[fr] = ns;
      for (t = 0; t < ns; t++) { spB[fr * NSP + t] = spTb[t]; spS[fr * NSP + t] = spTs[t]; }
      // 有调性程度：最高显著度 / 全部峰幅度之和。单个谐波音接近 0.5–1，噪声很低
      pitched[fr] = sumA > 0 ? smax / sumA : 0;
      if ((fr & 1023) === 1023) { if (onProgress) onProgress(0.75 * fr / nFr); await tick(); }
    }
    return { nFr: nFr, fps: esr / HOP, t0: N / 2 / esr, binHz: binHz, pkF: pkF, pkA: pkA, pkN: pkN, spB: spB, spS: spS, spN: spN, pitched: pitched, level: level, gmax: gmax };
  }

  // ---------- 第二步：显著度峰连成音高轮廓 ----------

  function contours(SA) {
    var nFr = SA.nFr, fps = SA.fps, spB = SA.spB, spS = SA.spS, spN = SA.spN;
    // S+：帧内不低于最强峰一半、且不比全曲较响处（每帧最强峰的 90 分位）低 18 dB 以上的峰；
    // 其余（不低于最强峰 1/4）只能延长已有轮廓。门槛是相对的：主歌比副歌轻几 dB 也照样能起轮廓
    var tops = [], fr, q;
    for (fr = 0; fr < nFr; fr += 2) if (spN[fr]) tops.push(spS[fr * NSP]);
    var gThr = 0.125 * percentile(tops, 0.9);
    var GAP = Math.max(2, Math.round(0.05 * fps)), MINUS = Math.round(0.1 * fps), MINLEN = Math.round(0.1 * fps);
    var active = [], done = [], used = new Uint8Array(NSP);
    function close(c) {
      // 去掉尾部只靠 S− 延长出来的帧
      var end = c.lastPlus;
      if (end - c.start + 1 >= MINLEN) {
        c.pitch.length = end - c.start + 1; c.sal.length = end - c.start + 1;
        done.push(c);
      }
    }
    for (fr = 0; fr < nFr; fr++) {
      var n = spN[fr], top0 = n ? spS[fr * NSP] : 0;
      // 关掉断开太久的轮廓
      for (var a = active.length - 1; a >= 0; a--) {
        if (fr - active[a].last > GAP + 1) { close(active[a]); active.splice(a, 1); }
      }
      for (var ai = 0; ai < active.length; ai++) active[ai].ext = false;
      for (q = 0; q < n; q++) {
        var b = spB[fr * NSP + q], s = spS[fr * NSP + q];
        var plus = s >= 0.5 * top0 && s >= gThr;
        if (!plus && s < 0.25 * top0) continue;
        var best = null, bd = 8.0001;
        for (ai = 0; ai < active.length; ai++) {
          var c = active[ai];
          if (c.ext) continue;
          if (!plus && c.minus >= MINUS) continue;
          var d = Math.abs(c.pitch[c.pitch.length - 1] - b);
          // 跨过空帧时按空了几帧放宽
          if (d < bd * Math.max(1, (fr - c.last) * 0.75)) { bd = d; best = c; }
        }
        if (best) {
          // 补上中间的空帧（线性插值、显著度记 0）
          var lastP = best.pitch[best.pitch.length - 1];
          for (var g = best.last + 1; g < fr; g++) { best.pitch.push(lastP + (b - lastP) * (g - best.last) / (fr - best.last)); best.sal.push(0); }
          best.pitch.push(b); best.sal.push(s); best.last = fr; best.ext = true;
          if (plus) { best.minus = 0; best.lastPlus = fr; } else best.minus++;
        } else if (plus) {
          active.push({ start: fr, last: fr, lastPlus: fr, minus: 0, pitch: [b], sal: [s], ext: true });
        }
      }
    }
    active.forEach(close);
    done = linkFragments(done, fps);
    // 轮廓特征
    done.forEach(function (c) {
      var L = c.pitch.length, ss = 0, sn = 0, pm = 0, i;
      for (i = 0; i < L; i++) { if (c.sal[i] > 0) { ss += c.sal[i]; sn++; } pm += c.pitch[i]; }
      pm /= L;
      var pv = 0;
      for (i = 0; i < L; i++) pv += (c.pitch[i] - pm) * (c.pitch[i] - pm);
      // 粗糙度：相邻帧音高差的平均绝对值（音分）。真实的音高曲线是平滑的（颤音也只有每帧十几音分），噪声里随机连起来的峰忽上忽下
      var rd = 0;
      for (i = 1; i < L; i++) rd += Math.abs(c.pitch[i] - c.pitch[i - 1]);
      c.rough = L > 1 ? rd / (L - 1) * 10 : 0;
      c.end = c.start + L - 1;
      c.total = ss; c.mean = sn ? ss / sn : 0; c.pmean = pm; c.pstd = Math.sqrt(pv / L);
      c.vib = L >= 0.3 * fps ? vibratoOf(c.pitch.map(function (x) { return x * 10; }), fps).ok : false;
    });
    return done;
  }

  /**
   * 同一个音高上被短暂“掉下去”打断的碎片（铺底的拍频、颤音琴、扫弦的间隙），间隔 ≤ 120 ms、音高差 ≤ 30 音分，接回一条：
   * 一个持续的伴奏音要按整条来评判它突不突出，而不是在旋律的休止里冒出来的一小段
   */
  function linkFragments(list, fps) {
    var LINK = Math.round(0.12 * fps);
    list.sort(function (a, b) { return a.start - b.start; });
    var out = [], open = [];
    list.forEach(function (c) {
      var best = null, bd = 3.0001;
      for (var i = 0; i < open.length; i++) {
        var o = open[i], gap = c.start - (o.start + o.pitch.length - 1);
        if (gap < 1 || gap > LINK) continue;
        var d = Math.abs(o.pitch[o.pitch.length - 1] - c.pitch[0]);
        if (d < bd) { bd = d; best = o; }
      }
      if (best) {
        var last = best.start + best.pitch.length - 1, lp = best.pitch[best.pitch.length - 1];
        for (var g = last + 1; g < c.start; g++) { best.pitch.push(lp + (c.pitch[0] - lp) * (g - last) / (c.start - last)); best.sal.push(0); }
        for (var k = 0; k < c.pitch.length; k++) { best.pitch.push(c.pitch[k]); best.sal.push(c.sal[k]); }
      } else { out.push(c); open.push(c); }
      // 只保留还可能接得上的
      open = open.filter(function (o) { return c.start - (o.start + o.pitch.length - 1) <= LINK; });
    });
    return out;
  }

  /**
   * 颤音：去掉线性趋势后，在 3.5–9 Hz 上找最强的正弦成分。
   * rate 在 4–8.5 Hz、半峰峰值（extent）≥ 12 音分、能解释一半以上的起伏、至少一个半周期，才算颤音
   */
  function vibratoOf(cents, fps) {
    var L = cents.length;
    if (L < 8) return { ok: false, rate: 0, extent: 0, share: 0 };
    var sx = 0, sy = 0, sxx = 0, sxy = 0, i;
    for (i = 0; i < L; i++) { sx += i; sy += cents[i]; sxx += i * i; sxy += i * cents[i]; }
    var den = L * sxx - sx * sx, slope = den ? (L * sxy - sx * sy) / den : 0, icp = (sy - slope * sx) / L;
    var x = new Float64Array(L), v = 0;
    for (i = 0; i < L; i++) { x[i] = cents[i] - (icp + slope * i); v += x[i] * x[i]; }
    v /= L;
    if (v <= 1e-9) return { ok: false, rate: 0, extent: 0, share: 0 };
    var bestP = 0, bestF = 0;
    for (var f = 3.5; f <= 9.001; f += 0.1) {
      var w = 2 * Math.PI * f / fps, re = 0, im = 0;
      for (i = 0; i < L; i++) { re += x[i] * Math.cos(w * i); im -= x[i] * Math.sin(w * i); }
      var p = re * re + im * im;
      if (p > bestP) { bestP = p; bestF = f; }
    }
    var amp = 2 * Math.sqrt(bestP) / L, share = clamp(amp * amp / 2 / v, 0, 1);
    var ok = bestF >= 4 && bestF <= 8.5 && amp >= 12 && share >= 0.45 && L / fps >= 1.5 / bestF;
    return { ok: ok, rate: bestF, extent: amp, share: share };
  }

  // ---------- 第三步：有声判定、八度错误、离群轮廓，然后逐帧选轮廓 ----------

  /**
   * 轮廓的选择分：平均显著度（不按总显著度：长时间铺着的和弦、低音会压过一个个短音符的旋律），
   * 短于 0.25 s 的按长度开方打折；再按音高每高一个八度 ×√2（“高声部优势”：几个声部差不多响时，耳朵把最高的那个听成旋律）
   */
  var ENV = typeof process !== 'undefined' && process.env ? process.env : {};
  var TILT = +(ENV.MEL_TILT || 0.35), TILT_TOP = 660;
  var VARB = +(ENV.MEL_VARB || 0.8), SUST = +(ENV.MEL_SUST || 0.6), LOWP = +(ENV.MEL_LOWP || 1);
  function scoreOf(c, fps) {
    var sdC = c.pstd * 10, len = c.pitch.length / fps;
    var vb = 1 + VARB * clamp((sdC - 3) / 12, 0, 1) + (c.vib ? 0.3 * VARB : 0);
    // 很长、音高纹丝不动的音：铺底、持续和弦、长音吉他，多半是伴奏
    var sus = len >= 1.5 && sdC < 4 ? SUST : 1;
    // 低音区：C3 以下逐渐压低，到 C2 只剩一半（低音线不当旋律）
    var midi = 33 + c.pmean / 10, low = LOWP ? clamp(1 - 0.5 * (48 - midi) / 12, 0.5, 1) : 1;
    return c.mean * Math.sqrt(Math.min(1, len / 0.25)) * Math.pow(2, TILT * (Math.min(c.pmean, TILT_TOP) - 360) / 120) * vb * sus * low;
  }

  /** 逐帧取分最高的轮廓；再把胜出的音高做 5 秒滑动平均，得到“旋律大致在哪个音区”的参考线 */
  function winners(cs, nFr, fps) {
    var owner = new Int32Array(nFr).fill(-1), best = new Float64Array(nFr);
    cs.forEach(function (c, ci) {
      var s = c.score;
      for (var i = 0; i < c.pitch.length; i++) {
        var fr = c.start + i;
        if (s > best[fr]) { best[fr] = s; owner[fr] = ci; }
      }
    });
    var half = Math.round(2.5 * fps), cn = new Float64Array(nFr + 1), cd = new Float64Array(nFr + 1), i;
    for (i = 0; i < nFr; i++) {
      var o = owner[i], w = o >= 0 ? 1 : 0;
      cn[i + 1] = cn[i] + (w ? cs[o].pitch[i - cs[o].start] : 0); cd[i + 1] = cd[i] + w;
    }
    var P = new Float64Array(nFr), last = -1;
    for (i = 0; i < nFr; i++) {
      var a = Math.max(0, i - half), b = Math.min(nFr, i + half + 1), dd = cd[b] - cd[a];
      P[i] = dd > 0 ? (cn[b] - cn[a]) / dd : -1;
    }
    for (i = 0; i < nFr; i++) { if (P[i] >= 0) last = P[i]; else if (last >= 0) P[i] = last; }
    last = -1;
    for (i = nFr - 1; i >= 0; i--) { if (P[i] >= 0) last = P[i]; else P[i] = last >= 0 ? last : 300; }
    return { owner: owner, P: P };
  }
  function distTo(c, P) {
    var s = 0;
    for (var i = 0; i < c.pitch.length; i++) s += Math.abs(c.pitch[i] - P[c.start + i]);
    return s / c.pitch.length;
  }

  /**
   * 一对相差八度、时间重叠的轮廓，删哪个：看低的那个在重叠帧里奇次谐波（3、5、7 次）和偶次谐波（2、4、6、8 次）的平均强度。
   * 基频不算（等响度加权把低音的基频压得很低）。真实的乐音频谱包络是平滑的，奇偶差不多（比值≈1）：
   * 高的那个只是它的偶次谐波凑出来的影子，删高的；奇次明显弱（< 0.45）：偶次谐波上另有一个独立的、更响的音
   * （低八度只是它的“次谐波影子”，或者是被盖住的伴奏），删低的
   */
  function octaveLoser(lo, hi, SA) {
    var o0 = Math.max(lo.start, hi.start), o1 = Math.min(lo.end, hi.end), odd = 0, even = 0, nOdd = 0, nEven = 0;
    for (var fr = o0; fr <= o1; fr++) {
      var f0 = FMIN * Math.pow(2, lo.pitch[fr - lo.start] / 120), base = fr * KPK, n = SA.pkN[fr];
      for (var t = 0; t < n; t++) {
        var f = SA.pkF[base + t], h = Math.round(f / f0);
        if (h < 2 || h > 8 || Math.abs(1200 * Math.log2(f / (h * f0))) > 40) continue;
        if (h & 1) odd += SA.pkA[base + t]; else even += SA.pkA[base + t];
      }
      // 带内有几个奇 / 偶次谐波位置（分母）
      for (var hh = 2; hh <= 8; hh++) if (hh * f0 < PEAK_HI) { if (hh & 1) nOdd++; else nEven++; }
    }
    if (!nOdd || !nEven) return hi;
    var ratio = (odd / nOdd) / (even / nEven + 1e-12);
    return ratio < 0.45 ? lo : hi;
  }

  /**
   * 突出程度：这条轮廓在它存在的每一帧里，比同时在场的“别的声部”（音高差 1.5 个半音以上、又不是八度关系的轮廓）
   * 里最强的那个高出多少倍，取中位数。只铺着和弦时几个声部差不多响（≈1.1–1.3）；旋律压在伴奏上面时明显更高
   */
  function predominance(cs, nFr) {
    var at = [], i;
    for (i = 0; i < nFr; i++) at.push(null);
    cs.forEach(function (c, ci) {
      for (var k = 0; k < c.pitch.length; k++) { var fr = c.start + k; (at[fr] || (at[fr] = [])).push(ci); }
    });
    var ratios = cs.map(function () { return []; });
    for (var fr = 0; fr < nFr; fr++) {
      var list = at[fr];
      if (!list) continue;
      for (var a = 0; a < list.length; a++) {
        var ca = cs[list[a]], pa = ca.pitch[fr - ca.start], comp = 0;
        for (var b = 0; b < list.length; b++) {
          if (a === b) continue;
          var cb = cs[list[b]], d = Math.abs(cb.pitch[fr - cb.start] - pa);
          if (d < 15 || Math.abs(d - 120) < 5 || Math.abs(d - 240) < 5 || Math.abs(d - 190) < 5) continue;
          if (cb.score > comp) comp = cb.score;
        }
        ratios[list[a]].push(comp > 0 ? ca.score / comp : 10);
      }
    }
    cs.forEach(function (c, ci) { c.pred = ratios[ci].length ? median(ratios[ci]) : 10; });
  }

  var PRED = 1.5;
  function selectMelody(cs, nFr, fps, SA) {
    if (!cs.length) return { cs: [], owner: new Int32Array(nFr).fill(-1) };
    cs.forEach(function (c) { c.score = scoreOf(c, fps); });
    // 1. 太弱的不要：比主旋律的响度（每帧胜出轮廓平均显著度的 75 分位）低 20 dB 以上
    var w0 = winners(cs, nFr, fps).owner, ws = [];
    for (var f = 0; f < nFr; f += 2) if (w0[f] >= 0) ws.push(cs[w0[f]].mean);
    var level = percentile(ws, 0.75);
    var keep = cs.filter(function (c) { return c.mean >= 0.1 * level; });
    // 2. 八度重影
    keep.sort(function (a, b) { return a.start - b.start; });
    var drop = new Set();
    for (var i = 0; i < keep.length; i++) {
      var a = keep[i];
      for (var j = i + 1; j < keep.length && keep[j].start <= a.end; j++) {
        var b = keep[j];
        var o0 = Math.max(a.start, b.start), o1 = Math.min(a.end, b.end);
        if (o1 - o0 + 1 < 0.5 * Math.min(a.pitch.length, b.pitch.length)) continue;
        var dsum = 0;
        for (var t = o0; t <= o1; t++) dsum += a.pitch[t - a.start] - b.pitch[t - b.start];
        var dm = dsum / (o1 - o0 + 1);
        if (Math.abs(Math.abs(dm) - 120) > 5) continue;
        drop.add(dm < 0 ? octaveLoser(a, b, SA) : octaveLoser(b, a, SA));
      }
    }
    keep = keep.filter(function (c) { return !drop.has(c); });
    // 3. 有声判定：要比同时在场的别的声部突出（带颤音的放宽）
    predominance(keep, nFr);
    keep = keep.filter(function (c) { return c.pred >= PRED || (c.vib && c.pred >= 1.1); });
    // 4. 离旋律参考线（胜出音高的 5 秒滑动平均）一个八度以外的轮廓不要，迭代两次
    for (var it = 0; it < 2 && keep.length; it++) {
      var P = winners(keep, nFr, fps).P;
      keep = keep.filter(function (c) { return distTo(c, P) <= 120; });
    }
    return { cs: keep, owner: winners(keep, nFr, fps).owner };
  }

  // ---------- 第四步：精修音高、切音符 ----------

  /** 用落在谐波位置上的频谱峰把 10 音分网格上的音高精修到 1 音分级 */
  function refine(SA, fr, bin) {
    var f0 = FMIN * Math.pow(2, bin / 120), base = fr * KPK, n = SA.pkN[fr];
    var acc = 0, wsum = 0;
    for (var t = 0; t < n; t++) {
      var f = SA.pkF[base + t], h = Math.round(f / f0);
      if (h < 1 || h > 6) continue;
      var dev = 1200 * Math.log2(f / (h * f0));
      if (Math.abs(dev) > 35) continue;
      var w = SA.pkA[base + t] * Math.pow(ALPHA, h - 1);
      acc += w * dev; wsum += w;
    }
    var cents = wsum > 0 ? acc / wsum : 0;
    return 69 + 12 * Math.log2(f0 / 440) + cents / 100;
  }

  function emptyMelody(nSec) {
    var secs = [];
    for (var i = 0; i < nSec; i++) secs.push({ voiced: 0, lo: null, hi: null, median: null, density: 0 });
    return {
      present: false, voiced: 0, notes: [], lo: null, hi: null, min: null, max: null, median: null, span: 0,
      stepwise: 0, leap: 0, same: 0, bigLeap: 0, density: 0, offbeat: null, anticip: null,
      phrase: 0, phraseBars: null, phrases: 0,
      vibrato: { share: 0, rate: null, extent: null }, glide: 0, steady: 0,
      scale: null, contour: 'flat', repeat: 0,
      vocalLike: 0, vocalWhy: { vibrato: 0, glide: 0, phrase: 0, register: 0 },
      peak: null, sections: secs, confidence: 0
    };
  }

  /**
   * @param {Float32Array} mono 22050 Hz 单声道
   * @param {{sr?:number, tuning?:number, beats?:number[], bars?:{t0:number,t1:number}[], sections?:{start:number,end:number,role?:string}[],
   *          key?:{tonic:number, mode:string, clarity:number}, duration?:number, bpm?:number}} ctx
   * @param {(fraction:number)=>void} [onProgress]
   */
  async function analyze(mono, ctx, onProgress, opts) {
    ctx = ctx || {};
    DEBUG = opts && opts.debug ? {} : null;
    var nSec = Array.isArray(ctx.sections) ? ctx.sections.length : 0;
    try {
      var out = await analyzeInner(mono, ctx, onProgress);
      if (DEBUG) { out._debug = DEBUG; DEBUG = null; }
      if (onProgress) onProgress(1);
      return out;
    } catch (e) {
      if (onProgress) onProgress(1);
      var em = emptyMelody(nSec);
      em.error = String(e && e.message || e);
      return em;
    }
  }

  async function analyzeInner(mono, ctx, onProgress) {
    var sr = fin(ctx.sr, 22050) || 22050;
    var secs = Array.isArray(ctx.sections) ? ctx.sections : [];
    if (!mono || !mono.length || mono.length / sr < 2) return emptyMelody(secs.length);
    var duration = mono.length / sr;
    var D = Math.max(1, Math.round(sr / 11025)), esr = sr / D;
    var y = decimate(mono, D, sr);
    await tick();
    var SA = await salience(y, esr, onProgress);
    y = null;
    var nFr = SA.nFr, fps = SA.fps;
    if (nFr < 10 || SA.gmax < 1e-5) return emptyMelody(secs.length);
    // 太安静的帧（比全曲最响处低 50 dB 以上）不算
    var floor = SA.gmax * Math.pow(10, -50 / 20);
    for (var fr = 0; fr < nFr; fr++) if (SA.level[fr] < floor) SA.spN[fr] = 0;
    var cs = contours(SA);
    if (onProgress) onProgress(0.82);
    await tick();
    var sel = selectMelody(cs, nFr, fps, SA);
    if (DEBUG) { DEBUG.all = cs; DEBUG.sel = sel; DEBUG.fps = fps; DEBUG.t0 = SA.t0; DEBUG.SA = SA; }
    // 逐帧旋律音高（MIDI 小数，已按调音校正）
    var tuning = clamp(fin(ctx.tuning, 0), -50, 50);
    var pitch = new Float32Array(nFr), voiced = new Uint8Array(nFr), owner = sel.owner;
    for (fr = 0; fr < nFr; fr++) {
      var ci = owner[fr];
      if (ci < 0) continue;
      var c = sel.cs[ci];
      var m = refine(SA, fr, c.pitch[fr - c.start]) - tuning / 100;
      if (!isFinite(m)) continue;
      pitch[fr] = m; voiced[fr] = 1;
    }
    if (onProgress) onProgress(0.88);
    await tick();
    return describe(pitch, voiced, owner, SA, ctx, duration);
  }

  // ---------- 第五步：音符、乐句、统计 ----------

  function describe(pitch, voiced, owner, SA, ctx, duration) {
    var nFr = SA.nFr, fps = SA.fps, t0 = SA.t0;
    var secs = Array.isArray(ctx.sections) ? ctx.sections : [];
    function tAt(fr) { return t0 + fr / fps; }

    // 1. 按“同一条轮廓的连续帧”切段，段内中值平滑后带迟滞地量化成音符
    var notes = [], i = 0, MEDW = 7, buf = new Float64Array(2 * MEDW + 1);
    while (i < nFr) {
      if (!voiced[i]) { i++; continue; }
      var j = i;
      while (j + 1 < nFr && voiced[j + 1] && owner[j + 1] === owner[i]) j++;
      segment(i, j);
      i = j + 1;
    }
    function segment(a, b) {
      var L = b - a + 1, sm = new Float64Array(L), k;
      for (k = 0; k < L; k++) {
        var w = Math.min(MEDW, k, L - 1 - k), n = 0;
        for (var q = -w; q <= w; q++) buf[n++] = pitch[a + k + q];
        sm[k] = medianOf(buf, n);
      }
      var cur = Math.round(sm[0]), s0 = 0, pend = -1, HY = 0.7, HOLD = 3;
      for (k = 1; k < L; k++) {
        if (Math.abs(sm[k] - cur) > HY) {
          if (pend < 0) pend = k;
          if (k - pend + 1 >= HOLD) {
            push(a + s0, a + pend - 1, cur);
            s0 = pend; cur = Math.round(sm[k]); pend = -1;
          }
        } else pend = -1;
      }
      push(a + s0, b, cur);
    }
    function push(fa, fb, approx) {
      if (fb < fa) return;
      notes.push({ fa: fa, fb: fb, approx: approx });
    }
    // 2. 太短的（< 60 ms，多半是滑音的过渡）并进相邻、音高更近的那个音
    var MINF = Math.max(2, Math.round(0.06 * fps));
    for (var pass = 0; pass < 2; pass++) {
      for (i = 0; i < notes.length; i++) {
        var nt = notes[i];
        if (nt.fb - nt.fa + 1 >= MINF) continue;
        var prev = i > 0 && notes[i - 1].fb >= nt.fa - 1 ? notes[i - 1] : null;
        var next = i + 1 < notes.length && notes[i + 1].fa <= nt.fb + 1 ? notes[i + 1] : null;
        var tgt = prev && next ? (Math.abs(prev.approx - nt.approx) <= Math.abs(next.approx - nt.approx) ? prev : next) : prev || next;
        if (tgt === prev && prev) prev.fb = nt.fb;
        else if (tgt === next && next) next.fa = nt.fa;
        if (tgt || pass === 1) { notes.splice(i, 1); i--; }
      }
    }
    // 3. 相邻同音、几乎不断开的合成一个音（轮廓断开但其实是同一个音）
    for (i = notes.length - 1; i > 0; i--) {
      if (notes[i].approx === notes[i - 1].approx && notes[i].fa - notes[i - 1].fb <= 2) { notes[i - 1].fb = notes[i].fb; notes.splice(i, 1); }
    }
    // 4. 每个音的音高 = 内部帧（去掉两头各 40 ms）的中位数
    var EDGE = Math.round(0.04 * fps);
    notes = notes.map(function (nt) {
      var a = nt.fa, b = nt.fb;
      if (b - a + 1 > 2 * EDGE + 3) { a += EDGE; b -= EDGE; }
      var vals = [];
      for (var k = a; k <= b; k++) if (voiced[k]) vals.push(pitch[k]);
      var med = vals.length ? median(vals) : nt.approx, midi = Math.round(med);
      var sd = 0;
      for (k = 0; k < vals.length; k++) sd += (vals[k] - med) * (vals[k] - med);
      sd = vals.length ? Math.sqrt(sd / vals.length) * 100 : 0;
      return { fa: nt.fa, fb: nt.fb, ia: a, ib: b, t0: tAt(nt.fa) - 0.5 / fps, t1: tAt(nt.fb) + 0.5 / fps, midi: midi, cents: Math.round((med - midi) * 100), sd: sd };
    });
    // 起点补偿：93 ms 的窗在音头之前就“听到”了新音，起点整体偏早；用示例校准过的固定偏移
    notes.forEach(function (nt) { nt.t0 += ONSET_BIAS; if (nt.t1 < nt.t0 + 0.02) nt.t1 = nt.t0 + 0.02; });

    var vCount = 0;
    for (i = 0; i < nFr; i++) vCount += voiced[i];
    var voicedSec = vCount / fps;
    var res = emptyMelody(secs.length);
    res.voiced = r3(clamp(voicedSec / Math.max(duration, 1e-6), 0, 1));
    if (notes.length < 3) return res;

    // 音域
    var items = notes.map(function (n) { return { v: n.midi, w: n.t1 - n.t0 }; });
    res.lo = wPercentile(items, 0.05); res.hi = wPercentile(items, 0.95); res.median = wPercentile(items, 0.5);
    res.span = res.hi - res.lo;
    var longish = notes.filter(function (n) { return n.t1 - n.t0 >= 0.15; });
    res.min = longish.length ? Math.min.apply(null, longish.map(function (n) { return n.midi; })) : res.lo;
    res.max = longish.length ? Math.max.apply(null, longish.map(function (n) { return n.midi; })) : res.hi;

    // 乐句：间隔 ≥ 0.25 s 就断句
    var phrases = [], cur = [notes[0]];
    for (i = 1; i < notes.length; i++) {
      if (notes[i].t0 - notes[i - 1].t1 >= 0.25) { phrases.push(cur); cur = []; }
      cur.push(notes[i]);
    }
    phrases.push(cur);
    var plens = phrases.map(function (p) { return p[p.length - 1].t1 - p[0].t0; });
    res.phrases = phrases.length;
    res.phrase = r2(median(plens));
    var barLen = medianBar(ctx);
    res.phraseBars = barLen ? r1(res.phrase / barLen) : null;

    // 音程（乐句内相邻两个音）
    var ivs = [], same = 0;
    phrases.forEach(function (p) {
      for (var k = 1; k < p.length; k++) {
        var d = Math.abs(p[k].midi - p[k - 1].midi);
        if (d === 0) same++; else ivs.push(d);
      }
    });
    var nIv = ivs.length + same;
    res.same = nIv ? r3(same / nIv) : 0;
    res.stepwise = ivs.length ? r3(ivs.filter(function (d) { return d <= 2; }).length / ivs.length) : 0;
    res.leap = ivs.length ? r3(ivs.filter(function (d) { return d >= 5; }).length / ivs.length) : 0;
    res.bigLeap = ivs.length ? Math.round(percentile(ivs, 0.95)) : 0;
    res.density = r2(notes.length / Math.max(voicedSec, 1e-6));

    // 和拍子网格的关系
    var rh = rhythmOf(notes, ctx);
    res.offbeat = rh.offbeat; res.anticip = rh.anticip;

    // 颤音 / 稳定 / 滑音
    var longN = notes.filter(function (n) { return n.t1 - n.t0 >= 0.3; });
    var vibN = [], steadyN = 0;
    longN.forEach(function (n) {
      var cents = [];
      for (var k = n.ia; k <= n.ib; k++) if (voiced[k]) cents.push(pitch[k] * 100);
      var v = vibratoOf(cents, fps);
      if (v.ok) vibN.push(v);
      else if (n.sd < 8) steadyN++;
    });
    res.vibrato = {
      share: longN.length ? r3(vibN.length / longN.length) : 0,
      rate: vibN.length ? r2(median(vibN.map(function (v) { return v.rate; }))) : null,
      extent: vibN.length ? Math.round(median(vibN.map(function (v) { return v.extent; }))) : null
    };
    res.steady = longN.length ? r3(steadyN / longN.length) : 0;
    res.glide = r3(glideOf(notes, pitch, voiced, fps));

    // 音阶
    res.scale = scaleOf(notes, ctx.key);
    // 乐句走向、动机重复
    var shapes = phraseShapes(phrases);
    res.contour = shapes.contour;
    res.repeat = r3(shapes.repeat);

    // 最高音（至少 0.25 s，且不比 p95 高出 4 个半音以上，避开偶发的八度错误）
    var cand = notes.filter(function (n) { return n.t1 - n.t0 >= 0.25 && n.midi <= res.hi + 4; });
    if (cand.length) {
      var top = Math.max.apply(null, cand.map(function (n) { return n.midi; }));
      var best = cand.filter(function (n) { return n.midi === top; }).sort(function (a, b) { return (b.t1 - b.t0) - (a.t1 - a.t0) || a.t0 - b.t0; })[0];
      res.peak = { midi: top, t: r2(best.t0), section: sectionAt(secs, best.t0) };
    }

    // 分段
    res.sections = secs.map(function (s) {
      var a = Math.max(0, Math.floor((fin(s.start, 0) - t0) * fps)), b = Math.min(nFr, Math.ceil((fin(s.end, 0) - t0) * fps));
      var v = 0;
      for (var k = a; k < b; k++) v += voiced[k];
      var span = Math.max(1e-6, fin(s.end, 0) - fin(s.start, 0)), vs = v / fps;
      var its = [], cnt = 0;
      notes.forEach(function (n) {
        var o = Math.min(n.t1, s.end) - Math.max(n.t0, s.start);
        if (o > 0) its.push({ v: n.midi, w: o });
        if (n.t0 >= s.start && n.t0 < s.end) cnt++;
      });
      var vr = clamp(vs / span, 0, 1), ok = vr >= 0.1 && its.length >= 2;
      return {
        voiced: r3(vr),
        lo: ok ? wPercentile(its, 0.05) : null, hi: ok ? wPercentile(its, 0.95) : null, median: ok ? wPercentile(its, 0.5) : null,
        density: vs > 0.5 ? r2(cnt / vs) : 0
      };
    });

    // 像不像人声
    var why = vocalWhy(res, phrases, plens);
    res.vocalWhy = why;
    res.vocalLike = r3(0.35 * why.vibrato + 0.3 * why.glide + 0.15 * why.phrase + 0.2 * why.register);

    // 置信度与“有没有旋律线”：有声时长、音符数、音高种类、帧的“有调性”程度
    var pv = [];
    for (i = 0; i < nFr; i++) if (voiced[i]) pv.push(SA.pitched[i]);
    var pitchedMed = pv.length ? median(pv) : 0;
    var distinct = {};
    notes.forEach(function (n) { if (n.t1 - n.t0 >= 0.1) distinct[n.midi] = 1; });
    var nDistinct = Object.keys(distinct).length;
    res.confidence = r3(clamp(Math.min(res.voiced / 0.4, 1) * Math.min(pitchedMed / 0.3, 1) * Math.min(nDistinct / 5, 1), 0, 1));
    res.pitched = r3(pitchedMed);
    res.present = res.voiced >= 0.2 && notes.length >= Math.max(8, 0.1 * duration) && nDistinct >= 3 && pitchedMed >= PITCHED_MIN;

    res.notes = notes.map(function (n) { return { t0: r3(n.t0), t1: r3(n.t1), midi: n.midi, cents: n.cents }; });
    return res;
  }

  var DEBUG = null;
  var ONSET_BIAS = 0.0;     // 校准后再定
  var PITCHED_MIN = 0.15;   // 校准后再定

  function medianOf(buf, n) {
    var a = Array.prototype.slice.call(buf, 0, n).sort(function (x, y) { return x - y; }), h = n >> 1;
    return n & 1 ? a[h] : 0.5 * (a[h - 1] + a[h]);
  }

  function medianBar(ctx) {
    var bars = Array.isArray(ctx.bars) ? ctx.bars : [];
    var ls = bars.map(function (b) { return fin(b.t1, 0) - fin(b.t0, 0); }).filter(function (x) { return x > 0.3 && x < 10; });
    return ls.length ? median(ls) : 0;
  }
  function sectionAt(secs, t) {
    for (var i = 0; i < secs.length; i++) if (t >= secs[i].start && t < secs[i].end) return i;
    return secs.length ? (t < secs[0].start ? 0 : secs.length - 1) : null;
  }

  /** 音头落在拍子网格的哪个位置：十六分音符量化，偏差超过 0.3 个十六分的不算 */
  function rhythmOf(notes, ctx) {
    var beats = Array.isArray(ctx.beats) ? ctx.beats.filter(function (b) { return typeof b === 'number' && isFinite(b); }) : [];
    if (!(fin(ctx.bpm, 0) > 0) || beats.length < 8) return { offbeat: null, anticip: null };
    var off = 0, ant = 0, n = 0, bi = 0;
    notes.forEach(function (nt) {
      var t = nt.t0;
      while (bi + 1 < beats.length && beats[bi + 1] <= t) bi++;
      if (t < beats[0] || bi + 1 >= beats.length) return;
      var b0 = beats[bi], b1 = beats[bi + 1], len = b1 - b0;
      if (len <= 0) return;
      var q = (t - b0) / len * 4, qi = Math.round(q);
      if (Math.abs(q - qi) > 0.3) return;
      n++;
      if (qi === 4 || qi === 0) return;
      off++;
      // 抢拍：在下一拍之前一个八分或十六分进来，并且一直唱过下一拍
      if ((qi === 2 || qi === 3) && nt.t1 >= b1 + 0.25 * len) ant++;
    });
    if (n < 8) return { offbeat: null, anticip: null };
    return { offbeat: r3(off / n), anticip: r3(ant / n) };
  }

  /** 滑音：相邻两个音（音高差 ≥ 1 个半音，几乎连着）之间，原始音高曲线在中间区域停留 ≥ 2 帧、而且是连续移动过去的 */
  function glideOf(notes, pitch, voiced, fps) {
    var trans = 0, glides = 0, W = Math.round(0.08 * fps);
    for (var i = 1; i < notes.length; i++) {
      var a = notes[i - 1], b = notes[i];
      var d = b.midi - a.midi;
      if (Math.abs(d) < 1 || b.fa - a.fb > Math.round(0.06 * fps)) continue;
      trans++;
      var lo = Math.min(a.midi, b.midi), mid0 = lo + 0.25 * Math.abs(d), mid1 = lo + 0.75 * Math.abs(d);
      var f0 = Math.max(a.fa, a.fb - W), f1 = Math.min(b.fb, b.fa + W), inMid = 0, cont = true;
      for (var k = f0; k <= f1; k++) {
        if (!voiced[k]) { cont = false; break; }
        if (k > f0 && Math.abs(pitch[k] - pitch[k - 1]) > 0.8) { cont = false; break; }
        if (pitch[k] > mid0 && pitch[k] < mid1) inMid++;
      }
      if (cont && inMid >= 2) glides++;
    }
    return trans ? glides / trans : 0;
  }

  /** 和调的关系：调内（大调自然音阶；小调自然小调加导音）、五声（关系大调的大调五声）、布鲁斯色彩音 */
  function scaleOf(notes, key) {
    if (!key || !(fin(key.clarity, 0) >= 0.5) || typeof key.tonic !== 'number') return null;
    var minor = key.mode === 'minor';
    var dia = minor ? [0, 2, 3, 5, 7, 8, 10, 11] : [0, 2, 4, 5, 7, 9, 11];
    var pent = minor ? [0, 3, 5, 7, 10] : [0, 2, 4, 7, 9];
    var blue = minor ? [6] : [3, 6, 10];
    var tot = 0, a = 0, p = 0, b = 0;
    notes.forEach(function (n) {
      var w = n.t1 - n.t0, pc = ((n.midi - key.tonic) % 12 + 12) % 12;
      tot += w;
      if (dia.indexOf(pc) >= 0) a += w;
      if (pent.indexOf(pc) >= 0) p += w;
      if (blue.indexOf(pc) >= 0) b += w;
    });
    if (tot <= 0) return null;
    return { inKey: r3(a / tot), penta: r3(p / tot), blue: r3(b / tot) };
  }

  /** 乐句的平均走向、动机重复 */
  function phraseShapes(phrases) {
    var K = 9, R = 16;
    var good = phrases.filter(function (p) { return p.length >= 3 && p[p.length - 1].t1 - p[0].t0 >= 0.6; });
    if (!good.length) return { contour: 'flat', repeat: 0 };
    function curve(p, n) {
      var t0 = p[0].t0, dur = p[p.length - 1].t1 - t0, out = new Float64Array(n), k = 0;
      for (var i = 0; i < n; i++) {
        var t = t0 + (i + 0.5) / n * dur;
        while (k + 1 < p.length && p[k + 1].t0 <= t) k++;
        out[i] = p[k].midi;
      }
      return out;
    }
    var avg = new Float64Array(K), wsum = 0, ranges = [];
    var curves = good.map(function (p) {
      var c = curve(p, K), m = 0, i;
      for (i = 0; i < K; i++) m += c[i];
      m /= K;
      var w = p[p.length - 1].t1 - p[0].t0, mn = Infinity, mx = -Infinity;
      for (i = 0; i < K; i++) { avg[i] += w * (c[i] - m); if (c[i] < mn) mn = c[i]; if (c[i] > mx) mx = c[i]; }
      wsum += w; ranges.push(mx - mn);
      return c;
    });
    for (var i = 0; i < K; i++) avg[i] /= wsum;
    var a = (avg[0] + avg[1] + avg[2]) / 3, m = (avg[3] + avg[4] + avg[5]) / 3, z = (avg[6] + avg[7] + avg[8]) / 3;
    var rng = Math.max.apply(null, avg) - Math.min.apply(null, avg), rise = z - a, hump = m - (a + z) / 2;
    var contour;
    if (rng < 0.8) contour = median(ranges) >= 3 ? 'wave' : 'flat';
    else if (Math.abs(hump) >= 0.5 && Math.abs(hump) >= 0.8 * Math.abs(rise)) contour = hump > 0 ? 'arch' : 'valley';
    else if (rise >= 0.6) contour = 'rising';
    else if (rise <= -0.6) contour = 'falling';
    else contour = 'wave';
    void curves;

    // 动机重复：重采样成 16 点的音高曲线，去掉整体移调后平均差 < 0.6 个半音、时长相近、音数相近，就算同一个动机
    var desc = good.map(function (p) {
      var c = curve(p, R), md = median(Array.prototype.slice.call(c));
      for (var i = 0; i < R; i++) c[i] -= md;
      return { c: c, d: p[p.length - 1].t1 - p[0].t0, n: p.length, md: md };
    });
    var hit = new Uint8Array(desc.length);
    for (var x = 0; x < desc.length; x++) {
      for (var y = x + 1; y < desc.length; y++) {
        var A = desc[x], B = desc[y];
        var dr = A.d / B.d, nr = A.n / B.n;
        if (dr < 0.7 || dr > 1.43 || nr < 0.6 || nr > 1.67 || Math.abs(A.md - B.md) > 7) continue;
        var diffs = [];
        for (var k = 0; k < R; k++) diffs.push(A.c[k] - B.c[k]);
        var off = median(diffs), mad = 0;
        for (k = 0; k < R; k++) mad += Math.abs(diffs[k] - off);
        if (mad / R < 0.6) { hit[x] = 1; hit[y] = 1; }
      }
    }
    var rep = 0;
    for (x = 0; x < hit.length; x++) rep += hit[x];
    return { contour: contour, repeat: desc.length >= 2 ? rep / desc.length : 0 };
  }

  /**
   * 像不像人声，四项各 0–1：
   *   vibrato  长音里带 4–8 Hz 颤音的比例（三成以上记满分）
   *   glide    音和音之间滑过去的比例，加上长音的音高不“死平”
   *   phrase   有换气式的断句：乐句 0.8–10 秒的时长占比
   *   register 中位音高落在人声常用区 A2–G5（45–79）记满分，往外 7 个半音降到 0
   */
  function vocalWhy(res, phrases, plens) {
    var vib = res.vibrato.share > 0 && res.vibrato.rate >= 4 && res.vibrato.rate <= 8 ? clamp(res.vibrato.share / 0.3, 0, 1) : 0;
    var gl = clamp(0.6 * clamp(res.glide / 0.3, 0, 1) + 0.4 * (1 - res.steady), 0, 1);
    var tot = 0, ok = 0;
    plens.forEach(function (l) { tot += l; if (l >= 0.8 && l <= 10) ok += l; });
    var ph = tot > 0 ? ok / tot : 0;
    var md = res.median, reg = md === null ? 0 : md < 45 ? clamp(1 - (45 - md) / 7, 0, 1) : md > 79 ? clamp(1 - (md - 79) / 7, 0, 1) : 1;
    return { vibrato: r2(vib), glide: r2(gl), phrase: r2(ph), register: r2(reg) };
  }

  var api = { analyze: analyze, NOTE: NOTE, noteName: noteName, _internals: { vibratoOf: vibratoOf, scaleOf: scaleOf, phraseShapes: phraseShapes, rhythmOf: rhythmOf, eqLoud: eqLoud } };
  root.TheOne = root.TheOne || {};
  root.TheOne.melody = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
