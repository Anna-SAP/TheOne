/*
 * THE ONE — Song2Prompt 细听引擎
 *
 * analysis.js 量的是“这首歌整体怎么样”。这里在同一份解码结果上再细听三遍，
 * 量出做专业解读、写提示词需要的细节：
 *   节拍网格   每一拍落在哪、强拍在哪、几拍子、速度有没有漂
 *   鼓型       底鼓 / 军鼓 / 踩镲在一小节 16 个位置上的分布，摇摆比例，侧链泵感
 *   低频       超低频占比、低频是持续的长音还是只有鼓头、低频是不是单声道
 *   和声       调音偏差、逐拍和弦、每个段落的和弦进行、换和弦的速度、七和弦色彩
 *   段落       按小节切分、按素材归类、按能量和位置命名
 *   质感与混音 打击乐 / 持续音的能量比、噪声度、高频滚降、分频段声场宽度、倍频程频谱
 * 节拍、段落、调定下来以后，再把它们交给三个专门的模块接着听，结果并进同一份 d：
 *   melody.js  主旋律（音域、音程、节奏、颤音滑音、像不像人声）        → d.melody
 *   timbre.js  配器（乐器家族、贝斯类型、拍手 / 镲片 / 加花 / 滚奏）     → d.instruments
 *   space.js   空间与时间（混响、回声、底噪、扫频、上升音效、断点、首尾）→ d.space
 * 每个段落再带一份 arr：这一段里在响的乐器、谁进谁出、旋律音区、各频段电平、进出的过渡。
 *
 * 这里只做测量。怎么解读、写成什么提示词，在 prompt.js。
 * 不依赖 DOM，浏览器和 Node 都能跑。
 */
