/*
 * THE ONE — Song2Prompt 人声轨分析
 *
 * 输入是分离出来的人声轨（不假设它是干净的），输出只有"测到了什么、在哪儿、多大"：
 *   活动与乐句、音域与音区、颤音、滑音与上滑 / 下滑 / 真假声翻转、音色（谐波倾斜、谐噪比）、
 *   气声与换气、咬字（齿音、音节密度）、和声与叠唱（第二条音高、声像宽度）、混响与延迟（句尾的拖尾）。
 * 这里不产出任何形容词；把读数变成结论、给出置信度是 evidence.js 的事。
 *
 * 音高用 YIN（时域自相关的差函数）逐帧找候选周期，再用一遍动态规划连成线：
 * 人声轨基本是单音的，这比从混音里找"最突出的那条线"可靠得多。
 */
(function (root) {
  'use strict';
  var T = root.TheOne = root.TheOne || {};
  var core = T.sepcore || (typeof require !== 'undefined' ? require('./sepcore.js') : null);

  var SR = 22050, HOP = 256, FPS = SR / HOP;          // 86.1 帧/秒
  var W = 512, TAU_MIN = 20, TAU_MAX = 276;           // 能找的音高：80 Hz – 1100 Hz
  var FRAME = W + TAU_MAX, NFFT = 1024;
  var NOTE = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }
  function r1(x) { return Math.round(x * 10) / 10; }
  function r2(x) { return Math.round(x * 100) / 100; }
  function db(p) { return 10 * Math.log10(p + 1e-12); }
  function midiOf(hz) { return 69 + 12 * Math.log2(hz / 440); }
  function hzOf(m) { return 440 * Math.pow(2, (m - 69) / 12); }
  function noteName(m) { var k = Math.round(m); return NOTE[((k % 12) + 12) % 12] + (Math.floor(k / 12) - 1); }
  function median(a) { return percentile(a, 0.5); }
  function percentile(a, p) {
    if (!a.length) return 0;
    var s = Array.prototype.slice.call(a).sort(function (x, y) { return x - y; });
    var i = clamp(p, 0, 1) * (s.length - 1), lo = Math.floor(i), hi = Math.ceil(i);
    return s[lo] + (s[hi] - s[lo]) * (i - lo);
  }
  function tick() { return new Promise(function (r) { setTimeout(r, 0); }); }

  // ---------- 1. 逐帧：电平、声像、音高候选 ----------

  /**
   * @returns {{n, level:Float32Array(dB), side:Float32Array(dB), cand:Array, }}
   * cand[t] = [{tau, v}]：这一帧的候选周期（样点）和它的 YIN 值（越小越像周期信号）
   */
  /** 300–4000 Hz 的带通（两个二阶节：高通 + 低通），人声的主要能量在这一段，底鼓和贝斯不在 */
  function bandpass(x) {
    var y = new Float32Array(x.length);
    function biquad(src, dst, type, f0) {
      var w = 2 * Math.PI * f0 / SR, c = Math.cos(w), al = Math.sin(w) / (2 * 0.7071);
      var b0, b1, b2, a0 = 1 + al, a1 = -2 * c, a2 = 1 - al;
      if (type === 'hp') { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; } else { b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; }
      b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;
      var x1 = 0, x2 = 0, y1 = 0, y2 = 0;
      for (var i = 0; i < src.length; i++) {
        var xi = src[i], yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        x2 = x1; x1 = xi; y2 = y1; y1 = yi; dst[i] = yi;
      }
    }
    biquad(x, y, 'hp', 300); biquad(y, y, 'lp', 4000);
    return y;
  }

  /** 每帧（512 样点、帧移 256）的带内能量 */
  function bandEnergy(x, n) {
    var y = bandpass(x), e = new Float32Array(n);
    for (var t = 0; t < n; t++) {
      var s = 0, a = Math.max(0, t * HOP - 256), b = Math.min(y.length, t * HOP + 256);
      for (var i = a; i < b; i++) s += y[i] * y[i];
      e[t] = s;
    }
    return e;
  }

  async function frames(mid, side, onProgress) {
    var n = Math.floor(mid.length / HOP);
    var level = new Float32Array(n), sideDb = new Float32Array(n), cand = new Array(n);
    var half = FRAME >> 1;
    var fft = new core.FftPlan(NFFT);
    var ar = new Float64Array(NFFT), ai = new Float64Array(NFFT), br = new Float64Array(NFFT), bi = new Float64Array(NFFT);
    var x = new Float64Array(FRAME), cs = new Float64Array(FRAME + 1), dp = new Float64Array(TAU_MAX + 2);
    var peak = -200, t, i;
    for (t = 0; t < n; t++) {
      var c = t * HOP, em = 0, es = 0;
      for (i = -256; i < 256; i++) {
        var k = c + i;
        if (k < 0 || k >= mid.length) continue;
        em += mid[k] * mid[k];
        if (side) es += side[k] * side[k];
      }
      level[t] = db(em / 512); sideDb[t] = db(es / 512);
      if (level[t] > peak) peak = level[t];
    }
    var gate = Math.max(peak - 58, -78);
    for (t = 0; t < n; t++) {
      cand[t] = null;
      if (level[t] < gate) continue;
      var off = t * HOP - half;
      for (i = 0; i < FRAME; i++) { var kk = off + i; x[i] = kk >= 0 && kk < mid.length ? mid[kk] : 0; }
      cs[0] = 0;
      for (i = 0; i < FRAME; i++) cs[i + 1] = cs[i] + x[i] * x[i];
      for (i = 0; i < NFFT; i++) { ar[i] = i < FRAME ? x[i] : 0; ai[i] = 0; br[i] = i < W ? x[i] : 0; bi[i] = 0; }
      fft.run(ar, ai, false); fft.run(br, bi, false);
      for (i = 0; i < NFFT; i++) {            // conj(B) · A
        var re = br[i] * ar[i] + bi[i] * ai[i], im = br[i] * ai[i] - bi[i] * ar[i];
        ar[i] = re; ai[i] = im;
      }
      fft.run(ar, ai, true);
      var e0 = cs[W], run = 0;
      dp[0] = 1;
      for (var tau = 1; tau <= TAU_MAX + 1; tau++) {
        var d = tau <= TAU_MAX ? e0 + (cs[tau + W] - cs[tau]) - 2 * ar[tau] / NFFT : 0;
        if (d < 0) d = 0;
        run += d;
        dp[tau] = run > 0 ? d * tau / run : 1;
      }
      var list = [];
      for (tau = TAU_MIN; tau < TAU_MAX; tau++) {
        var v = dp[tau];
        if (v < 0.6 && v < dp[tau - 1] && v <= dp[tau + 1]) {
          var a = dp[tau - 1], b2 = dp[tau + 1], den = a - 2 * v + b2, sh = den > 1e-12 ? 0.5 * (a - b2) / den : 0;
          list.push({ tau: tau + sh, v: Math.max(0, v - 0.25 * (a - b2) * sh) });
        }
      }
      if (list.length > 5) {
        // 只留 5 个候选。高音的周期只有二三十个样点，它的 2、3、4… 倍周期全在搜索范围里，而且哪个倍数离整数样点近、哪个谷就更深：
        // 只按谷深排，真周期会被自己的倍数挤出去，高音就成了低八度。所以和 track() 用同一个办法排：够深的谷里周期最短的为准，其余按离它几个八度加代价
        var vmin = 1, tref = TAU_MAX, q;
        for (q = 0; q < list.length; q++) if (list[q].v < vmin) vmin = list[q].v;
        for (q = 0; q < list.length; q++) if (list[q].v < vmin + 0.1 && list[q].tau < tref) tref = list[q].tau;
        for (q = 0; q < list.length; q++) list[q].rank = list[q].v + 0.06 * Math.abs(Math.log2(list[q].tau / tref));
        list.sort(function (p, r) { return p.rank - r.rank; });
        list.length = 5;
      }
      if (list.length) cand[t] = list;
      if (t % 3000 === 2999) { if (onProgress) onProgress(t / n); await tick(); }
    }
    return { n: n, level: level, side: sideDb, cand: cand, peak: peak };
  }

  /** 把逐帧候选连成一条音高线。返回 midi[t]（没有音高为 NaN）和 conf[t] */
  function track(F, prior) {
    var n = F.n, K = 6, U = K - 1;                    // 状态：最多 5 个候选 + "没有音高"
    var cost = new Float64Array(n * K), back = new Int8Array(n * K), pitch = new Float32Array(n * K);
    var INF = 1e9, UNVOICED = 0.32, SWITCH = 0.12, STEP = 0.035;
    var t, i, j;
    for (t = 0; t < n; t++) {
      var c = F.cand[t], best = INF, ref = 0;
      if (c) {
        for (i = 0; i < c.length; i++) if (c[i].v < best) best = c[i].v;
        // 倍周期（低八度）的谷和真周期一样深：以够深的谷里周期最短的那个为准，其余按离它几个八度加一点代价
        ref = INF;
        for (i = 0; i < c.length; i++) if (c[i].v < best + 0.1 && c[i].tau < ref) ref = c[i].tau;
      }
      for (i = 0; i < K; i++) {
        var emit;
        if (i === U) emit = c ? UNVOICED : 0;
        else if (c && i < c.length) {
          var pm = midiOf(SR / c[i].tau);
          emit = c[i].v + 0.06 * Math.abs(Math.log2(c[i].tau / ref));
          // 第二遍：离这位歌手第一遍测到的音域太远的候选（多半是倍周期或漏进来的伴奏）加代价
          if (prior) emit += 0.04 * Math.max(0, prior.lo - pm, pm - prior.hi);
          pitch[t * K + i] = pm;
        }
        else emit = INF;
        if (t === 0) { cost[i] = emit; back[i] = -1; continue; }
        var bestPrev = INF, arg = U;
        if (emit < INF) {
          for (j = 0; j < K; j++) {
            var prev = cost[(t - 1) * K + j];
            if (prev >= INF) continue;
            var tr;
            if (i === U && j === U) tr = 0;
            else if (i === U || j === U) tr = SWITCH;
            else {
              // 一帧（12 毫秒）里动 2.5 个半音以内是正常的滑音和颤音；再大就是"跳"，要有后面一串帧撑腰才跳
              var dst = Math.abs(pitch[t * K + i] - pitch[(t - 1) * K + j]);
              tr = dst <= 2.5 ? STEP * dst : 0.15 + 0.05 * Math.min(14, dst);
            }
            if (prev + tr < bestPrev) { bestPrev = prev + tr; arg = j; }
          }
        }
        cost[t * K + i] = emit < INF ? bestPrev + emit : INF;
        back[t * K + i] = arg;
      }
    }
    var midi = new Float32Array(n), conf = new Float32Array(n);
    var s = U, m = INF;
    for (i = 0; i < K; i++) if (cost[(n - 1) * K + i] < m) { m = cost[(n - 1) * K + i]; s = i; }
    for (t = n - 1; t >= 0; t--) {
      if (s === U || !F.cand[t]) { midi[t] = NaN; conf[t] = 0; }
      else { midi[t] = pitch[t * K + s]; conf[t] = 1 - F.cand[t][s].v; }
      s = back[t * K + s];
      if (s < 0) s = U;
    }
    return { midi: midi, conf: conf };
  }

  // ---------- 2. 活动、乐句 ----------

  /**
   * 哪些帧算"在唱"：有音高、电平不比这条轨自己的正常演唱电平低 35 dB 以上。
   * 人声轨里会漏进伴奏（串音）：没人唱的地方它的电平就是串音的底，下面一并量出来
   */
  function activity(F, P, share) {
    var n = F.n, lv = [], t;
    for (t = 0; t < n; t++) if (!isNaN(P.midi[t]) && P.conf[t] > 0.5) lv.push(F.level[t]);
    var ref = lv.length ? percentile(lv, 0.9) : F.peak;
    var active = new Uint8Array(n), count = 0;
    for (t = 0; t < n; t++) {
      var ok = !isNaN(P.midi[t]) && F.level[t] > ref - 35;
      // 这一帧人声轨在 300–4000 Hz 里只占混音的不到 5%：是伴奏里有音高的东西漏过来的，不算在唱
      if (ok && share && share[t] < SHARE_MIN) ok = false;
      if (ok) { active[t] = 1; count++; }
    }
    // 去掉孤立的碎片（短于 60 毫秒）
    var run = 0;
    for (t = 0; t <= n; t++) {
      if (t < n && active[t]) run++;
      else { if (run > 0 && run < 5) { for (var k = t - run; k < t; k++) { active[k] = 0; count--; } } run = 0; }
    }
    // 乐句：中间的停顿不超过 0.35 秒就算同一句
    var phrases = [], gap = Math.round(0.35 * FPS), start = -1, last = -1;
    for (t = 0; t < n; t++) {
      if (!active[t]) continue;
      if (start < 0) start = t;
      else if (t - last > gap) { phrases.push({ f0: start, f1: last + 1 }); start = t; }
      last = t;
    }
    if (start >= 0) phrases.push({ f0: start, f1: last + 1 });
    phrases = phrases.filter(function (p) { return p.f1 - p.f0 >= Math.round(0.25 * FPS); });
    return { ref: ref, active: active, share: count / Math.max(1, n), phrases: phrases };
  }

  var SHARE_MIN = 0.05;

  /** 第一遍的音高线里，这位歌手大致的音域（按帧的 3–97 分位，各放宽 4 个半音） */
  function priorOf(F, P) {
    var ms = [];
    for (var t = 0; t < F.n; t++) if (!isNaN(P.midi[t]) && P.conf[t] > 0.8) ms.push(P.midi[t]);
    if (ms.length < 200) return null;
    return { lo: percentile(ms, 0.03) - 4, hi: percentile(ms, 0.97) + 4 };
  }

  // ---------- 3. 音符、滑音 ----------

  /**
   * 把连续有音高的一段切成"停在一个音高上的音符"和它们之间"还在移动的过渡"。
   * 先把音高按 150 毫秒平滑（一个颤音周期被抹平，滑音还在），中心在 ±46 毫秒里移动不到 0.45 个半音就算停住了
   */
  function notesOf(F, P, A) {
    var n = F.n, notes = [], slides = [], scoops = [], falls = [], flips = [], runs = [];
    var t = 0;
    while (t < n) {
      if (!A.active[t]) { t++; continue; }
      var a = t;
      while (t < n && (A.active[t] || (t + 2 < n && (A.active[t + 1] || A.active[t + 2]) && t - a > 0))) t++;
      var b = t;
      while (b > a && !A.active[b - 1]) b--;
      if (b - a >= 6) runs.push([a, b]);
    }
    runs.forEach(function (run) {
      var a = run[0], b = run[1], len = b - a, i;
      var m = new Float32Array(len), lastOk = NaN;
      for (i = 0; i < len; i++) { var v = P.midi[a + i]; if (!isNaN(v)) lastOk = v; m[i] = isNaN(v) ? lastOk : v; }
      for (i = len - 1, lastOk = NaN; i >= 0; i--) { if (!isNaN(m[i])) lastOk = m[i]; else m[i] = lastOk; }
      // 真假声翻转：两帧之内跳了 4–11 个半音，跳之前和之后各稳住 70 毫秒以上，两边都够响。
      // 正好一个八度或更大的跳多半是音高读到了倍周期上，不算
      for (i = 6; i + 8 < len; i++) {
        var jump = m[i + 2] - m[i], aj = Math.abs(jump);
        if (aj < 4 || aj > 11) continue;
        var ok = F.level[a + i] > A.ref - 22 && F.level[a + i + 2] > A.ref - 22;
        for (var q = 1; q <= 6 && ok; q++) if (Math.abs(m[i - q] - m[i]) > 0.7 || Math.abs(m[i + 2 + q] - m[i + 2]) > 0.7) ok = false;
        if (ok) { flips.push({ t: r2((a + i + 1) / FPS), semitones: r1(jump), from: r1(m[i]), to: r1(m[i + 2]) }); i += 8; }
      }
      var c = new Float32Array(len), h = 6;
      for (i = 0; i < len; i++) {
        var s = 0, cnt = 0;
        for (var k = Math.max(0, i - h); k <= Math.min(len - 1, i + h); k++) { s += m[k]; cnt++; }
        c[i] = s / cnt;
      }
      var stable = new Uint8Array(len);
      for (i = 0; i < len; i++) {
        var lo = Math.max(0, i - 4), hi = Math.min(len - 1, i + 4);
        stable[i] = Math.abs(c[hi] - c[lo]) < 0.45 * (hi - lo) / 8 + 0.05 ? 1 : 0;
      }
      var local = [], s0 = -1;
      for (i = 0; i <= len; i++) {
        if (i < len && stable[i]) { if (s0 < 0) s0 = i; }
        else if (s0 >= 0) {
          if (i - s0 >= 7) {
            var seg = Array.prototype.slice.call(m, s0, i);
            local.push({ i0: s0, i1: i, midi: median(seg) });
          }
          s0 = -1;
        }
      }
      // 同一个音高上被短暂打断的，并成一个音符
      for (i = 1; i < local.length; i++) {
        if (Math.abs(local[i].midi - local[i - 1].midi) < 0.5 && local[i].i0 - local[i - 1].i1 <= 4) {
          local[i - 1].i1 = local[i].i1;
          local[i - 1].midi = median(Array.prototype.slice.call(m, local[i - 1].i0, local[i - 1].i1));
          local.splice(i, 1); i--;
        }
      }
      if (!local.length) return;
      local.forEach(function (nt, k) {
        var note = { t0: (a + nt.i0) / FPS, t1: (a + nt.i1) / FPS, midi: nt.midi, f0: a + nt.i0, f1: a + nt.i1, first: k === 0, last: k === local.length - 1 };
        notes.push(note);
        if (k > 0) {
          var prev = local[k - 1], gapF = nt.i0 - prev.i1, iv = nt.midi - prev.midi;
          // 两个音之间音高连续地滑过去：过渡不短于 80 毫秒、跨度不小于 1.5 个半音
          if (gapF >= 7 && Math.abs(iv) >= 1.5 && Math.abs(iv) <= 12) slides.push({ t0: r2((a + prev.i1) / FPS), t1: r2((a + nt.i0) / FPS), semitones: r1(iv), ms: Math.round(gapF / FPS * 1000) });
        }
      });
      // 句头从下面滑上来 / 句尾往下掉
      var first = local[0], lastN = local[local.length - 1];
      if (first.i0 >= 4) {
        var rise = first.midi - Math.min(m[0], m[1], m[2]);
        // 句头从下面滑上来：0.8–4 个半音、0.3 秒以内。再大再慢的是一次正常的音程进行，不是装饰
        if (rise >= 0.8 && rise <= 4 && first.i0 <= 26) scoops.push({ t: r2(a / FPS), cents: Math.round(rise * 100), ms: Math.round(first.i0 / FPS * 1000) });
      }
      if (len - lastN.i1 >= 5) {
        var drop = Math.min(m[len - 1], m[len - 2], m[len - 3]) - lastN.midi;
        if (drop <= -1 && drop >= -5) falls.push({ t: r2((a + lastN.i1) / FPS), cents: Math.round(drop * 100), ms: Math.round((len - lastN.i1) / FPS * 1000) });
      }
    });
    return { notes: notes, slides: slides, scoops: scoops, falls: falls, flips: flips, runs: runs };
  }

  // ---------- 4. 颤音 ----------

  /** 一个音符里的音高起伏是不是颤音：去掉走向后，在 4–8.5 Hz 找最强的周期 */
  function vibratoOfNote(P, note) {
    var len = note.f1 - note.f0;
    if (len < 24) return null;                       // 不到 0.28 秒，量不出两个周期
    var r = new Float64Array(len), i, sx = 0, sy = 0, sxx = 0, sxy = 0, cnt = 0;
    for (i = 0; i < len; i++) {
      var v = P.midi[note.f0 + i];
      if (isNaN(v)) continue;
      sx += i; sy += v; sxx += i * i; sxy += i * v; cnt++;
    }
    if (cnt < 20) return null;
    var slope = (cnt * sxy - sx * sy) / (cnt * sxx - sx * sx || 1), icpt = (sy - slope * sx) / cnt, varr = 0;
    for (i = 0; i < len; i++) {
      var v2 = P.midi[note.f0 + i];
      r[i] = isNaN(v2) ? 0 : (v2 - (icpt + slope * i)) * 100;
      varr += r[i] * r[i];
    }
    varr /= len;
    if (varr < 60) return null;                      // 起伏的均方根不到 8 音分
    var best = 0, bf = 0;
    for (var f = 3.5; f <= 9; f += 0.25) {
      var re = 0, im = 0, w = 2 * Math.PI * f / FPS;
      for (i = 0; i < len; i++) { var win = 0.5 - 0.5 * Math.cos(2 * Math.PI * (i + 0.5) / len); re += r[i] * win * Math.cos(w * i); im -= r[i] * win * Math.sin(w * i); }
      var p = (re * re + im * im);
      if (p > best) { best = p; bf = f; }
    }
    var amp = 2 * Math.sqrt(best) / (0.5 * len);     // Hann 窗的相干增益是 0.5
    var periodic = (amp * amp / 2) / varr;
    if (bf < 4 || bf > 8.5 || amp < 18 || periodic < 0.45 || bf * len / FPS < 2) return null;
    return { rate: r1(bf), extent: Math.round(amp), periodic: r2(periodic) };
  }

  function vibrato(P, N) {
    var held = 0, with_ = 0, rates = [], extents = [], ex = [];
    N.notes.forEach(function (note) {
      var dur = note.t1 - note.t0;
      if (dur < 0.28) return;
      held += dur;
      var v = vibratoOfNote(P, note);
      note.vibrato = v;
      if (!v) return;
      with_ += dur; rates.push(v.rate); extents.push(v.extent);
      ex.push({ t0: r2(note.t0), t1: r2(note.t1), rate: v.rate, extent: v.extent, midi: r1(note.midi), score: v.extent * dur });
    });
    ex.sort(function (a, b) { return b.score - a.score; });
    return {
      held: r1(held), share: held > 0 ? r2(with_ / held) : 0, count: rates.length,
      rate: rates.length ? r1(median(rates)) : 0, extent: extents.length ? Math.round(median(extents)) : 0,
      examples: ex.slice(0, 6).map(function (e) { delete e.score; return e; })
    };
  }

  // ---------- 5. 音域 ----------

  function rangeOf(N, sections) {
    var w = [], total = 0;
    N.notes.forEach(function (nt) { var d = nt.t1 - nt.t0; if (d >= 0.1) { w.push({ m: nt.midi, d: d, t: nt.t0 }); total += d; } });
    if (!w.length) return null;
    w.sort(function (a, b) { return a.m - b.m; });
    function at(p) { var acc = 0; for (var i = 0; i < w.length; i++) { acc += w[i].d; if (acc >= p * total) return w[i].m; } return w[w.length - 1].m; }
    // 最高 / 最低：这个音高附近（1.5 个半音以内）前后加起来要唱够 0.5 秒才算，
    // 免得被一两个读错的音（倍周期、漏进来的伴奏）带跑。报的时间是其中最长的那一个音
    var held = N.notes.filter(function (nt) { return nt.t1 - nt.t0 >= 0.12; }).sort(function (x, y) { return x.midi - y.midi; });
    if (!held.length) held = N.notes.slice().sort(function (x, y) { return x.midi - y.midi; });
    function extreme(fromTop) {
      var list = fromTop ? held.slice().reverse() : held;
      for (var i = 0; i < list.length; i++) {
        var sum = 0, longest = list[i];
        for (var j = i; j < list.length && Math.abs(list[j].midi - list[i].midi) <= 1.5; j++) {
          sum += list[j].t1 - list[j].t0;
          if (Math.abs(list[j].midi - list[i].midi) <= 0.6 && list[j].t1 - list[j].t0 > longest.t1 - longest.t0) longest = list[j];
        }
        if (sum >= 0.5) return longest;
      }
      return list[list.length >> 1];
    }
    var hi = extreme(true), lo = extreme(false);
    // 调音：音符的音高离十二平均律的格子差多少（圆周平均）
    var cx = 0, cy = 0;
    w.forEach(function (x) { var ph = 2 * Math.PI * (x.m - Math.floor(x.m)); cx += Math.cos(ph) * x.d; cy += Math.sin(ph) * x.d; });
    var offset = Math.atan2(cy, cx) / (2 * Math.PI);
    var inTune = 0;
    w.forEach(function (x) { var dev = x.m - offset - Math.round(x.m - offset); if (Math.abs(dev) <= 0.25) inTune += x.d; });
    // 中心音：唱得最久的那一个半音（四舍五入到半音），hold 是它占这一段音符总时值的比例。
    // 旋律在几个音之间走的唱法 hold 一般不到四成；一直钉在一个音上念唱的能到六七成
    function centreOf(list) {
      var hist = {}, sum = 0, best = null;
      list.forEach(function (x) { var k = Math.round(x.m); hist[k] = (hist[k] || 0) + x.d; sum += x.d; });
      Object.keys(hist).forEach(function (k) { if (best === null || hist[k] > hist[best]) best = k; });
      return best === null || !(sum > 0) ? null : { midi: +best, hold: r2(hist[best] / sum) };
    }
    var bySection = (sections || []).map(function (s) {
      var ms = [], dur = 0, list = [];
      N.notes.forEach(function (nt) { if (nt.t0 >= s.start && nt.t0 < s.end && nt.t1 - nt.t0 >= 0.1) { ms.push(nt.midi); dur += nt.t1 - nt.t0; list.push({ m: nt.midi, d: nt.t1 - nt.t0 }); } });
      if (ms.length < 4) return null;
      var c = centreOf(list);
      return { median: r1(median(ms)), lo: r1(percentile(ms, 0.05)), hi: r1(percentile(ms, 0.95)), sung: r1(dur), centre: c ? c.midi : null, hold: c ? c.hold : null };
    });
    var cAll = centreOf(w);
    return {
      lo: r1(lo.midi), hi: r1(hi.midi), loAt: r2(lo.t0), hiAt: r2(hi.t0), hiDur: r2(hi.t1 - hi.t0),
      p5: r1(at(0.05)), p25: r1(at(0.25)), median: r1(at(0.5)), p75: r1(at(0.75)), p95: r1(at(0.95)),
      span: r1(hi.midi - lo.midi), tuning: Math.round(offset * 100), inTune: r2(inTune / total), bySection: bySection,
      centre: cAll ? cAll.midi : null, hold: cAll ? cAll.hold : null, noteSec: r1(total)
    };
  }

  // ---------- 6. 音色、气声、咬字：逐帧频谱 ----------

  var SN = 1024, SBIN = SR / SN;                      // 46 毫秒的窗，21.5 Hz 一格

  function bandSum(pw, f0, f1) {
    var a = Math.max(1, Math.round(f0 / SBIN)), b = Math.min(pw.length - 1, Math.round(f1 / SBIN)), s = 0;
    for (var i = a; i <= b; i++) s += pw[i];
    return s;
  }

  /**
   * 对每一帧做一次频谱：
   *   在唱的帧（有音高）：一次谐波和二次谐波的强度差 H1−H2、谐波与谐波之间的能量比（谐噪比）、各频段能量
   *   不在唱但有声音的帧：高频占比（齿音 / 换气的线索）
   */
  async function spectral(mid, F, P, A, share) {
    var n = F.n, fft = new core.FftPlan(SN), re = new Float64Array(SN), im = new Float64Array(SN), pw = new Float64Array(SN / 2 + 1);
    var win = new Float64Array(SN), i, t;
    for (i = 0; i < SN; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / SN);
    var h1h2 = new Float32Array(n).fill(NaN), hnr = new Float32Array(n).fill(NaN), tilt = new Float32Array(n).fill(NaN);
    var air = new Float32Array(n).fill(NaN), hf = new Float32Array(n).fill(NaN), cen = new Float32Array(n).fill(NaN);
    var gate = A.ref - 48;
    for (t = 0; t < n; t++) {
      if (F.level[t] < gate) continue;
      var off = t * HOP - SN / 2;
      for (i = 0; i < SN; i++) { var k = off + i; re[i] = k >= 0 && k < mid.length ? mid[k] * win[i] : 0; im[i] = 0; }
      fft.run(re, im, false);
      for (i = 0; i <= SN / 2; i++) pw[i] = re[i] * re[i] + im[i] * im[i];
      var total = bandSum(pw, 100, 10000);
      if (total <= 0) continue;
      var hi = bandSum(pw, 4500, 10000), num = 0;
      for (i = Math.round(100 / SBIN); i <= Math.round(10000 / SBIN); i++) num += pw[i] * i * SBIN;
      hf[t] = hi / total; cen[t] = num / total;
      if (!A.active[t]) continue;
      var f0 = hzOf(P.midi[t]);
      // 音高在动的帧谐波会糊开，只在稳住的帧上量谐波
      var steady = t > 1 && t + 2 < n && Math.abs(P.midi[t + 2] - P.midi[t - 2]) < 0.35;
      tilt[t] = db(bandSum(pw, 2500, 5000)) - db(bandSum(pw, 150, 800));
      air[t] = db(bandSum(pw, 5000, 10000)) - db(bandSum(pw, 150, 5000));
      if (!steady || f0 < 110) continue;
      var eh = 0, a1 = 0, a2 = 0, top = Math.min(5000, SR / 2 - 200);
      for (var h = 1; h * f0 < top; h++) {
        var c = h * f0 / SBIN, c0 = Math.max(1, Math.round(c) - 2), c1 = Math.min(SN / 2, Math.round(c) + 2), pk = 0, sum = 0;
        for (i = c0; i <= c1; i++) { sum += pw[i]; if (pw[i] > pk) pk = pw[i]; }
        eh += sum;
        if (h === 1) a1 = pk; else if (h === 2) a2 = pk;
      }
      var et = bandSum(pw, 0.5 * f0, top);
      if (a1 > 0 && a2 > 0) h1h2[t] = db(a1) - db(a2);
      if (et > eh && eh > 0) hnr[t] = db(eh) - db(et - eh);
      else if (eh > 0) hnr[t] = 40;
      if (t % 4000 === 3999) await tick();
    }
    return { h1h2: h1h2, hnr: hnr, tilt: tilt, air: air, hf: hf, cen: cen };
  }

  function finite(arr, mask) {
    var out = [];
    for (var i = 0; i < arr.length; i++) if (!isNaN(arr[i]) && (!mask || mask(i))) out.push(arr[i]);
    return out;
  }

  /** 音色读数的汇总：全曲，以及高音区和低音区各自的 H1−H2（真声往上顶和换假声，差别在这里） */
  function timbreOf(S, P, A, range) {
    var hn = finite(S.hnr), hh = finite(S.h1h2), tl = finite(S.tilt), ar = finite(S.air);
    if (hn.length < 80) return null;
    var out = {
      frames: hn.length,
      hnr: r1(median(hn)), hnrP25: r1(percentile(hn, 0.25)), hnrP75: r1(percentile(hn, 0.75)),
      h1h2: r1(median(hh)), tilt: r1(median(tl)), air: r1(median(ar))
    };
    if (range) {
      var hiNotes = finite(S.h1h2, function (i) { return P.midi[i] >= range.p75; }), loNotes = finite(S.h1h2, function (i) { return P.midi[i] <= range.p25; });
      var hiHnr = finite(S.hnr, function (i) { return P.midi[i] >= range.p75; }), loHnr = finite(S.hnr, function (i) { return P.midi[i] <= range.p25; });
      if (hiNotes.length >= 40 && loNotes.length >= 40) {
        out.high = { h1h2: r1(median(hiNotes)), hnr: r1(median(hiHnr)), frames: hiNotes.length };
        out.low = { h1h2: r1(median(loNotes)), hnr: r1(median(loHnr)), frames: loNotes.length };
      }
    }
    return out;
  }

  /**
   * 没有音高但有声音的片段：紧贴着乐句的是辅音（高频为主的算齿音），句与句之间较长、较轻的是换气。
   * 漏进人声轨的镲片也是这个样子，所以同时数"离任何乐句都远的地方"出现了多少，作为串音的对照
   */
  function unvoiced(F, S, A, share) {
    var n = F.n, near = new Uint8Array(n), reach = Math.round(0.12 * FPS), t, i;
    A.phrases.forEach(function (p) { for (i = Math.max(0, p.f0 - reach); i < Math.min(n, p.f1 + reach); i++) near[i] = 1; });
    var inPhrase = new Uint8Array(n);
    A.phrases.forEach(function (p) { for (i = p.f0; i < p.f1; i++) inPhrase[i] = 1; });
    var events = [], start = -1;
    function loud(t2) { return !A.active[t2] && F.level[t2] > A.ref - 42 && !isNaN(S.hf[t2]) && (!share || share[t2] >= SHARE_MIN); }
    for (t = 0; t <= n; t++) {
      if (t < n && loud(t)) { if (start < 0) start = t; }
      else if (start >= 0) {
        var len = t - start;
        if (len >= 2) {
          var hfv = [], lv = [], nearCnt = 0;
          for (i = start; i < t; i++) { hfv.push(S.hf[i]); lv.push(F.level[i]); if (near[i]) nearCnt++; }
          events.push({ f0: start, f1: t, hf: median(hfv), level: median(lv) - A.ref, near: nearCnt / len });
        }
        start = -1;
      }
    }
    var sib = [], breaths = [], far = 0, sung = 0;
    A.phrases.forEach(function (p) { sung += (p.f1 - p.f0) / FPS; });
    events.forEach(function (e) {
      var dur = (e.f1 - e.f0) / FPS;
      if (e.near < 0.5) { if (e.hf >= 0.45 && dur <= 0.3) far++; return; }
      if (e.hf >= 0.45 && dur >= 0.03 && dur <= 0.3) sib.push({ t: r2(e.f0 / FPS), ms: Math.round(dur * 1000), level: r1(e.level) });
    });
    // 换气：乐句开始前 0.6 秒以内、长 0.12–0.8 秒、没有音高、电平比演唱低 12 dB 以上的一段
    A.phrases.forEach(function (p, k) {
      if (k === 0 && p.f0 < FPS) return;
      var w0 = Math.max(0, p.f0 - Math.round(0.6 * FPS)), best = null, run = 0;
      for (t = w0; t <= p.f0; t++) {
        var ok = t < p.f0 && !A.active[t] && F.level[t] > A.ref - 45 && F.level[t] < A.ref - 12 && !isNaN(S.hf[t]) && S.hf[t] < 0.6 && (!share || share[t] >= SHARE_MIN);
        if (ok) run++;
        else { if (run >= Math.round(0.12 * FPS) && run <= Math.round(0.8 * FPS)) best = { f0: t - run, f1: t }; run = 0; }
      }
      if (best) {
        var lv = 0;
        for (i = best.f0; i < best.f1; i++) lv += F.level[i];
        breaths.push({ t0: r2(best.f0 / FPS), t1: r2(best.f1 / FPS), level: r1(lv / (best.f1 - best.f0) - A.ref) });
      }
    });
    var farSeconds = 0;
    for (t = 0; t < n; t++) if (!near[t]) farSeconds += 1 / FPS;
    return {
      sibilants: sib, sibRate: sung > 0 ? r2(sib.length / sung) : 0,
      sibLevel: sib.length ? r1(median(sib.map(function (x) { return x.level; }))) : null,
      // 对照：离乐句远的地方每秒冒出多少个同样的高频短声（那一定不是咬字）
      farRate: farSeconds > 5 ? r2(far / farSeconds) : null,
      breaths: breaths, breathShare: A.phrases.length > 1 ? r2(breaths.length / (A.phrases.length - 1)) : 0
    };
  }

  // ---------- 7. 声像宽度、和声 ----------

  function widthOf(F, A, N, sections) {
    function ratio(sel) {
      var em = 0, es = 0, c = 0;
      for (var t = 0; t < F.n; t++) if (sel(t)) { em += Math.pow(10, F.level[t] / 10); es += Math.pow(10, F.side[t] / 10); c++; }
      return c >= 40 && em > 0 ? r1(db(es) - db(em)) : null;
    }
    var inNote = new Uint8Array(F.n);
    N.notes.forEach(function (nt) { for (var i = nt.f0; i < nt.f1; i++) inNote[i] = 1; });
    return {
      overall: ratio(function (t) { return A.active[t]; }),
      notes: ratio(function (t) { return inNote[t]; }),
      bySection: (sections || []).map(function (s) {
        var a = Math.round(s.start * FPS), b = Math.round(s.end * FPS);
        return ratio(function (t) { return t >= a && t < b && A.active[t]; });
      })
    };
  }

  /**
   * 第二条音高：在稳住的音符上，把主旋律的各次谐波抹掉，看剩下的频谱里有没有另一组成列的谐波，
   * 强度够得上主旋律的四成、离主旋律 2.5–9.5 个半音。漏进来的伴奏一般比主唱低 12 dB 以上，过不了这道线
   */
  async function harmony(mid, F, P, N) {
    var HN = 2048, hb = SR / HN, fft = new core.FftPlan(HN), re = new Float64Array(HN), im = new Float64Array(HN), mg = new Float64Array(HN / 2 + 1);
    var win = new Float64Array(HN), i;
    for (i = 0; i < HN; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / HN);
    function comb(f) {
      var s = 0;
      for (var h = 1; h <= 6; h++) {
        var c = h * f / hb, k = Math.round(c);
        if (k + 1 > HN / 2) break;
        s += Math.max(mg[k - 1], mg[k], mg[k + 1]) / Math.sqrt(h);
      }
      return s;
    }
    var found = [], checked = 0, withSecond = 0, count = 0;
    for (var q = 0; q < N.notes.length; q++) {
      var note = N.notes[q], len = note.f1 - note.f0;
      if (len < 12) continue;
      var hits = [], frames = 0;
      for (var t = note.f0 + 3; t < note.f1 - 3; t += 3) {
        if (isNaN(P.midi[t])) continue;
        var f0 = hzOf(P.midi[t]), off = t * HOP - HN / 2;
        for (i = 0; i < HN; i++) { var k2 = off + i; re[i] = k2 >= 0 && k2 < mid.length ? mid[k2] * win[i] : 0; im[i] = 0; }
        fft.run(re, im, false);
        for (i = 0; i <= HN / 2; i++) mg[i] = Math.sqrt(re[i] * re[i] + im[i] * im[i]);
        var s0 = comb(f0);
        if (s0 <= 0) continue;
        for (var h = 1; h * f0 < SR / 2 - 100; h++) {
          var c = Math.round(h * f0 / hb);
          for (i = Math.max(0, c - 3); i <= Math.min(HN / 2, c + 3); i++) mg[i] = 0;
        }
        var best = 0, bi = 0;
        for (var st = -9.5; st <= 9.5; st += 0.1) {
          if (Math.abs(st) < 2.5) continue;
          var sc = comb(f0 * Math.pow(2, st / 12));
          if (sc > best) { best = sc; bi = st; }
        }
        frames++;
        if (best / s0 >= 0.4) hits.push(bi);
      }
      if (frames < 3) continue;
      checked += len / FPS; count++;
      if (hits.length / frames >= 0.6) {
        var iv = median(hits), spread = percentile(hits, 0.8) - percentile(hits, 0.2);
        if (spread <= 1.2) {
          withSecond += len / FPS;
          found.push({ t0: r2(note.t0), t1: r2(note.t1), interval: r1(iv), midi: r1(note.midi) });
        }
      }
      if (q % 60 === 59) await tick();
    }
    var ivs = found.map(function (x) { return Math.round(x.interval); }), hist = {};
    ivs.forEach(function (v) { hist[v] = (hist[v] || 0) + 1; });
    return { checked: r1(checked), notes: count, share: checked > 0 ? r2(withSecond / checked) : 0, intervals: hist, examples: found };
  }

  // ---------- 8. 句尾的拖尾：混响与延迟 ----------

  /**
   * 一句唱完、后面至少 0.6 秒没有新的乐句时，看人声轨（300–4000 Hz）的电平怎么落下去：
   *   落 10 dB、20 dB 各用多久；按 −5 到 −25 dB 之间的斜率推出衰减 60 dB 的时间
   *   落下去的途中有没有再鼓起来的包（延迟的回声），离句尾最后一个音节多远
   * 同时记下拖尾期间人声轨占混音的比例：贴近"没人唱时的底"说明量到的可能只是漏进来的伴奏
   */
  function tails(F, A, band, share, P) {
    var n = F.n, out = [], floorShare = null, i, t;
    if (share) {
      var far = [], near = new Uint8Array(n), reach = Math.round(1.5 * FPS);
      A.phrases.forEach(function (p) { for (i = Math.max(0, p.f0 - reach); i < Math.min(n, p.f1 + reach); i++) near[i] = 1; });
      for (t = 0; t < n; t++) if (!near[t]) far.push(share[t]);
      if (far.length > 200) floorShare = median(far);
    }
    A.phrases.forEach(function (p, k) {
      var next = k + 1 < A.phrases.length ? A.phrases[k + 1].f0 : n;
      var room = Math.min(next - p.f1 - 4, Math.round(2.2 * FPS));
      if (room < Math.round(0.6 * FPS)) return;
      var e0 = 0, c0 = 0;
      for (t = Math.max(p.f0, p.f1 - 10); t < p.f1; t++) { e0 += band[t]; c0++; }
      if (!c0 || e0 <= 0) return;
      var l0 = db(e0 / c0), curve = new Float32Array(room), sh = [];
      for (i = 0; i < room; i++) {
        var a = 0, c = 0;
        for (t = p.f1 + i - 1; t <= p.f1 + i + 1; t++) if (t >= 0 && t < n) { a += band[t]; c++; }
        curve[i] = db(a / c) - l0;
        if (share) sh.push(share[p.f1 + i]);
      }
      function cross(level) { for (var j = 0; j < room; j++) if (curve[j] <= level) return j / FPS; return null; }
      var t5 = cross(-5), t25 = cross(-25), t10 = cross(-10), t20 = cross(-20), rt = null;
      if (t5 !== null && t25 !== null && t25 > t5) rt = (t25 - t5) * 3;
      // 回声：落到 −8 dB 以下之后又鼓起来 5 dB 以上的包
      var echo = null, low = 0, lowAt = -1;
      for (i = 2; i < room - 2; i++) {
        if (curve[i] < low) { low = curve[i]; lowAt = i; }
        if (low <= -8 && curve[i] - low >= 5 && curve[i] >= curve[i - 1] && curve[i] >= curve[i + 1] && curve[i] > -30) {
          // 回声应当还是那个音高
          var pm = P.midi[p.f1 + i], lastPitch = NaN;
          for (t = p.f1 - 1; t >= p.f0 && isNaN(lastPitch); t--) lastPitch = P.midi[t];
          echo = { delay: i / FPS, level: r1(curve[i]), pitched: !isNaN(pm) && !isNaN(lastPitch) && Math.abs(pm - lastPitch) < 1.2 };
          break;
        }
      }
      out.push({
        t: r2(p.f1 / FPS), room: r2(room / FPS), t10: t10 === null ? null : r2(t10), t20: t20 === null ? null : r2(t20), rt60: rt === null ? null : r2(rt),
        at120: r1(curve[Math.min(room - 1, Math.round(0.12 * FPS))]), at300: r1(curve[Math.min(room - 1, Math.round(0.3 * FPS))]),
        share: sh.length ? r2(median(sh.slice(0, Math.round(0.4 * FPS)))) : null, echo: echo
      });
    });
    var rts = out.filter(function (x) { return x.rt60 !== null; }).map(function (x) { return x.rt60; });
    var echoes = out.filter(function (x) { return x.echo && x.echo.pitched; });
    return {
      count: out.length, floorShare: floorShare === null ? null : Math.round(floorShare * 1000) / 1000,
      rt60: rts.length >= 4 ? r2(median(rts)) : null, rtSpread: rts.length >= 4 ? r2(percentile(rts, 0.75) - percentile(rts, 0.25)) : null, rtCount: rts.length,
      t20: out.filter(function (x) { return x.t20 !== null; }).length >= 4 ? r2(median(out.filter(function (x) { return x.t20 !== null; }).map(function (x) { return x.t20; }))) : null,
      at120: out.length ? r1(median(out.map(function (x) { return x.at120; }))) : null,
      at300: out.length ? r1(median(out.map(function (x) { return x.at300; }))) : null,
      tailShare: share && out.length ? r2(median(out.map(function (x) { return x.share; }))) : null,
      echoCount: echoes.length, echoDelay: echoes.length >= 3 ? r2(median(echoes.map(function (x) { return x.echo.delay; }))) : null,
      echoSpread: echoes.length >= 3 ? r2(percentile(echoes.map(function (x) { return x.echo.delay; }), 0.75) - percentile(echoes.map(function (x) { return x.echo.delay; }), 0.25)) : null,
      examples: out
    };
  }

  /**
   * @param {{vocals: Float32Array[], mix?: Float32Array[]}} input 22.05 kHz 的人声轨和原混音（各是左右声道）
   * @param {{sections?: Array, beats?: number[], bpm?: number}} ctx
   */
  async function analyze(input, ctx, onProgress) {
    ctx = ctx || {};
    var L = input.vocals[0], R = input.vocals[1] || L, n = L.length;
    var mid = new Float32Array(n), side = new Float32Array(n);
    for (var i = 0; i < n; i++) { mid[i] = (L[i] + R[i]) / 2; side[i] = (L[i] - R[i]) / 2; }
    var F = await frames(mid, side, function (p) { if (onProgress) onProgress(0.7 * p); });
    // 人声轨在混音里占多少（300–4000 Hz）。没给混音（只有一条人声轨）就不设这道门
    var share = null;
    if (input.mix) {
      var ML = input.mix[0], MR = input.mix[1] || ML, mm = new Float32Array(n);
      for (var q = 0; q < n; q++) mm[q] = (ML[q] + MR[q]) / 2;
      var ev = bandEnergy(mid, F.n), em = bandEnergy(mm, F.n);
      share = new Float32Array(F.n);
      for (q = 0; q < F.n; q++) share[q] = em[q] > 1e-12 ? Math.min(1, ev[q] / em[q]) : 0;
    }
    var P = track(F);
    var prior = priorOf(F, P);
    if (prior) P = track(F, prior);
    var A = activity(F, P, share);
    var N = notesOf(F, P, A);
    var V = vibrato(P, N);
    var range = rangeOf(N, ctx.sections);
    if (onProgress) onProgress(0.75);
    var S = await spectral(mid, F, P, A, share);
    if (onProgress) onProgress(0.88);
    var timbre = timbreOf(S, P, A, range);
    var U = unvoiced(F, S, A, share);
    var width = widthOf(F, A, N, ctx.sections);
    var H = await harmony(mid, F, P, N);
    var band = bandEnergy(mid, F.n);
    var TL = tails(F, A, band, share, P);
    if (onProgress) onProgress(1);
    var sung = 0;
    A.phrases.forEach(function (p) { sung += (p.f1 - p.f0) / FPS; });
    return {
      fps: FPS, duration: n / SR,
      activity: {
        share: r2(A.share), sung: r1(sung), ref: r1(A.ref),
        first: A.phrases.length ? r2(A.phrases[0].f0 / FPS) : null,
        last: A.phrases.length ? r2(A.phrases[A.phrases.length - 1].f1 / FPS) : null,
        phrases: A.phrases.map(function (p) { return { t0: r2(p.f0 / FPS), t1: r2(p.f1 / FPS) }; })
      },
      range: range, vibrato: V, timbre: timbre, diction: U, width: width, harmony: H, tails: TL,
      glide: { slides: N.slides, scoops: N.scoops, falls: N.falls, flips: N.flips, notes: N.notes.length, runs: N.runs.length },
      notes: N.notes.map(function (nt) { return { t0: r2(nt.t0), t1: r2(nt.t1), midi: r2(nt.midi) }; }),
      _track: { midi: P.midi, conf: P.conf, level: F.level, side: F.side, active: A.active, share: share }
    };
  }

  var api = { analyze: analyze, noteName: noteName, hzOf: hzOf, FPS: FPS, _internals: { frames: frames, track: track, activity: activity, notesOf: notesOf, vibratoOfNote: vibratoOfNote, rangeOf: rangeOf } };
  T.voice = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
