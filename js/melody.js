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
  /** 两级二阶低通后每 D 个取一个。传入右声道时边取差边抽取，省下一整条侧声道的内存。 */
  function decimate(x, D, sr, right, gain) {
    if (D <= 1) return right ? x.map(function (v, i) { return gain * (v - right[i]); }) : x;
    var c = lowpass(sr, 0.45 * sr / D);
    var n = Math.floor(x.length / D), out = new Float32Array(n);
    var a1 = 0, a2 = 0, y1 = 0, y2 = 0, b1 = 0, b2 = 0, z1 = 0, z2 = 0;
    for (var i = 0, j = 0; i < x.length; i++) {
      var v = right ? gain * (x[i] - right[i]) : x[i];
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

  async function salience(y, esr, onProgress, probe) {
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
    var pitched = new Float32Array(nFr), level = new Float32Array(nFr), sumAll = new Float32Array(nFr);
    var topF = new Float64Array(KPK), topA = new Float64Array(KPK);
    var spTb = new Float64Array(NSP), spTs = new Float64Array(NSP);
    var gmax = 0;

    for (var fr = 0; fr < nFr; fr++) {
      magFrame(y, fr * HOP, T, zr, zi, mag, k0, k1);
      if (probe) probe.frame(fr, mag);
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
      sumAll[fr] = sumA;
      if ((fr & 1023) === 1023) { if (onProgress) onProgress(0.75 * fr / nFr); await tick(); }
    }
    return { nFr: nFr, fps: esr / HOP, t0: N / 2 / esr, binHz: binHz, pkF: pkF, pkA: pkA, pkN: pkN, spB: spB, spS: spS, spN: spN, pitched: pitched, level: level, sumAll: sumAll, gmax: gmax };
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
          if (d < bd) { bd = d; best = c; }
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
      // 局部起伏：音高减去 0.25 s 滑动平均后的均方根（音分）。颤音、人声的抖动在这里；音和音之间的移动不算
      var hw = Math.round(0.125 * fps), cum = new Float64Array(L + 1), dv = 0;
      for (i = 0; i < L; i++) cum[i + 1] = cum[i] + c.pitch[i];
      for (i = 0; i < L; i++) {
        var a0 = Math.max(0, i - hw), a1 = Math.min(L, i + hw + 1), ma = (cum[a1] - cum[a0]) / (a1 - a0);
        dv += (c.pitch[i] - ma) * (c.pitch[i] - ma);
      }
      c.dev = Math.sqrt(dv / L) * 10;
      // 自身的“有调性”程度：这条轮廓的显著度占该帧全部频谱峰幅度的比例（噪声、镲片里随机连起来的峰很低）
      var pt = 0, pn = 0;
      for (i = 0; i < L; i++) if (c.sal[i] > 0 && SA.sumAll[c.start + i] > 0) { pt += c.sal[i] / SA.sumAll[c.start + i]; pn++; }
      c.pit = pn ? pt / pn : 0;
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
      // 逐点旋转代替逐点三角函数
      var w = 2 * Math.PI * f / fps, cw = Math.cos(w), sw = Math.sin(w), c = 1, sn = 0, re = 0, im = 0;
      for (i = 0; i < L; i++) {
        re += x[i] * c; im -= x[i] * sn;
        var c2 = c * cw - sn * sw; sn = sn * cw + c * sw; c = c2;
      }
      var p = re * re + im * im;
      if (p > bestP) { bestP = p; bestF = f; }
    }
    var amp = 2 * Math.sqrt(bestP) / L, share = clamp(amp * amp / 2 / v, 0, 1);
    // 判定仍用整音的平均幅度（门槛按它定的）；报出来的幅度另算，见 vibExtent
    var ok = bestF >= 4 && bestF <= 8.5 && amp >= 12 && share >= 0.45 && L / fps >= 1.5 / bestF;
    return { ok: ok, rate: bestF, extent: ok ? vibExtent(cents, fps, bestF) : amp, share: share };
  }
  /**
   * 颤音幅度（半峰峰值）：整音一起拟合会把颤音还没起来的音头（歌手一般 0.2–0.4 s 后才开始颤）平均进去，读数只有真值的一半左右。
   * 这里先减去一个周期长的滑动平均（去掉音高的慢走和滑音的残余），再在一个周期长的滑窗里算均方根 ×√2（正弦的半峰峰值），
   * 取滑窗里的 90 分位：颤音完全起来那一段的幅度。
   * 最后除以分析窗对颤音的平滑：93 ms 的窗把音高在窗内平均，颤音越快读得越小。
   * 在恒定颤音的合成音上实测：4 Hz 读成 0.96、5.5 Hz 0.92、8 Hz 0.85 倍，按 1 − 0.0025·f² 补回
   */
  function vibExtent(cents, fps, f) {
    var L = cents.length, P = Math.max(4, Math.round(fps / f)), i;
    if (L < P + 2) return 0;
    var cum = new Float64Array(L + 1);
    for (i = 0; i < L; i++) cum[i + 1] = cum[i] + cents[i];
    var h = P >> 1, x = new Float64Array(L);
    for (i = 0; i < L; i++) {
      var a = Math.max(0, i - h), b = Math.min(L, a + P);
      a = Math.max(0, b - P);
      x[i] = cents[i] - (cum[b] - cum[a]) / (b - a);
    }
    var sq = new Float64Array(L + 1), loc = [];
    for (i = 0; i < L; i++) sq[i + 1] = sq[i] + x[i] * x[i];
    for (i = 0; i + P <= L; i++) loc.push(Math.sqrt(2 * (sq[i + P] - sq[i]) / P));
    return percentile(loc, 0.9) / Math.max(0.5, 1 - 0.0025 * f * f);
  }

  // ---------- 第三步：有声判定、八度错误、离群轮廓，然后逐帧选轮廓 ----------

  /**
   * 轮廓的选择分：平均显著度（不按总显著度：长时间铺着的和弦、低音会压过一个个短音符的旋律），
   * 短于 0.15 s 的按长度开方打折；再按音高每高一个八度 ×1.27（到 C7 为止；“高声部优势”：几个声部差不多响时，耳朵把最高的那个听成旋律）；
   * 音高有起伏（滑音、颤音、换气）的加分，长时间纹丝不动的（铺底和弦的一个声部）减分，C3 以下逐步减分
   */
  var TILT = 0.35, TILT_TOP = 660;
  var VARB = 0.8, SUST = 0.6;
  function scoreOf(c, fps) {
    var len = c.pitch.length / fps;
    // 音高有“活气”（颤音、抖动）的轮廓加分：人声优势（耳朵先把人声当旋律）
    var vb = 1 + VARB * clamp((c.dev - 2) / 10, 0, 1) + (c.vib ? 0.3 * VARB : 0);
    // 很长、音高纹丝不动的音：铺底、持续和弦、长音吉他，多半是伴奏
    var sus = len >= 1.5 && c.dev < 3 ? SUST : 1;
    // 低音区：C3 以下逐渐压低，到 C2 只剩一半（低音线不当旋律）
    var midi = 33 + c.pmean / 10, low = clamp(1 - 0.5 * (48 - midi) / 12, 0.5, 1);
    return c.mean * Math.sqrt(Math.min(1, len / LREF)) * Math.pow(2, TILT * (Math.min(c.pmean, TILT_TOP) - 360) / 120) * vb * sus * low;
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
   * 一对音高比是 k 倍（k = 2 八度、3 十二度、4 两个八度、5、6）、时间重叠、一起移动的轮廓，删哪个。
   * 高的那个的谐波（k·f、2k·f……）全落在低的那个的谐波上，谐波求和会在 k·f 上凑出一个“影子”。
   * 看低的那个在重叠帧里：不是 k 的倍数的谐波（八度时就是 3、5、7 次）和 k 的倍数的谐波（2、4、6、8 次）平均有多强。
   * 基频不算（等响度加权把低音的基频压得很低）。真实乐音的频谱包络是平滑的，两组差不多（比值≈1）：高的是影子，删高的；
   * 非倍数那组明显弱（< 0.45）：倍数位置上另有一个独立的、更响的音（低的只是它的“次谐波影子”，或被盖住的伴奏），删低的
   */
  function ghostLoser(lo, hi, k, SA) {
    var o0 = Math.max(lo.start, hi.start), o1 = Math.min(lo.end, hi.end), acc = new Float64Array(9), slots = new Float64Array(9);
    for (var fr = o0; fr <= o1; fr++) {
      var f0 = FMIN * Math.pow(2, lo.pitch[fr - lo.start] / 120), base = fr * KPK, n = SA.pkN[fr];
      for (var t = 0; t < n; t++) {
        var f = SA.pkF[base + t], h = Math.round(f / f0);
        if (h < 2 || h > 8 || Math.abs(1200 * Math.log2(f / (h * f0))) > 40) continue;
        acc[h] += SA.pkA[base + t];
      }
      for (var hh = 2; hh <= 8; hh++) if (hh * f0 < PEAK_HI) slots[hh]++;
    }
    if (k === 2) {
      var other = 0, mult = 0, nO = 0, nM = 0;
      for (var h = 2; h <= 8; h++) { if (h & 1) { other += acc[h]; nO += slots[h]; } else { mult += acc[h]; nM += slots[h]; } }
      if (!nO || !nM || mult <= 0) return hi;
      return (other / nO) / (mult / nM) >= 0.45 ? hi : lo;
    }
    // k ≥ 3：第 k 次谐波要是比左右两个邻居（k−1、k+1 次）的平均高出 2.5 倍以上，就是另有一个独立的音恰好落在这里
    // （低音的 5 次谐波上正好是旋律音，这种协和音程很常见），两个都留；否则高的只是低的一个被共振峰抬起来的谐波，删高的
    // 还要“同步起伏”：谐波跟着基频一起颤、一起抖（去掉 0.25 s 滑动平均后的音高起伏相关 ≥ 0.7，且确实有起伏）。
    // 两个音高纹丝不动的独立音（合成器、钢琴）不满足这一条，就不当影子删
    if (!slots[k] || !slots[k - 1] || !comodulated(lo, hi, o0, o1)) return null;
    var nb = slots[k + 1] ? 0.5 * (acc[k - 1] / slots[k - 1] + acc[k + 1] / slots[k + 1]) : acc[k - 1] / slots[k - 1];
    return acc[k] / slots[k] <= 2.5 * nb && nb > 0 ? hi : null;
  }
  function comodulated(a, b, o0, o1) {
    var L = o1 - o0 + 1;
    if (L < 12) return false;
    var hw = 10, ca = new Float64Array(L + 1), cb = new Float64Array(L + 1), i;
    for (i = 0; i < L; i++) { ca[i + 1] = ca[i] + a.pitch[o0 + i - a.start]; cb[i + 1] = cb[i] + b.pitch[o0 + i - b.start]; }
    var sxy = 0, sxx = 0, syy = 0;
    for (i = 0; i < L; i++) {
      var u = Math.max(0, i - hw), v = Math.min(L, i + hw + 1);
      var x = a.pitch[o0 + i - a.start] - (ca[v] - ca[u]) / (v - u), y = b.pitch[o0 + i - b.start] - (cb[v] - cb[u]) / (v - u);
      sxy += x * y; sxx += x * x; syy += y * y;
    }
    // 起伏至少 3 音分（网格单位是 10 音分）
    if (Math.sqrt(sxx / L) < 0.3 || Math.sqrt(syy / L) < 0.3) return false;
    return sxy / Math.sqrt(sxx * syy) >= 0.7;
  }
  var GHOST = [[2, 120], [3, 190.2], [4, 240], [5, 278.6], [6, 310.2]];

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
          if (d < 15) continue;
          // 八度 / 两个八度 / 十二度关系的对手只算一半：谐波求和让它们彼此“借”了一部分显著度
          var sc = Math.abs(d - 120) < 5 || Math.abs(d - 240) < 5 || Math.abs(d - 190) < 5 ? OCTW * cb.score : cb.score;
          if (sc > comp) comp = sc;
        }
        ratios[list[a]].push(comp > 0 ? ca.score / comp : 10);
      }
    }
    cs.forEach(function (c, ci) { c.pred = ratios[ci].length ? median(ratios[ci]) : 10; });
  }

  var PRED = 1.3, OCTW = 0.5, LREF = 0.15, LOCF = 0.35;
  function selectMelody(cs, nFr, fps, SA) {
    if (!cs.length) return { cs: [], owner: new Int32Array(nFr).fill(-1) };
    cs.forEach(function (c) { c.score = scoreOf(c, fps); });
    // 1. 太弱的不要：比主旋律的响度（每帧胜出轮廓平均显著度的 75 分位）低 20 dB 以上
    var w0 = winners(cs, nFr, fps).owner, ws = [];
    for (var f = 0; f < nFr; f += 2) if (w0[f] >= 0) ws.push(cs[w0[f]].mean);
    var level = percentile(ws, 0.75);
    // 噪声、镲片里随机连起来的峰：自身有调性程度 < 0.065（白噪声≈0.05，真实旋律的 10 分位≈0.08 以上）
    var keep = cs.filter(function (c) { return c.mean >= 0.1 * level && c.pit >= PIT_MIN; });
    // 2. 谐波重影（八度、十二度、两个八度，以及 5、6 倍：低沉人声被共振峰抬起来的单个谐波）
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
        var dm = dsum / (o1 - o0 + 1), adm = Math.abs(dm);
        for (var g = 0; g < GHOST.length; g++) {
          if (Math.abs(adm - GHOST[g][1]) > 5) continue;
          var lo = dm < 0 ? a : b, hi = dm < 0 ? b : a, loser = ghostLoser(lo, hi, GHOST[g][0], SA);
          // 影子总是贴着真音出现的：输的那条大半都在重叠里才删；它远远长出重叠部分，说明是另一个独立的声部
          if (loser && o1 - o0 + 1 >= 0.5 * loser.pitch.length) drop.add(loser);
          break;
        }
      }
    }
    keep = keep.filter(function (c) { return !drop.has(c); });
    // 3. 有声判定：要比同时在场的别的声部突出（带颤音的放宽）
    predominance(keep, nFr);
    keep = keep.filter(function (c) {
      var sustained = c.pitch.length / fps >= 1.5 && c.dev < 3;
      if (sustained && c.pred < 2.5) return false; // 长而纹丝不动、又不够突出：铺底 / 持续和弦
      return c.pred >= PRED || (c.vib && c.pred >= 1.1);
    });
    // 4. 离旋律参考线（胜出音高的 5 秒滑动平均）一个八度以外的轮廓不要，迭代两次
    for (var it = 0; it < 2 && keep.length; it++) {
      var P = winners(keep, nFr, fps).P;
      keep = keep.filter(function (c) { return distTo(c, P) <= 120; });
    }
    // 5. 比附近（前后 6 秒）旋律的平均显著度低 9 dB 以上的不要：多半是主旋律换气、休止时露出来的伴奏声部。
    // 用局部而不是全曲的响度，安静的主歌不会因为副歌响而整段被删
    if (LOCF > 0 && keep.length) {
      var ow = winners(keep, nFr, fps).owner, half = Math.round(6 * fps);
      var cn = new Float64Array(nFr + 1), cd = new Float64Array(nFr + 1);
      for (f = 0; f < nFr; f++) { var o = ow[f]; cn[f + 1] = cn[f] + (o >= 0 ? keep[o].mean : 0); cd[f + 1] = cd[f] + (o >= 0 ? 1 : 0); }
      keep = keep.filter(function (c) {
        var a = Math.max(0, c.start - half), b = Math.min(nFr, c.end + 1 + half), dd = cd[b] - cd[a];
        return !(dd > 0) || c.mean >= LOCF * (cn[b] - cn[a]) / dd;
      });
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

  // 密集的混音里，逐帧最响的轨迹会在吉他、人声、泛音之间来回跳；不放宽整条旋律线的门槛。
  // 另看同一频率附近的谐波在中间和两侧是否同时冒头，统计主副歌的差异。这里量的是
  // 声像和短音型，不能凭它分辨具体乐器、歌手人数或语言。
  function phrasingProbe(mono, ctx, D, esr) {
    var secs = ctx.sections, chans = ctx.chans;
    if (!Array.isArray(secs) || !secs.length || !chans || chans.length < 2 || !(ctx.bpm > 0)) return null;
    var compareBars = Array.isArray(ctx.bars) && ctx.bars.length >= 16;
    if (!compareBars && (!secs.some(function (s) { return s.role === 'verse'; }) ||
        !secs.some(function (s) { return s.role === 'chorus'; }))) return null;
    // analysis 会单独归一化 mono，侧声道须用同一增益才能比较。
    var L = chans[0], R = chans[1], mid = 0, ref = 0, side = 0, i;
    if (!L || !R || L.length !== mono.length || R.length !== mono.length) return null;
    for (i = 0; i < mono.length; i += 29) {
      mid += mono[i] * mono[i];
      ref += (L[i] + R[i]) * (L[i] + R[i]);
      side += (L[i] - R[i]) * (L[i] - R[i]);
    }
    if (!(mid > 0 && ref > 0 && side > 0.001 * ref)) return null;
    var sideSignal = decimate(L, D, esr * D, R, Math.sqrt(mid / ref)), T = tables(), binHz = esr / N;
    var k0 = Math.ceil(350 / binHz), k1 = Math.min(M - 2, Math.floor(4800 / binHz));
    var zr = new Float64Array(M), zi = new Float64Array(M), sm = new Float64Array(M + 2);
    // 四分之一半音扫一遍基频。各谐波和相邻谐波之间的谷作差，排除宽频噪声。
    // 600 Hz 以下降权以免追到贝斯；给低频候选的泛音数设上限。
    var grid = [], tune = clamp(fin(ctx.tuning, 0), -50, 50) / 100;
    for (var m = 42; m <= 78; m += 0.25) {
      var f = 440 * Math.pow(2, (m + tune - 69) / 12) / binHz, peaks = [], dips = [], w = [], sum = 0;
      for (var h = 1; h <= 13 && (h + 0.5) * f <= k1; h++) {
        peaks.push(Math.round(h * f)); dips.push(Math.round((h + 0.5) * f));
        var weight = clamp(h * f * binHz / 600, 0.2, 1);
        w.push(weight); sum += weight;
      }
      if (sum > 4) grid.push({ m: m, p: peaks, q: dips, w: w, scale: 1 / Math.sqrt(sum), bias: clamp((50 - m) / 9, 0, 1) });
    }
    var a = new Float32Array(M), b = new Float32Array(M), frames = [];
    var last = new Float32Array(grid.length), prior = new Float32Array(grid.length), si = 0;
    // 把同一条单声道左右平移时，差声道只是和声道乘以一个常数（可为负）。
    // 逐窗检查波形而非幅度谱，保留同音、相位不同的侧声部。
    function independentSide(off) {
      var mm = 0, ss = 0, ms = 0, end = off + N * D;
      for (var i = off; i < end; i += D) {
        var m = L[i] + R[i], s = L[i] - R[i];
        mm += m * m; ss += s * s; ms += m * s;
      }
      return ms * ms < 0.98 * mm * ss;
    }
    // 每三帧（约 35 ms）读一次。用三次连续读数平滑谐波分数，跨空白和段落不连。
    var step = 3 * HOP / esr, prev = -1, prevSection = -1;
    function frame(fr, mag) {
      if (fr % 3) return;
      var t = (fr * HOP + M) / esr;
      while (si < secs.length && secs[si].end <= t) si++;
      if (si >= secs.length) return;
      var avg = 0, k;
      for (k = k0; k <= k1; k++) avg += mag[k];
      avg /= k1 - k0 + 1;
      if (!(avg > 1e-6)) return;
      if (t - prev > 1.5 * step || si !== prevSection) { last.fill(0); prior.fill(0); }
      prev = t; prevSection = si;
      if (independentSide(fr * HOP * D)) magFrame(sideSignal, fr * HOP, T, zr, zi, sm, 2, k1);
      else sm.fill(0);
      // 中置信号优先，但侧边有同音叠层时保留一部分原始中声道分数。
      for (k = 2; k <= k1; k++) {
        a[k] = (Math.log1p(mag[k] / (sm[k] + 0.6 * avg)) + Math.log1p(mag[k] / avg)) / 2;
        b[k] = Math.log1p(sm[k] / avg);
      }
      var top = 1.2, best = null;
      for (var j = 0; j < grid.length; j++) {
        var g = grid[j], s = 0;
        for (var h = 0; h < g.p.length; h++) s += g.w[h] * (a[g.p[h]] - 0.85 * a[g.q[h]]);
        var val = s * g.scale, mean = (val + last[j] + prior[j]) / 3 - g.bias;
        prior[j] = last[j]; last[j] = val;
        if (mean > top) { top = mean; best = g; }
      }
      if (!best) return;
      var other = 0, support = 0;
      for (h = 0; h < best.p.length; h++) {
        var p = best.p[h], q = best.q[h];
        if (a[p] > a[q] + 0.3) support++;
        other += best.w[h] * (b[p] - 0.85 * b[q]);
      }
      if (support >= 3) frames.push({ t: t, m: best.m, score: top, side: other * best.scale, si: si });
    }
    // 两侧既要有突出的谐波，又要相对中置谐波够响，避免把微弱漏音算作同音叠层。
    function paired(a) { return a.side >= 1.05 && a.side > 0.4 * a.score; }
    // 首次预副歌：同一小节后半是否反复比前半更宽。逐小节配对，避免把
    // 一次性的镲或整段渐强当成每句的回应。没有真实小节网格就不判。
    function preTail() {
      var index = secs.findIndex(function (s) { return s.role === 'pre'; });
      if (index < 0 || !Array.isArray(ctx.bars)) return null;
      var sec = secs[index], first = [], last = [], wins = 0, i = 0;
      ctx.bars.forEach(function (bar) {
        if (bar.t0 < sec.start - 0.01 || bar.t1 > sec.end + 0.01) return;
        var mid = (bar.t0 + bar.t1) / 2;
        var count = [0, 0], matches = [0, 0];
        while (i < frames.length && frames[i].t < bar.t1) {
          var f = frames[i++];
          if (f.si !== index || f.t < bar.t0) continue;
          var half = f.t < mid ? 0 : 1;
          count[half]++;
          if (paired(f)) matches[half]++;
        }
        if (Math.min(count[0], count[1]) * step < 0.15) return;
        var a = matches[0] / count[0], b = matches[1] / count[1];
        first.push(a); last.push(b);
        if (b - a >= 0.2) wins++;
      });
      var x = median(first), y = median(last);
      return first.length >= 4 && wins >= first.length * 0.6 && y >= 0.4 && y - x >= 0.25 ?
        { section: index, first: r2(x), last: r2(y) } : null;
    }
    function finish(mel) {
      var byRole = { verse: [], chorus: [] }, groups = [];
      for (var i = 0; i < frames.length;) {
        var j = i + 1, a = frames[i];
        while (j < frames.length && frames[j].si === a.si && frames[j].t - frames[j - 1].t < 0.11 &&
               Math.abs(frames[j].m - a.m) < 1) j++;
        var dur = step * (j - i);
        if (dur >= 0.09) {
          var group = frames.slice(i, j);
          var segment = {
            t: a.t, dur: dur, m: median(group.map(function (f) { return f.m; })),
            score: median(group.map(function (f) { return f.score; })),
            side: median(group.map(function (f) { return f.side; }))
          };
          groups.push(segment);
          if (byRole[secs[a.si].role]) byRole[secs[a.si].role].push(segment);
        }
        i = j;
      }
      function profile(role) {
        var notes = byRole[role], n = notes.length;
        var span = secs.filter(function (s) { return s.role === role; }).reduce(function (n, s) { return n + s.end - s.start; }, 0);
        if (n < 10 || !(span >= 6)) return null;
        var coverage = clamp(notes.reduce(function (s, nt) { return s + nt.dur; }, 0) / span, 0, 1);
        // 音高只比较较长的稳定片段。零星、单调或跨八度乱跳的候选都不参与描述。
        var pitches = notes.filter(function (a) { return a.dur >= 0.16 && a.score >= 1.45; }).map(function (a) { return Math.round(a.m); });
        if (coverage < 0.3 || pitches.length < 7 || new Set(pitches).size < 3 ||
            percentile(pitches, 0.9) - percentile(pitches, 0.1) > 12) return null;
        return {
          coverage: r2(coverage), high: Math.round(percentile(pitches, 0.95)), median: Math.round(median(pitches)),
          short: r2(notes.filter(function (a) { return a.dur <= 0.3; }).length / n),
          side: r2(notes.filter(paired).length / n)
        };
      }
      mel.context = leadContext(mel, ctx.bars, groups, paired, frames);
      var v = profile('verse'), c = profile('chorus');
      if (!v || !c || Math.abs(c.median - v.median) > 12) return null;
      return {
        verse: v, chorus: c,
        preTail: preTail(),
        layered: c.side >= 0.5 && v.side <= 0.45 && c.side - v.side >= 0.2,
        lift: c.high - v.high >= 2 && c.median >= v.median,
        rhythmic: v.short >= 0.6 && v.high - v.median <= 5
      };
    }
    return { frame: frame, finish: finish };
  }

  // 同一段里，最突出的音和中置谐波线可能不是同一声部。按四小节比两条线，
  // 不用“主歌 / 副歌”标签反推唱法；高声部、节奏念唱、合唱也不凭音高猜来源。
  function leadContext(mel, bars, groups, paired, frames) {
    if (!mel.present || !Array.isArray(bars) || bars.length < 16 || !groups.length) return null;
    var notes = mel.notes, ni = 0, gi = 0, fi = 0;
    // 强三次谐波会使前景音突然跳高十二度（约 19 半音）。若该音持续期间
    // 多帧中置基频支持低十二度，且比原音更常见，只在比较动机时按低音算。
    var motifPitches = notes.map(function (nt) {
      while (fi < frames.length && frames[fi].t < nt.t0) fi++;
      var start = fi, lower = 0, direct = 0;
      while (fi < frames.length && frames[fi].t < nt.t1) {
        var delta = nt.midi - frames[fi++].m;
        if (Math.abs(delta - 19) < 1) lower++;
        if (Math.abs(delta) < 1) direct++;
      }
      return lower > direct && lower >= Math.max(3, (fi - start) / 4) ? nt.midi - 19 : nt.midi;
    });
    var cells = bars.map(function (bar) {
      // 各小节等分 16 格，空拍不算重合，跨小节的延音算进下一小节。
      var grid = [], line = [], contour = [];
      for (var k = 0; k < 16; k++) {
        var t = bar.t0 + (bar.t1 - bar.t0) * (k + 0.5) / 16;
        while (ni < notes.length && notes[ni].t1 <= t) ni++;
        var m = ni < notes.length && notes[ni].t0 <= t ? notes[ni].midi : 0;
        grid.push(m);
        contour.push(m ? motifPitches[ni] : 0);
      }
      while (gi < groups.length && groups[gi].t < bar.t1) {
        if (groups[gi].t >= bar.t0) line.push(groups[gi]);
        gi++;
      }
      return { grid: grid, line: line, contour: contour };
    });
    function windowAt(i) {
      var grid = [], line = [], contour = [];
      for (var j = i; j < i + 4; j++) {
        grid.push.apply(grid, cells[j].grid);
        line.push.apply(line, cells[j].line);
        contour.push.apply(contour, cells[j].contour);
      }
      var center = line.map(function (g) { return g.m; }), lead = grid.filter(Boolean);
      if (center.length < 8 || lead.length < grid.length * 0.45) return null;
      var pitch = median(center), motif = contour.filter(Boolean);
      return {
        grid: contour, lead: median(lead), register: median(motif), range: percentile(motif, 0.9) - percentile(motif, 0.1),
        density: line.length / (bars[i + 3].t1 - bars[i].t0),
        profile: {
          time: r2(bars[i].t0), median: Math.round(pitch),
          duration: r3(median(line.map(function (g) { return g.dur; }))),
          side: r2(line.filter(paired).length / line.length),
          concentration: r2(center.filter(function (m) { return Math.abs(m - pitch) <= 1.25; }).length / center.length)
        }
      };
    }
    var windows = [], close = [], far = [], fast = null, singalong = null;
    for (var i = 0; i + 4 <= bars.length; i++) {
      var x = windowAt(i);
      windows.push(x);
      if (!x) continue;
      var p = x.profile;
      if (i % 4 === 0) {
        if (Math.abs(x.lead - p.median) <= 2) close.push(x.lead);
        if (x.lead - p.median >= 9) far.push(x.lead);
      }
      // 找紧凑的同音短句。音高集中只是线索，不足以认定是说唱或乐器。
      if (x.density >= 2 && p.concentration >= 0.7 && p.duration <= 0.19 && p.side < 0.5 &&
          (!fast || p.duration < fast.duration || (p.duration === fast.duration && p.concentration > fast.concentration))) fast = p;
    }
    var mixed = close.length >= 2 && far.length >= 2 && median(far) - median(close) >= 7;
    function repeats(a, b) {
      if (!b || b.profile.side < 0.5 || Math.abs(b.register - b.profile.median) > 2) return false;
      var same = 0;
      for (var k = 0; k < a.grid.length; k++) if (a.grid[k] && a.grid[k] === b.grid[k]) same++;
      return same >= 0.6 * a.grid.length;
    }
    // 尾段要同一轮廓至少连续三次、两侧有同音跟随、前景和中置音高一致。
    // 同音持续、相同和弦上另奏一条线，不能算可跟唱的反复动机。
    for (i = Math.floor(bars.length * 0.6); fast && i + 8 < windows.length; i++) {
      if (singalong && i + 4 * singalong.repeats >= windows.length) break;
      x = windows[i];
      if (!x || x.profile.time <= fast.time || x.profile.median < fast.median + 2 ||
          x.profile.duration < 1.25 * fast.duration || x.profile.side < fast.side + 0.2) continue;
      if (!repeats(x, x) || x.range < 3 || x.range > 12 || new Set(x.grid.filter(Boolean)).size < 3) continue;
      var n = 1;
      while (repeats(x, windows[i + 4 * n])) n++;
      if (n >= 3 && (!singalong || n > singalong.repeats)) {
        singalong = x.profile;
        singalong.repeats = n; singalong.bars = 4;
      }
    }
    if (!singalong && !mixed) return null;
    return { mixed: mixed, fast: singalong ? fast : null, singalong: singalong };
  }

  function emptyMelody(nSec) {
    var secs = [];
    for (var i = 0; i < nSec; i++) secs.push({ voiced: 0, lo: null, hi: null, median: null, density: 0 });
    return {
      present: false, phrasing: null, context: null, voiced: 0, notes: [], lo: null, hi: null, min: null, max: null, median: null, span: 0,
      stepwise: 0, leap: 0, same: 0, bigLeap: 0, density: 0, offbeat: null, anticip: null,
      phrase: 0, phraseBars: null, phrases: 0,
      vibrato: { share: 0, rate: null, extent: null }, glide: 0, steady: 0,
      scale: null, contour: 'flat', repeat: 0,
      vocalLike: 0, vocalWhy: { vibrato: 0, glide: 0, phrase: 0, register: 0 },
      peak: null, sections: secs, confidence: 0, pitched: 0, dominant: 0
    };
  }

  /**
   * @param {Float32Array} mono 22050 Hz 单声道
   * @param {{sr?:number, tuning?:number, beats?:number[], bars?:{t0:number,t1:number}[], sections?:{start:number,end:number,role?:string}[],
   *          key?:{tonic:number, mode:string, clarity:number}, duration?:number, bpm?:number, chans?:Float32Array[]}} ctx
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
    var probe = phrasingProbe(mono, ctx, D, esr);
    var SA = await salience(y, esr, onProgress, probe);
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
    var result = describe(pitch, voiced, owner, SA, ctx, duration, frameRivals(SA, sel));
    if (probe) result.phrasing = probe.finish(result);
    return result;
  }

  /**
   * 逐帧：这条线那一格的显著度（own），和同一帧里最强的“别的声部”（comp）。
   * 别的声部 = 每帧前 5 个显著度峰里，离它 1.5 个半音以上、又不是八度 / 十二度 / 两个八度 / 5、6 倍关系（那些可能是它自己的谐波影子）的峰；
   * 这一帧没有别的声部 comp 记 0（独奏）。own 为 0 的帧不参加统计
   */
  var DOM_SKIP = [120, 190.2, 240, 278.6, 310.2, 360];
  function frameRivals(SA, sel) {
    var own = new Float32Array(SA.nFr), comp = new Float32Array(SA.nFr);
    for (var fr = 0; fr < SA.nFr; fr++) {
      var o = sel.owner[fr];
      if (o < 0) continue;
      var c = sel.cs[o], p = c.pitch[fr - c.start], ow = 0, cm = 0;
      for (var q = 0; q < SA.spN[fr]; q++) {
        var b = SA.spB[fr * NSP + q], sv = SA.spS[fr * NSP + q], d = Math.abs(b - p);
        if (d <= 5) { if (sv > ow) ow = sv; continue; }
        if (d < 15) continue;
        var rel = false;
        for (var k = 0; k < DOM_SKIP.length; k++) if (Math.abs(d - DOM_SKIP[k]) < 6) { rel = true; break; }
        if (!rel && sv > cm) cm = sv;
      }
      own[fr] = ow; comp[fr] = cm;
    }
    return { own: own, comp: comp };
  }
  /**
   * 这条线有多少（按时长）是“压在别的声部上面”的：一个音从头到尾的显著度之和 ≥ 同时最强的别的声部之和的 1.5 倍，这个音就算压得住。
   * 按音而不是按帧算：失谐的铺底几个声部互相拍频，某一刻某个和弦音会暂时冒出来，整个音一平均就没了；真的主旋律整个音都在上面。
   * 铺底、柱式和弦的一个声部和另外几个和弦音差不多响，压不住
   */
  var DOM_RATIO = 1.5, DOM_LO = 0.08, DOM_HI = 0.2;
  function dominanceOf(notes, R) {
    var tot = 0, top = 0;
    notes.forEach(function (nt) {
      var so = 0, sc = 0, k;
      for (k = nt.fa; k <= nt.fb; k++) if (R.own[k] > 0) { so += R.own[k]; sc += R.comp[k]; }
      if (!(so > 0)) return;
      var w = nt.t1 - nt.t0;
      tot += w;
      if (so >= DOM_RATIO * sc) top += w;
    });
    return tot > 0.5 ? top / tot : 1;
  }

  /**
   * 乐句里伴奏垫进来的音：连续几个压不住别的声部的音（显著度之和不到同时最强的别的声部的 1.5 倍，同 dominanceOf），
   * 整段落在前后相邻的音的同一侧（都低 / 都高 3 个半音以上），而且：
   *   夹在乐句中间的——跳出去、跳回来都是 5 个半音以上；
   *   在乐句开头 / 结尾的——和相邻那个音隔 7 个半音以上（衰减的钢琴旋律音前后，和弦音冒出来又没有回程）。
   * 真的旋律跳出去又跳回来（八度跳），音是压得住的；旋律弱下去时露出来的和弦音压不住，又不在旋律的音区里。
   * 实测：钢琴旋律（衰减）配钢琴和弦的合成例子，真旋律级进 86%，以前量成级进 0、大跳 100%，跳过这些音后级进 100%；
   * 语料里各曲的级进比例只升 0–0.05（萨蒂 0.14 → 0.20：那里的和弦音大多压得住，这条规则分不出来）。
   * 返回要跳过的音（Set）；没有逐帧的声部比较（rivals）就不跳过
   */
  var FILL_IN = 5, FILL_EDGE = 7, FILL_SIDE = 3;
  function fillRuns(phrases, R) {
    var out = new Set();
    if (!R) return out;
    function weak(nt) {
      var so = 0, sc = 0;
      for (var k = nt.fa; k <= nt.fb; k++) if (R.own[k] > 0) { so += R.own[k]; sc += R.comp[k]; }
      return so > 0 && so < DOM_RATIO * sc;
    }
    phrases.forEach(function (p) {
      var w = p.map(weak);
      for (var i = 0; i < p.length; i++) {
        if (!w[i]) continue;
        var j = i;
        while (j + 1 < p.length && w[j + 1]) j++;
        var k, nb = [], below = true, above = true;
        if (i > 0) nb.push(p[i - 1].midi);
        if (j + 1 < p.length) nb.push(p[j + 1].midi);
        if (nb.length) {
          var lo = Math.min.apply(null, nb), hi = Math.max.apply(null, nb);
          for (k = i; k <= j; k++) { if (p[k].midi > lo - FILL_SIDE) below = false; if (p[k].midi < hi + FILL_SIDE) above = false; }
          var jIn = i > 0 ? Math.abs(p[i].midi - p[i - 1].midi) : 0, jOut = j + 1 < p.length ? Math.abs(p[j + 1].midi - p[j].midi) : 0;
          var hit = nb.length === 2 ? jIn >= FILL_IN && jOut >= FILL_IN : Math.max(jIn, jOut) >= FILL_EDGE;
          if ((below || above) && hit) for (k = i; k <= j; k++) out.add(p[k]);
        }
        i = j;
      }
    });
    return out;
  }

  // ---------- 第五步：音符、乐句、统计 ----------

  function describe(pitch, voiced, owner, SA, ctx, duration, rivals) {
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
    // 起点：在三首示例的已知音符上量过，检出的起点比真实音头中位只晚 4–11 ms，不做补偿。
    // 有没有真正的“音头”：这个音高上的能量在起点之后明显比之前高（≥ 1.5 倍）。
    // 伴奏里本来就在响的音在主旋律休止时被接上，起点不是真音头，不拿来算节奏位置
    // 音头时刻取音符开头 150 ms 内能量跳得最猛的那一帧（伴奏接上来的音，真正的主旋律音头常在稍后）
    notes.forEach(function (nt) {
      var a = attackOf(SA, nt.fa, nt.fb, nt.midi + nt.cents / 100);
      nt.att = a.rise >= 1.5; nt.ta = tAt(a.fr) - 0.5 / fps;
    });
    // 滑音经过的中间音：很短（≤ 120 ms）、前后都连着、音高夹在两边之间、自己又没有音头的，并进后一个音
    for (i = notes.length - 2; i >= 1; i--) {
      var pa = notes[i - 1], pn = notes[i], pb = notes[i + 1];
      if (pn.att || pn.t1 - pn.t0 > 0.12 || pn.fa - pa.fb > 1 || pb.fa - pn.fb > 1) continue;
      if (!(pn.midi > Math.min(pa.midi, pb.midi) && pn.midi < Math.max(pa.midi, pb.midi))) continue;
      pb.fa = pn.fa; pb.t0 = pn.t0; pb.ta = pn.ta;
      notes.splice(i, 1);
    }

    if (DEBUG) { DEBUG.notes = notes; DEBUG.rivals = rivals; }
    var vCount = 0;
    for (i = 0; i < nFr; i++) vCount += voiced[i];
    var voicedSec = vCount / fps;
    var res = emptyMelody(secs.length);
    res.voiced = r3(clamp(voicedSec / Math.max(duration, 1e-6), 0, 1));
    function outNotes() { return notes.map(function (n) { return { t0: r3(n.t0), t1: r3(n.t1), midi: n.midi, cents: n.cents }; }); }
    if (notes.length < 3) {
      // 不到三个音：只是一两个长音（或一段持续音），谈不上旋律线；音还是如实给出
      res.notes = outNotes();
      if (notes.length) {
        res.lo = res.min = Math.min.apply(null, notes.map(function (n) { return n.midi; }));
        res.hi = res.max = Math.max.apply(null, notes.map(function (n) { return n.midi; }));
        res.median = notes[0].midi; res.span = res.hi - res.lo;
      }
      return res;
    }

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

    // 音程（乐句内相邻两个音）。伴奏垫进来的音不算：起音后衰减的领奏（钢琴）一个音弱下去，
    // 同时在响的和弦声部就成了最显著的音高，这条线跳下去垫一两个和弦音、再跳回旋律（E5 → G4 → D5），
    // 量出来全是大跳，其实旋律是 E5 → D5 的级进。见 fillRuns
    var skip = fillRuns(phrases, rivals);
    if (DEBUG) { DEBUG.skip = skip; DEBUG.phrases = phrases; }
    var ivs = [], same = 0;
    phrases.forEach(function (p) {
      var prev = null;
      for (var k = 0; k < p.length; k++) {
        if (skip.has(p[k])) continue;
        if (prev) {
          var d = Math.abs(p[k].midi - prev.midi);
          if (d === 0) same++; else ivs.push(d);
        }
        prev = p[k];
      }
    });
    var nIv = ivs.length + same;
    res.same = nIv ? r3(same / nIv) : 0;
    res.stepwise = ivs.length ? r3(ivs.filter(function (d) { return d <= 2; }).length / ivs.length) : 0;
    res.leap = ivs.length ? r3(ivs.filter(function (d) { return d >= 5; }).length / ivs.length) : 0;
    res.bigLeap = ivs.length ? Math.round(percentile(ivs, 0.95)) : 0;
    res.density = r2(notes.length / Math.max(voicedSec, 1e-6));

    // 和拍子网格的关系：只看起点能定准的音——有真音头、又不是滑进来的（滑音的“起点”前后差半个十六分音符）
    res.glide = r3(glideOf(notes, pitch, voiced, fps, SA, clamp(fin(ctx.tuning, 0), -50, 50)));
    var rh = rhythmOf(notes.filter(function (n) { return n.att && !n.gl; }), ctx);
    res.offbeat = rh.offbeat; res.anticip = rh.anticip;

    // 颤音 / 稳定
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

    // 置信度与“有没有旋律线”：有声时长占比和有调性程度（旋律帧的显著度占全部频谱峰的比例，中位数）。
    // 两项都低的是鼓为主、没有清楚旋律的曲子（实测语料里 techno / dnb / house / metal 的置信度 0.01–0.2，带旋律的 0.6 以上）
    var pv = [];
    for (i = 0; i < nFr; i++) if (voiced[i]) pv.push(SA.pitched[i]);
    var pitchedMed = pv.length ? median(pv) : 0;
    var distinct = {};
    notes.forEach(function (n) { if (n.t1 - n.t0 >= 0.1) distinct[n.midi] = 1; });
    var nDistinct = Object.keys(distinct).length;
    res.pitched = r3(pitchedMed);
    // 还要压得住别的声部（见 dominanceOf）：铺底和弦的一个声部再连贯，也不当主旋律写
    var dominant = rivals ? fin(dominanceOf(notes, rivals), 1) : 1;
    res.dominant = r3(dominant);
    res.confidence = r3(clamp((res.voiced - 0.3) / 0.3, 0, 1) * clamp((pitchedMed - 0.06) / 0.12, 0, 1) * clamp(nDistinct / 5, 0, 1) *
      clamp((dominant - DOM_LO) / (DOM_HI - DOM_LO), 0, 1));
    res.present = res.confidence >= 0.3 && notes.length >= Math.max(8, 0.05 * duration);

    // 像不像人声：四项依据照实给出。颤音、滑音、换气式断句加权打分；音区只当门槛（几乎所有旋律的中位都在人声音区里，加分分不开人声和乐器），
    // 中位远离人声音区才往下压；总分再乘上“确实有一条旋律线”的把握（鼓为主的曲子里零碎的高频轮廓也会抖、也会滑）。
    // 实测（语料）：标注有人声的 0.57–0.95；笛子、Rhodes、器乐融合这些带颤音的领奏 0.42–0.45；其余器乐 0.38 以下；铺底、合成器主音 0–0.15
    var why = vocalWhy(res, phrases, plens);
    res.vocalWhy = why;
    res.vocalLike = r3((0.45 * why.vibrato + 0.4 * why.glide + 0.15 * why.phrase) * why.register * clamp(res.confidence / 0.6, 0, 1));
    res.notes = outNotes();
    return res;
  }

  var DEBUG = null;
  var PIT_MIN = 0.065;

  /** 某一帧里、某个音高（MIDI 小数）的前 6 个谐波上的频谱峰幅度之和 */
  function pitchEnergy(SA, fr, m) {
    if (fr < 0 || fr >= SA.nFr) return 0;
    var f0 = 440 * Math.pow(2, (m - 69) / 12), base = fr * KPK, acc = 0;
    for (var t = 0; t < SA.pkN[fr]; t++) {
      var f = SA.pkF[base + t], h = Math.round(f / f0);
      if (h < 1 || h > 6) continue;
      if (Math.abs(1200 * Math.log2(f / (h * f0))) > 50) continue;
      acc += SA.pkA[base + t] * Math.pow(ALPHA, h - 1);
    }
    return acc;
  }
  /** 在 [fa−2, fa+12] 里找能量跳得最猛的一帧：之后（+2..+8 帧的中位）比之前（−8..−3 帧的最大）高多少倍 */
  function attackOf(SA, fa, fb, m) {
    var c0 = fa - 2, c1 = Math.max(c0, Math.min(fb - 4, fa + 12)), e0 = c0 - 8, n = c1 + 8 - e0 + 1;
    var E = new Float64Array(n), k, best = 0, bestFr = fa, tmp = new Float64Array(7);
    for (k = 0; k < n; k++) E[k] = pitchEnergy(SA, e0 + k, m);
    for (var c = c0; c <= c1; c++) {
      var before = 0;
      for (k = c - 8; k <= c - 3; k++) if (E[k - e0] > before) before = E[k - e0];
      for (k = 0; k < 7; k++) tmp[k] = E[c + 2 + k - e0];
      var r = medianOf(tmp, 7) / (before + 1e-9);
      if (r > best) { best = r; bestFr = c; }
    }
    return { rise: best, fr: bestFr };
  }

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
      var t = nt.ta !== undefined ? nt.ta : nt.t0;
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

  /**
   * 滑音：相邻两个音（音高差 ≥ 1 个半音，几乎连着）之间，原始音高曲线在中间区域停留 ≥ 2 帧、而且是连续移动过去的，
   * 并且频谱上真的有“中间的音”（见 midEvidence）
   */
  function glideOf(notes, pitch, voiced, fps, SA, tuning) {
    var trans = 0, glides = 0, W = Math.round(0.08 * fps);
    for (var i = 1; i < notes.length; i++) {
      var a = notes[i - 1], b = notes[i];
      var d = b.midi - a.midi;
      if (Math.abs(d) < 1 || b.fa - a.fb > Math.round(0.06 * fps)) continue;
      trans++;
      var lo = Math.min(a.midi, b.midi), mid0 = lo + 0.25 * Math.abs(d), mid1 = lo + 0.75 * Math.abs(d);
      var f0 = Math.max(a.fa, a.fb - W), f1 = Math.min(b.fb, b.fa + W), inMid = 0, cont = true, midFr = [];
      for (var k = f0; k <= f1; k++) {
        if (!voiced[k]) { cont = false; break; }
        if (k > f0 && Math.abs(pitch[k] - pitch[k - 1]) > 0.8) { cont = false; break; }
        if (pitch[k] > mid0 && pitch[k] < mid1) { inMid++; midFr.push(k); }
      }
      if (cont && inMid >= 2 && (!SA || midEvidence(SA, midFr, lo, Math.abs(d), tuning) >= GLIDE_MID)) { glides++; b.gl = true; }
    }
    return trans ? glides / trans : 0;
  }
  /**
   * 音高曲线经过中间，不一定是滑过去的：93 ms 的窗跨在两个音的交界上时，两个音同时在窗里，
   * 相差一两个半音的谐波求和峰会糊成中间的一个峰（连奏的乐器每次换音都这样）；铺底和弦换和弦时新旧两个音交叉淡入淡出也一样。
   * 真滑音在这几帧里，谐波本身就在中间的频率上；硬换音 / 交叉淡化时，谐波分别待在两头的频率上。
   * 所以只看分得开的谐波（两头相距 ≥ 2.5 个频率格，频谱上能分成两个峰）：落在区间中间一半的频谱峰幅度，占落在“中间 + 两头各 20%”的多少。
   * 一个分得开的谐波都没有（很低的音、很小的音程）就不下结论，照旧算滑音
   */
  var GLIDE_MID = 0.5;
  function midEvidence(SA, frames, lo, span, tuning) {
    var fLo = 440 * Math.pow(2, (lo - 69 + tuning / 100) / 12), ratio = Math.pow(2, span / 12), midA = 0, endA = 0, any = false;
    for (var q = 0; q < frames.length; q++) {
      var fr = frames[q], base = fr * KPK, n = SA.pkN[fr];
      for (var h = 1; h <= 8; h++) {
        var hLo = h * fLo;
        if (hLo * (ratio - 1) < 2.5 * SA.binHz || hLo * ratio > PEAK_HI) continue;
        any = true;
        for (var t = 0; t < n; t++) {
          var f = SA.pkF[base + t];
          if (f < hLo * 0.97 || f > hLo * ratio * 1.03) continue;
          var u = 12 * Math.log2(f / hLo) / span;
          if (u > 0.25 && u < 0.75) midA += SA.pkA[base + t];
          else if (u >= -0.2 && u <= 0.2 || u >= 0.8 && u <= 1.2) endA += SA.pkA[base + t];
        }
      }
    }
    if (!any) return 1;
    return midA + endA > 0 ? midA / (midA + endA) : 0;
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
   *   glide    音和音之间真的滑过去的比例（35% 以上记满分）。以前还加了“长音音高不死平”，
   *            可任何不太稳的乐器都能凭这一项拿到 0.4，不滑也像人声，去掉了
   *   phrase   有换气式的断句：乐句 0.8–10 秒的时长占比
   *   register 中位音高落在人声常用区 A2–G5（45–79）记满分，往外 7 个半音降到 0（只当门槛乘上去）
   */
  function vocalWhy(res, phrases, plens) {
    var vib = res.vibrato.share > 0 && res.vibrato.rate >= 4 && res.vibrato.rate <= 8 ? clamp(res.vibrato.share / 0.3, 0, 1) : 0;
    var gl = clamp(res.glide / 0.35, 0, 1);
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