(function (root) {
  'use strict';

  var analysis = (root.TheOne && root.TheOne.analysis) || (typeof require === 'function' ? require('./analysis.js') : null);
  var melodyMod = (root.TheOne && root.TheOne.melody) || (typeof require === 'function' ? require('./melody.js') : null);
  var timbreMod = (root.TheOne && root.TheOne.timbre) || (typeof require === 'function' ? require('./timbre.js') : null);
  var spaceMod = (root.TheOne && root.TheOne.space) || (typeof require === 'function' ? require('./space.js') : null);
  var tempoMod = (root.TheOne && root.TheOne.tempo) || (typeof require === 'function' ? require('./tempo.js') : null);

  var SR = 22050;
  var NOTE = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
  // 一首歌里的音名按判定的调统一成一套拼法：升号调用 SHARP，降号调用 FLAT（调名、和弦名、循环、低音走向都从这里出）
  var SHARP = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
  var FLAT = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];
  /**
   * 这个调用降号还是升号（prompt.js 的 flatKey 是同一条规则）：主音本身带 ♯ / ♭ 就跟着它；
   * 白键主音看调号（F 大调和 D、G、C、F 小调是降号调；C 大调 / A 小调按降号）。
   * 例外：8 号音上的小调记成 G♯ 小调（5 个升号，B 大调的关系小调），不记成要 7 个降号的 A♭ 小调——
   * 否则同一个循环会一处写 G♯m–E–B–F♯、一处写 A♭m
   */
  function flatKey(k) {
    if (k.mode === 'minor' && k.tonic === 8) return false;
    var t = NOTE[k.tonic];
    if (/♭/.test(t)) return true;
    if (/♯/.test(t)) return false;
    var rel = k.mode === 'minor' ? (k.tonic + 3) % 12 : k.tonic;
    return rel === 0 || rel === 5 || rel === 10 || rel === 3 || rel === 8;
  }
  function spellOf(k) { return k && typeof k.tonic === 'number' && NOTE[k.tonic] ? (flatKey(k) ? FLAT : SHARP) : NOTE; }
  function keyNames(tonic, mode) {
    var n = spellOf({ tonic: tonic, mode: mode })[tonic];
    return { name: n + (mode === 'major' ? ' 大调' : ' 小调'), en: n.replace('♯', '#').replace('♭', 'b') + (mode === 'major' ? ' major' : ' minor') };
  }
  function relativeOf(k) { return k.mode === 'minor' ? { tonic: (k.tonic + 3) % 12, mode: 'major' } : { tonic: (k.tonic + 9) % 12, mode: 'minor' }; }
  var LETTER_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  /** 和弦名 / 音名（G♯m、D/F♯、A♭）换成指定的拼法，别的字符不动 */
  function respellName(name, spell) {
    return String(name).replace(/([A-G])([♯♭]?)/g, function (m, l, a) { return spell[(LETTER_PC[l] + (a === '♯' ? 1 : a === '♭' ? 11 : 0)) % 12]; });
  }

  // ---------- 小工具 ----------

  function tick() {
    return new Promise(function (resolve) {
      if (typeof setImmediate === 'function') setImmediate(resolve);
      else setTimeout(resolve, 0);
    });
  }
  function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }
  function percentile(arr, p) {
    if (!arr.length) return 0;
    var a = Array.prototype.slice.call(arr).sort(function (x, y) { return x - y; });
    var i = (a.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
    return a[lo] + (a[hi] - a[lo]) * (i - lo);
  }
  function mean(arr) { var s = 0; for (var i = 0; i < arr.length; i++) s += arr[i]; return arr.length ? s / arr.length : 0; }
  function db(p) { return 10 * Math.log10(p + 1e-12); }
  function mod(a, m) { return ((a % m) + m) % m; }
  function cos(a, b) {
    var d = 0, na = 0, nb = 0;
    for (var i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    return na > 0 && nb > 0 ? d / Math.sqrt(na * nb) : 0;
  }
  /** 小数组的中位数（插入排序，原地改 buf 的前 len 个） */
  function medianSmall(buf, len) {
    for (var i = 1; i < len; i++) {
      var v = buf[i], j = i - 1;
      while (j >= 0 && buf[j] > v) { buf[j + 1] = buf[j]; j--; }
      buf[j + 1] = v;
    }
    return len & 1 ? buf[len >> 1] : 0.5 * (buf[(len >> 1) - 1] + buf[len >> 1]);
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

  /** 一帧加窗 FFT，功率谱写进 pw（长度 n/2+1），幅度按正弦峰值归一 */
  function powerFrame(x, off, T, re, im, pw) {
    var n = T.n, win = T.win, norm = 16 / (n * n);
    for (var i = 0; i < n; i++) { var v = x[off + i]; re[i] = (v === undefined ? 0 : v) * win[i]; im[i] = 0; }
    fft(re, im, T);
    for (var k = 0; k <= n >> 1; k++) pw[k] = (re[k] * re[k] + im[k] * im[k]) * norm;
  }

  // ---------- 滤波 ----------

  function biquad(x, c) {
    var y = new Float32Array(x.length), x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (var i = 0; i < x.length; i++) {
      var v = c[0] * x[i] + c[1] * x1 + c[2] * x2 - c[3] * y1 - c[4] * y2;
      x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
    }
    return y;
  }
  function lowpass(sr, f0) {
    var w = 2 * Math.PI * f0 / sr, al = Math.sin(w) / (2 * Math.SQRT1_2), c = Math.cos(w), a0 = 1 + al;
    return [(1 - c) / 2 / a0, (1 - c) / a0, (1 - c) / 2 / a0, -2 * c / a0, (1 - al) / a0];
  }
  function highpass(sr, f0) {
    var w = 2 * Math.PI * f0 / sr, al = Math.sin(w) / (2 * Math.SQRT1_2), c = Math.cos(w), a0 = 1 + al;
    return [(1 + c) / 2 / a0, -(1 + c) / a0, (1 + c) / 2 / a0, -2 * c / a0, (1 - al) / a0];
  }
  /** 四阶低通后抽取 */
  function decimate(x, factor, cutoff) {
    var c = lowpass(SR, cutoff), y = biquad(biquad(x, c), c);
    var n = Math.floor(y.length / factor), out = new Float32Array(n);
    for (var i = 0; i < n; i++) out[i] = y[i * factor];
    return out;
  }

  // ---------- 第一遍：瞬态（22.05 kHz，1024 点，帧移 256 ≈ 11.6 ms） ----------

  var A_N = 1024, A_HOP = 256;
  var H_LO = 200, H_HI = 10500, H_PER_OCT = 6;
  var OCT = [63, 125, 250, 500, 1000, 2000, 4000, 8000];

  async function passTransient(mono, onProgress) {
    var T = tables(A_N), half = A_N >> 1, binHz = SR / A_N, fps = SR / A_HOP;
    var nFr = Math.max(0, Math.floor((mono.length - A_N) / A_HOP) + 1);
    var re = new Float64Array(A_N), im = new Float64Array(A_N), pw = new Float64Array(half + 1);
    var prev = new Float32Array(half + 1);
    function kb(f) { return clamp(Math.round(f / binHz), 1, half); }
    var O0 = kb(30), O1 = kb(10500), K0 = kb(35), K1 = kb(125), S0 = kb(1000), S1 = kb(5000),
        T0 = kb(6000), T1 = kb(10500), P0 = kb(300), P1 = kb(3000), F0 = kb(200), F1 = kb(8000),
        L1 = kb(150), M1 = kb(2500);
    // 持续音 / 瞬态分离用的 1/6 倍频程带（200 Hz 以上，每带至少一个 bin）
    var nH = Math.floor(Math.log2(H_HI / H_LO) * H_PER_OCT);
    var hmap = new Int16Array(half + 1).fill(-1);
    for (var k = 1; k <= half; k++) {
      var f = k * binHz;
      if (f >= H_LO && f < H_HI) hmap[k] = Math.min(nH - 1, Math.floor(Math.log2(f / H_LO) * H_PER_OCT));
    }
    var onset = new Float32Array(nFr), kick = new Float32Array(nFr), snare = new Float32Array(nFr), hat = new Float32Array(nFr);
    var pad = new Float32Array(nFr), pow = new Float32Array(nFr), flat = new Float32Array(nFr), pitched = new Float32Array(nFr);
    var low = new Float32Array(nFr), mid = new Float32Array(nFr), high = new Float32Array(nFr), sub = new Float32Array(nFr);
    var hb = new Float32Array(nFr * nH), ltas = new Float64Array(half + 1);

    for (var fr = 0; fr < nFr; fr++) {
      powerFrame(mono, fr * A_HOP, T, re, im, pw);
      var on = 0, kf = 0, sf = 0, sPos = 0, hf = 0, pp = 0, tot = 0, lsum = 0, psum = 0, lo = 0, md = 0, hi = 0, row = fr * nH, nf = 0, nPos = 0;
      for (var b = 1; b <= half; b++) {
        var p = pw[b], v = Math.log(1 + 100 * Math.sqrt(p)), d = fr ? v - prev[b] : 0;
        prev[b] = v;
        if (b >= O0 && b < O1) { tot += p; if (d > 0) on += d; }
        if (b >= K0 && b < K1 && d > 0) kf += d;
        if (b >= S0 && b < S1 && d > 0) { sf += d; sPos++; }
        if (b >= L1 && b < P1 && d > 0) { nf += d; nPos++; }
        if (b >= T0 && b < T1 && d > 0) hf += d;
        if (b >= P0 && b < P1) pp += p;
        if (b >= F0 && b < F1) { lsum += Math.log(p + 1e-14); psum += p; }
        if (b >= K0 && b < L1) lo += p; else if (b >= L1 && b < M1) md += p; else if (b >= M1 && b < O1) hi += p;
        var hk = hmap[b];
        if (hk >= 0) hb[row + hk] += p;
        ltas[b] += p;
      }
      onset[fr] = on / (O1 - O0);
      kick[fr] = kf / (K1 - K0);
      // 军鼓 / 拍手是宽带噪声：同时上冲的频点越多越像，单个旋律音只抬几个频点
      snare[fr] = (sf / (S1 - S0)) * (sPos / (S1 - S0));
      hat[fr] = hf / (T1 - T0);
      // 有音高的音头（拨弦、琴键、合成器的一个音）：150–3000 Hz 里只有少数几个频点上冲。
      // 和军鼓那一路正相反——同时上冲的频点越多越像鼓，这里就越不算
      var npos = 1 - nPos / (P1 - L1);
      pitched[fr] = (nf / (P1 - L1)) * npos * npos;
      pad[fr] = pp; pow[fr] = tot; low[fr] = lo; mid[fr] = md; high[fr] = hi;
      sub[fr] = pw[1] + pw[2]; // 60 Hz 以下（46 ms 一帧，比低频那一遍的 371 ms 窗短得多，分得清长音和一下一下的鼓头）
      // 200 Hz–8 kHz 几乎没有能量（直流、静音）时几何均值只剩 1e-14 的垫底，比值会爆掉：记 0，并且不超过 1
      flat[fr] = psum > 1e-10 * (F1 - F0) ? Math.min(1, Math.exp(lsum / (F1 - F0)) / (psum / (F1 - F0))) : 0;
      if ((fr & 1023) === 1023) { if (onProgress) onProgress(0.8 * fr / nFr); await tick(); }
    }

    // 持续音 / 打击乐分离（中值滤波，Fitzgerald 2010）：沿时间取中值留下持续音，沿频率取中值留下瞬态
    var harmE = new Float32Array(nFr), percE = new Float32Array(nFr);
    for (var q = 0; q < hb.length; q++) hb[q] = Math.sqrt(hb[q]);
    var TW = 8, FW = 3, buf = new Float64Array(2 * TW + 1), Hm = new Float32Array(nFr * nH);
    for (var bb = 0; bb < nH; bb++) {
      for (var t = 0; t < nFr; t++) {
        var len = 0;
        for (var j = Math.max(0, t - TW); j <= Math.min(nFr - 1, t + TW); j++) buf[len++] = hb[j * nH + bb];
        Hm[t * nH + bb] = medianSmall(buf, len);
      }
    }
    if (onProgress) onProgress(0.92);
    await tick();
    for (var t2 = 0; t2 < nFr; t2++) {
      var r2 = t2 * nH, he = 0, pe = 0;
      for (var b2 = 0; b2 < nH; b2++) {
        var l2 = 0;
        for (var j2 = Math.max(0, b2 - FW); j2 <= Math.min(nH - 1, b2 + FW); j2++) buf[l2++] = hb[r2 + j2];
        var pm = medianSmall(buf, l2), hm = Hm[r2 + b2], e = hb[r2 + b2] * hb[r2 + b2];
        var mh = hm * hm, mp = pm * pm, mask = mh + mp > 0 ? mh / (mh + mp) : 0.5;
        he += e * mask; pe += e * (1 - mask);
      }
      harmE[t2] = he; percE[t2] = pe;
    }

    // 倍频程频谱（长期平均）和高频滚降点
    for (var z = 0; z <= half; z++) ltas[z] /= Math.max(1, nFr);
    var octave = OCT.map(function (fc) {
      var a = kb(fc / Math.SQRT2), c = Math.max(a + 1, kb(fc * Math.SQRT2)), s = 0;
      for (var y = a; y < c && y <= half; y++) s += ltas[y];
      return db(s);
    });
    var cum = 0, total = 0, roll = 0;
    for (var y2 = O0; y2 < O1; y2++) total += ltas[y2];
    for (var y3 = O0; y3 < O1; y3++) { cum += ltas[y3]; if (cum >= 0.985 * total) { roll = y3 * binHz; break; } }
    if (onProgress) onProgress(1);
    return {
      fps: fps, t0: A_N / 2 / SR, n: nFr,
      onset: onset, kick: kick, snare: snare, hat: hat, pitched: pitched, pad: pad, pow: pow, flat: flat,
      low: low, mid: mid, high: high, sub: sub, harmE: harmE, percE: percE,
      octave: octave, rolloffHz: roll
    };
  }

  // ---------- 第二遍：色度（抽到 11.025 kHz，2048 点，≈ 5.4 Hz 一个 bin） ----------

  var B_DEC = 2, B_N = 2048, B_HOP = 512;

  /** 谱峰（对数幅度上做抛物线插值），返回 [频率, 幅度] */
  function peaksOf(pw, k0, k1, rel, binHz, out) {
    out.length = 0;
    var mx = 0;
    for (var k = k0; k <= k1; k++) if (pw[k] > mx) mx = pw[k];
    if (mx <= 0) return out;
    var thr = mx * rel;
    for (var q = Math.max(1, k0); q <= k1; q++) {
      var b = pw[q];
      if (b < thr || b <= pw[q - 1] || b < pw[q + 1]) continue;
      var la = Math.log(pw[q - 1] + 1e-20), lb = Math.log(b + 1e-20), lc = Math.log(pw[q + 1] + 1e-20);
      var den = la - 2 * lb + lc, p = den < 0 ? clamp(0.5 * (la - lc) / den, -0.5, 0.5) : 0;
      out.push([(q + p) * binHz, Math.sqrt(b)]);
    }
    return out;
  }

  async function passChroma(mono, onProgress) {
    var x = decimate(mono, B_DEC, 3000), sr = SR / B_DEC;
    var T = tables(B_N), half = B_N >> 1, binHz = sr / B_N, fps = sr / B_HOP;
    var nFr = Math.max(0, Math.floor((x.length - B_N) / B_HOP) + 1);
    var re = new Float64Array(B_N), im = new Float64Array(B_N), pw = new Float64Array(half + 1), pk = [];
    var k0 = Math.ceil(100 / binHz), k1 = Math.floor(2100 / binHz);

    // 调音：谱峰离十二平均律（A = 440 Hz）差多少音分，按幅度做圆周平均
    var cs = 0, sn = 0;
    for (var f0 = 0; f0 < nFr; f0 += 4) {
      powerFrame(x, f0 * B_HOP, T, re, im, pw);
      peaksOf(pw, k0, k1, 0.1, binHz, pk).forEach(function (p) {
        var semi = 12 * Math.log2(p[0] / 440), dev = semi - Math.round(semi);
        cs += p[1] * Math.cos(2 * Math.PI * dev); sn += p[1] * Math.sin(2 * Math.PI * dev);
      });
    }
    var tuning = cs || sn ? Math.atan2(sn, cs) / (2 * Math.PI) * 100 : 0;
    if (onProgress) onProgress(0.25);
    await tick();

    var chroma = new Float32Array(nFr * 12), energy = new Float32Array(nFr);
    var c0 = Math.ceil(110 / binHz);
    for (var fr = 0; fr < nFr; fr++) {
      powerFrame(x, fr * B_HOP, T, re, im, pw);
      var row = fr * 12, e = 0;
      peaksOf(pw, c0, k1, 0.01, binHz, pk).forEach(function (p) {
        var semi = 69 + 12 * Math.log2(p[0] / 440) - tuning / 100, pc = Math.round(semi), dev = semi - pc;
        var w = Math.log(1 + 100 * p[1]) * Math.pow(Math.cos(Math.PI * dev), 2);
        chroma[row + mod(pc, 12)] += w; e += w;
      });
      energy[fr] = e;
      if ((fr & 511) === 511) { if (onProgress) onProgress(0.25 + 0.75 * fr / nFr); await tick(); }
    }
    return { fps: fps, t0: B_N / 2 / sr, n: nFr, chroma: chroma, energy: energy, tuning: tuning };
  }

  // ---------- 第三遍：低频（抽到 5.5 kHz，2048 点，≈ 2.7 Hz 一个 bin） ----------

  var C_DEC = 4, C_N = 2048, C_HOP = 256;

  async function passBass(mono, tuning, onProgress) {
    var x = decimate(mono, C_DEC, 500), sr = SR / C_DEC;
    var T = tables(C_N), half = C_N >> 1, binHz = sr / C_N, fps = sr / C_HOP;
    var nFr = Math.max(0, Math.floor((x.length - C_N) / C_HOP) + 1);
    var re = new Float64Array(C_N), im = new Float64Array(C_N), pw = new Float64Array(half + 1), pk = [];
    var s0 = Math.ceil(20 / binHz), s1 = Math.floor(60 / binHz), b1 = Math.floor(250 / binHz);
    var k0 = Math.ceil(32 / binHz), k1 = Math.floor(260 / binHz);
    var sub = new Float32Array(nFr), bass = new Float32Array(nFr), chroma = new Float32Array(nFr * 12);
    var lowest = new Uint8Array(nFr); // 保留八度，不能靠音级判断低音走向
    for (var fr = 0; fr < nFr; fr++) {
      powerFrame(x, fr * C_HOP, T, re, im, pw);
      var sp = 0, bp = 0;
      for (var k = s0; k <= b1; k++) { if (k <= s1) sp += pw[k]; else bp += pw[k]; }
      sub[fr] = sp; bass[fr] = bp;
      var row = fr * 12;
      peaksOf(pw, k0, k1, 0.05, binHz, pk).forEach(function (p) {
        var semi = 69 + 12 * Math.log2(p[0] / 440) - tuning / 100, pc = Math.round(semi), dev = semi - pc;
        // 谱峰按频率递增。过渡音和鼓点还要在小节里经得起时长检验。
        if (!lowest[fr] && p[0] <= 160 && Math.abs(dev) <= 0.28) lowest[fr] = pc;
        chroma[row + mod(pc, 12)] += Math.log(1 + 100 * p[1]) * Math.pow(Math.cos(Math.PI * dev), 2) * Math.sqrt(80 / p[0]);
      });
      if ((fr & 511) === 511) { if (onProgress) onProgress(fr / nFr); await tick(); }
    }
    return { fps: fps, t0: C_N / 2 / sr, n: nFr, sub: sub, bass: bass, chroma: chroma, lowest: lowest };
  }

  // ---------- 声场：分频段的宽度（时域分频，比 FFT 便宜） ----------

  function widthByBand(chans) {
    if (chans.length < 2) return null;
    var L = chans[0], R = chans[1], n = L.length;
    var M = new Float32Array(n), S = new Float32Array(n);
    for (var i = 0; i < n; i++) { M[i] = (L[i] + R[i]) / 2; S[i] = (L[i] - R[i]) / 2; }
    function energy(x) { var e = 0; for (var j = 0; j < x.length; j += 2) e += x[j] * x[j]; return e; }
    var lp = lowpass(SR, 150), hp = highpass(SR, 150), lp2 = lowpass(SR, 2500), hp2 = highpass(SR, 2500);
    function split(x) {
      var lowB = biquad(biquad(x, lp), lp), highB = biquad(biquad(x, hp2), hp2), midB = biquad(biquad(biquad(x, hp), hp), lp2);
      return [energy(lowB), energy(midB), energy(highB)];
    }
    var m = split(M), s = split(S);
    return { low: s[0] / (m[0] + s[0] || 1), mid: s[1] / (m[1] + s[1] || 1), high: s[2] / (m[2] + s[2] || 1) };
  }

  // ---------- 节拍：动态规划跟拍（Ellis 2007） ----------

  /** 起音包络 → 去局部均值、半波整流、按标准差归一，再用很窄的高斯平滑 */
  function localScore(onset, fps, period) {
    var n = onset.length, w = Math.round(fps * 0.4), pre = new Float64Array(n + 1);
    for (var i = 0; i < n; i++) pre[i + 1] = pre[i] + onset[i];
    var o = new Float32Array(n), ss = 0;
    for (var t = 0; t < n; t++) {
      var a = Math.max(0, t - w), b = Math.min(n, t + w + 1);
      o[t] = Math.max(0, onset[t] - (pre[b] - pre[a]) / (b - a));
      ss += o[t] * o[t];
    }
    var sd = Math.sqrt(ss / Math.max(1, n)) || 1;
    var sig = Math.max(1, period / 32), rad = Math.ceil(2.5 * sig), k = [], ks = 0;
    for (var d = -rad; d <= rad; d++) { var g = Math.exp(-0.5 * d * d / (sig * sig)); k.push(g); ks += g; }
    var out = new Float32Array(n);
    for (var u = 0; u < n; u++) {
      var s = 0;
      for (var e = -rad; e <= rad; e++) { var x = u + e; if (x >= 0 && x < n) s += o[x] * k[e + rad]; }
      out[u] = s / ks / sd;
    }
    return out;
  }

  /**
   * 跟拍（动态规划）：拍点落在起音的峰上，相邻两拍的间隔偏离拍长要受罚。
   * curve：实测到速度在漂时的速度曲线（[秒, BPM] 的点列）。给了就让每一帧用它自己的拍长，
   * 否则全曲一个拍长——渐快渐慢的演奏用一个拍长跟不住，拍点会在快的那一段隔一拍跳着走
   */
  function trackBeats(onset, fps, t0, bpm, duration, curve) {
    var P = 60 * fps / bpm, ls = localScore(onset, fps, P), n = ls.length;
    var lo = Math.max(1, Math.round(P / 2)), hi = Math.round(2 * P);
    var pen = new Float64Array(hi + 1);
    for (var lag = lo; lag <= hi; lag++) pen[lag] = 100 * Math.pow(Math.log(lag / P), 2);
    var Pt = null;
    if (curve && curve.length >= 2) {
      Pt = new Float32Array(n);
      for (var ft = 0, ci = 0; ft < n; ft++) {
        var sec = ft / fps + t0;
        while (ci + 2 < curve.length && curve[ci + 1][0] <= sec) ci++;
        var ca = curve[ci], cb = curve[ci + 1], cu = clamp((sec - ca[0]) / (cb[0] - ca[0] || 1), 0, 1);
        Pt[ft] = 60 * fps / (ca[1] + (cb[1] - ca[1]) * cu);
      }
    }
    var score = new Float64Array(n), back = new Int32Array(n).fill(-1);
    for (var t = 0; t < n; t++) {
      var best = -Infinity, arg = -1;
      if (Pt) {
        var Pc = Pt[t], lo2 = Math.max(1, Math.round(Pc / 2)), hi2 = Math.round(2 * Pc);
        for (var l2 = lo2; l2 <= hi2 && t - l2 >= 0; l2++) {
          var lg = Math.log(l2 / Pc), v2 = score[t - l2] - 100 * lg * lg;
          if (v2 > best) { best = v2; arg = t - l2; }
        }
      } else {
        for (var l = lo; l <= hi && t - l >= 0; l++) {
          var v = score[t - l] - pen[l];
          if (v > best) { best = v; arg = t - l; }
        }
      }
      score[t] = ls[t] + (arg >= 0 ? best : 0);
      back[t] = arg;
    }
    var end = -1, endScore = -Infinity;
    for (var e = Math.max(0, n - Math.round(Pt ? Pt[n - 1] : P)); e < n; e++) if (score[e] > endScore) { endScore = score[e]; end = e; }
    var frames = [];
    for (var c = end; c >= 0; c = back[c]) frames.push(c);
    frames.reverse();
    // 亚帧细化：在局部得分的峰上做抛物线插值
    var beats = frames.map(function (f) {
      var p = 0;
      if (f > 0 && f < n - 1) {
        var a = ls[f - 1], b = ls[f], cc = ls[f + 1], den = a - 2 * b + cc;
        if (den < 0 && b >= a && b >= cc) p = clamp(0.5 * (a - cc) / den, -0.5, 0.5);
      }
      return (f + p) / fps + t0;
    });
    // 把拍点网格往前后延伸到整首歌：开头的静音、结尾的余音也有小节位置
    var per = 60 / bpm, per0 = Pt ? Pt[0] / fps : per, per1 = Pt ? Pt[n - 1] / fps : per;
    while (beats.length && beats[0] - per0 > -0.05) beats.unshift(beats[0] - per0);
    while (beats.length && beats[beats.length - 1] + per1 < duration) beats.push(beats[beats.length - 1] + per1);
    return { beats: beats, ls: ls };
  }

  /** 跟拍用的起音：底鼓和军鼓定义拍子，踩镲只是细分，所以前两路加重 */
  function beatOnset(A) {
    function nrm(x) {
      var s = 0;
      for (var i = 0; i < x.length; i++) s += x[i];
      var m = s / Math.max(1, x.length) || 1, out = new Float32Array(x.length);
      for (var j = 0; j < x.length; j++) out[j] = x[j] / m;
      return out;
    }
    var a = nrm(A.onset), k = nrm(A.kick), sn = nrm(A.snare), out = new Float32Array(A.n);
    for (var i = 0; i < A.n; i++) out[i] = a[i] + 0.8 * k[i] + 0.4 * sn[i];
    return out;
  }

  /**
   * 速度估计：自相关 + 梳状打分，另外看“这一拍能不能干净地一分为二”。
   * 只看自相关分不清 132 和 88（后者是前者的 2/3：十六分音符铺满时两种周期都对得上网格），
   * 真正的拍子一分为二落在八分音符上，2/3 速的“拍子”一分为二只落在一个半十六分上。
   */
  function estimateTempo(O, fps) {
    var n = O.length, w = Math.round(fps * 0.4), pre = new Float64Array(n + 1);
    for (var i = 0; i < n; i++) pre[i + 1] = pre[i] + O[i];
    var e = new Float32Array(n), e0 = 0;
    for (var t = 0; t < n; t++) {
      var a = Math.max(0, t - w), b = Math.min(n, t + w + 1);
      e[t] = Math.max(0, O[t] - (pre[b] - pre[a]) / (b - a));
      e0 += e[t] * e[t];
    }
    if (e0 <= 0 || n < fps * 8) return null;
    var lagMin = fps * 60 / 210, lagMax = fps * 60 / 50, top = Math.min(n - 1, Math.ceil(lagMax * 4) + 2);
    var ac = new Float64Array(top + 1);
    for (var lag = 1; lag <= top; lag++) {
      var sum = 0;
      for (var x = 0; x + lag < n; x++) sum += e[x] * e[x + lag];
      ac[lag] = (sum / e0) * (n / (n - lag));
    }
    function at(l) {
      if (l < 1 || l >= top) return 0;
      var i0 = Math.floor(l), f = l - i0;
      // 取邻近 ±1 帧里的最大值，容忍帧量化
      var v0 = Math.max(ac[i0 - 1] || 0, ac[i0], ac[i0 + 1] || 0), v1 = Math.max(ac[i0], ac[i0 + 1] || 0, ac[i0 + 2] || 0);
      return v0 * (1 - f) + v1 * f;
    }
    function comb(l) { return at(l) + 0.5 * at(2 * l) + 0.25 * at(4 * l) + 0.6 * at(l / 2) + 0.2 * at(l / 3); }
    var best = null;
    for (var l = lagMin; l <= lagMax; l += 0.25) {
      var T = 60 * fps / l;
      var oct = Math.log2(T / 115), sc = comb(l) * Math.exp(-0.5 * (oct / 0.9) * (oct / 0.9));
      if (!best || sc > best[1]) best = [T, sc];
    }
    // 在 4 倍周期处细化
    var L = 60 * fps / best[0], m = 4;
    while (m > 1 && L * m + 3 > top) m--;
    var c = Math.round(L * m), pk = c;
    for (var d = c - 3; d <= c + 3; d++) if (d > 1 && d < top && ac[d] > ac[pk]) pk = d;
    var frac = 0;
    if (pk > 1 && pk < top) {
      var y0 = ac[pk - 1], y1 = ac[pk], y2 = ac[pk + 1], den = y0 - 2 * y1 + y2;
      if (den < 0) frac = clamp(0.5 * (y0 - y2) / den, -0.5, 0.5);
    }
    // comb(帧数)：任意一个拍长在这段起音上的梳状分，用来比较“这段自己的速度”和“全曲的速度”谁更贴
    return { bpm: 60 * fps * m / (pk + frac), score: best[1], comb: comb };
  }

  /**
   * 起音密度：几段帧区间 [a, b) 里每秒有几个起音。
   * 起音包络先去掉 0.4 秒的局部均值、半波整流，每段按自己的 98 分位乘 rel 定门槛（和响度无关），
   * 局部峰之间至少隔 3 帧（35 ms，十六分音符在 200 BPM 也有 75 ms）。不到 8 秒的区间不算
   */
  function onsetDensity(O, fps, ranges, rel) {
    var n = O.length, w = Math.round(fps * 0.4), pre = new Float64Array(n + 1), count = 0, frames = 0;
    for (var i = 0; i < n; i++) pre[i + 1] = pre[i] + O[i];
    ranges.forEach(function (r) {
      var a = clamp(r[0], 0, n), b = clamp(r[1], 0, n);
      if (b - a < 8 * fps) return;
      var e = new Float32Array(b - a);
      for (var t = a; t < b; t++) {
        var x = Math.max(0, t - w), y = Math.min(n, t + w + 1);
        e[t - a] = Math.max(0, O[t] - (pre[y] - pre[x]) / (y - x));
      }
      var thr = rel * percentile(e, 0.98);
      if (!(thr > 0)) return;
      for (var p = 3; p < e.length - 3; p++) {
        if (e[p] < thr) continue;
        var peak = true;
        for (var q = p - 3; q <= p + 3; q++) if (e[q] > e[p]) { peak = false; break; }
        if (peak) { count++; p += 2; }
      }
      frames += b - a;
    });
    return frames ? count / (frames / fps) : 0;
  }
  /** 几段帧区间里（有声的帧）瞬态能量占持续音 + 瞬态的比例，和 percShareOf 同一个算法 */
  function spanPercShare(A, ranges) {
    var ps = 0, hs = 0, ref = percentile(Array.prototype.slice.call(A.pow), 0.5);
    ranges.forEach(function (r) {
      for (var q = clamp(r[0], 0, A.n); q < clamp(r[1], 0, A.n); q++) if (A.pow[q] >= 0.1 * ref) { ps += A.percE[q]; hs += A.harmE[q]; }
    });
    return ps / (ps + hs || 1);
  }
  /** 一组（可能互相重叠的）[t0, t1] 秒区间并成不重叠的帧区间 */
  function frameRanges(spans, fps) {
    var s = spans.map(function (w) { return [Math.round(w.t0 * fps), Math.round(w.t1 * fps)]; }).sort(function (x, y) { return x[0] - y[0]; }), out = [];
    s.forEach(function (r) {
      var last = out[out.length - 1];
      if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else out.push(r.slice());
    });
    return out;
  }

  /**
   * 速度有没有在中途换：20 秒一窗、10 秒一跳，各估一次速度。
   * 连着至少两窗自己的速度一致、和全曲差 8% 以上（又不是 2 倍 / 一半的关系），
   * 而且这几窗的起音用它自己的拍长解释，比用全曲的拍长好一倍以上（拍子是真的变了，不是同一个律动换了种数法），
   * 就是两段不同的速度。返回 { offFirst, off, match, oct, t0, t1, density }（t0–t1 是和全曲速度不一样的那一段），否则 null。
   * oct：和全曲速度对得上的那一段，自己选的八度比全曲的高（1）/ 低（−1）/ 一样（0）；deepListen 把网格挪到这个八度上
   */
  function tempoChange(O, fps, bpm, onset, A) {
    var W = Math.round(20 * fps), H = Math.round(10 * fps), Lg = 60 * fps / bpm, win = [];
    if (O.length < W + 2 * H) return null;
    for (var a = 0; a + W <= O.length; a += H) {
      var e = estimateTempo(O.subarray(a, a + W), fps);
      if (!e) { win.push(null); continue; }
      var own = e.comb(60 * fps / e.bpm), ratio = e.bpm / bpm;
      var other = Math.abs(ratio - 1) > 0.08 && Math.abs(ratio - 2) > 0.12 && Math.abs(ratio - 0.5) > 0.03;
      win.push({ t0: a / fps, t1: (a + W) / fps, bpm: e.bpm, off: other && own >= 0.8 && own >= 2 * e.comb(Lg) });
    }
    var best = null;
    for (var i = 0; i < win.length; i++) {
      if (!win[i] || !win[i].off) continue;
      var j = i;
      while (j + 1 < win.length && win[j + 1] && win[j + 1].off && Math.abs(win[j + 1].bpm / win[i].bpm - 1) < 0.04) j++;
      if (j > i && (!best || j - i > best.j - best.i)) best = { i: i, j: j };
      i = j;
    }
    if (!best) return null;
    var run = win.slice(best.i, best.j + 1), other2 = percentile(run.map(function (w) { return w.bpm; }), 0.5);
    var t0 = run[0].t0, t1 = run[run.length - 1].t1;
    // 另一段（和全曲速度对得上的那几窗，不和换过速度的那一段重叠）也报它自己数出来的速度，不直接拿全曲的：
    // 全曲的速度是两段混在一起数的，八度可能跟着另一段走（90 → 140 的歌全曲读成 70，140 那一段就被报成 70）。
    // 各窗先折到全曲速度的八度上取中位数，再换到多数窗自己选的八度（平票时用全曲的八度）
    var fold = [], votes = {}, mWin = [];
    win.forEach(function (w) {
      if (!w || w.off || (w.t1 > t0 && w.t0 < t1)) return;
      var oct = Math.round(Math.log2(w.bpm / bpm));
      if (Math.abs(oct) > 1 || Math.abs(w.bpm / (bpm * Math.pow(2, oct)) - 1) > 0.08) return;
      fold.push(w.bpm / Math.pow(2, oct));
      votes[oct] = (votes[oct] || 0) + 1;
      mWin.push(w);
    });
    var bestOct = 0;
    [-1, 1].forEach(function (o) { if ((votes[o] || 0) > (votes[bestOct] || 0)) bestOct = o; });
    var match = fold.length ? percentile(fold, 0.5) * Math.pow(2, bestOct) : bpm;
    // 换过速度的那一段的八度：每一窗的读数用的是同一个梳状打分加 115 BPM 的先验，
    // 底鼓、军鼓、八分踩镲铺满的段落，梳状分在慢一倍处更高（150 BPM 读成 75），和另一段一比方向就反了（100 → 150 报成 100 → 75）。
    // 拍子快了，单位时间里的起音就多：两段的起音密度之比是速度之比的一个和八度无关的读数。
    // 数两种起音取几何平均：跟拍用的（底鼓、军鼓加重，门槛 0.25）数的是鼓点，全频段的（门槛 0.1）连踩镲、和弦一起数，
    // 单用哪一种都有合成例子偏出 0.4–0.6 个八度（只有鼓时踩镲低于门槛、门控合成贝斯的收尾也算一下），
    // 两种的几何平均在 26 个合成换速度例子（90 → 140、100 → 150、80 → 120、150 → 100、128 → 96、100 → 75，两套鼓）里都在实际比值的 0.3 个八度以内。
    // 在 {一半, 原读数, 两倍}（50–210 BPM）里挑和这个比值最贴的；比原读数贴近不到 0.2 个八度就不改，留给先验
    var whole = [[0, Math.round(t0 * fps)], [Math.round(t1 * fps), O.length]], rOff = frameRanges([{ t0: t0, t1: t1 }], fps), rMatch = mWin.length ? frameRanges(mWin, fps) : whole;
    var dOff = Math.sqrt(onsetDensity(O, fps, rOff, 0.25) * onsetDensity(onset, fps, rOff, 0.1));
    var dMatch = Math.sqrt(onsetDensity(O, fps, rMatch, 0.25) * onsetDensity(onset, fps, rMatch, 0.1));
    if (dOff > 0 && dMatch > 0) {
      var lr = Math.log2(dOff / dMatch), errOf = function (x) { return Math.abs(Math.log2(x / match) - lr); }, e0 = errOf(other2), pick = other2;
      [other2 / 2, other2 * 2].forEach(function (x) { if (x >= 50 && x <= 210 && errOf(x) < e0 - 0.2 && errOf(x) < errOf(pick)) pick = x; });
      other2 = pick;
    }
    // 交叉节奏不是换速度：两段速度之比（折到一个八度里）正好是 3:2 或 4:3（差不到 1.5%），
    // 而换过速度的那一段没有自己的鼓（瞬态能量占比不到另一段的一半），这一段读到的“速度”只是持续音乐器的附点音型：
    // 130 BPM 的电子流行，没有鼓的前奏里一组附点四分（每 3 个八分一下）的合成器，窗口读成 86.7（= 130 × 2/3），
    // 鼓一进来就回到 130，跟拍的局部速度全曲都在 128–130 之间。真的按 3:2 换速度（100 → 150）两段都有鼓，照样报
    if (A) {
      var q = other2 / match;
      while (q >= 2) q /= 2;
      while (q < 1) q *= 2;
      var simple = Math.abs(q / 1.5 - 1) < 0.015 || Math.abs(q / (4 / 3) - 1) < 0.015;
      if (simple && spanPercShare(A, rOff) < 0.5 * spanPercShare(A, rMatch)) return null;
    }
    // bpms 在 deepListen 里定（判完半速再写）：offFirst 说换过速度的那一段在前还是在后
    return { offFirst: best.i === 0, off: other2, match: match, oct: bestOct, t0: t0, t1: t1, density: [dOff, dMatch] };
  }

  /** 同一个速度的拍点网格可能整体错了半拍（跟到了反拍的开镲上）：看底鼓更多落在拍上还是拍中间 */
  function halfBeatCheck(beats, A) {
    var on = 0, mid = 0, sOn = 0, sMid = 0, sEven = 0, sOdd = 0, n = 0;
    for (var i = 1; i + 1 < beats.length; i++) {
      var m = (beats[i] + beats[i + 1]) / 2, so = maxNear(A.snare, A, beats[i], 1);
      on += maxNear(A.kick, A, beats[i], 1); mid += maxNear(A.kick, A, m, 1);
      sOn += so; sMid += maxNear(A.snare, A, m, 1);
      if (i & 1) sOdd += so; else sEven += so;
      n++;
    }
    if (!n) return false;
    // 底鼓明显落在“拍中间”，并且军鼓也不反对，才整体挪半拍。
    // 军鼓落在网格的 2、4 拍上（隔拍一强一弱）才算反对；每拍都一样响的是反拍开镲漏进军鼓频段
    var backbeatOnGrid = Math.max(sEven, sOdd) >= 1.6 * Math.min(sEven, sOdd);
    return mid > 1.35 * on && (sMid >= 0.8 * sOn || !backbeatOnGrid);
  }

  /** 速度稳不稳：每 16 拍算一次局部速度，看它们的离散程度（MAD，抗个别跟错的拍） */
  function tempoDrift(beats, strength) {
    var loc = [], W = 16;
    for (var i = 0; i + W < beats.length; i += 4) {
      var s = 0;
      for (var j = i; j <= i + W; j++) s += strength[j] || 0;
      if (s / (W + 1) < 0.35) continue; // 没有拍点可跟的地方是外推出来的，不算
      loc.push(60 * W / (beats[i + W] - beats[i]));
    }
    return tempoSpread(loc);
  }

  function tempoSpread(loc) {
    if (loc.length < 3) return { drift: null, local: loc };
    var med = percentile(loc, 0.5);
    var mad = percentile(loc.map(function (v) { return Math.abs(v - med); }), 0.5);
    return { drift: 1.4826 * mad / med, range: [percentile(loc, 0.05), percentile(loc, 0.95)], local: loc };
  }

  // ---------- 帧 ↔ 时间 ----------

  function frameOf(P, t) { return (t - P.t0) * P.fps; }
  function maxNear(arr, P, t, rad) {
    var c = Math.round(frameOf(P, t)), m = 0;
    for (var i = Math.max(0, c - rad); i <= Math.min(arr.length - 1, c + rad); i++) if (arr[i] > m) m = arr[i];
    return m;
  }
  function sumRange(arr, P, ta, tb) {
    var a = clamp(Math.ceil(frameOf(P, ta)), 0, arr.length), b = clamp(Math.ceil(frameOf(P, tb)), 0, arr.length), s = 0;
    for (var i = a; i < b; i++) s += arr[i];
    return { sum: s, n: b - a };
  }
  function meanRange(arr, P, ta, tb) { var r = sumRange(arr, P, ta, tb); return r.n ? r.sum / r.n : 0; }
  function chromaRange(ch, P, ta, tb) {
    var a = clamp(Math.ceil(frameOf(P, ta)), 0, P.n), b = clamp(Math.ceil(frameOf(P, tb)), 0, P.n), out = new Float64Array(12);
    if (b <= a && a < P.n) b = a + 1; // 很短的拍也至少取一帧
    for (var i = a; i < b; i++) for (var k = 0; k < 12; k++) out[k] += ch[i * 12 + k];
    return out;
  }
  function norm12(v) {
    var s = 0;
    for (var i = 0; i < 12; i++) s += v[i] * v[i];
    s = Math.sqrt(s);
    var out = new Float64Array(12);
    for (var j = 0; j < 12; j++) out[j] = s > 0 ? v[j] / s : 0;
    return out;
  }
  function zscore(arr) {
    var m = mean(arr), sd = Math.sqrt(mean(arr.map(function (v) { return (v - m) * (v - m); }))) || 1;
    return arr.map(function (v) { return (v - m) / sd; });
  }

  // ---------- 强拍与拍子 ----------

  function findDownbeat(beats, A, B, C) {
    var nb = beats.length;
    var K = [], S = [], tc = [], bc = [];
    for (var i = 0; i < nb; i++) {
      var tb = i + 1 < nb ? beats[i + 1] : beats[i] + (beats[i] - beats[i - 1]);
      K.push(maxNear(A.kick, A, beats[i], 2));
      S.push(maxNear(A.snare, A, beats[i], 2));
      tc.push(norm12(chromaRange(B.chroma, B, beats[i], tb)));
      bc.push(norm12(chromaRange(C.chroma, C, beats[i], tb)));
    }
    // 和弦（含低音）在这一拍有没有换：前两拍和后两拍的色度差
    function novelty(ch) {
      return ch.map(function (_, j) {
        if (j < 2 || j + 2 > nb) return 0;
        var a = new Float64Array(12), b = new Float64Array(12);
        for (var k = 0; k < 12; k++) { a[k] = ch[j - 2][k] + ch[j - 1][k]; b[k] = ch[j][k] + ch[j + 1][k]; }
        return 1 - cos(a, b);
      });
    }
    var zC = zscore(novelty(tc)), zB = zscore(novelty(bc)), zK = zscore(K), zS = zscore(S);
    var acc = zC.map(function (v, j) { return v + zB[j] + 0.5 * zK[j]; });
    function corrAt(lag, x) {
      x = x || acc;
      var n = x.length - lag;
      if (n < 8) return 0;
      var a = x.slice(0, n), b = x.slice(lag);
      var ma = mean(a), mb = mean(b), num = 0, da = 0, db2 = 0;
      for (var j = 0; j < n; j++) { num += (a[j] - ma) * (b[j] - mb); da += (a[j] - ma) * (a[j] - ma); db2 += (b[j] - mb) * (b[j] - mb); }
      return da && db2 ? num / Math.sqrt(da * db2) : 0;
    }
    var r3 = corrAt(3), r4 = corrAt(4), r6 = corrAt(6), r8 = corrAt(8);
    // 鼓自己说是 4 拍（军鼓或底鼓明显按 2、4 拍的周期走）就不判 3 拍：
    // 没有和声的长鼓循环里，色度新颖度只是帧量化的噪声，曲子越长它在 3 拍处的相关越会稳定在一个假的正值上
    var drums4 = Math.max(corrAt(4, zS) - corrAt(3, zS), corrAt(4, zK) - corrAt(3, zK)) > 0.2;
    var meter = r3 > 0.12 && (r3 + r6) > (r4 + r8) + 0.15 && !drums4 ? 3 : 4;
    var best = { phase: 0, score: -Infinity }, scores = [];
    for (var ph = 0; ph < meter; ph++) {
      var on = [], off = [], sOn = [], sOff = [];
      for (var q = 0; q < nb; q++) {
        var pos = mod(q - ph, meter);
        (pos === 0 ? on : off).push(acc[q]);
        if (meter === 4) (pos === 1 || pos === 3 ? sOn : sOff).push(zS[q]);
      }
      // 军鼓几乎从不落在一拍上（反拍、半速、trap 都是这样），所以只罚“军鼓在强拍上”
      var sDown = [], sRest = [];
      for (var q2 = 0; q2 < nb; q2++) (mod(q2 - ph, meter) === 0 ? sDown : sRest).push(zS[q2]);
      var sc = mean(on) - mean(off) - 0.5 * (mean(sDown) - mean(sRest)) + (meter === 4 ? 0.15 * (mean(sOn) - mean(sOff)) : 0);
      scores.push(sc);
      if (sc > best.score) best = { phase: ph, score: sc };
    }
    var sorted = scores.slice().sort(function (a, b) { return b - a; });
    return { meter: meter, phase: best.phase, margin: sorted.length > 1 ? sorted[0] - sorted[1] : 0, r3: r3, r4: r4, K: K, S: S, tc: tc, bc: bc };
  }

  // ---------- 鼓型 ----------

  /**
   * 一小节里 4×拍数 个十六分位置的时间。
   * sw：量出来的摇摆。八分摇摆把 & 拖到 ratio 处（e、a 跟着落在两边的正中）；十六分摇摆把每半拍里的 e、a 往后拖
   */
  function gridTimes(beats, i0, meter, sw) {
    var pos = [0, 0.25, 0.5, 0.75];
    if (sw && sw.level === 16) pos = [0, sw.ratio / 2, 0.5, 0.5 + sw.ratio / 2];
    else if (sw) pos = [0, sw.ratio / 2, sw.ratio, sw.ratio + (1 - sw.ratio) / 2];
    var out = [];
    for (var j = 0; j < meter; j++) {
      var a = beats[i0 + j], b = beats[i0 + j + 1];
      for (var q = 0; q < 4; q++) out.push(a + (b - a) * pos[q]);
    }
    return out;
  }

  function drumGrid(bars, beats, meter, A, sw) {
    var steps = meter * 4, raw = { kick: [], snare: [], hat: [] }, floor = { kick: [], snare: [], hat: [] };
    bars.forEach(function (bar) {
      var ts = gridTimes(beats, bar.i0, meter, sw), next = beats[bar.i0 + meter];
      // 两个十六分格正中间（什么都不该打的地方）用同样的读法读一遍：这是这一路在这一小节的底噪。
      // 真实混音里人声齿音、镲片余响、混响会把起音包络整体垫高，格子上的读数要比它高出来才算真打了
      var mids = ts.map(function (t, j) { return (t + (j + 1 < ts.length ? ts[j + 1] : next)) / 2; });
      ['kick', 'snare', 'hat'].forEach(function (k) {
        raw[k].push(ts.map(function (t) { return maxNear(A[k], A, t, 2); }));
        floor[k].push(mean(mids.map(function (t) { return maxNear(A[k], A, t, 2); })));
      });
    });
    // 每一路按它自己的 95 分位归一，让三路可以放在一张图上比
    var scale = {};
    ['kick', 'snare', 'hat'].forEach(function (k) {
      var all = [];
      raw[k].forEach(function (row) { row.forEach(function (v) { all.push(v); }); });
      scale[k] = percentile(all, 0.95) || 1;
      raw[k] = raw[k].map(function (row) { return row.map(function (v) { return Math.min(1.5, v / scale[k]); }); });
      floor[k] = floor[k].map(function (v) { return Math.min(1.5, v / scale[k]); });
    });
    // 小节的鼓量：三路的平均，再和全曲比
    var act = bars.map(function (_, i) { return (mean(raw.kick[i]) + mean(raw.snare[i]) + mean(raw.hat[i])) / 3; });
    var ref = percentile(act, 0.8) || 1;
    return { steps: steps, rows: raw, floor: floor, scale: scale, activity: act.map(function (a) { return a / ref; }) };
  }

  // 密集的反拍贝斯会填满低频起音格，短促的底鼓鼓头也会漏到军鼓格。
  // 在已有鼓组证据的直拍歌曲中，用拍后的低频冲击和宽带尾音复核被盖住的四踩。
  function recoverFloor(G, bars, beats, A) {
    if (G.steps !== 16 || bars.length < 8) return;
    var floor = Math.max(-27, db(percentile(A.sub, 0.9)) - 6);
    function impulse(t) {
      // 拍点附近的短促凹口，跟着约 50–150 ms 的超低频上冲。持续贝斯没有这道凹口。
      var c = Math.round(frameOf(A, t)), lo = Infinity, sub = Infinity, highLo = 0, highSub = 0;
      for (var j = Math.max(0, c - 4); j < Math.min(A.n, c + 14); j++) {
        if (j < c + 4) sub = Math.min(sub, A.sub[j]);
        else highSub = Math.max(highSub, A.sub[j]);
        if (j < c + 2) lo = Math.min(lo, A.low[j]);
        if (j > c) highLo = Math.max(highLo, A.low[j]);
      }
      return db(highSub) >= floor && db(highSub) - db(sub) >= 13 && db(highLo) - db(lo) >= 5;
    }
    var full = 0, off = 0, tails = [], back = [], down = [];
    var evidence = bars.map(function (bar) {
      var ts = gridTimes(beats, bar.i0, 4), hits = ts.map(impulse), count = 0, tail = [], lag = [];
      for (var p = 0; p < 16; p += 4) {
        if (hits[p]) count++;
        if (hits[p + 2]) off++;
        // 合成鼓的鼓头只有一瞬。取其后 2–5 帧的高频能量和起音，保留军鼓 / 拍手的噪声尾音。
        var c = Math.round(frameOf(A, ts[p])), peak = clamp(c, 0, A.n - 1);
        for (var f = Math.max(0, c - 5); f <= Math.min(A.n - 1, c + 2); f++) if (A.snare[f] > A.snare[peak]) peak = f;
        var y0 = A.snare[peak - 1] || 0, y2 = A.snare[peak + 1] || 0, den = y0 - 2 * A.snare[peak] + y2;
        var frac = den < 0 ? clamp(0.5 * (y0 - y2) / den, -0.5, 0.5) : 0;
        lag.push((peak + frac) / A.fps + A.t0 - ts[p]);
        var h = mean(A.high.subarray(peak + 2, peak + 6)), noise = mean(A.hat.subarray(peak + 2, peak + 6));
        tail.push(0.5 * db(h) + db(noise));
      }
      if (count >= 3) {
        full++;
        down.push(tail[0], tail[2]); back.push(tail[1], tail[3]);
        tails.push.apply(tails, tail);
      }
      return { ts: ts, hits: hits, count: count, lag: lag, tail: tail };
    });
    // 既要整段有四踩、弱拍没有同样的低频脉冲，也要能独立核实 2、4 拍的噪声重音。
    if (full < Math.max(6, bars.length * 0.25) || off > full ||
        percentile(back, 0.5) - percentile(down, 0.5) < 2) return;
    G.floorRuns = true;
    // 同样跨 16 拍量局部速度。四踩段里用实测鼓头，四个拍位取平均，
    // 减少跟拍从底鼓切换到贝斯起音时产生的假漂移。
    var loc = [];
    for (var b = 4; b < evidence.length; b++) {
      if (evidence.slice(b - 4, b + 1).some(function (e) { return e.count < 3; })) continue;
      var span = 0, pairs = 0, first = evidence[b - 4], last = evidence[b];
      for (var j = 0; j < 4; j++) {
        if (!first.hits[j * 4] || !last.hits[j * 4]) continue;
        span += last.ts[j * 4] + last.lag[j] - first.ts[j * 4] - first.lag[j];
        pairs++;
      }
      if (pairs >= 2 && span > 0) loc.push(60 * 16 * pairs / span);
    }
    if (loc.length >= 6) G.floorDrift = tempoSpread(loc);
    var ref = percentile(tails, 0.75);
    // 抽鼓段落中，拨弦也会在起音格里留下不少峰。连续几小节都没有鼓身，且找不到替代鼓型才降权。
    for (var start = 0; start < bars.length;) {
      if (evidence[start].count >= 2) { start++; continue; }
      var silent = [], hits = 0;
      while (start < bars.length && evidence[start].count < 2) {
        silent.push(start);
        hits += evidence[start++].hits.filter(Boolean).length;
      }
      if (silent.length >= 2 && hits <= silent.length / 2 && !kitPattern(patternOf(G, silent))) {
        silent.forEach(function (i) { G.activity[i] *= 0.2; });
      }
    }
    evidence.forEach(function (e, i) {
      if (e.count < 2) return;
      if (e.count === 2) G.activity[i] *= 0.5;
      for (var p = 0; p < 16; p++) {
        var beat = Math.floor(p / 4);
        G.rows.kick[i][p] = 0.25 * G.rows.kick[i][p] + (e.hits[p] ? 0.75 : 0);
        var tail = p % 4 === 0 ? clamp(1 + (e.tail[beat] - ref) / 3, 0, 1.2) : 0;
        G.rows.snare[i][p] = 0.2 * G.rows.snare[i][p] + 0.8 * tail;
        G.rows.hat[i][p] = Math.min(1.5, maxNear(A.hat, A, e.ts[p] + e.lag[beat], 2) / G.scale.hat);
      }
    });
  }

  /** 有声帧里打击乐（瞬态）能量占持续音 + 瞬态的比例 */
  function percShareOf(A) {
    var ps = 0, hs = 0, ref = percentile(Array.prototype.slice.call(A.pow), 0.5);
    for (var q = 0; q < A.n; q++) if (A.pow[q] >= 0.1 * ref) { ps += A.percE[q]; hs += A.harmE[q]; }
    return ps / (ps + hs || 1);
  }

  /**
   * 有没有鼓组：镲片、军鼓、拍手都是宽带噪声，6 kHz 以上一定有起音。
   * 踩镲这一路最响的那 1% 帧还不到全频段起音 95 分位的三成（真实的鼓 0.9–2.5，独奏钢琴 0.12 以下），就是没有鼓组：
   * 底鼓、军鼓那两路里的起音只是琴、贝斯的音头，按各自的 95 分位一归一就会冒充成鼓型。
   * 例外：只有底鼓、或者高频被切掉（电话音质、重度低通）时 6 kHz 以上本来就没东西，
   * 这时看瞬态能量占比——到 0.4 以上只能是鼓（独奏钢琴、琶音 0.08–0.13，钢琴柱式和弦 0.36）。
   * 返回 'yes' / 'weak' / 'no'。'weak'：踩镲那一路还剩起音 95 分位的一到三成、瞬态占比 0.25 以上——
   * 高频被滚降掉一截的真鼓（lo-fi 的 3–5 kHz 低通：低通过的 lo-fi 0.13–0.25 / 0.38、R&B 0.14 / 0.25）是这样，
   * 但扫弦、拨弦的原声吉他也是这样（语料里的原声吉他 0.26 / 0.27），这两个读数分不开它们，
   * 所以 'weak' 还要鼓型图上读出一个标准的鼓型才算（见 kitPattern）。独奏钢琴（0.12 / 0.11）、琶音连 'weak' 都到不了。
   * 高频整个没了（8 kHz 那个倍频程比最响的倍频程低 35 dB 以上）时，踩镲那一路是空的，不能拿它当“没有镲”的证据：
   * 24 dB/倍频程的 3 kHz 低通把语料里所有带鼓的歌的这一读数压到 0.01–0.14（全频段的带鼓歌这里是 −9 到 −28 dB，
   * 低通后 −39 到 −59 dB），这时只看瞬态占比到没到 0.25，再交给 kitPattern
   */
  function hasKit(A, onsetRef, percShare) {
    var hat = percentile(A.hat, 0.99);
    if (hat >= 0.3 * onsetRef || percShare >= 0.4) return 'yes';
    var dark = A.octave[A.octave.length - 1] - Math.max.apply(null, A.octave) <= -35;
    return (hat >= 0.1 * onsetRef || dark) && percShare >= 0.25 ? 'weak' : 'no';
  }
  /**
   * 证据弱时：鼓型得是一眼能认出的鼓——2、4 拍军鼓、半速（军鼓只在第 3 拍）、dembow。
   * 不认四踩：每拍一下的下扫弦在低频那一路就是四个一样响的起音（合成扫弦低通后读成四踩）。
   * 语料里的原声吉他重音落在 1、3 拍、八分铺满，这几样都读不出
   */
  function kitPattern(p) {
    return !!p && (p.backbeat || p.halfTime || p.dembow);
  }

  /** 若干小节的平均鼓型，以及从中读出的特征 */
  function patternOf(G, barIdx) {
    var steps = G.steps, avg = { kick: [], snare: [], hat: [] };
    ['kick', 'snare', 'hat'].forEach(function (k) {
      for (var s = 0; s < steps; s++) {
        var sum = 0;
        barIdx.forEach(function (i) { sum += G.rows[k][i][s]; });
        avg[k].push(barIdx.length ? sum / barIdx.length : 0);
      }
    });
    // 踩镲那一路在这些小节里的底噪（drumGrid 量的格间读数；手搭的 G 没有就当 0）
    if (G.floor && G.floor.hat && barIdx.length) avg.hatFloor = mean(barIdx.map(function (i) { return G.floor.hat[i] || 0; }));
    return describePattern(avg, steps);
  }

  function describePattern(p, steps) {
    var k = p.kick, s = p.snare, h = p.hat, beatsN = steps / 4;
    function at(arr, idx) { return mean(idx.map(function (i) { return arr[i] || 0; })); }
    var quarters = [], offs = [], eighthsOff = [], sixteenths = [];
    for (var i = 0; i < steps; i++) {
      if (i % 4 === 0) quarters.push(i); else offs.push(i);
      if (i % 4 === 2) eighthsOff.push(i);
      if (i % 2 === 1) sixteenths.push(i);
    }
    var kq = quarters.map(function (i) { return k[i]; });
    var kickQ = mean(kq), kickMinQ = Math.min.apply(null, kq), kickOff = at(k, offs);
    // 拍头的底鼓要匀：和中位数比，不和最响的一拍比（贝斯每小节换音时，第 1 拍的低频起音会叠到底鼓上）
    var fourOnFloor = beatsN === 4 && kickMinQ >= 0.45 && kickMinQ >= 0.55 * percentile(kq, 0.5) && kickQ >= 1.8 * kickOff;
    // 军鼓频段里有多少是底鼓漏进来的：底鼓的击头、以及和它同时落在强拍上的钢琴和弦、人声字头都会抬高 1–5 kHz 的起音，
    // 真实混音里第 1 拍的“军鼓”读数常常有 2、4 拍真军鼓的七八成（合成鼓里几乎是 0）。
    // 漏进来多少，从底鼓自己打着的格子估：这些格子里军鼓频段 / 底鼓频段的最小比值，就是“只有底鼓”时的读数上限（没有底鼓格就不扣）。
    // snareOnly(i)：扣掉这一份以后剩下的，才是这个位置上军鼓（或拍手）自己的读数
    var leak = null;
    for (var kq0 = 0; kq0 < steps; kq0++) if (k[kq0] >= 0.5) leak = Math.min(leak === null ? 1 : leak, s[kq0] / k[kq0]);
    leak = leak === null ? 0 : leak;
    var snareOnly = function (i) { return Math.max(0, s[i] - leak * k[i]); };
    var backbeat = false, halfTime = false, sBack = 0, sDown = 0;
    if (beatsN === 4) {
      sBack = at(s, [4, 12]); sDown = at(s, [0, 8]);
      backbeat = sBack >= 0.4 && sBack >= 1.3 * sDown && sBack >= 1.3 * at(s, offs.filter(function (i) { return i !== 4 && i !== 12; }));
      // 半速 = 军鼓落在第 3 拍、第 1 拍是底鼓：第 3 拍和第 1 拍比的是扣掉底鼓那一份之后的军鼓
      halfTime = !backbeat && s[8] >= 0.45 && s[8] >= 1.4 * sBack && snareOnly(8) >= 1.4 * snareOnly(0) && snareOnly(8) >= 0.25;
    }
    // 军鼓的噪声会漏进踩镲的频段：算踩镲的细分时，避开军鼓打着的那几个位置
    var snareAt = {};
    for (var sx = 0; sx < steps; sx++) if (s[sx] >= 0.5 && s[sx] >= 1.6 * mean(s)) snareAt[sx] = true;
    // 全被“军鼓”占掉时（反拍开镲的噪声把军鼓频段也填满了），就不避了
    function clean(idx) { var c = idx.filter(function (i) { return !snareAt[i]; }); return c.length ? c : idx; }
    // 军鼓的高频尾音也会抬高紧跟着的十六分格。用其余弱格检验有没有持续的十六分踩镲。
    var quiet16 = clean(sixteenths).filter(function (i) { return !snareAt[i - 1]; });
    var h8on = at(h, clean(quarters)), h8off = at(h, clean(eighthsOff)), h8 = (h8on + h8off) / 2;
    var h16 = at(h, quiet16.length >= sixteenths.length / 2 ? quiet16 : clean(sixteenths));
    var hatLevel = Math.max(h8on, h8off, h16);
    // 细分按“比格间底噪高出多少”来比：底噪（p.hatFloor，drumGrid 在两个十六分格正中间量的）本身不是一下踩镲。
    // 混了人声、镲片余响和混响的整首歌，没打的十六分格也有踩镲那一路 95 分位的两三成，
    // 直接拿原始读数比，底噪会被当成“铺满的十六分踩镲”（合成鼓没有底噪，hatFloor 为 0 时和直接比完全一样）
    var fl = p.hatFloor || 0, up = function (x) { return Math.max(0, x - fl); };
    var hatDiv = hatLevel < 0.25 || up(hatLevel) < 0.1 ? 0 : up(h16) > 0 && up(h16) >= 0.6 * up(h8) ? 16 : up(h8off) >= 0.45 * up(hatLevel) ? 8 : 4;
    var offbeatHats = hatLevel >= 0.25 && h8off >= 1.5 * h8on && h8off >= 1.3 * h16;
    // dembow（3+3+2）：每拍一个底鼓，军鼓 / 打击乐落在 1 拍的 a、2 拍的 &、3 拍的 a、4 拍的 &。
    // 四踩的底鼓分不出哪一拍是 1，小节线可能整体差一拍，所以错一拍的 {2, 7, 10, 15} 也算
    var dembow = false;
    if (beatsN === 4 && kickQ >= 0.4) {
      [[3, 6, 11, 14], [2, 7, 10, 15]].forEach(function (P) {
        var rest = offs.filter(function (i) { return P.indexOf(i) < 0; });
        var lv = P.map(function (i) { return s[i]; });
        if (Math.min.apply(null, lv) >= 0.3 && mean(lv) >= 2 * at(s, rest)) dembow = true;
      });
    }
    // 切分：底鼓有多少落在不在拍头的位置
    var sync = kickQ + kickOff > 0 ? (kickOff * offs.length) / (kickQ * quarters.length + kickOff * offs.length) : 0;
    // 主要的底鼓位置（给文字描述用）
    var kickHits = [];
    for (var j = 0; j < steps; j++) if (k[j] >= 0.5 && k[j] >= (k[j - 1] || 0) && k[j] >= (k[j + 1] || 0)) kickHits.push(j);
    // 军鼓的位置：读数过半，扣掉底鼓那一份以后还剩一截（和判半速同一个门槛 0.25），并且扣完以后是局部峰：
    // 底鼓打着的强拍不能顺带记成“军鼓也在这里”；四踩上叠的拍手照样算；
    // 紧挨在军鼓前一格的底鼓（比如 1 拍的 a 接 2 拍）击头很响时，原始读数会比军鼓自己还高，比局部峰也要比扣完的
    var snareHits = [], so = function (i) { return i >= 0 && i < steps ? snareOnly(i) : 0; };
    for (var j2 = 0; j2 < steps; j2++) if (s[j2] >= 0.5 && so(j2) >= 0.25 && so(j2) >= so(j2 - 1) && so(j2) >= so(j2 + 1)) snareHits.push(j2);
    return {
      grid: { kick: k.map(r2), snare: s.map(r2), hat: h.map(r2) },
      fourOnFloor: fourOnFloor, backbeat: backbeat, halfTime: halfTime, dembow: dembow,
      hatDiv: hatDiv, offbeatHats: offbeatHats, syncopation: sync,
      kickHits: kickHits, snareHits: snareHits,
      levels: { kick: Math.max.apply(null, k), snare: Math.max.apply(null, s), hat: hatLevel }
    };
  }
  function r2(x) { return Math.round(x * 100) / 100; }

  /**
   * 踩镲这一层在哪些小节里。按主鼓型的细分看每小节的那几格（八分看 8 格、十六分看 16 格）：
   * 六成以上的格子比这一小节自己的格间底噪高出 0.15（1 = 全曲踩镲那一路的 95 分位），这一小节就算有踩镲。
   * 人声的齿音、军鼓的噪声也在这个频段，但它们一小节里落不满六成的格子。
   * 孤零零的一小节不算；中间只空一小节的连成一段；不到 2 小节的段不要。
   * 只打四分的踩镲不看：四分的格子上本来就有底鼓和军鼓，分不出是不是踩镲。
   * @param {{steps:number, rows:{hat:number[][]}, floor:{hat:number[]}}} G drumGrid 的结果
   * @param {Array<{t0:number,t1:number}>} bars
   * @param {number} div 主鼓型的踩镲细分（8 / 16）
   * @returns {{div:number, on:boolean[], cover:number[], spans:Array<{b0:number,b1:number,t0:number,t1:number}>, bars:number, share:number, entry:{bar:number,t:number}|null}|null}
   */
  function hatLayer(G, bars, div) {
    if (!G || G.steps !== 16 || !bars || bars.length < 4 || !(div === 8 || div === 16) || !G.rows || !G.rows.hat) return null;
    var pos = [], n = bars.length, i;
    for (var s = 0; s < 16; s += div === 16 ? 1 : 2) pos.push(s);
    var cover = [], on = [];
    for (i = 0; i < n; i++) {
      var row = G.rows.hat[i] || [], fl = G.floor && G.floor.hat ? G.floor.hat[i] || 0 : 0, c = 0;
      pos.forEach(function (p) { if ((row[p] || 0) - fl >= 0.15) c++; });
      cover.push(r2(c / pos.length));
      on.push(c / pos.length >= 0.6);
    }
    // 中间只空一小节的补上，孤零零的一小节去掉
    for (i = 1; i + 1 < n; i++) if (!on[i] && on[i - 1] && on[i + 1]) on[i] = true;
    var spans = [], total = 0;
    for (i = 0; i < n;) {
      if (!on[i]) { i++; continue; }
      var a = i;
      while (i < n && on[i]) i++;
      if (i - a >= 2) { spans.push({ b0: a, b1: i, t0: bars[a].t0, t1: bars[i - 1].t1 }); total += i - a; }
      else on[a] = false;
    }
    // 进来的位置：第一段撑够 4 小节的（零星两三小节的不算“进来了”）
    var first = spans.filter(function (sp) { return sp.b1 - sp.b0 >= 4; })[0] || null;
    return { div: div, on: on, cover: cover, spans: spans, bars: total, share: r2(total / n), entry: first ? { bar: first.b0, t: first.t0 } : null };
  }

  // ---------- 摇摆 ----------

  /** 以拍为单位叠起来看：反拍的那一下落在拍里的什么位置（50% = 平均，66.7% = 三连音） */
  function swingOf(beats, activeBeat, arr, P) {
    var B = 48, prof = new Float64Array(B), cnt = new Float64Array(B), used = 0;
    for (var i = 0; i + 1 < beats.length; i++) {
      if (!activeBeat[i]) continue;
      var ta = beats[i], tb = beats[i + 1], fa = Math.ceil(frameOf(P, ta)), fb = Math.ceil(frameOf(P, tb));
      for (var f = Math.max(0, fa); f < Math.min(arr.length, fb); f++) {
        var pos = ((f / P.fps + P.t0) - ta) / (tb - ta), bin = clamp(Math.floor(pos * B), 0, B - 1);
        prof[bin] += arr[f]; cnt[bin]++;
      }
      used++;
    }
    if (used < 16) return null;
    var pr = [];
    for (var b = 0; b < B; b++) pr.push(cnt[b] ? prof[b] / cnt[b] : 0);
    pr = pr.map(function (_, j) { return (pr[mod(j - 1, B)] + 2 * pr[j] + pr[(j + 1) % B]) / 4; });
    function peakIn(arr, a, b) {
      var best = -1;
      for (var j = Math.ceil(a * arr.length); j <= Math.floor(b * arr.length); j++) {
        var jj = mod(j, arr.length);
        if (arr[jj] >= arr[mod(jj - 1, arr.length)] && arr[jj] >= arr[(jj + 1) % arr.length] && (best < 0 || arr[jj] > arr[best])) best = jj;
      }
      if (best < 0) return null;
      var y0 = arr[mod(best - 1, arr.length)], y1 = arr[best], y2 = arr[(best + 1) % arr.length], den = y0 - 2 * y1 + y2;
      var p = den < 0 ? clamp(0.5 * (y0 - y2) / den, -0.5, 0.5) : 0;
      return { pos: (best + 0.5 + p) / arr.length, h: y1 };
    }
    var avg = mean(pr) || 1e-9;
    var p8 = peakIn(pr, 0.42, 0.72), pA = peakIn(pr, 0.18, 0.40), pB = peakIn(pr, 0.68, 0.92);
    var sixteen = pA && pB && p8 && Math.min(pA.h, pB.h) >= 0.55 * p8.h;
    var level = 8, peak = p8;
    if (sixteen) {
      // 十六分音符：把半拍叠起来看
      var hb = [];
      for (var q = 0; q < B / 2; q++) hb.push((pr[q] + pr[q + B / 2]) / 2);
      level = 16; peak = peakIn(hb, 0.42, 0.72);
    }
    if (!peak) return { level: level, ratio: null, clear: false };
    return { level: level, ratio: peak.pos, pct: Math.round(peak.pos * 100), clear: peak.h >= 1.25 * avg, profile: pr.map(r2) };
  }

  // ---------- 侧链泵感 ----------

  /**
   * 持续音（铺底 / 和弦，200 Hz–10.5 kHz 里去掉瞬态的那部分）在一拍里的形状：
   * 拍头之后马上凹下去、拍尾再回来，就是被底鼓压的。
   * 只看持续音：军鼓、踩镲、沙锤落在拍子后半，会把“拍尾”抬高，冒充出一个凹陷来
   */
  function pumpOf(beats, kickBeat, A) {
    var B = 24, prof = new Float64Array(B), cnt = new Float64Array(B), used = 0;
    for (var i = 0; i + 1 < beats.length; i++) {
      if (!kickBeat[i]) continue;
      var ta = beats[i], tb = beats[i + 1], fa = Math.ceil(frameOf(A, ta)), fb = Math.ceil(frameOf(A, tb));
      for (var f = Math.max(0, fa); f < Math.min(A.n, fb); f++) {
        var pos = ((f / A.fps + A.t0) - ta) / (tb - ta), bin = clamp(Math.floor(pos * B), 0, B - 1);
        prof[bin] += db(A.harmE[f]); cnt[bin]++;
      }
      used++;
    }
    if (used < 16) return null;
    var raw = [];
    for (var b = 0; b < B; b++) raw.push(cnt[b] ? prof[b] / cnt[b] : 0);
    // 1-2-1 平滑（一拍首尾相接），免得单个格子的抖动被“取最小值”放大成凹陷
    var pr = raw.map(function (_, j) { return (raw[mod(j - 1, B)] + 2 * raw[j] + raw[(j + 1) % B]) / 4; });
    var early = Math.min.apply(null, pr.slice(1, Math.round(0.4 * B))), late = mean(pr.slice(Math.round(0.6 * B), Math.round(0.95 * B)));
    var dip = pr.indexOf(early), top = Math.max.apply(null, pr);
    var out = { db: late - early, dipAt: dip / B, profile: pr.map(function (v) { return Math.round((v - top) * 10) / 10; }) };
    // 侧链的形状：拍头之后很快压到最低（前 30% 拍以内），到半拍之前已经回来一截，再一路回到拍尾。
    // 前半拍一直平着、到后半拍才被别的鼓点抬起来（dembow 的军鼓、摇摆的踩镲、反拍的和弦），不是泵感
    var rec = late > early ? (mean(pr.slice(Math.round(0.33 * B), Math.round(0.45 * B))) - early) / (late - early) : 0;
    if (dip / B > 0.3 || late <= early || rec < 0.3) out.db = 0;
    return out;
  }

  // ---------- 和弦 ----------

  var QUAL = { maj: [0, 4, 7], min: [0, 3, 7] };
  var CHORDS = [];
  for (var cr = 0; cr < 12; cr++) Object.keys(QUAL).forEach(function (q) {
    var t = new Float64Array(12);
    QUAL[q].forEach(function (iv, j) { t[(cr + iv) % 12] = j === 0 ? 1.1 : 1; });
    CHORDS.push({ root: cr, q: q, tpl: norm12(t), name: NOTE[cr] + (q === 'min' ? 'm' : '') });
  });

  function chordName(c) { return c < 0 ? 'N' : CHORDS[c].name; }

  /** 色度有多“平”：和十二个半音一样响的向量的余弦。白噪声 ≈ 0.98，三和弦 ≈ 0.5，真实歌曲多在 0.55–0.9 */
  function flatCos(t) {
    var s = 0, n2 = 0;
    for (var q = 0; q < 12; q++) { s += t[q]; n2 += t[q] * t[q]; }
    return n2 > 0 ? s / Math.sqrt(12 * n2) : 1;
  }
  /** 哪些拍的色度平得没有音高可言：本身几乎全平，或者整首都偏平（噪声、只有鼓）时稍平一点也算 */
  function flatBeats(tc, n) {
    var fl = [];
    for (var i = 0; i < n; i++) fl.push(flatCos(tc[i]));
    var trackFlat = percentile(fl, 0.5) >= 0.93;
    return fl.map(function (v) { return v >= 0.97 || (trackFlat && v >= 0.9); });
  }

  /** 逐拍认和弦：上方色度对三和弦模板的余弦 + 低音落在根音上的加分，再用 Viterbi 压掉一拍一换的抖动 */
  function recognizeChords(beats, tc, bc, tonalE) {
    var nb = beats.length - 1, NS = CHORDS.length + 1, N_ID = CHORDS.length;
    var eRef = percentile(tonalE.filter(function (e) { return e > 0; }), 0.6) || 1;
    var flat = flatBeats(tc, nb);
    var emit = [];
    for (var i = 0; i < nb; i++) {
      var row = new Float64Array(NS), t = tc[i], b = bc[i], bmax = Math.max.apply(null, b) || 1;
      for (var c = 0; c < CHORDS.length; c++) {
        var ch = CHORDS[c];
        row[c] = cos(t, ch.tpl) + 0.35 * (b[ch.root] / bmax) + 0.1 * (b[(ch.root + 7) % 12] / bmax);
      }
      // 几乎没有音高能量、或者色度平得像噪声的拍记作“无和弦”
      row[N_ID] = tonalE[i] < 0.15 * eRef || flat[i] ? 2 : 0.45;
      emit.push(row);
    }
    var CHANGE = 0.22, score = new Float64Array(NS), back = [], next = new Float64Array(NS);
    for (var s0 = 0; s0 < NS; s0++) score[s0] = emit.length ? emit[0][s0] : 0;
    for (var j = 1; j < nb; j++) {
      var bestPrev = 0;
      for (var p = 1; p < NS; p++) if (score[p] > score[bestPrev]) bestPrev = p;
      var bk = new Int16Array(NS);
      for (var s = 0; s < NS; s++) {
        var stay = score[s], move = score[bestPrev] - CHANGE;
        if (stay >= move) { next[s] = stay + emit[j][s]; bk[s] = s; } else { next[s] = move + emit[j][s]; bk[s] = bestPrev; }
      }
      back.push(bk);
      score.set(next);
    }
    var last = 0;
    for (var z = 1; z < NS; z++) if (score[z] > score[last]) last = z;
    var seq = new Array(nb);
    seq[nb - 1] = last;
    for (var k = nb - 2; k >= 0; k--) seq[k] = back[k][seq[k + 1]];
    return seq.map(function (c, idx) {
      if (c === N_ID) return -1;
      // 置信度：本拍色度对选中和弦的贴合程度
      return emit[idx][c] < 0.55 ? -1 : c;
    });
  }

  /**
   * 七和弦色彩：认出的和弦上，七音（大七 / 小七）有多响。
   * 七音要比和弦外的其余七个音明显高出一截才算：平的色度（噪声、鼓）上七音和别的音一样响，不是颜色。
   * 平得像噪声的拍算进分母（那里没有七音），所以几乎只有鼓的歌不会因为剩下零星几拍就显得“全是七和弦”
   */
  function seventhColor(seq, tc) {
    var hit = 0, tot = 0, flat = flatBeats(tc, seq.length);
    seq.forEach(function (c, i) {
      if (flat[i]) { tot++; return; }
      if (c < 0 || flatCos(tc[i]) >= 0.9) return;
      var ch = CHORDS[c], t = tc[i], tones = QUAL[ch.q].map(function (iv) { return t[(ch.root + iv) % 12]; });
      var base = mean(tones), s7 = Math.max(t[(ch.root + 10) % 12], t[(ch.root + 11) % 12]), rest = 0;
      for (var q = 0; q < 12; q++) {
        var iv = mod(q - ch.root, 12);
        if (QUAL[ch.q].indexOf(iv) < 0 && iv !== 10 && iv !== 11) rest += t[q];
      }
      tot++;
      if (base > 0 && s7 >= 0.7 * base && s7 >= 1.5 * rest / 7) hit++;
    });
    return tot ? hit / tot : 0;
  }

  // ---------- 转调 ----------

  var SCALE = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10] };
  /** 调的自然音阶（关系大小调是同一套） */
  function scaleSet(k) { return SCALE[k.mode].map(function (iv) { return (iv + k.tonic) % 12; }).sort(function (a, b) { return a - b; }).join(); }
  /** 音高能量有多少落在这个调的自然音阶里 */
  function inScale(c, k) {
    var s = 0, t = 0, sc = SCALE[k.mode];
    for (var i = 0; i < 12; i++) { t += c[i]; if (sc.indexOf(mod(i - k.tonic, 12)) >= 0) s += c[i]; }
    return t > 0 ? s / t : 0;
  }
  function sum12(rows, a, b) {
    var out = new Float64Array(12);
    for (var i = a; i < b; i++) for (var k = 0; k < 12; k++) out[k] += rows[i][k];
    return out;
  }

  // 全曲和声循环与逐拍和弦分开估计。逐拍用来听局部变化，不能把个别拍的
  // 旋律音、贝斯泛音当成和声变化，也不能把跨两小节换一次的进行截成前四小节。
  function barBassHeights(bars, C) {
    return bars.map(function (bar) {
      var a = Math.max(0, Math.ceil(frameOf(C, bar.t0))), b = Math.min(C.n, Math.ceil(frameOf(C, bar.t1)));
      var count = new Uint16Array(64), best = 0;
      for (var j = a; j < b; j++) {
        var m = C.lowest[j];
        if (m && ++count[m] > count[best]) best = m;
      }
      return count[best] >= 0.25 * (b - a) ? best : 0;
    });
  }

  // 只在低音也稳定的前提下区分原位、第一和第二转位。保留调外候选作反证，
  // 如果调外三和弦明显胜出、和弦缺音或调内有两个近似等价的解释，就不猜。
  function loopTriad(tc, bc, key) {
    var t = norm12(sum12(tc, 0, tc.length)), b = norm12(sum12(bc, 0, bc.length));
    var bass = b.indexOf(Math.max.apply(null, b)), runner = 0;
    for (var i = 0; i < 12; i++) if (i !== bass) runner = Math.max(runner, b[i]);
    var votes = bc.filter(function (row) { return row[bass] >= 0.95 * Math.max.apply(null, row); }).length;
    if (votes < 2 || votes < 0.6 * bc.length || b[bass] < 0.52 || b[bass] < 1.1 * runner) return null;

    var best = null, second = 0, outside = 0;
    CHORDS.forEach(function (ch) {
      var notes = QUAL[ch.q].map(function (iv) { return (ch.root + iv) % 12; });
      if (notes.indexOf(bass) < 0) return;
      // 低音有时低于上方色度的截止频率，允许它只在低频谱中出现。
      var fit = (t[notes[0]] + t[notes[1]] + t[notes[2]] + Math.max(0, 0.3 - t[bass])) / Math.sqrt(3);
      if (!notes.every(function (n) { return SCALE[key.mode].indexOf(mod(n - key.tonic, 12)) >= 0; })) {
        outside = Math.max(outside, fit); return;
      }
      var score = fit + (ch.root === bass ? 0.04 : 0);
      if (!best || score > best.score) {
        if (best) second = best.score;
        best = { chord: ch, notes: notes, bass: bass, score: score, fit: fit, support: votes / bc.length };
      } else second = Math.max(second, score);
    });
    if (!best || best.fit < 0.66 || best.score - second < 0.045 || outside > best.fit + 0.11) return null;
    if (best.notes.some(function (n) { return n !== bass && t[n] < 0.12; })) return null;
    return best;
  }

  function harmonicLoop(rows, key, heights) {
    if (rows.length < 8 || !key || !(key.clarity >= 0.5)) return null;
    var ok = rows.map(function (b) { return !(b.loud < -30) && flatCos(b.chroma) < 0.94 && flatCos(b.bass) < 0.9; });
    var start = ok.indexOf(true);
    if (start < 0) return null;
    // 比较同一位置相隔一轮的实测低音和上方色度。周期翻倍须带来明显改善。
    function similarity(period) {
      if (rows.length - start < 2 * period) return 0;
      var sum = 0, pairs = 0;
      for (var i = start + period; i < rows.length; i++) {
        if (!ok[i] || !ok[i - period]) continue;
        var a = rows[i], b = rows[i - period];
        sum += 0.55 * cos(a.bass, b.bass) + 0.45 * cos(a.chroma, b.chroma);
        pairs++;
      }
      return pairs >= 0.65 * (rows.length - period) ? sum / pairs : 0;
    }
    var four = similarity(4), eight = similarity(8), period = eight > four + 0.05 ? 8 : 4;
    var periodicity = period === 4 ? four : eight;
    if (periodicity < 0.81 || periodicity < similarity(2) + 0.05) return null;

    var slots = [];
    for (var pos = 0; pos < period; pos++) {
      var tc = [], bc = [];
      for (var j = start + pos; j < rows.length; j += period) {
        if (ok[j]) { tc.push(rows[j].chroma); bc.push(rows[j].bass); }
      }
      var slot = loopTriad(tc, bc, key);
      if (!slot) return null;
      // 根音和五音相同会掩盖大小三和弦的切换。反向三音明显占优的
      // 小节不计命中；同一位置多次出现这种反证，就保留分段差异。
      var opposite = (slot.chord.root + (slot.chord.q === 'min' ? 4 : 3)) % 12, conflicts = 0;
      for (var k = start + pos; k < rows.length; k += period) {
        var t = rows[k].chroma;
        if (ok[k] && t[opposite] >= 0.35 && t[opposite] > t[slot.notes[1]] + 0.18 &&
            t[slot.notes[2]] >= 0.2 && (slot.bass === slot.chord.root || t[slot.chord.root] >= 0.2)) {
          conflicts++; ok[k] = false;
        }
      }
      if (conflicts >= 2 && conflicts >= tc.length / 4) return null;
      slots.push(slot);
    }
    // 同一组和弦上的旋律可能八小节才重复，和弦和低音的周期仍然是四小节。
    if (period === 8 && slots.slice(4).every(function (c, i) {
      return c.chord === slots[i].chord && c.bass === slots[i].bass;
    })) {
      period = 4;
      periodicity = four;
    }
    // 从一个长和弦的中途开始时，把末尾同和弦的几小节移到开头。
    // 同步移动实际轮次的起点，首轮残片只计覆盖，不计整轮和低音走向。
    slots = slots.slice(0, period);
    var first = start;
    while (start - first < period - 1 && slots[0].chord === slots[period - 1].chord && slots[0].bass === slots[period - 1].bass) {
      slots.unshift(slots.pop());
      first--;
    }
    var names = [], bass = [], lengths = [], roots = {};
    var spell = spellOf(key);
    slots.forEach(function (slot) {
      var ch = slot.chord, low = spell[slot.bass];
      roots[ch.root] = true;
      var name = spell[ch.root] + (ch.q === 'min' ? 'm' : '') + (slot.bass === ch.root ? '' : '/' + low);
      if (names[names.length - 1] === name) lengths[lengths.length - 1]++;
      else { names.push(name); bass.push(low); lengths.push(1); }
    });
    if (Object.keys(roots).length < 2) return null;

    // 要求整轮复现，不能把曲中不同位置的零散吻合拼成一轮。低音走向另用
    // 实测 MIDI 检查，同名音换到高八度不能当作连续下行。
    var repeats = 0, covered = 0, down = 0;
    for (var s = first; s < rows.length; s += period) {
      var hits = 0, desc = !!heights, prev = Infinity;
      for (var p = Math.max(0, start - s); p < period && s + p < rows.length; p++) {
        var row = rows[s + p], c = slots[p], m = heights && heights[s + p];
        if (ok[s + p] && row.bass[c.bass] >= 0.7 * Math.max.apply(null, row.bass) && cos(row.chroma, c.chord.tpl) >= 0.47) hits++;
        var held = p && c.chord === slots[p - 1].chord && c.bass === slots[p - 1].bass;
        if (!m || m % 12 !== c.bass || (held ? m !== prev : m >= prev)) desc = false;
        prev = m;
      }
      covered += hits;
      if (s >= start && s + period <= rows.length && hits >= 0.875 * period) { repeats++; if (desc) down++; }
    }
    var cover = covered / rows.length;
    if (repeats < 2 || cover < 0.75) return null;
    // 置信度是周期、覆盖、和弦贴合与低音支持、调性清晰度的综合评分，不是概率。
    var evidence = mean(slots.map(function (c) { return (c.fit + c.support) / 2; }));
    var out = { bars: period, chords: names, bass: bass, lengths: lengths, repeats: repeats,
      cover: r2(cover), confidence: r2((periodicity + cover + evidence + key.clarity) / 4),
      // 每个小节位置上的和弦（根音、大小、低音的音级），以及一轮从第几小节起（对 bars 取余）：判关系大小调时要看循环从哪个和弦起
      slots: slots.map(function (c) { return { root: c.chord.root, minor: c.chord.q === 'min', bass: c.bass }; }), origin: mod(first, period) };
    if (key.clarity < 0.6 && out.confidence < 0.8) return null;
    if (down >= 2 && down >= 0.7 * repeats) out.descending = true;
    return out;
  }

  // 反复出现的和弦可能让音高分布偏向它的根音。只在原调无法解释
  // 全曲循环时复核，要求调内三和弦时长和小节低音两份证据都明显改善。
  function keyContext(key, seq, beats, rows, heights, chroma) {
    if (key.clarity < 0.5 || rows.length < 12 || (key.startsOn && key.endsOn)) return null;
    var durations = new Float64Array(CHORDS.length), total = 0, low = new Float64Array(12), count = 0;
    seq.forEach(function (c, i) {
      if (c < 0) return;
      var dt = beats[i + 1] - beats[i];
      durations[c] += dt; total += dt;
    });
    rows.forEach(function (bar) {
      var b = bar.bass, peak = Math.max.apply(null, b);
      if (bar.loud < -30 || peak < 0.5 || flatCos(b) > 0.9) return;
      low[b.indexOf(peak)]++; count++;
    });
    if (count < 0.65 * rows.length || total < 0.65 * (beats[beats.length - 1] - beats[0])) return null;

    // 关系大小调共用同一套音，先选音阶，再按主和弦的时长和落点选中心。
    var scores = [];
    for (var t = 0; t < 12; t++) {
      var fit = 0;
      CHORDS.forEach(function (ch, i) {
        if (QUAL[ch.q].every(function (iv) { return SCALE.major.indexOf(mod(ch.root + iv - t, 12)) >= 0; })) fit += durations[i];
      });
      scores.push({ tonic: t, mode: 'major', fit: fit / total });
    }
    var prev = scores[key.mode === 'minor' ? (key.tonic + 3) % 12 : key.tonic];
    scores.sort(function (a, b) { return b.fit - a.fit; });
    var best = scores[0], bass = inScale(low, best), oldBass = inScale(low, prev);
    if (best.fit < 0.9 || best.fit - scores[1].fit < 0.08 || best.fit - prev.fit < 0.14 ||
        bass < 0.88 || bass - oldBass < 0.1 || inScale(chroma, best) < inScale(chroma, prev) - 0.03) return null;
    best.clarity = Math.min(key.clarity, best.fit, bass, inScale(chroma, best));
    best.name = keyNames(best.tonic, 'major').name;
    var alt = keyFromChords(best, seq, beats);
    if (alt.tonicShare < 0.15) return null;
    var loop = harmonicLoop(rows, alt, heights);
    if (!loop || loop.repeats < 3) return null;
    // 原调和新调音阶不同，不能把这次校正说成关系大小调互换。
    alt.profile = key.profile;
    alt.switched = false;
    alt.context = { chordFit: r2(best.fit), previousFit: r2(prev.fit), bassFit: r2(bass), previousBassFit: r2(oldBass) };
    var penta = [0, 2, 4, 7, 9].reduce(function (s, n) { return s + chroma[(best.tonic + n) % 12]; }, 0);
    alt.penta = penta / (mean(chroma) * 12 || 1);
    return { key: alt, loop: loop, pk: best };
  }

  /**
   * 转调点（小节号）：左右各 8 小节（靠近首尾时少一点，至少 4 小节）各做一次 K-S，
   * 两边的调都清楚（≥ 0.6）、不是同一套音阶（关系大小调不算转调），
   * 而且两边各自用自己的调解释音高能量，都比用对方的调多出 25% 以上。前后 8 小节里只留最强的一处
   */
  function modulationCuts(barTc) {
    var nb = barTc.length, m = new Float64Array(nb + 1), cuts = [];
    for (var t = 4; t <= nb - 4; t++) {
      var W = Math.min(8, t, nb - t), L = sum12(barTc, t - W, t), R = sum12(barTc, t, t + W);
      var kL = analysis._internals.detectKey(L), kR = analysis._internals.detectKey(R);
      if (kL.clarity < 0.6 || kR.clarity < 0.6 || scaleSet(kL) === scaleSet(kR)) continue;
      m[t] = Math.min(inScale(R, kR) - inScale(R, kL), inScale(L, kL) - inScale(L, kR));
    }
    for (var u = 4; u <= nb - 4; u++) {
      if (m[u] < 0.25) continue;
      var peak = true;
      for (var v = Math.max(4, u - 8); v <= Math.min(nb - 4, u + 8); v++) if (m[v] > m[u] || (m[v] === m[u] && v < u)) { peak = false; break; }
      if (peak) cuts.push(u);
    }
    return cuts;
  }

  // ---------- 段落 ----------

  var MIN_NOVELTY = 0.2;

  // 限幅很重的录音里，段与段之间可能只差 1 dB。比较小节中位数，跳过单个鼓花或抽空；
  // 除了电平，还要有同向的低频铺底、高频或声场变化。单纯重复同一组和弦不算换段。
  function sectionProfile(bars) {
    function med(k) { return percentile(bars.map(function (b) { return b[k]; }), 0.5); }
    return { loud: med('loud'), floor: med('lowFloor'), hi: med('hi'), width: med('width') };
  }
  function sectionContrast(a, b) {
    if (b.loud < a.loud) return sectionContrast(b, a);
    return b.loud - a.loud >= 0.5 &&
      (b.floor - a.floor >= 2.5 || b.width - a.width >= 0.05 || b.hi - a.hi >= 1.5);
  }

  // 同一段音乐紧接着再来一遍，底鼓有时换了谱。比较前后各 8 小节的平均格点，
  // 新增 / 撤掉的强拍还要在紧邻的 4 小节中成立，以免把过门当成新段。
  function kickChange(kick, t) {
    if (!kick || t < 8 || t + 8 > kick.length) return false;
    for (var k = 0; k < kick[t].length; k++) {
      var left = 0, right = 0;
      for (var n = 1; n <= 8; n++) {
        left += kick[t - n][k]; right += kick[t + n - 1][k];
        if (n === 4 && Math.abs(left - right) < 0.4 * n) break;
        if (n === 8 && Math.max(left, right) >= 0.65 * n && Math.min(left, right) < 0.4 * n && Math.abs(left - right) >= 0.45 * n) return true;
      }
    }
    return false;
  }

  /**
   * @param forced 必须切开的小节号（转调处），不靠新颖度，也不和相邻段落并回去
   */
  function segment(barF, hookBars, forced, kick) {
    var nb = barF.length;
    var S = [];
    for (var i = 0; i < nb; i++) S.push(new Float64Array(nb));
    for (var a = 0; a < nb; a++) for (var b = a; b < nb; b++) {
      var fa = barF[a], fb = barF[b];
      var ch = 0.65 * cos(fa.chroma, fb.chroma) + 0.35 * cos(fa.bass, fb.bass);
      var d = 0;
      for (var k = 0; k < fa.timbre.length; k++) { var x = fa.timbre[k] - fb.timbre[k]; d += x * x; }
      var sv = 0.55 * ch + 0.45 * Math.exp(-d / 2);
      S[a][b] = sv; S[b][a] = sv;
    }
    // 棋盘核新颖度：边界两侧各 L 小节，“内部像、彼此不像”就是段落交界
    var L = nb >= 24 ? 4 : 2, nov = new Float64Array(nb + 1);
    for (var t = 2; t <= nb - 2; t++) {
      var l = Math.min(L, t, nb - t), within = 0, cross = 0, cw = 0, cc = 0;
      for (var i1 = t - l; i1 < t + l; i1++) for (var j1 = t - l; j1 < t + l; j1++) {
        if (i1 === j1) continue;
        var same = (i1 < t) === (j1 < t);
        if (same) { within += S[i1][j1]; cw++; } else { cross += S[i1][j1]; cc++; }
      }
      // 窗口在开头结尾被截短时，和弦本身的变化很容易冒充边界，按窗口长度打折
      nov[t] = ((cw ? within / cw : 0) - (cc ? cross / cc : 0)) * (l / L) * (l / L);
      // 响度和鼓量的突变（两小节对两小节）
      var j2 = Math.min(2, t, nb - t), la = 0, lb = 0, da = 0, dbb = 0;
      for (var q = 0; q < j2; q++) { la += barF[t - 1 - q].loud; lb += barF[t + q].loud; da += barF[t - 1 - q].drums; dbb += barF[t + q].drums; }
      nov[t] += 0.5 * Math.min(1, Math.abs(lb - la) / j2 / 6) + 0.35 * Math.min(1, Math.abs(dbb - da) / j2);
    }
    // 乐句先验：段落多半从 4 小节的整数倍开始（以第一次 hook 为基准）；hook 的每次登场附近也更可能是边界。
    // hook 的起点只精确到 ±1 小节左右，所以只加分、不强切，最后由新颖度在邻近几个小节里挑
    var ref = hookBars.length ? hookBars[0][0] : 0;
    var vals = Array.prototype.slice.call(nov, 2, nb - 1);
    // 极轻的前奏和尾奏会把全曲门槛抬得过高。只对估算门槛的样本缩尾，保留原始峰值。
    if (nb >= 24) {
      var cap = percentile(vals, 0.9);
      vals = vals.map(function (v) { return Math.min(v, cap); });
    }
    var nm = mean(vals), nsd = Math.sqrt(mean(vals.map(function (v) { return (v - nm) * (v - nm); }))) || 1e-6;
    var bonus = new Float64Array(nb + 1);
    for (var t2 = 2; t2 <= nb - 2; t2++) {
      if (mod(t2 - ref, 4) === 0) bonus[t2] += 0.06;
      else if (mod(t2 - ref, 2) === 0) bonus[t2] += 0.02;
    }
    hookBars.forEach(function (hb) {
      for (var d = -1; d <= 1; d++) { var c = hb[0] + d; if (c >= 2 && c <= nb - 2) bonus[c] += d === 0 ? 0.12 : 0.06; }
    });
    var changedKick = {};
    for (var t5 = 4; t5 <= nb - 4; t5++) {
      var left = sectionProfile(barF.slice(t5 - 4, t5)), right = sectionProfile(barF.slice(t5, t5 + 4));
      if (sectionContrast(left, right)) bonus[t5] += 0.1;
      if (kickChange(kick, t5)) { bonus[t5] += 0.16; changedKick[t5] = true; }
    }
    var score = new Float64Array(nb + 1);
    for (var t4 = 0; t4 <= nb; t4++) score[t4] = nov[t4] + (nov[t4] > 0 || changedKick[t4] ? bonus[t4] : 0);
    // 既要比周围显著（相对门槛），也要本身够大（绝对门槛）：一个循环推到底的歌，新颖度全是噪声
    var thr = Math.max(MIN_NOVELTY, nm + 0.6 * nsd), cuts = [0];
    for (var t3 = 2; t3 <= nb - 2; t3++) {
      var isPeak = true;
      for (var u = Math.max(2, t3 - 2); u <= Math.min(nb - 2, t3 + 2); u++) if (score[u] > score[t3] || (score[u] === score[t3] && u < t3)) { isPeak = false; break; }
      if (isPeak && score[t3] > thr) cuts.push(t3);
    }
    // 转调：音高集合整体换了，哪怕和弦、鼓、响度的新颖度都不显著，也是段落交界（附近一小节内已经有边界就用原来的）
    var hard = {};
    (forced || []).forEach(function (fc) {
      var near = cuts.filter(function (c) { return Math.abs(c - fc) <= 1; })[0];
      if (near == null) { cuts.push(fc); near = fc; }
      hard[near] = true;
    });
    cuts.sort(function (a, b) { return a - b; });
    cuts.push(nb);
    var segs = [];
    for (var z = 0; z + 1 < cuts.length; z++) segs.push({ b0: cuts[z], b1: cuts[z + 1] });

    // 归类：两段沿对角线逐小节比，像就是同一段素材
    function selfSim(sg) {
      var s = 0, c2 = 0;
      for (var i2 = sg.b0; i2 < sg.b1; i2++) for (var j3 = sg.b0; j3 < sg.b1; j3++) if (i2 !== j3) { s += S[i2][j3]; c2++; }
      return c2 ? s / c2 : 1;
    }
    function diag(p, q2) {
      var lp = p.b1 - p.b0, lq = q2.b1 - q2.b0, n = Math.min(lp, lq), best = 0;
      for (var off = -1; off <= 1; off++) {
        var s = 0, c3 = 0;
        for (var m = 0; m < n; m++) {
          var i3 = p.b0 + m, j4 = q2.b0 + m + off;
          if (j4 < q2.b0 || j4 >= q2.b1) continue;
          s += S[i3][j4]; c3++;
        }
        if (c3 && s / c3 > best) best = s / c3;
      }
      // 长度差太多的两段，不算同一段素材
      return best * (Math.min(lp, lq) / Math.max(lp, lq) >= 0.5 ? 1 : 0.85);
    }
    var self = segs.map(selfSim), tau = Math.max(0.55, 0.9 * percentile(self, 0.5));
    var profiles = segs.map(function (s) { return sectionProfile(barF.slice(s.b0, s.b1)); });
    var letters = [], reps = [];
    segs.forEach(function (sg, i4) {
      var bestL = -1, bestS = 0;
      reps.forEach(function (rp, li) {
        var s = Math.max.apply(null, rp.map(function (r) {
          // 同一组和弦弹完整首时，对角线本来就很像。编曲不同则降低相似度，不把它们全并成一段。
          return diag(sg, segs[r]) * (sectionContrast(profiles[r], profiles[i4]) ? 0.75 : 1);
        }));
        if (s > bestS) { bestS = s; bestL = li; }
      });
      if (bestL >= 0 && bestS >= tau) { sg.letter = bestL; reps[bestL].push(i4); }
      else { sg.letter = reps.length; reps.push([i4]); }
      sg.match = bestS;
    });
    // 相邻两段是同一段素材（比如副歌后半句换了和弦被切开），并回一段
    for (var m2 = segs.length - 1; m2 > 0; m2--) {
      if (segs[m2].letter === segs[m2 - 1].letter && !hard[segs[m2].b0] && !changedKick[segs[m2].b0]) { segs[m2 - 1].b1 = segs[m2].b1; segs.splice(m2, 1); }
    }
    return { segs: segs, S: S, novelty: Array.prototype.slice.call(score), tau: tau, hard: Object.keys(hard).map(Number).sort(function (a, b) { return a - b; }) };
  }

  /**
   * 按位置、能量、鼓量、重复关系和和声给段落起名。
   * ctx.loop：analysis 已经判定全曲是一段素材循环到底；ctx.chords：每小节的和弦 id
   */
  function nameSections(segs, barF, hookBars, ctx) {
    var n = segs.length;
    segs.forEach(function (sg) {
      var bars = barF.slice(sg.b0, sg.b1);
      sg.loud = mean(bars.map(function (b) { return b.loud; }));
      sg.drums = mean(bars.map(function (b) { return b.drums; }));
      sg.slope = bars.length >= 2 ? mean(bars.slice(-2).map(function (b) { return b.loud; })) - mean(bars.slice(0, 2).map(function (b) { return b.loud; })) : 0;
      sg.hook = hookBars.reduce(function (a, hb) { return a + Math.max(0, Math.min(sg.b1, hb[1]) - Math.max(sg.b0, hb[0])); }, 0) / (sg.b1 - sg.b0);
      var set = {};
      for (var i = sg.b0; i < sg.b1; i++) (ctx.chords[i] || []).forEach(function (c) { if (c >= 0) set[c] = true; });
      sg.chordSet = set;
    });
    var louds = segs.map(function (s) { return s.loud; }), medLoud = percentile(louds, 0.5);
    var letterCount = {};
    segs.forEach(function (s) { letterCount[s.letter] = (letterCount[s.letter] || 0) + 1; });
    var nLetters = Object.keys(letterCount).length;

    // 全曲只有一种素材：一个循环推到底。开头结尾如果明显更轻或没有鼓，还是叫前奏、尾奏
    if (nLetters === 1 || ctx.loop) {
      var body = segs.filter(function (s) { return s.drums >= 0.35 && s.loud > medLoud - 3; });
      segs.forEach(function (s, i) {
        if (i === 0 && n > 1 && body.indexOf(s) < 0) s.role = 'intro';
        else if (i === n - 1 && n > 1 && body.indexOf(s) < 0) s.role = 'outro';
        else s.role = 'loop';
      });
      return { loop: true };
    }

    // 副歌：和 hook 重合、响、重复、鼓满，几样加起来最像的那一类
    var groups = {};
    segs.forEach(function (s) {
      var g = groups[s.letter] || (groups[s.letter] = { letter: s.letter, hook: 0, loud: 0, drums: 0, n: 0, len: 0 });
      g.hook += s.hook * (s.b1 - s.b0); g.loud += s.loud * (s.b1 - s.b0); g.drums += s.drums * (s.b1 - s.b0); g.len += s.b1 - s.b0; g.n++;
    });
    var glist = Object.keys(groups).map(function (k) {
      var g = groups[k];
      g.loud /= g.len; g.drums /= g.len; g.hook /= g.len;
      g.score = 1.2 * Math.min(1, g.hook * 2) + 0.25 * clamp(g.loud - medLoud, -6, 10) + 0.3 * Math.min(3, g.n) + 0.5 * Math.min(1.5, g.drums);
      return g;
    });
    // 只出现在开头的那一段不当副歌
    var chorus = glist.filter(function (g) { return !(g.n === 1 && segs[0].letter === g.letter && n > 2); })
      .sort(function (a, b) { return b.score - a.score; })[0] || glist[0];
    segs.forEach(function (s) { if (s.letter === chorus.letter) s.role = 'chorus'; });
    var firstChorus = -1;
    segs.forEach(function (s, i) { if (firstChorus < 0 && s.role === 'chorus') firstChorus = i; });

    // 前奏、尾奏：第一段 / 最后一段，比正文轻、没有鼓，或者很短
    var s0 = segs[0];
    if (!s0.role && n > 1 && (s0.loud <= medLoud - 2 || s0.drums < 0.35 || s0.b1 - s0.b0 <= 4) && letterCount[s0.letter] === 1) s0.role = 'intro';
    var sl = segs[n - 1];
    if (!sl.role && n > 1 && (sl.loud <= medLoud - 2 || sl.drums < 0.35 || sl.b1 - sl.b0 <= 4)) sl.role = 'outro';

    // 四踩反复退出又回来时，前奏和中间抽鼓的段落可能共用素材。
    // 在选主歌之前先标出这些段落，避免把反复出现的抽鼓段当作主歌。
    if (ctx.floorRuns) {
      if (!s0.role && n > 1 && s0.drums < 0.35 && segs[1].drums >= 0.6) s0.role = 'intro';
      segs.forEach(function (s, i) {
        if (s.role || !i || s.drums >= 0.35 || i + 1 >= n || segs[i - 1].drums < 0.6 || segs[i + 1].role !== 'chorus') return;
        s.role = s.slope >= 3 ? 'build' : 'breakdown';
      });
    }

    // 主歌：第一次副歌之前、篇幅最大的那一类（重复出现的加倍算）
    var cand = {};
    segs.forEach(function (s, i) {
      if (s.role || (firstChorus >= 0 && i > firstChorus && letterCount[s.letter] < 2)) return;
      cand[s.letter] = (cand[s.letter] || 0) + (s.b1 - s.b0) * (letterCount[s.letter] >= 2 ? 2 : 1) * (firstChorus < 0 || i < firstChorus ? 1.5 : 1);
    });
    var verseLetter = Object.keys(cand).sort(function (a, b) { return cand[b] - cand[a]; })[0];
    if (verseLetter != null) segs.forEach(function (s) { if (!s.role && String(s.letter) === verseLetter) s.role = 'verse'; });
    if (ctx.floorRuns && s0.role === 'intro' && n > 2 && !segs[1].role && segs[2].role === 'verse' && segs[1].drums >= 0.6) segs[1].role = 'verse';

    // 已经出现过的和弦：用来分辨桥段（带来新和声）和 breakdown（同样的和声，抽掉鼓）
    var known = {};
    segs.forEach(function (s) { if (s.role === 'chorus' || s.role === 'verse') Object.keys(s.chordSet).forEach(function (c) { known[c] = true; }); });
    function newHarmony(s) {
      var cs = Object.keys(s.chordSet);
      return cs.length > 0 && cs.filter(function (c) { return !known[c]; }).length >= Math.max(1, cs.length / 2);
    }

    // 紧挨在副歌前面、比副歌短的：鼓抽掉的是 breakdown，能量一路往上的是推进段，其余是预副歌
    segs.forEach(function (s, i) {
      if (s.role || i + 1 >= n || segs[i + 1].role !== 'chorus' || s.b1 - s.b0 > 8) return;
      if (s.drums < 0.35 && !newHarmony(s)) s.role = 'breakdown';
      else if (s.slope >= 3) s.role = 'build';
      else if (!(i > firstChorus && newHarmony(s) && letterCount[s.letter] === 1)) s.role = 'pre';
    });

    var verses = segs.filter(function (s) { return s.role === 'verse'; });
    var verseLoud = verses.length ? mean(verses.map(function (s) { return s.loud; })) : medLoud;
    segs.forEach(function (s, i) {
      if (s.role) return;
      var late = firstChorus >= 0 && i > firstChorus;
      var thin = s.drums < 0.35 && (s.loud <= medLoud - 2 || s.loud <= verseLoud - 3);
      if (late && letterCount[s.letter] === 1 && newHarmony(s)) s.role = 'bridge';
      else if (thin) s.role = late ? 'breakdown' : 'interlude';
      else if (s0.role === 'intro' && s.letter === s0.letter) s.role = 'interlude';
      else if (late && letterCount[s.letter] === 1) s.role = 'bridge';
      else if (letterCount[s.letter] >= 2) s.role = 'verse';
      else s.role = 'other';
    });
    return { loop: false };
  }

  // ---------- 每段的编曲：谁在响、谁进谁出、旋律音区、电平、过渡 ----------

  /**
   * 把三个模块的逐段结果对齐到段落上。
   * layers：这一段里至少一半小节活跃（逐小节活跃度 ≥ 0.5）的乐器家族；只看 timbre 已经报出来的（置信度 ≥ 0.45）。
   * act：每个报出来的家族在这一段里活跃小节的占比（0–1，画编曲图用）。
   * enter / exit：和上一段比新进来 / 退出去的家族（第一段没有上一段，两个都是空的）。
   * lead：这一段的主旋律音区（没有主旋律时 null；这一段几乎没有旋律时 lo / hi / median 是 null）。
   * 电平、宽度、明暗、起音密度、扫频、上升音效、断点来自 space；镲片进、加花出来自 timbre
   */
  function arrangement(sections, nBars, mel, tim, spc) {
    var layers = tim && tim.layers ? tim.layers : [], perBar = tim && tim.perBar ? tim.perBar : {};
    var mSecs = mel && mel.present && Array.isArray(mel.sections) ? mel.sections : null;
    var pSecs = tim && tim.perc && Array.isArray(tim.perc.perSection) ? tim.perc.perSection : [];
    var sSecs = spc && Array.isArray(spc.perSection) ? spc.perSection : [];
    var prev = [];
    return sections.map(function (s, i) {
      var act = {}, on = [];
      layers.forEach(function (L) {
        var row = perBar[L.id];
        if (!row || row.length !== nBars) return;
        var n = 0, hit = 0;
        for (var b = s.b0; b < s.b1 && b < row.length; b++) { n++; if (row[b] >= 0.5) hit++; }
        act[L.id] = n ? r2(hit / n) : 0;
        if (n && hit / n >= 0.5) on.push(L.id);
      });
      var ms = mSecs && mSecs[i], ps = pSecs[i] || {}, ss = sSecs[i] || {};
      var lv = ss.levels || {};
      var out = {
        layers: on, act: act,
        enter: i ? on.filter(function (id) { return prev.indexOf(id) < 0; }) : [],
        exit: i ? prev.filter(function (id) { return on.indexOf(id) < 0; }) : [],
        lead: ms ? { voiced: ms.voiced, lo: ms.lo, hi: ms.hi, median: ms.median, density: ms.density } : null,
        levels: { sub: numOr(lv.sub), low: numOr(lv.low), harm: numOr(lv.harm), perc: numOr(lv.perc), high: numOr(lv.high) },
        level: numOr(ss.level), width: numOr(ss.width), bright: numOr(ss.bright), density: numOr(ss.density),
        crashIn: !!ps.crashIn, fillOut: !!ps.fillOut,
        riserOut: !!ss.riserOut, gapOut: numOr(ss.gapOut) || 0, sweep: ss.sweep || null
      };
      prev = on;
      return out;
    });
  }
  function numOr(x) { return typeof x === 'number' && isFinite(x) ? x : null; }

  // ---------- 主流程 ----------

  // deepListen 的进度分段，按各步的耗时分（Node 里 5 分钟的歌：总览 20%、三遍细听 42%、拍子段落 2%、旋律 14%、配器 13%、空间 9%）：
  // 0–P_ONE The One 的总览（响度、速度、调）| –P_C 三遍细听（瞬态、色度、低频）| –P_GRID 拍子、和弦、段落 |
  // –P_MEL 主旋律 | –P_TIM 配器 | –1 空间
  var P_ONE = 0.2, P_A = 0.42, P_B = 0.51, P_C = 0.62, P_GRID = 0.64, P_MEL = 0.78, P_TIM = 0.91;

  /** 出现次数最多的那个（并列取先到的）；用于一小节里几拍的和弦取多数 */
  function majority(arr) {
    var cnt = {}, best = -2, bn = 0;
    arr.forEach(function (c) { cnt[c] = (cnt[c] || 0) + 1; if (cnt[c] > bn) { bn = cnt[c]; best = c; } });
    return best;
  }

  /**
   * 定速度：deepListen 和 The One 打分共用的同一段判定（见 measureTempo）。
   * 先在细听的 86 帧/秒起音上重估，再过 tempo.js 的多假设网格验证，最后按鼓型、踩镲、和声节奏和低音定差一倍的两种数法里记哪一种。
   * 输入是 analysis.js 的测量 f 和三遍细听（A 瞬态、B 色度、C 低频），不改动它们
   * @returns {object} bpm（hasTempo 为假时是占位的 120）、hasTempo、拍点 beats、跟拍结果 tr，以及下游要用的中间量
   */
  function decideTempo(f, A, B, C, duration) {
    // 低频
    var subAll = 0, bassAll = 0, subFrames = [];
    for (var c = 0; c < C.n; c++) { subAll += C.sub[c]; bassAll += C.bass[c]; subFrames.push(db(C.sub[c])); }
    // 持续度：有超低频的帧里，有多少离最响的那 10% 不到 6 dB。
    // 低频那一遍的窗有 371 ms，快歌里一下一下的底鼓、短促的贝斯会被抹成一片长音；再用 46 ms 一帧的超低频包络量一遍，取小的
    function sustainOf(frames) {
      var top = percentile(frames, 0.9), act = frames.filter(function (v) { return v > top - 30; });
      return act.length ? act.filter(function (v) { return v >= top - 6; }).length / act.length : 0;
    }
    var sustain = Math.min(sustainOf(subFrames), sustainOf(Array.prototype.map.call(A.sub, db)));

    // 节拍网格。速度先在这里重新估一遍（细听用的是 86 帧/秒、底鼓加重的起音）：
    // 和 The One 测的差不到 3%，就沿用 The One 的数，两个模块报同一个速度；差得多（常见的是 2/3、3/2），用这里的
    var O = beatOnset(A);
    var est = estimateTempo(O, A.fps);
    // 起音包络要有起伏：噪声的起音包络是平的（95 分位只比中位数高一成多），哪怕自相关凑出一点周期也不算有拍子
    var onsetRef = percentile(A.onset, 0.95), onsetPeak = onsetRef / (percentile(A.onset, 0.5) || 1e-12), percShare = percShareOf(A);
    var hasTempo = !!est && f.pulse >= 0.08 && onsetPeak >= 1.5;
    var bpm = 120, tempoSource = 'none';
    if (hasTempo) {
      var ratio = est.bpm / (f.bpm || est.bpm);
      if (f.bpm > 0 && Math.abs(ratio - 1) < 0.03) { bpm = f.bpm; tempoSource = 'same'; }
      else if (f.bpm > 0 && (Math.abs(ratio - 2) < 0.06 || Math.abs(ratio - 0.5) < 0.015)) { bpm = f.bpm; tempoSource = 'same'; }
      else { bpm = est.bpm; tempoSource = 'listen'; }
    }
    // 中途换速度（90 → 140 这种）：一个拍长的跟拍会把另一段硬套在错的网格上，局部速度也看不出漂。分窗再看一遍。
    // 全曲的速度是两段混着数的，八度可能和两段都不一样（80 → 120 的歌全曲读成 160）：
    // 网格挪到和它对得上的那一段自己选的八度上再跟拍，报出来的速度、鼓型图和段落的网格才是同一个数
    // 多假设验证（tempo.js）：上面的估计只看“隔多久重复一次”，3+3+2 的底鼓会把它骗到真实速度的 2/3。
    // 这里把估计值和它的 1/2、2/3、3/4、4/3、3/2、2 倍都拿去铺网格，看音头对不对得齐；
    // 原来的估计对得齐就不动，对不齐而别的候选对得齐才换。差一倍的数法这里不分高下，留给下面按鼓型和和声节奏定
    var loopP = hasTempo && tempoMod ? tempoMod.loopPeriod(B.chroma, B.n, B.fps) : null;
    var TV = hasTempo && tempoMod ? tempoMod.analyze({ onset: A.onset, kick: A.kick, snare: A.snare, hat: A.hat, pitched: A.pitched }, A.fps,
      { bpms: [bpm, est.bpm, f.bpm], loopSec: loopP ? loopP.sec : 0 }) : null;
    if (TV && !TV.stability) TV = null;
    // 换过去的那个速度要在它自己那一段里对得上网格，另一段的速度也要在另一段里对得上：
    // 估计值被骗到 2/3 的那几窗，“自己的速度”在哪一段都铺不出网格，不是换速度。
    // 换速度还得是两段各自稳住的速度：各窗的局部速度挤在两个台阶上（六成以上）。一路渐快 / 渐慢的歌，分窗数也会
    // 数出“前后两个速度”，但它的局部速度摊成一条斜线——那是漂移，留给下面按速度曲线报，不能说成“从 A 换到 B”
    function realChange(ch) {
      if (!ch || !TV) return ch;
      var a = TV.support(ch.off, ch.t0, ch.t1, false), b = TV.support(ch.match, ch.t0, ch.t1, true);
      if (!((!a || a.ok) && (!b || b.ok))) return null;
      var steps = tempoMod.plateauShare(TV);
      return steps === null || steps >= 0.6 ? ch : null;
    }
    var change = hasTempo ? realChange(tempoChange(O, A.fps, bpm, A.onset, A)) : null;
    var estBpm = bpm, pick = null;
    if (TV && !change) {
      pick = tempoMod.choose(TV, bpm, { prefer: function (b) { return est.comb(60 * A.fps / b); } });
      if (pick.changed) {
        bpm = pick.bpm; tempoSource = 'grid';
        change = realChange(tempoChange(O, A.fps, bpm, A.onset, A));
      }
    }
    if (change && change.oct) bpm *= Math.pow(2, change.oct);
    // 实测到速度在漂（渐快渐慢、现场演奏）：跟拍时让拍长跟着速度曲线走
    var driftCurve = TV && !change && tempoMod.stabilityKind(TV) === 'drift' ? tempoMod.tempoCurve(TV, bpm) : null;
    var tr = trackBeats(O, A.fps, A.t0, bpm, duration, driftCurve ? driftCurve.curve : null);
    var beats = tr.beats;
    var shifted = hasTempo && halfBeatCheck(beats, A);
    if (shifted) {
      var p0 = 60 / bpm / 2;
      beats = beats.map(function (t, i) { return i + 1 < beats.length ? (t + beats[i + 1]) / 2 : t + p0; });
      if (beats[0] - 2 * p0 > -0.05) beats.unshift(beats[0] - 2 * p0);
    }
    // 半速律动：军鼓每小节只在第 3 拍打一下、踩镲不比八分音符密，在 115 BPM 以上时，
    // 按习惯记成一半的速度（lo-fi、R&B、慢歌都这么记：72 BPM 的 2、4 拍军鼓，而不是 144 BPM 的半速）。
    // 拍子按底鼓和军鼓的一来一回数：军鼓隔一拍一下（2、4 拍）的那一层才是人跟着点头的拍子。
    // 唯一不改的是网格上真有一串十六分踩镲（trap 的滚镲，每秒九、十下）：那一层快拍子是听得见的，按习惯记快速度、标半速律动。
    // 没有踩镲、或者踩镲只有四分 / 八分，都不妨碍按军鼓数
    var gridBpm = bpm, halved = false, count = null;
    // 换过速度的那一段要赶在判半速之前排除：它套在错的网格上读出来的鼓型（满格的底鼓）不能拿来判半速
    function offGridBar(t0, t1) { return !!change && t0 >= change.t0 && t1 <= change.t1; }
    // 把拍子按“快的那一层”铺开，看两种数法是不是都说得通、该记哪一种。fb：快拍子的拍点，fbpm：快的速度。
    // 快的数法下不是半速鼓型（军鼓只在第 3 拍）就返回 null：那就只有一种数法，没什么可选的
    function twoCounts(fb, fbpm) {
      var pre = findDownbeat(fb, A, B, C);
      if (pre.meter !== 4) return null;
      var preBars = [];
      for (var pi = pre.phase; pi + 4 < fb.length; pi += 4) preBars.push({ i0: pi, t0: fb[pi], t1: fb[pi + 4] });
      var G0 = drumGrid(preBars, fb, 4, A), act0 = [];
      G0.activity.forEach(function (a, i) { if (a >= 0.35 && !offGridBar(preBars[i].t0, preBars[i].t1)) act0.push(i); });
      // 这里不看 hasKit：判半速只要求军鼓位置的规律（第 3 拍一下、踩镲不密），
      // 高频被切掉的鼓过不了 hasKit，却照样该记成半速（lo-fi 低通后 144 → 72）
      var p0 = act0.length >= 8 ? patternOf(G0, act0) : null;
      if (!p0 || !p0.halfTime || fbpm / 2 < 55) return null;
      // 同一张网格的两种数法：快的（军鼓在第 3 拍，半速律动）和慢的（一半的速度，军鼓在 2、4 拍）。
      // 默认记慢的。只有踩镲、和声、低音三样都指着快的那一层才记快的（trap 一类就是这么做、这么数的）：
      //   踩镲在快拍子上稳定地打八分或更密，而且听得见（踩镲那一路最响的 1% 到全频段起音 95 分位的三成）；
      //   和声差不多每个快小节换一次（相邻两个快小节和弦不同的占七成半以上）——慢的数法下就成了每小节两个和弦；
      //   超低频是一条拖长的 808 式低音（超低频占低频的四分之一以上、持续度过半）。
      // 十六分踩镲铺满的（滚镲）不用看后两样，一直就是记快的
      var hatLv = percentile(A.hat, 0.99) / (onsetRef || 1);
      var te0 = fb.slice(0, -1).map(function (t, i) { return meanRange(B.energy, B, t, fb[i + 1]); });
      var sq0 = recognizeChords(fb, pre.tc, pre.bc, te0), maj0 = preBars.map(function (bar) { return majority(sq0.slice(bar.i0, bar.i0 + 4)); });
      var pairs0 = 0, diff0 = 0;
      for (var m0 = 1; m0 < maj0.length; m0++) {
        if (maj0[m0] < 0 || maj0[m0 - 1] < 0) continue;
        pairs0++; if (maj0[m0] !== maj0[m0 - 1]) diff0++;
      }
      var chordRate = pairs0 >= 8 ? diff0 / pairs0 : 0, lowShare = subAll / (subAll + bassAll || 1);
      var hatsFast = p0.hatDiv >= 8 && p0.levels.hat >= 0.35 && hatLv >= 0.3;
      var keepFast = p0.hatDiv === 16 || (hatsFast && chordRate >= 0.75 && lowShare >= 0.25 && sustain >= 0.5);
      return {
        phase: pre.phase, keepFast: keepFast,
        count: {
          fast: fbpm, slow: fbpm / 2, primary: keepFast ? 'fast' : 'slow',
          hatDiv: p0.hatDiv, hatLevel: r2(hatLv), hatsFast: hatsFast, chordRate: r2(chordRate), subShare: r2(lowShare), sustain: r2(sustain)
        }
      };
    }
    // slowAlt：估计值本来就在慢的那一层、也照慢的记，但快的数法（半速律动）同样说得通时，快的那个速度
    var slowAlt = 0;
    if (hasTempo && bpm >= 115) {
      var cf = twoCounts(beats, bpm);
      if (cf) {
        count = cf.count;
        if (!cf.keepFast) {
          beats = beats.filter(function (_, i) { return mod(i - cf.phase, 2) === 0; });
          bpm = bpm / 2; halved = true;
        }
      }
    } else if (hasTempo && !change && bpm >= 57.5 && 2 * bpm <= 190 && TV && tempoMod.stabilityKind(TV) === 'fixed' &&
        TV.candidates.some(function (c) { return c.supported && Math.abs(c.bpm / (2 * bpm) - 1) < 0.02; })) {
      // 估计值落在慢的那一层时，同一条规则反过来问一遍：把网格加密一倍（拍点之间各插一个），快的数法下三样是不是都指着快的。
      // 这样记哪一种只看音乐本身，不看最初的估计碰巧落在哪个八度上。只在速度固定、快一倍的网格也对得上音头时才问
      var fb2 = [];
      beats.forEach(function (t, i) { fb2.push(t); fb2.push(i + 1 < beats.length ? (t + beats[i + 1]) / 2 : t + (t - beats[i - 1]) / 2); });
      var cs2 = twoCounts(fb2, 2 * bpm), c2 = cs2 && cs2.count;
      // 从慢往快改比从快往慢改要严：三样必须齐（不走“十六分踩镲铺满”那条近路——慢拍子上摇摆的八分踩镲，
      // 铺到快一倍的网格上也会落在十六分的位置）
      var triple = !!c2 && c2.hatsFast && c2.chordRate >= 0.75 && c2.subShare >= 0.25 && c2.sustain >= 0.5;
      if (triple) { c2.primary = 'fast'; count = c2; beats = fb2; bpm = 2 * bpm; gridBpm = bpm; }
      // 照慢的记：踩镲在快拍子上是规整的八分（慢的数法下是十六分）、和声也是一个快小节一换时，
      // 快的那种数法（半速律动）同样说得通，写出来；普通的慢歌不提
      else if (c2 && c2.hatsFast && c2.hatDiv === 8 && c2.chordRate >= 0.75) { c2.primary = 'slow'; count = c2; slowAlt = 2 * bpm; }
    }
    return {
      sustain: sustain, subAll: subAll, bassAll: bassAll, onsetRef: onsetRef, percShare: percShare, hasTempo: hasTempo,
      bpm: bpm, tempoSource: tempoSource, loopP: loopP, TV: TV, change: change, estBpm: estBpm,
      driftCurve: driftCurve, tr: tr, beats: beats, shifted: shifted, gridBpm: gridBpm, halved: halved,
      count: count, slowAlt: slowAlt, offGridBar: offGridBar
    };
  }

  // measureTempo 的进度分段：和 deepListen 的前三步同一个比例（总览 ≈ 1/3，三遍细听 ≈ 2/3）
  var Q_ONE = P_ONE / P_C, Q_A = P_A / P_C, Q_B = P_B / P_C;

  /**
   * “只选一首”打分用的测量：analysis.js 的整曲测量，加上和 Song2Prompt 同一段速度判定（decideTempo）。
   * 只跑到速度定下为止（总览 + 三遍细听），不做旋律、配器、空间，大约是细听全程的六成。
   * f.bpm 换成判定后的速度，两个模块报同一个数；analysis.js 自己的估计留在 f.bpmEstimate。
   * 判定说没有拍子（噪声、无鼓的自由速度）时没有验证过的数可换，f.bpm 保持原来的估计。
   * f.tempo 记下怎么定的：source（same 和原来的估计一致 / listen 细听重估 / grid 网格验证换过 / none 没有拍子）、
   * halved（军鼓在第 3 拍，按习惯记成一半）、gridBpm（拍点网格的速度）
   * @param {{channels: Float32Array[], sampleRate: number}} input
   * @param {(fraction:number)=>void} [onProgress]
   * @returns {Promise<object>} analysis.js 的测量结果（不带 raw）
   */
  async function measureTempo(input, onProgress) {
    var shown = 0;
    var report = function (p) { if (onProgress && p > shown) { shown = Math.min(1, p); onProgress(shown); } };
    var prog = function (a, b) { return function (x) { report(a + (b - a) * clamp(x, 0, 1)); }; };
    var f = await analysis.analyzeTrack(input, prog(0, Q_ONE), { keep: true });
    var mono = f.raw.mono;
    delete f.raw;
    var A = await passTransient(mono, prog(Q_ONE, Q_A));
    var B = await passChroma(mono, prog(Q_A, Q_B));
    var C = await passBass(mono, B.tuning, prog(Q_B, 0.99));
    var TD = decideTempo(f, A, B, C, f.duration);
    f.bpmEstimate = f.bpm;
    if (TD.hasTempo) f.bpm = TD.bpm;
    f.tempo = { source: TD.hasTempo ? TD.tempoSource : 'none', halved: TD.halved, gridBpm: TD.hasTempo ? TD.gridBpm : 0 };
    report(1);
    return f;
  }

  /**
   * @param {{channels: Float32Array[], sampleRate: number}} input
   * @param {(fraction:number)=>void} [onProgress]
   * @returns {Promise<{f: object, d: object}>} f：analysis.js 的测量（The One 用的同一套），d：细听的结果
   */
  async function deepListen(input, onProgress, opts) {
    // 进度按各步大致的耗时分（Node 里 5 分钟的歌）。只增不减：子模块内部的进度偶尔回头，这里截住
    var shown = 0;
    var report = function (p) { if (onProgress && p > shown) { shown = Math.min(1, p); onProgress(shown); } };
    var prog = function (a, b) { return function (x) { report(a + (b - a) * clamp(x, 0, 1)); }; };
    var f = await analysis.analyzeTrack(input, prog(0, P_ONE), { keep: true });
    var raw = f.raw;
    delete f.raw;
    var duration = f.duration, mono = raw.mono;
    var A = await passTransient(mono, prog(P_ONE, P_A));
    var B = await passChroma(mono, prog(P_A, P_B));
    var C = await passBass(mono, B.tuning, prog(P_B, P_C));
    var width = widthByBand(raw.chans);
    report(P_C);
    await tick();

    function lufsAt(ta, tb) {
      var L = raw.Lc, a = clamp(Math.round(ta / raw.chunk), 0, L.n), b = clamp(Math.round(tb / raw.chunk), 0, L.n);
      return b > a ? Math.max(-70, analysis._internals.toLufs((L.pre[b] - L.pre[a]) / (b - a))) : -70;
    }

    // 速度的判定和 The One 打分共用一段（decideTempo），两边报同一个数
    var TD = decideTempo(f, A, B, C, duration);
    var sustain = TD.sustain, subAll = TD.subAll, bassAll = TD.bassAll, onsetRef = TD.onsetRef, percShare = TD.percShare, hasTempo = TD.hasTempo;
    var bpm = TD.bpm, tempoSource = TD.tempoSource, loopP = TD.loopP, TV = TD.TV, change = TD.change, estBpm = TD.estBpm;
    var driftCurve = TD.driftCurve, tr = TD.tr, beats = TD.beats, shifted = TD.shifted, gridBpm = TD.gridBpm, halved = TD.halved;
    var count = TD.count, slowAlt = TD.slowAlt, offGridBar = TD.offGridBar;
    var strength = beats.map(function (t) { return maxNear(tr.ls, A, t, 1); });
    var drift = tempoDrift(beats, strength);
    if (change) {
      // 半速是在和全曲速度对得上的那一段上判的（换过速度的小节不进 act0），所以只改那一段：记成判完半速的速度；
      // 换过速度的那一段报它自己的读数，不跟着减半。网格已经在这一段的八度上：和网格差不到 3% 就报网格的数，两处写的是同一个速度
      var r1c = function (x) { return Math.round(x * 10) / 10; }, mv = halved || Math.abs(bpm / change.match - 1) < 0.03 ? bpm : change.match;
      change.bpms = change.offFirst ? [r1c(change.off), r1c(mv)] : [r1c(mv), r1c(change.off)];
    }
    var db0 = findDownbeat(beats, A, B, C);
    var meter = hasTempo ? db0.meter : 4;
    var phase = mod(db0.phase, meter);

    // 小节
    var bars = [];
    for (var i0 = phase; i0 + meter < beats.length; i0 += meter) bars.push({ i0: i0, t0: beats[i0], t1: beats[i0 + meter] });
    if (!bars.length) bars.push({ i0: 0, t0: 0, t1: duration });

    // 逐拍色度 → 和弦
    var nb = beats.length;
    var tonalE = beats.slice(0, -1).map(function (t, i) { return meanRange(B.energy, B, t, beats[i + 1]); });
    var seq = recognizeChords(beats, db0.tc, db0.bc, tonalE);
    var seventh = seventhColor(seq, db0.tc);

    // 鼓型（逐小节），以及每小节用于分段的特征
    var G = drumGrid(bars, beats, meter, A), kitEv = hasTempo ? hasKit(A, onsetRef, percShare) : 'no';

    // 摇摆：只在有鼓的小节里看。先在平直的网格上量出来；摇得明显（56% 起反拍就跑出 ±2 帧的读数窗口），
    // 就把反拍的格子挪到摇摆的位置上重新读一遍鼓型，免得摇摆的踩镲和底鼓从图上消失
    var activeBeat = new Array(nb).fill(false), kickBeat = new Array(nb).fill(false);
    var kRef = percentile(db0.K, 0.75) || 1;
    bars.forEach(function (bar, i) {
      if (G.activity[i] < 0.35) return;
      for (var j = bar.i0; j < bar.i0 + meter; j++) { activeBeat[j] = true; if (db0.K[j] >= 0.5 * kRef) kickBeat[j] = true; }
    });
    var activeBars0 = [];
    G.activity.forEach(function (a, i) { if (a >= 0.35) activeBars0.push(i); });
    var pat0 = kitEv !== 'no' && activeBars0.length ? patternOf(G, activeBars0) : null;
    var kit = kitEv === 'yes' || (kitEv === 'weak' && kitPattern(pat0));
    if (!kit) pat0 = null;
    var hatsOn = pat0 && pat0.levels.hat >= 0.35 && pat0.hatDiv > 0;
    var swing = hasTempo ? swingOf(beats, activeBeat, hatsOn ? A.hat : A.onset, A) : null;
    if (swing && swing.clear && swing.ratio >= 0.53 && swing.ratio <= 0.75) G = drumGrid(bars, beats, meter, A, swing);
    else if (kitEv === 'yes' && !change && pat0 && !pat0.fourOnFloor && !pat0.dembow) recoverFloor(G, bars, beats, A);
    if (G.floorDrift && drift.drift <= 0.01) drift = G.floorDrift;
    if (G.floorRuns) bars.forEach(function (bar, i) {
      for (var j = 0; j < meter; j++) kickBeat[bar.i0 + j] = G.activity[i] >= 0.35 && G.rows.kick[i][j * 4] >= 0.5;
    });
    var lufs = f.lufs;
    var barF = bars.map(function (bar, i) {
      var ch = new Float64Array(12), bs = new Float64Array(12);
      for (var j = bar.i0; j < bar.i0 + meter; j++) for (var k = 0; k < 12; k++) { ch[k] += db0.tc[j][k]; bs[k] += db0.bc[j][k]; }
      var lo = meanRange(A.low, A, bar.t0, bar.t1), md = meanRange(A.mid, A, bar.t0, bar.t1), hi = meanRange(A.high, A, bar.t0, bar.t1);
      var he = meanRange(A.harmE, A, bar.t0, bar.t1), pe = meanRange(A.percE, A, bar.t0, bar.t1);
      // 低频均值很容易被底鼓主导，另看 30 分位，量鼓点之间还剩多少低频。
      var lowFloor = percentile(A.low.subarray(Math.max(0, Math.ceil(frameOf(A, bar.t0))), Math.ceil(frameOf(A, bar.t1))), 0.3);
      var em = 0, es = 0;
      if (raw.chans.length > 1) {
        var end = Math.min(raw.chans[0].length, Math.round(bar.t1 * SR));
        for (var u = Math.max(0, Math.round(bar.t0 * SR)); u < end; u++) {
          var l = raw.chans[0][u], r = raw.chans[1][u];
          em += (l + r) * (l + r); es += (l - r) * (l - r);
        }
      }
      return {
        chroma: norm12(ch), bass: norm12(bs), loud: lufsAt(bar.t0, bar.t1) - lufs, drums: G.activity[i],
        lowFloor: db(lowFloor), width: es / (es + em || 1),
        lo: db(lo), md: db(md), hi: db(hi), perc: he + pe > 0 ? pe / (he + pe) : 0
      };
    });
    var med = { lo: percentile(barF.map(function (b) { return b.lo; }), 0.5), md: percentile(barF.map(function (b) { return b.md; }), 0.5), hi: percentile(barF.map(function (b) { return b.hi; }), 0.5) };
    barF.forEach(function (b) {
      b.timbre = [(b.lo - med.lo) / 6, (b.md - med.md) / 6, (b.hi - med.hi) / 6, b.loud / 4, b.drums * 1.2, b.perc * 2];
    });

    // hook 的每次登场对齐到最近的小节线
    function barAt(t) {
      var best = 0;
      for (var i = 1; i < bars.length; i++) if (Math.abs(bars[i].t0 - t) < Math.abs(bars[best].t0 - t)) best = i;
      if (t >= bars[bars.length - 1].t1 - 0.5) return bars.length;
      return best;
    }
    var hookBars = f.hook && f.hook.returns >= 2 ? f.hook.spans.map(function (sp) { return [barAt(sp[0]), Math.max(barAt(sp[0]) + 1, barAt(sp[1]))]; }) : [];

    // 每小节的音高能量（逐拍色度按音高能量加权），找转调点、算每段自己的调用
    var barTc = bars.map(function (bar) {
      var v = new Float64Array(12);
      for (var j = bar.i0; j < Math.min(bar.i0 + meter, db0.tc.length); j++) for (var k = 0; k < 12; k++) v[k] += db0.tc[j][k] * (tonalE[j] || 0);
      return v;
    });
    var sg = segment(barF, hookBars, modulationCuts(barTc), kit && !change ? G.rows.kick : null);
    var naming = nameSections(sg.segs, barF, hookBars, {
      loop: !!(f.hook && f.hook.returns === 1 && f.hook.coverage > 0.8),
      floorRuns: G.floorRuns,
      chords: bars.map(barChords)
    });

    // 每个段落：时间、小节数、能量、鼓型、和弦
    function barChords(bar) {
      var cs = seq.slice(bar.i0, bar.i0 + meter);
      var half = Math.floor(meter / 2), a = majority(cs.slice(0, Math.max(1, half))), b = majority(cs.slice(half));
      var whole = majority(cs);
      if (a !== b && a !== -2 && b !== -2 && countOf(cs, a) >= 2 && countOf(cs, b) >= 2) return [a, b];
      return [whole];
    }
    function countOf(arr, v) { return arr.filter(function (x) { return x === v; }).length; }
    var barChordList = bars.map(barChords);

    var sections = sg.segs.map(function (s) {
      var idx = [];
      for (var i = s.b0; i < s.b1; i++) idx.push(i);
      var active = idx.filter(function (i) { return G.activity[i] >= 0.35; });
      // 速度换过的那一段，网格是按另一个速度铺的，鼓型读出来是错的
      var t0 = bars[s.b0].t0, t1 = s.b1 < bars.length ? bars[s.b1].t0 : bars[bars.length - 1].t1;
      var offGrid = change && Math.min(t1, change.t1) - Math.max(t0, change.t0) > 0.5 * (t1 - t0);
      var pat = kit && active.length && !offGrid ? patternOf(G, active) : null;
      return {
        role: s.role, letter: s.letter, start: bars[s.b0].t0, end: s.b1 < bars.length ? bars[s.b1].t0 : bars[bars.length - 1].t1,
        b0: s.b0, b1: s.b1, bars: s.b1 - s.b0, loud: s.loud, drums: s.drums, slope: s.slope, hook: s.hook, match: s.match,
        // 没有拍子时小节是按 120 BPM 假设出来的，不能在上面读“和弦循环”；换过速度的那一段同理，小节是按另一个速度铺的
        pattern: pat, loop: hasTempo && !offGrid ? progressionOf(idx.map(function (i) { return barChordList[i]; })) : { bars: [], repeats: 0, cover: 0 },
        bands: { lo: mean(idx.map(function (i) { return barF[i].lo - med.lo; })), md: mean(idx.map(function (i) { return barF[i].md - med.md; })), hi: mean(idx.map(function (i) { return barF[i].hi - med.hi; })) },
        perc: mean(idx.map(function (i) { return barF[i].perc; }))
      };
    });
    // 第一小节之前（弱起 / 开头的静音）并进第一个段落
    if (sections.length) sections[0].start = 0;
    if (sections.length) sections[sections.length - 1].end = duration;

    // 全曲的主鼓型：鼓最满的那一类段落（通常是副歌）
    var activeBars = [];
    G.activity.forEach(function (a, i) { if (a >= 0.35 && !offGridBar(bars[i].t0, bars[i].t1)) activeBars.push(i); });
    var mainSec = sections.filter(function (s) { return s.pattern; }).sort(function (a, b) { return (b.drums * b.bars) - (a.drums * a.bars); })[0];
    var chorusSecs = sections.filter(function (s) { return (s.role === 'chorus' || s.role === 'loop') && s.pattern; });
    var mainPattern = chorusSecs.length ? patternOf(G, [].concat.apply([], chorusSecs.map(function (s) { var a = []; for (var i = s.b0; i < s.b1; i++) if (G.activity[i] >= 0.35) a.push(i); return a; })))
      : mainSec ? mainSec.pattern : null;
    var songPattern = kit && activeBars.length ? patternOf(G, activeBars) : null;

    // 踩镲这一层在哪些小节里（按主鼓型的细分逐小节看）：进来得比鼓晚、中途抽掉，都从这里读
    var hatPat = mainPattern && mainPattern.hatDiv >= 8 ? mainPattern : songPattern && songPattern.hatDiv >= 8 ? songPattern : null;
    var hatsTl = kit && hasTempo && !change && meter === 4 && hatPat ? hatLayer(G, bars, hatPat.hatDiv) : null;
    sections.forEach(function (s) {
      if (!hatsTl) { s.hats = null; return; }
      var c = 0;
      for (var i = s.b0; i < s.b1; i++) if (hatsTl.on[i]) c++;
      s.hats = s.b1 > s.b0 ? r2(c / (s.b1 - s.b0)) : 0;
    });

    // 泵感：只在有底鼓的拍里看
    var pump = hasTempo ? pumpOf(beats, kickBeat, A) : null;

    // 质感
    var flatAct = [], powRef = percentile(Array.prototype.slice.call(A.pow), 0.5);
    for (var q = 0; q < A.n; q++) if (A.pow[q] >= 0.1 * powRef) flatAct.push(A.flat[q]);

    // 调性：整体音高分布给出调（和 The One 一致），和弦落点决定是不是读成它的关系大小调。
    // The One 的色度没按调音校正：整体偏了 10 音分以上时会漏到邻近半音，改用这里校正过调音的逐拍色度重新做 K-S 匹配
    var chromaSum = db0.tc.reduce(function (acc, v, i) {
      for (var k = 0; k < 12; k++) acc[k] += v[k] * (tonalE[i] || 0);
      return acc;
    }, new Float64Array(12));
    var pk = f.key;
    if (Math.abs(B.tuning) >= 10) {
      var rk = analysis._internals.detectKey(chromaSum);
      pk = { tonic: rk.tonic, mode: rk.mode, name: rk.name, clarity: rk.clarity, penta: rk.penta };
    }
    // 这个调解释不了认出来的和弦、而“占时最长的和弦当主和弦”解释得了：换过去（见 keyByChordFit），音高分布原来指的调留作备选
    var chordFix = keyByChordFit(pk, seq, beats), pkProfile = pk;
    if (chordFix) pk = { tonic: chordFix.tonic, mode: chordFix.mode, name: keyNames(chordFix.tonic, chordFix.mode).name, clarity: pk.clarity, penta: pk.penta };
    var key = keyFromChords(pk, seq, beats);
    // 速度是固定的、在漂、中途换了，还是读不准。两条互相独立的证据都能说“固定”：
    // 全曲对得上一张固定间隔的网格（tempo.js），或者跟拍出来的拍点每 16 拍的局部速度离散不到 1%。
    // “在漂”只认 tempo.js 实测到的：每一窗里脉冲都清楚、局部速度连着变。脉冲不清、拍点也不稳，是读不准，不是自由速度
    var tvKind = TV ? tempoMod.stabilityKind(TV) : null, steadyBeats = f.pulse >= 0.2 && !(drift.drift > 0.01);
    var tempoKind = !hasTempo ? 'none' : change ? 'change' : tvKind === 'fixed' || tvKind === 'drift' ? tvKind : steadyBeats ? 'fixed' : 'unclear';
    var tempoBasis = tempoKind !== 'fixed' ? null : tvKind === 'fixed' ? 'grid' : 'beats';
    var gridSteady = tempoKind === 'fixed' && (drift.drift === null || drift.drift <= 0.01);
    // 转调和变速段的色度不能折叠到同一套网格上。
    var loop = null, pkUsed = pk;
    if (hasTempo && gridSteady && drift.drift !== null && !sg.hard.length) {
      var heights = barBassHeights(bars, C);
      loop = harmonicLoop(barF, key, heights);
      if (!loop) {
        var context = keyContext(key, seq, beats, barF, heights, chromaSum);
        if (context) { key = context.key; loop = context.loop; pkUsed = context.pk; }
      }
    }
    // 一小节两个和弦的循环（数成慢速的歌常见）按整小节对不出来：改按半小节再找一遍。它只用来回答
    // “循环从哪个和弦起”（判关系大小调），和声骨架的显示不用它，各段自己的和弦进行照常报。
    // 只认确实有半小节换和弦的循环：每个和弦都占满整小节的，是上面按小节已经看过、没认下来的
    var halfLoop = null;
    if (!loop && meter === 4 && hasTempo && gridSteady && drift.drift !== null && !sg.hard.length) {
      var halves = [], halfSpans = [];
      bars.forEach(function (bar, i) {
        for (var h = 0; h < 2; h++) {
          var hc = new Float64Array(12), hb = new Float64Array(12), j0 = bar.i0 + 2 * h;
          for (var j = j0; j < j0 + 2; j++) for (var k = 0; k < 12; k++) { hc[k] += db0.tc[j][k]; hb[k] += db0.bc[j][k]; }
          halves.push({ chroma: norm12(hc), bass: norm12(hb), loud: barF[i].loud });
          halfSpans.push({ t0: beats[j0], t1: h ? bar.t1 : beats[j0 + 2] });
        }
      });
      halfLoop = harmonicLoop(halves, key, barBassHeights(halfSpans, C));
      if (halfLoop && !halfLoop.lengths.some(function (n) { return n % 2 === 1; })) halfLoop = null;
      if (halfLoop) halfLoop.half = true;
    }
    // 关系大小调里主音落在哪一个：主和弦的时长分不出来时，看循环从哪个和弦起（见 relativeTonic）
    var keyLoop = loop || halfLoop;
    // 一轮的头落在哪，看编曲上的进出点：段落起点，加上踩镲这一层进来和退出的小节（段落少的歌光靠段落起点不够三个）
    var headBars = {};
    sections.forEach(function (s) { headBars[s.b0] = true; });
    if (hatsTl && hatsTl.spans) hatsTl.spans.forEach(function (sp) { headBars[sp.b0] = true; if (sp.b1 < bars.length) headBars[sp.b1] = true; });
    var secStarts = Object.keys(headBars).map(Number).sort(function (x, y) { return x - y; }).map(function (b) { return halfLoop && !loop ? 2 * b : b; });
    alignLoop(keyLoop, secStarts, key);
    var rt = relativeTonic(key, keyLoop, secStarts);
    if (rt.flip) {
      var before = key;
      key = keyFromChords(pkUsed, seq, beats, relativeOf(before));
      if (before.context) { key.context = before.context; key.penta = before.penta; key.profile = before.profile; key.switched = false; }
      rt = relativeTonic(key, keyLoop, secStarts);
    }
    var relKey = relativeOf(key), relNm = keyNames(relKey.tonic, relKey.mode);
    // 备选调：同一套音的关系调。basis 是逐条依据，decidedBy 是最后靠哪一条定的（loopStart / chordShare / profile）
    key.alt = { tonic: relKey.tonic, mode: relKey.mode, name: relNm.name, en: relNm.en };
    key.basis = rt.basis; key.decidedBy = rt.decidedBy;
    if (chordFix && key.tonic === chordFix.tonic && key.mode === chordFix.mode) {
      var pfNm = keyNames(pkProfile.tonic, pkProfile.mode);
      key.profile = { tonic: pkProfile.tonic, mode: pkProfile.mode, name: pfNm.name };
      key.alt = { tonic: pkProfile.tonic, mode: pkProfile.mode, name: pfNm.name, en: pfNm.en, relation: 'profile' };
      key.basis = key.basis.filter(function (b) { return b.id !== 'profile'; });
      key.basis.unshift({ id: 'chordFit', chord: CHORDS[chordFix.chord].name, share: chordFix.share, fit: chordFix.fit, profileName: pfNm.name, profileFit: chordFix.profileFit, favors: 'self' });
      key.decidedBy = 'chordFit';
    }
    // 调定了，全曲的和弦名、循环、低音走向按它的调号统一拼法
    var SP = spellOf(key);
    function cname(c) { return c < 0 ? 'N' : SP[CHORDS[c].root] + (CHORDS[c].q === 'min' ? 'm' : ''); }
    key.basis.forEach(function (b) { if (b.id === 'chordFit') b.chord = respellName(b.chord, SP); });
    if (keyLoop) {
      keyLoop.chords = keyLoop.chords.map(function (n) { return respellName(n, SP); });
      keyLoop.bass = keyLoop.bass.map(function (n) { return respellName(n, SP); });
      key.basis.forEach(function (b) { if (b.chord) b.chord = respellName(b.chord, SP); if (b.note) b.note = respellName(b.note, SP); if (b.order) b.order = b.order.map(function (n) { return respellName(n, SP); }); });
    }

    // 每段自己的调（转调）：转调点把全曲分成几块，哪一块的音高集合清楚地换成了另一个调，这一块里的段落就带上那个调，否则 null。
    // 只在全曲的调本身清楚时才谈转调；关系大小调、同一套音阶里换个中心（副歌落在 vi 上）都不算
    sections.forEach(function (s) { s.key = null; });
    var edges = [0].concat(sg.hard, [bars.length]);
    for (var r = 0; sg.hard.length && key.clarity >= 0.5 && r + 1 < edges.length; r++) {
      var rb0 = edges[r], rb1 = edges[r + 1];
      if (rb1 - rb0 < 4) continue;
      var rsum = sum12(barTc, rb0, rb1), rk = analysis._internals.detectKey(rsum);
      if (rk.clarity < 0.6 || scaleSet(rk) === scaleSet(key) || inScale(rsum, rk) - inScale(rsum, key) < 0.15) continue;
      var ri0 = bars[rb0].i0, ri1 = Math.min(seq.length, rb1 < bars.length ? bars[rb1].i0 : bars[bars.length - 1].i0 + meter);
      var kk = keyFromChords(rk, seq.slice(ri0, ri1), beats.slice(ri0, ri1 + 1));
      sections.forEach(function (s) {
        if (s.b0 >= rb0 && s.b1 <= rb1) s.key = { tonic: kk.tonic, mode: kk.mode, name: kk.name, en: kk.en, clarity: kk.clarity };
      });
    }
    report(P_GRID);
    await tick();

    // ---------- 旋律、配器、空间：拍子、段落、调都定了，交给三个模块接着听 ----------
    // 没有拍子时小节、拍点是按 120 BPM 假设出来的，照样传（段落要用），但 bpm 记 0：模块就不在上面读节奏位置、扫频、上升音效
    var barsOut = bars.map(function (b) { return { t0: b.t0, t1: b.t1 }; });
    var secCtx = sections.map(function (s) { return { start: s.start, end: s.end, role: s.role, b0: s.b0, b1: s.b1, drums: s.drums }; });
    var perBeat = seq.map(function (c, i) { return { t: beats[i], c: cname(c) }; });
    var keyCtx = { tonic: key.tonic, mode: key.mode, clarity: key.clarity };
    var ctxBpm = hasTempo ? bpm : 0;
    var mel = melodyMod ? await melodyMod.analyze(mono, {
      sr: SR, chans: raw.chans, tuning: B.tuning, beats: beats, bars: barsOut, sections: secCtx, key: keyCtx, duration: duration, bpm: ctxBpm
    }, prog(P_GRID, P_MEL)) : null;
    report(P_MEL);
    await tick();
    var tim = timbreMod ? await timbreMod.analyze({ mono: mono, chans: raw.chans }, {
      sr: SR, beats: beats, bars: barsOut, meter: meter, sections: secCtx, chords: perBeat, key: keyCtx, melody: mel,
      lanes: A, pattern: mainPattern, bpm: ctxBpm, tuning: B.tuning
    }, prog(P_MEL, P_TIM)) : null;
    report(P_TIM);
    await tick();
    var spc = spaceMod ? await spaceMod.analyze({ mono: mono, chans: raw.chans }, {
      sr: SR, beats: beats, bars: barsOut, meter: meter, sections: secCtx, lanes: A, bpm: ctxBpm, duration: duration, lufs: f.lufs
    }, prog(P_TIM, 0.995)) : null;
    var arrs = arrangement(sections, bars.length, mel, tim, spc);

    // ---------- 速度的结论：候选和验证分、另一种数法、稳定性、漂移 ----------
    var r1t = function (x) { return Math.round(x * 10) / 10; }, r3t = function (x) { return Math.round(x * 1000) / 1000; };
    var REL = [[1, 'primary'], [2, 'double'], [0.5, 'half'], [4, 'x4'], [0.25, 'x1/4'], [1.5, 'x3/2'], [2 / 3, 'x2/3'], [4 / 3, 'x4/3'], [0.75, 'x3/4'], [3, 'x3'], [1 / 3, 'x1/3']];
    function relationOf(q) {
      for (var i = 0; i < REL.length; i++) if (Math.abs(q / REL[i][0] - 1) <= 0.025) return REL[i][1];
      return 'other';
    }
    var SAME_GRID = { primary: 1, double: 1, half: 1, x4: 1, 'x1/4': 1 };
    var cands = [];
    if (hasTempo && TV && tempoKind !== 'change') {
      cands = TV.candidates.map(function (c) {
        var v = c.supported ? c.refined : c.bpm, rel = relationOf(v / bpm);
        return {
          bpm: r1t(v), relation: rel, chosen: rel === 'primary', supported: c.supported, score: c.score,
          grid: c.grid, accent: c.accent, gridOk: c.gridOk, accentOk: c.accentOk, lanes: c.lanes,
          loop: c.loop, ioi: c.ioi,
          // 原来只看“隔多久重复一次”的估计给的是不是这个数
          estimate: Math.abs(c.bpm / estBpm - 1) < 0.02
        };
      }).sort(function (a, b) {
        return (b.chosen - a.chosen) || (b.supported - a.supported) || ((SAME_GRID[b.relation] || 0) - (SAME_GRID[a.relation] || 0)) || (b.score - a.score) || (b.bpm - a.bpm);
      });
      // 对到网格上以后落在同一个数上的候选只留分高的那个
      cands = cands.filter(function (c, i) {
        for (var j = 0; j < i; j++) if (Math.abs(cands[j].bpm / c.bpm - 1) < 0.01) { cands[j].estimate = cands[j].estimate || c.estimate; return false; }
        return true;
      });
    }
    var prim = cands.filter(function (c) { return c.chosen; })[0] || null;
    var rival = cands.filter(function (c) { return c.supported && !SAME_GRID[c.relation]; }).reduce(function (m, c) { return Math.max(m, c.score); }, 0);
    // 置信度（0–1）：主值的验证分，按稳定性打折（在漂 ×0.85、读不准 ×0.6）；另一族候选也对得上网格、分数差不到 0.1 再 ×0.7；
    // 主值自己没有网格支撑时不超过 0.35。差一倍的数法不算对手（同一张网格）
    var conf = !hasTempo ? 0 : tempoKind === 'change' ? 0.5 : !prim ? (tempoKind === 'fixed' ? 0.6 : 0.3)
      : Math.min(prim.supported ? 1 : 0.35, prim.score * (tempoKind === 'fixed' ? 1 : tempoKind === 'drift' ? 0.85 : 0.6) * (prim.score - rival < 0.1 ? 0.7 : 1));
    // 实测漂移：速度曲线、范围、各段的中位数。只在判成“在漂”时才有
    var driftInfo = null;
    if (tempoKind === 'drift') {
      var tcv = driftCurve || tempoMod.tempoCurve(TV, bpm);
      if (tcv) driftInfo = {
        shape: tcv.shape, from: tcv.from, to: tcv.to, lo: tcv.lo, hi: tcv.hi, median: tcv.median, mean: tcv.mean,
        sections: tempoMod.sectionTempos(tcv.curve, sections), curve: tcv.curve
      };
    }
    var st = TV ? TV.stability : null;
    var halfFeel = hasTempo && !halved && !!mainPattern && mainPattern.halfTime && meter === 4;

    report(1);
    return {
      f: f,
      d: {
        tuning: B.tuning,
        tempo: {
          bpm: hasTempo ? bpm : 0, oneBpm: f.bpm, source: tempoSource, halfBeatShift: shifted, halved: halved, gridBpm: hasTempo ? gridBpm : 0,
          // reliable：速度固定、拍点网格也稳，鼓型、和弦循环可以放心在上面读；free：不是固定速度（在漂、中途换了、读不准或根本没有拍子）
          reliable: hasTempo && gridSteady && (f.pulse >= 0.2 || tempoBasis === 'grid'), free: !hasTempo || tempoKind !== 'fixed',
          pulse: f.pulse, drift: drift.drift, range: drift.range || null,
          // 两段明显不同的速度：[先, 后]（BPM），否则 null
          changing: change ? change.bpms : null,
          // 原来的估计（只看间隔重复）给的数；source 为 'grid' 时它被网格验证否决了
          estimate: hasTempo ? r1t(estBpm) : 0,
          confidence: r2(conf),
          // 军鼓只在第 3 拍：按 bpm 数是半速律动，听感上的拍子是一半
          feel: halfFeel ? { kind: 'half-time', bpm: r1t(bpm / 2) } : null,
          // 同一张网格的另一种数法。reading：按那个速度数时军鼓的位置（half-time：只在第 3 拍；backbeat：2、4 拍）
          other: !hasTempo ? null : halved ? { bpm: r1t(gridBpm), reading: 'half-time' } : slowAlt ? { bpm: r1t(slowAlt), reading: 'half-time' } : halfFeel && bpm / 2 >= 40 ? { bpm: r1t(bpm / 2), reading: 'backbeat' } : null,
          // 定数法时看的三样（只在两种数法都说得通时才有）：踩镲的细分和响度、每个快小节换和弦的比例、超低频的占比和持续度
          count: count ? { fast: r1t(count.fast), slow: r1t(count.slow), primary: count.primary, hatDiv: count.hatDiv, hatLevel: count.hatLevel, hatsFast: count.hatsFast, chordRate: count.chordRate, subShare: count.subShare, sustain: count.sustain } : null,
          // 候选速度和各自的验证分（见 tempo.js）。relation 是它和主值的关系：double / half 是同一张网格的另一种数法，
          // x2/3、x3/2、x4/3、x3/4 是把别的细分层级当成了拍。supported 为假的没有网格支撑，不能当选
          candidates: cands,
          // 网格本身：最整齐的那一层脉冲的间隔（秒）和对齐度（0–1；floor 是和网格无关时的读数），有音高的音头间隔，和弦循环的周期
          grid: TV ? {
            pulseSec: r3t(TV.pulse.period), coherence: TV.pulse.coherence, floor: TV.pulse.floor, threshold: TV.threshold,
            pitchedSec: TV.pitched ? r3t(TV.pitched.period) : null, loopSec: loopP && st.fixed ? r2(loopP.sec) : null
          } : null,
          // 稳定性。kind：fixed 全曲固定 / drift 实测到漂移 / change 中途换了速度 / unclear 读不准 / none 没有拍子。
          // basis：判成固定靠的是哪条证据（grid：全曲对得上一张固定间隔的网格；beats：拍点间隔的离散程度）。
          // beatCv：跟拍出来的拍点每 16 拍的局部速度的变异系数；windowCv、spread：每 10 秒一窗的局部速度的变异系数和 5%–95% 范围；
          // residualMs：音头离全曲那张固定网格最近一条格线的距离（中位数，毫秒），localResidualMs：换成每一窗自己的网格
          stability: {
            kind: tempoKind, basis: tempoBasis, beatCv: drift.drift, beatRange: drift.range ? drift.range.map(r1t) : null,
            windowCv: st ? st.cv : null, spread: st ? st.spread : null, rigid: st ? st.rigid : null,
            residualMs: st ? st.residualMs : null, localResidualMs: st ? st.localResidualMs : null,
            windows: TV ? TV.windows : 0, winSec: TV ? TV.winSec : 0, clearShare: st ? r2(st.clearShare) : null
          },
          tempoDrift: driftInfo
        },
        meter: meter, meterEvidence: { r3: db0.r3, r4: db0.r4 }, downbeatMargin: db0.margin,
        beats: beats, bars: bars.map(function (b) { return { t0: b.t0, t1: b.t1 }; }),
        pattern: mainPattern, songPattern: songPattern,
        // 踩镲这一层的时间线（见 hatLayer）：细分、在的那几段、进来的时间；各段有踩镲的小节占比在 sections[i].hats
        hats: hatsTl ? {
          div: hatsTl.div, share: hatsTl.share, bars: hatsTl.bars,
          spans: hatsTl.spans.map(function (sp) { return { t0: sp.t0, t1: sp.t1, b0: sp.b0, b1: sp.b1 }; }),
          entry: hatsTl.entry, perBar: hatsTl.on.map(function (x) { return x ? 1 : 0; })
        } : null,
        swing: swing, pump: pump,
        low: { subShare: subAll / (subAll + bassAll || 1), sustain: sustain, width: width ? width.low : null },
        width: width,
        texture: { flatness: percentile(flatAct, 0.5), perc: percShare, rolloffHz: A.rolloffHz, octave: A.octave, octaveHz: OCT },
        chords: {
          loop: loop,
          perBeat: perBeat,
          perBar: barChordList.map(function (cs) { return cs.map(cname); }),
          seventh: seventh,
          changesPerBar: changesPerBar(barChordList)
        },
        key: key,
        chroma: Array.prototype.map.call(norm12(chromaSum), r2),
        sections: sections.map(function (s, i) {
          s.chords = s.loop.bars.map(function (bar) { return bar.map(cname); });
          s.chordRepeats = s.loop.repeats; s.chordCover = s.loop.cover;
          delete s.loop;
          s.arr = arrs[i];
          return s;
        }),
        loop: naming.loop,
        // 主旋律（melody.js 的结果原样放进来；没有那个模块时是 null）
        melody: mel,
        // 配器：乐器家族（只列置信度 ≥ 0.45 的）、贝斯、打击乐细节；perBar 是每一小节各家族的活跃度（和 bars 对齐）
        instruments: tim ? { layers: tim.layers, bass: tim.bass, perc: tim.perc, chip: tim.chip, perBar: tim.perBar, error: tim._error || undefined } : null,
        // 空间与时间处理；每段的电平 / 宽度 / 过渡在 sections[i].arr 里
        space: spc ? {
          reverb: spc.reverb, echo: spc.echo, width: spc.width, noise: spc.noise, wobble: spc.wobble,
          sweeps: spc.sweeps, risers: spc.risers, gaps: spc.gaps, ending: spc.ending, intro: spc.intro, error: spc._error || undefined
        } : null
      },
      _debug: opts && opts.debug ? { novelty: sg.novelty, tau: sg.tau, segs: sg.segs, grid: G, barF: barF, hookBars: hookBars, A: A, B: B, C: C, change: change, kit: { ev: kitEv, hat: percentile(A.hat, 0.99) / (onsetRef || 1), percShare: percShare } } : undefined
    };
  }

  /**
   * 一段里最常出现的 4 小节和弦（重复两次的 2 小节就只留 2 小节）。
   * repeats：这组和弦在段内出现了几次；cover：它（含 2 小节循环）占了段内多少小节——次数少、占比低就说明和声不是固定循环
   */
  function progressionOf(barList) {
    if (!barList.length) return { bars: [], repeats: 0, cover: 0 };
    var key = function (b) { return b.join('/'); };
    var counts = {}, best = null, bestN = 0;
    for (var i = 0; i + 4 <= barList.length; i += 2) {
      var k = barList.slice(i, i + 4).map(key).join('|');
      counts[k] = (counts[k] || 0) + 1;
      if (counts[k] > bestN) { bestN = counts[k]; best = barList.slice(i, i + 4); }
    }
    if (!best) return { bars: barList.slice(0, 4), repeats: 1, cover: Math.min(4, barList.length) / barList.length };
    var unit = best.length === 4 && key(best[0]) === key(best[2]) && key(best[1]) === key(best[3]) ? best.slice(0, 2) : best;
    // 数一数不重叠地对上了几次
    var u = unit.map(key), hits = 0, covered = 0;
    for (var j = 0; j + u.length <= barList.length;) {
      var ok = true;
      for (var q = 0; q < u.length; q++) if (key(barList[j + q]) !== u[q]) { ok = false; break; }
      if (ok) { hits++; covered += u.length; j += u.length; } else j++;
    }
    return { bars: unit, repeats: hits, cover: covered / barList.length };
  }

  function changesPerBar(list) {
    var ch = 0, prev = null, n = 0;
    list.forEach(function (bar) {
      bar.forEach(function (c) { if (c !== -1 && c !== -2) { if (prev !== null && c !== prev) ch++; prev = c; } });
      n++;
    });
    return n ? ch / n : 0;
  }

  /**
   * 音高分布（K-S）选出来的调，要解释得了逐拍认出来的和弦。解释不了（调内三和弦不到一半的时长）时，
   * 试一试“占时最长的那个和弦就是主和弦”：它的根音当主音、大小三和弦定大小调。这个调要解释得了 85% 以上的和弦时长、
   * 并且比原来的调多解释三成以上，才换过去。小调除了自然小调的七个音，和声小调的属和弦（主音上方纯五度的大三和弦）也算调内。
   * 最常见的情形：小调曲子的属和弦、属音很重，K-S 把属调当成了主调（B 小调读成 F♯ 大调）。
   * 关系大小调（同一套音）不在这里管，交给 keyFromChords / relativeTonic。
   * @returns {null | {tonic:number, mode:string, fit:number, profileFit:number, chord:number, share:number}}
   */
  function keyByChordFit(pk, seq, beats) {
    var dur = new Float64Array(CHORDS.length), total = 0, i;
    seq.forEach(function (c, j) { if (c < 0) return; var dt = beats[j + 1] - beats[j]; if (dt > 0) { dur[c] += dt; total += dt; } });
    if (total < 20) return null;
    function fit(k) {
      var sc = SCALE[k.mode], sum = 0;
      CHORDS.forEach(function (ch, c) {
        var ok = QUAL[ch.q].every(function (iv) { return sc.indexOf(mod(ch.root + iv - k.tonic, 12)) >= 0; });
        if (!ok && k.mode === 'minor' && ch.q === 'maj' && mod(ch.root - k.tonic, 12) === 7) ok = true;
        if (ok) sum += dur[c];
      });
      return sum / total;
    }
    var top = 0;
    for (i = 1; i < CHORDS.length; i++) if (dur[i] > dur[top]) top = i;
    var share = dur[top] / total, cand = { tonic: CHORDS[top].root, mode: CHORDS[top].q === 'min' ? 'minor' : 'major' }, rel = relativeOf(pk);
    if (share < 0.4 || (cand.tonic === pk.tonic && cand.mode === pk.mode) || (cand.tonic === rel.tonic && cand.mode === rel.mode)) return null;
    var f0 = fit(pk), f1 = fit(cand);
    if (f0 >= 0.5 || f1 < 0.85 || f1 - f0 < 0.3) return null;
    return { tonic: cand.tonic, mode: cand.mode, fit: r2(f1), profileFit: r2(f0), chord: top, share: r2(share) };
  }

  function keyFromChords(pk, seq, beats, force) {
    var dur = {}, first = null, last = null, total = 0;
    seq.forEach(function (c, i) {
      if (c < 0) return;
      var d = beats[i + 1] - beats[i];
      dur[c] = (dur[c] || 0) + d; total += d;
      if (first === null) first = c;
      last = c;
    });
    function idx(t, mode) { return CHORDS.findIndex(function (c) { return c.root === t && c.q === (mode === 'minor' ? 'min' : 'maj'); }); }
    var rel = pk.mode === 'minor' ? { tonic: (pk.tonic + 3) % 12, mode: 'major' } : { tonic: (pk.tonic + 9) % 12, mode: 'minor' };
    function weight(k) {
      var c = idx(k.tonic, k.mode);
      return (dur[c] || 0) + (last === c ? 0.08 * total : 0) + (first === c ? 0.04 * total : 0);
    }
    var wBase = weight(pk), wRel = weight(rel);
    var useRel = force ? force.tonic !== pk.tonic || force.mode !== pk.mode : total > 0 && wRel > 1.3 * wBase && wRel >= 0.12 * total;
    var k = useRel ? rel : { tonic: pk.tonic, mode: pk.mode }, other = useRel ? pk : rel, nm = keyNames(k.tonic, k.mode);
    return {
      tonic: k.tonic, mode: k.mode, name: nm.name, en: nm.en,
      clarity: pk.clarity, penta: pk.penta, switched: useRel,
      profile: { tonic: pk.tonic, mode: pk.mode, name: keyNames(pk.tonic, pk.mode).name },
      tonicShare: total ? (dur[idx(k.tonic, k.mode)] || 0) / total : 0,
      // 关系大小调（同一套音、另一个主音）的主和弦占多少时长；weights 是加上首尾和弦以后拿来比的数
      relShare: total ? (dur[idx(other.tonic, other.mode)] || 0) / total : 0,
      weights: total ? { self: (useRel ? wRel : wBase) / total, rel: (useRel ? wBase : wRel) / total } : { self: 0, rel: 0 },
      // 第一个 / 最后一个认出来的和弦是不是主和弦（关系大小调的切换常常靠它）
      startsOn: first !== null && first === idx(k.tonic, k.mode),
      endsOn: last !== null && last === idx(k.tonic, k.mode),
      relStartsOn: first !== null && first === idx(other.tonic, other.mode),
      relEndsOn: last !== null && last === idx(other.tonic, other.mode)
    };
  }

  /**
   * 关系大小调（同一套音、两个可能的主音）里定主音，并把依据逐条记下来。
   * keyFromChords 已经按主和弦的时长定过一次（谁的主和弦长出三成以上就归谁）。时长分不出来时再看循环：
   * 一轮和弦从哪个和弦起、那一小节低音落在哪个音上——vi–IV–I–V 和 I–V–vi–IV 用的是同一组和弦、每个和弦一样长，
   * 就是靠“从哪儿起”区分小调和大调的。循环的起点要对得上段落的起点（六成以上的段落从一轮的开头起）才算数；
   * 段落太少没法对时，认循环自己的起点（全曲第一处有和声的小节）。
   * favors：这一条依据指着现在的调（self）还是它的关系调（rel），null 是分不出来
   * @returns {{flip:boolean, basis:object[], decidedBy:string}}
   */
  /**
   * 一轮和声循环的头在哪：harmonicLoop 是从第一个听得清的小节数起的，那不一定是一轮的头（前奏只有半轮、开头有弱起、
   * 开头几小节没有低音都会错开）。编曲上的进出点（段落起点、踩镲这一层进来和退出的小节）是落在一轮的头上的：
   * 这些小节（至少 3 个）有六成以上落在循环的同一个位置上，就把那个位置当作一轮的头，整个循环转过去
   *（和弦、低音、各自占几小节跟着重排）。
   * 那个位置正好在一个长和弦的中间（前后两小节是同一个和弦）时不转。就地改 loop，返回转了几格（没转是 0）
   */
  function alignLoop(loop, starts, key) {
    // 循环本来就和全曲的小节数对得齐（从第 1 小节数起正好是一轮的头）就不动：段落的切点有时落在一轮中间
    // （和声变化最大的那个小节），不能反过来把对齐的循环转歪
    if (!loop || !loop.slots || loop.slots.length !== loop.bars || loop.origin === 0) return 0;
    var P = loop.bars, hist = [], n = 0;
    for (var i = 0; i < P; i++) hist.push(0);
    (starts || []).forEach(function (b) { if (b > loop.origin) { n++; hist[mod(b - loop.origin, P)]++; } });
    if (n < 3) return 0;
    var p = hist.indexOf(Math.max.apply(null, hist));
    if (p === 0 || hist[p] < 0.6 * n) return 0;
    var S = loop.slots, a = S[p], z = S[p - 1];
    if (a.root === z.root && a.minor === z.minor && a.bass === z.bass) return 0;
    var slots = S.slice(p).concat(S.slice(0, p)), spell = spellOf(key), names = [], bass = [], lengths = [];
    slots.forEach(function (c) {
      var name = spell[c.root] + (c.minor ? 'm' : '') + (c.bass === c.root ? '' : '/' + spell[c.bass]);
      if (names[names.length - 1] === name) lengths[lengths.length - 1]++;
      else { names.push(name); bass.push(spell[c.bass]); lengths.push(1); }
    });
    loop.slots = slots; loop.chords = names; loop.bass = bass; loop.lengths = lengths;
    loop.origin = mod(loop.origin + p, P);
    loop.rotated = p;
    // “低音一路下行”是按原来的头数的，换了头就不一定成立，不留
    delete loop.descending;
    return p;
  }

  function relativeTonic(key, loop, starts) {
    var rel = relativeOf(key), basis = [], w = key.weights || { self: 0, rel: 0 };
    var durFav = w.self > 1.3 * w.rel ? 'self' : w.rel > 1.3 * w.self ? 'rel' : null;
    var prof = key.profile && key.profile.tonic === key.tonic && key.profile.mode === key.mode ? 'self'
      : key.profile && key.profile.tonic === rel.tonic && key.profile.mode === rel.mode ? 'rel' : null;
    var flip = false, decidedBy = durFav === 'self' ? 'chordShare' : 'profile';
    if (loop && loop.slots && loop.slots.length) {
      var s0 = loop.slots[0], is = function (k) { return s0.root === k.tonic && s0.minor === (k.mode === 'minor'); };
      var n = 0, hit = 0;
      (starts || []).forEach(function (b) { if (b > loop.origin) { n++; if (mod(b - loop.origin, loop.bars) === 0) hit++; } });
      var aligned = n >= 3 ? hit / n : null, fav = is(key) ? 'self' : is(rel) ? 'rel' : null, trust = aligned === null || aligned >= 0.6;
      basis.push({ id: 'loopStart', chord: loop.chords[0], favors: trust ? fav : null, aligned: aligned === null ? null : r2(aligned), starts: n, half: !!loop.half });
      basis.push({ id: 'bassStart', note: loop.bass[0], order: loop.bass.slice(), favors: !trust ? null : s0.bass === key.tonic ? 'self' : s0.bass === rel.tonic ? 'rel' : null, half: !!loop.half });
      if (fav === 'rel' && trust && durFav !== 'self') { flip = true; decidedBy = 'loopStart'; }
      else if (fav === 'self' && trust && durFav !== 'rel') decidedBy = 'loopStart';
    }
    basis.push({ id: 'chordShare', self: r2(key.tonicShare), rel: r2(key.relShare || 0), favors: durFav });
    var endsSelf = key.startsOn || key.endsOn, endsRel = key.relStartsOn || key.relEndsOn;
    basis.push({ id: 'ends', startsOn: !!key.startsOn, endsOn: !!key.endsOn, relStartsOn: !!key.relStartsOn, relEndsOn: !!key.relEndsOn, favors: endsSelf && !endsRel ? 'self' : endsRel && !endsSelf ? 'rel' : null });
    basis.push({ id: 'profile', name: key.profile ? key.profile.name : null, clarity: r2(key.clarity), favors: prof });
    return { flip: flip, basis: basis, decidedBy: decidedBy };
  }

  /**
   * 分轨之后再听一遍：人声轨、伴奏轨、声音类别模型的时间线（stems.js）。结果挂在 res.stems 上。
   * 人声轨里确实有人唱时，res.d.melody 里的音域、最高音、颤音、各段音区换成人声轨上的读数
   *（整曲上原来的那份留在 d.melodyMix）：页面上所有提到主旋律音域的地方就是同一组数，不会一处说整曲、一处说人声轨。
   * 音程、节奏、乐句这些仍是整曲那条旋律线上的。
   * @param {{f:object,d:object}} res deepListen 的结果
   * @param {Float32Array[]} mix 22.05 kHz 的原混音（左右声道）
   * @param {{vocals:Float32Array[], frames:object, tags:object|null}} sep separate.js 的结果
   */
  async function withStems(res, mix, sep, onProgress) {
    var stemsMod = (root.TheOne && root.TheOne.stems) || (typeof require === 'function' ? require('./stems.js') : null);
    var d = res.d;
    var S = await stemsMod.analyze({ mix: mix, vocals: sep.vocals, frames: sep.frames, tags: sep.tags || null },
      { duration: res.f.duration, sections: d.sections || [], bars: d.bars || [], pattern: d.pattern || null, meter: d.meter }, onProgress);
    res.stems = S;
    syncRoles(d, S);
    // 哪几段唱的是同一条旋律、哪一条是反复回来的副歌：整曲上同一个和声循环、同一套鼓的主副歌只能靠它分
    S.parts = vocalParts(d, S);
    syncParts(d, S);
    syncMelody(d, S);
    syncHats(d, S);
    vocalKeyBasis(d, S);
    // 和弦在伴奏轨上再认一遍（色度里没有人声的旋律音），和整曲上认的逐小节对照：两边一致的比例就是这份和弦进行有多稳
    try {
      var n = Math.min(mix[0].length, sep.vocals[0].length), acc = new Float32Array(n), ML = mix[0], MR = mix[1] || ML, VL = sep.vocals[0], VR = sep.vocals[1] || VL;
      for (var i = 0; i < n; i++) acc[i] = (ML[i] + MR[i] - VL[i] - VR[i]) / 2;
      S.chords = await chordsOn(acc, d);
    } catch (e) { S.chords = null; }
    return res;
  }

  /** 给一条单声道（伴奏轨），沿用整曲上已经数好的拍和小节，逐拍认和弦，再按小节归并 */
  async function chordsOn(mono, d) {
    var beats = d.beats || [], bars = d.bars || [], meter = d.meter || 4;
    if (beats.length < 8 || !bars.length || !d.chords || !d.chords.perBar) return null;
    var B = await passChroma(mono), C = await passBass(mono, B.tuning);
    var nb = beats.length, tc = [], bc = [];
    for (var i = 0; i < nb; i++) {
      var tb = i + 1 < nb ? beats[i + 1] : beats[i] + (beats[i] - beats[i - 1]);
      tc.push(norm12(chromaRange(B.chroma, B, beats[i], tb)));
      bc.push(norm12(chromaRange(C.chroma, C, beats[i], tb)));
    }
    var tonalE = beats.slice(0, -1).map(function (t, j) { return meanRange(B.energy, B, t, beats[j + 1]); });
    var seq = recognizeChords(beats, tc, bc, tonalE), SP = spellOf(d.key);
    // 小节 → 这一小节里占多数的和弦（和整曲那边同一个归并办法的简化版：一小节一个）
    var perBar = bars.map(function (bar) {
      var cnt = {}, best = -1, bn = 0;
      for (var j = 0; j < seq.length; j++) {
        if (beats[j] < bar.t0 - 0.02 || beats[j] >= bar.t1 - 0.02) continue;
        var c = seq[j]; cnt[c] = (cnt[c] || 0) + 1;
        if (cnt[c] > bn) { bn = cnt[c]; best = c; }
      }
      return best < 0 ? 'N' : SP[CHORDS[best].root] + (CHORDS[best].q === 'min' ? 'm' : '');
    });
    var mixBars = d.chords.perBar, both = 0, same = 0;
    perBar.forEach(function (c, k) {
      var m = mixBars[k] && mixBars[k][0];
      if (!m || m === 'N' || c === 'N') return;
      both++; if (m === c) same++;
    });
    return { perBar: perBar, bars: both, agree: both ? Math.round(same / both * 100) / 100 : null, tuning: Math.round(B.tuning) };
  }

  /**
   * 段落叫什么，整曲分析是按和声、响度、鼓来猜的，不知道哪里有人唱。人声轨上量出每一段唱了多少之后，改掉两种明显不对的叫法：
   *   - 叫“间奏”（interlude / other）的段落里有四成以上的时间在唱：它是唱段。紧接着就是副歌的改叫预副歌，其余改叫主歌
   *   - 叫“主歌 / 预副歌”的段落里几乎没人唱（不到 5%，且不短于 6 秒）：开头连着前奏的并进前奏，其余改叫间奏；
   *     开头连着前奏、没人唱的“间奏”也并进前奏
   * 副歌和桥段不动（舞曲的副歌可以是没有人声的 Drop）。只在这首歌确实有人声（唱了 10 秒以上）时才改；原来的叫法留在 roleMix
   */
  function syncRoles(d, S) {
    var secs = d.sections || [], L = (S && S.levels) || [], V = S && S.vocal;
    if (!V || !V.present || !(V.sung >= 10) || L.length !== secs.length) return;
    var lead = true;                                  // 还在开头那几段没人唱的段落里
    var first = S.voice && S.voice.activity ? S.voice.activity.first : null;
    secs.forEach(function (s, i) {
      var sung = L[i] ? L[i].sung : null, role = s.role, to = null;
      if (sung == null) { lead = false; return; }
      // 开头的段落只在最后三成才有人唱（下一段的弱起），唱的时间不到四分之一：它是前奏，不是主歌
      var pickup = lead && sung < 0.25 && first != null && first >= s.start + 0.7 * (s.end - s.start) && s.end - s.start >= 6;
      if ((role === 'other' || role === 'interlude') && sung >= 0.4) to = secs[i + 1] && secs[i + 1].role === 'chorus' ? 'pre' : 'verse';
      else if ((role === 'verse' || role === 'pre') && sung < 0.05 && s.end - s.start >= 6) to = lead ? 'intro' : 'interlude';
      else if ((role === 'other' || role === 'interlude') && sung < 0.05 && lead) to = 'intro';      // 人声进来之前、紧跟着前奏的间奏，还是前奏
      else if ((role === 'verse' || role === 'pre' || role === 'other' || role === 'interlude') && pickup) to = 'intro';
      if (to && to !== role) { s.roleMix = role; s.role = to; }
      if (s.role !== 'intro') lead = false;
    });
  }

  /**
   * 人声轨上各段唱的是不是同一条旋律，以及哪一条是反复回来的那一条（副歌 / hook）。
   * 整曲分析分不出“同一套和弦、同一套鼓上唱的两段不同的词曲”：全曲一个和声循环的歌（trap、舞曲）里，
   * 主歌和副歌在整曲上长得一样，只能靠人声的旋律分。
   *
   * 相似度：每小节切 8 格，每格取那一刻在唱的音高。两段按整小节错开对齐，
   * “两边都在唱、音高差不到 0.6 个半音的格子”占“至少一边在唱的格子”的比例，取最好的那个错位（至少重叠 4 小节、16 格）。
   * 相似度 ≥ 0.5 的段落连成一组。
   *
   * 副歌那一组：至少两段、中间隔着唱别的旋律的段落又回来，并且其中至少一段整曲分析也叫它副歌
   *（主歌的旋律同样会回来，光凭“回来”分不出主副歌，所以要和整曲的判断至少对上一段）。
   * 找到了才改叫法，原来的叫法留在 roleMix：
   *   - 这一组的段落都叫副歌（抽掉鼓再唱一遍的 hook 也是副歌）
   *   - 有人唱（四成以上）、却不是这条旋律的段落：原来叫副歌 / 桥段 / 间奏 / 抽空段的，改叫主歌；
   *     只有“前面已经有过主歌、紧跟在副歌后面、只出现一次”的才留作桥段。预副歌不动
   * 速度不固定时小节线是估的，不做这一步
   * @returns {{sections:number[], sim:Array<[number,number,number]>, groups:number[][], hook:number[]|null}|null}
   */
  function vocalParts(d, S) {
    var secs = d.sections || [], L = (S && S.levels) || [], V = S && S.voice, bars = d.bars || [];
    if (!V || !V.notes || !S.vocal || !S.vocal.present || L.length !== secs.length || !d.tempo || !d.tempo.reliable || bars.length < 8) return null;
    var SUB = 8, notes = V.notes, ni = 0;
    var grid = bars.map(function (b) {
      var row = [];
      for (var q = 0; q < SUB; q++) {
        var t = b.t0 + (b.t1 - b.t0) * (q + 0.5) / SUB, m = null;
        while (ni < notes.length && notes[ni].t1 <= t) ni++;
        if (ni < notes.length && notes[ni].t0 <= t) m = notes[ni].midi;
        row.push(m);
      }
      return row;
    });
    function sim(a, b) {
      var A = secs[a], B = secs[b], la = A.b1 - A.b0, lb = B.b1 - B.b0, best = 0;
      for (var sh = -(lb - 1); sh <= la - 1; sh++) {
        var either = 0, same = 0, n = 0;
        for (var k = 0; k < la; k++) {
          var kb = k - sh;
          if (kb < 0 || kb >= lb) continue;
          var ra = grid[A.b0 + k], rb = grid[B.b0 + kb];
          if (!ra || !rb) continue;
          n++;
          for (var q = 0; q < SUB; q++) {
            if (ra[q] === null && rb[q] === null) continue;
            either++;
            if (ra[q] !== null && rb[q] !== null && Math.abs(ra[q] - rb[q]) <= 0.6) same++;
          }
        }
        if (n >= 4 && either >= 16 && same / either > best) best = same / either;
      }
      return best;
    }
    var idx = [];
    secs.forEach(function (s, i) { if (L[i] && L[i].sung >= 0.3 && s.b1 - s.b0 >= 4) idx.push(i); });
    if (idx.length < 2) return { sections: idx, sim: [], groups: idx.map(function (i) { return [i]; }), hook: null };
    var parent = {}, sims = [];
    idx.forEach(function (i) { parent[i] = i; });
    function find(x) { while (parent[x] !== x) x = parent[x]; return x; }
    for (var p = 0; p < idx.length; p++) for (var q2 = p + 1; q2 < idx.length; q2++) {
      var sv = sim(idx[p], idx[q2]);
      sims.push([idx[p], idx[q2], r2(sv)]);
      if (sv >= 0.5) parent[find(idx[q2])] = find(idx[p]);
    }
    var byRoot = {}, groups = [];
    idx.forEach(function (i) { var r = find(i); (byRoot[r] = byRoot[r] || []).push(i); });
    Object.keys(byRoot).forEach(function (k) { groups.push(byRoot[k]); });
    groups.sort(function (a, b) { return a[0] - b[0]; });
    // 回来过的那一组：第一段和最后一段之间有唱别的旋律的段落
    var hook = null, hookW = 0;
    groups.forEach(function (g) {
      if (g.length < 2) return;
      var a = g[0], b = g[g.length - 1];
      var returns = idx.some(function (i) { return i > a && i < b && g.indexOf(i) < 0; });
      var asChorus = 0;
      g.forEach(function (i) { if (secs[i].role === 'chorus') asChorus += secs[i].b1 - secs[i].b0; });
      if (returns && asChorus > hookW) { hook = g; hookW = asChorus; }
    });
    return { sections: idx, sim: sims, groups: groups, hook: hook };
  }

  /** 按 vocalParts 找到的副歌旋律改段落的叫法（规则见 vocalParts 的说明） */
  function syncParts(d, S) {
    var P = S && S.parts, secs = d.sections || [], L = (S && S.levels) || [];
    if (!P || !P.hook) return;
    var inHook = {}, groupOf = {};
    P.hook.forEach(function (i) { inHook[i] = true; });
    P.groups.forEach(function (g, gi) { g.forEach(function (i) { groupOf[i] = gi; }); });
    var set = function (s, to) { if (to !== s.role) { if (!s.roleMix) s.roleMix = s.role; s.role = to; } };
    var seenVerse = false;
    secs.forEach(function (s, i) {
      var sung = L[i] ? L[i].sung : 0;
      if (inHook[i]) { set(s, 'chorus'); return; }
      if (sung >= 0.4 && /^(chorus|bridge|other|interlude|breakdown|loop)$/.test(s.role)) {
        var g = P.groups[groupOf[i]] || [i];
        var afterHook = i > 0 && secs[i - 1].role === 'chorus';
        set(s, seenVerse && afterHook && g.length === 1 ? 'bridge' : 'verse');
      }
      if (s.role === 'verse') seenVerse = true;
    });
  }

  /**
   * 人声的中心音给调性作证：人声时值最多的那个音级。关系大小调共用三和弦里的两个音（小调的三音、五音 = 大调的根音、三音），
   * 中心音落在这两个音上时两边都说得通，不算依据；落在小调主音上指向小调，落在大调的五音上指向大调。
   * 只往 d.key.basis 里添一条，不改调（旋律、和弦的读数都已经按定下来的调算过了）
   */
  function vocalKeyBasis(d, S) {
    var V = S && S.voice, key = d.key;
    if (!V || !V.notes || !S.vocal || !S.vocal.present || !key || !Array.isArray(key.basis) || typeof key.tonic !== 'number') return;
    var w = new Float64Array(12), tot = 0;
    V.notes.forEach(function (nt) { var dur = nt.t1 - nt.t0; if (dur >= 0.1) { w[mod(Math.round(nt.midi), 12)] += dur; tot += dur; } });
    if (!(tot >= 10)) return;
    var top = 0;
    for (var k = 1; k < 12; k++) if (w[k] > w[top]) top = k;
    var minor = key.mode === 'minor' ? key.tonic : mod(key.tonic + 9, 12), major = mod(minor + 3, 12);
    var favMode = top === minor ? 'minor' : top === mod(major + 7, 12) ? 'major' : null;
    var shared = top === major || top === mod(minor + 7, 12);
    key.basis = key.basis.filter(function (b) { return b.id !== 'vocalCentre'; });
    key.basis.push({
      id: 'vocalCentre', note: spellOf(key)[top], share: r2(w[top] / tot), shared: shared,
      favors: favMode === null ? null : favMode === key.mode ? 'self' : 'rel'
    });
  }

  /**
   * 整曲上的“踩镲”一行其实是高频带的起音：人声的辅音、沙锤、镲都算在里面。
   * 伴奏轨上 6 kHz 以上几乎没有新能量（比全频低 28 dB 以上）时，那一行就不是踩镲：
   * 给鼓型标上 noHats（读数本身不动），写字的地方据此不再报踩镲的细分，免得一边写“没有踩镲”一边写“踩镲四分”
   */
  function syncHats(d, S) {
    var D = S && S.drumSound;
    if (!D || !(D.contrast >= 3) || !(D.hats <= -28)) return;
    var fix = function (p) { if (p) p.noHats = true; };
    fix(d.pattern);
    (d.sections || []).forEach(function (s) { fix(s.pattern); });
  }

  function syncMelody(d, S) {
    var V = S && S.voice, m = d.melody;
    if (!V || !m || !m.present || !V.range) return;
    var R = V.range, rd = Math.round, by = R.bySection || [], secs = d.sections || [], hiSec = -1;
    secs.forEach(function (s, i) { if (R.hiAt >= s.start && R.hiAt < s.end) hiSec = i; });
    d.melodyMix = m;
    d.melody = Object.assign({}, m, {
      source: 'vocal-stem',
      // lo / hi 是按时值的 5% / 95% 分位（和原来的定义一样），min / max 是站得住的最低、最高音
      lo: rd(R.p5), hi: rd(R.p95), min: rd(R.lo), max: rd(R.hi), median: rd(R.median), span: rd(R.p95) - rd(R.p5),
      vibrato: { share: V.vibrato.share, rate: V.vibrato.rate, extent: V.vibrato.extent },
      peak: { midi: rd(R.hi), t: R.hiAt, section: hiSec },
      sections: secs.map(function (s, i) {
        var b = by[i], old = (m.sections || [])[i] || {}, L = (S.levels || [])[i];
        return b ? { voiced: L ? L.sung : old.voiced, lo: rd(b.lo), hi: rd(b.hi), median: rd(b.median), density: old.density }
          : { voiced: L ? L.sung : 0, lo: null, hi: null, median: null, density: old.density };
      })
    });
  }

  var api = {
    deepListen: deepListen, measureTempo: measureTempo, withStems: withStems, NOTE: NOTE, CHORDS: CHORDS,
    // 进度条旁边的说明可以按这几个分界换字：总览 → 三遍细听 → 拍子段落 → 旋律 → 配器 → 空间
    STAGES: { one: P_ONE, passes: P_C, grid: P_GRID, melody: P_MEL, timbre: P_TIM },
    _internals: { segment: segment, nameSections: nameSections, syncRoles: syncRoles, syncHats: syncHats, syncMelody: syncMelody,
      recoverFloor: recoverFloor, patternOf: patternOf, hatLayer: hatLayer, relativeTonic: relativeTonic, alignLoop: alignLoop, harmonicLoop: harmonicLoop, keyByChordFit: keyByChordFit, CHORDS: CHORDS, vocalParts: vocalParts,
      keyContext: keyContext,
      trackBeats: trackBeats, describePattern: describePattern, recognizeChords: recognizeChords, progressionOf: progressionOf, harmonicLoop: harmonicLoop, swingOf: swingOf, estimateTempo: estimateTempo, tempoChange: tempoChange, beatOnset: beatOnset, passTransient: passTransient, passChroma: passChroma, hasKit: hasKit, percShareOf: percShareOf }
  };
  root.TheOne = root.TheOne || {};
  root.TheOne.listen = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
