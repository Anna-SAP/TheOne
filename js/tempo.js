/*
 * 速度的多假设验证与稳定性判定（Song2Prompt）。
 *
 * 为什么要有这一层：估速度的老办法是看“隔多久重复一次”（自相关）。trap 里常见的 3+3+2 底鼓，
 * 相邻两下正好隔三个八分音符，自相关就在“三个八分音符”这个间隔上冒出一个大峰，速度被读成真实速度的 2/3
 * （160 BPM 读成 107）。但“隔这么久常常又来一下”不等于“全曲能按这个间隔铺一张对得齐的网格”：
 * 3+3+2 每小节重新起头，按三个八分音符铺的网格到下一小节就错位了。
 *
 * 所以这里换一个问法：把候选速度的网格从头铺到尾，音头是不是都落在格线上。
 * 具体的量法是分窗的傅里叶系数——每 10 秒一窗，把起音包络和周期为 P 的复指数相乘再求和，
 * 除以包络的总和：所有起音都落在同一组等间隔格线上是 1，位置和这组格线无关是 0。
 * 取各窗的中位数，叫它“对齐度”。它只在整窗里相位一致时才高，局部的间隔重复骗不了它。
 *
 * 模型分三步：
 *   1. 脉冲：全曲对齐度最高的那一层等间隔脉冲（通常是八分或十六分音符）。DAW 网格上做出来的歌，这一层很清楚。
 *   2. 分组：这层脉冲是两个一组、三个一组还是四个一组地带重音——分别看脉冲周期的 2、3、4、6、8 倍处的对齐度。
 *   3. 候选：老办法给出的速度，连同它的 1/2、2/3、3/4、4/3、3/2、2 倍，逐个检验——
 *      (a) 它的一拍是不是脉冲的整数倍；(b) 按它数拍，拍点（或两拍、四拍一组）上有没有对得齐的重音；
 *      (c) 底鼓、踩镲各自的音头落不落在它的细分格上；(d) 和弦循环是不是整数个小节；(e) 有音高的音头间隔是不是它的二分细分。
 *      (a)(b) 过不了的候选没有网格支撑，不能当选。差一倍的两个候选（160 和 80）是同一张网格的两种数法，
 *      这里不替它们分高下，交给 listen.js 按鼓型和和声节奏定主值，另一种数法原样列出来。
 *
 * 稳定性：脉冲那一层在每一窗里的实际频率连成一条曲线（速度曲线）。
 *   - 各窗几乎一样（变异系数很小）、整首歌能用一张固定间隔的网格对齐：速度固定；
 *   - 每一窗里脉冲都清楚，但频率在系统性地变：真实的速度漂移（现场演奏、渐快渐慢）；
 *   - 脉冲本身就不清楚：读不准，只能说置信度低，不能把它说成自由速度。
 *
 * 全部是纯函数，输入是起音包络（Float32Array）和帧率，不依赖浏览器。
 */
(function (root) {
  'use strict';

  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
  function percentile(arr, p) {
    if (!arr.length) return 0;
    var a = Array.prototype.slice.call(arr).sort(function (x, y) { return x - y; });
    return a[Math.min(a.length - 1, Math.max(0, Math.floor(p * (a.length - 1) + 0.5)))];
  }
  function median(arr) { return percentile(arr, 0.5); }
  function r3(x) { return Math.round(x * 1000) / 1000; }
  function r2(x) { return Math.round(x * 100) / 100; }
  function r1(x) { return Math.round(x * 10) / 10; }

  // ---------- 小工具：FFT、包络、分窗谱 ----------

  /** 原地基 2 FFT（长度必须是 2 的幂） */
  function fft(re, im) {
    var n = re.length, i, j, k, len;
    for (i = 1, j = 0; i < n; i++) {
      var bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { var tr = re[i]; re[i] = re[j]; re[j] = tr; var ti = im[i]; im[i] = im[j]; im[j] = ti; }
    }
    for (len = 2; len <= n; len <<= 1) {
      var ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang), half = len >> 1;
      for (i = 0; i < n; i += len) {
        var cr = 1, ci = 0;
        for (k = 0; k < half; k++) {
          var a = i + k, b = a + half;
          var xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
          re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
          var nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
        }
      }
    }
  }

  /** 起音包络只留“冒出来”的部分：减去前后 0.4 秒的平均，负的归零。持续的铺底、混响尾巴不算音头 */
  function peakEnv(x, fps) {
    var n = x.length, w = Math.max(1, Math.round(fps * 0.4)), pre = new Float64Array(n + 1), e = new Float32Array(n);
    for (var i = 0; i < n; i++) pre[i + 1] = pre[i] + x[i];
    for (var t = 0; t < n; t++) {
      var a = Math.max(0, t - w), b = Math.min(n, t + w + 1), v = x[t] - (pre[b] - pre[a]) / (b - a);
      e[t] = v > 0 ? v : 0;
    }
    return e;
  }

  var WIN_SEC = 10, HOP_SEC = 2.5, NFFT = 4096;
  var hannCache = {};
  function hann(n) {
    if (!hannCache[n]) {
      var w = new Float32Array(n);
      for (var i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * (i + 0.5) / n);
      hannCache[n] = w;
    }
    return hannCache[n];
  }

  /** 分窗的起点（帧）。不足一窗的短片段只给一个窗 */
  function windowStarts(n, fps, winSec, hopSec) {
    var W = Math.min(n, Math.round((winSec || WIN_SEC) * fps)), H = Math.max(1, Math.round((hopSec || HOP_SEC) * fps)), out = [];
    for (var a = 0; a + W <= n; a += H) out.push(a);
    if (!out.length && n > 0) out.push(0);
    return { W: W, H: H, starts: out };
  }

  /**
   * 分窗的归一化傅里叶谱。mag[w][k] = |Σ e(t)·汉宁(t)·exp(−2πi·k·t/NFFT)| / Σ e(t)·汉宁(t)，在 0–1 之间。
   * sum[w] 是分母（这一窗里有多少起音能量），太小的窗（静音）不参与后面的统计。
   */
  function spectra(e, fps, opts) {
    var ws = windowStarts(e.length, fps, opts && opts.winSec, opts && opts.hopSec), W = ws.W, win = hann(W);
    var nfft = (opts && opts.nfft) || NFFT;
    while (nfft < 2 * W) nfft *= 2;
    var mags = [], sums = [], re = new Float64Array(nfft), im = new Float64Array(nfft), half = nfft >> 1;
    ws.starts.forEach(function (a) {
      var s = 0, i;
      for (i = 0; i < W; i++) { var v = e[a + i] * win[i]; re[i] = v; s += v; }
      for (i = W; i < nfft; i++) re[i] = 0;
      im.fill(0);
      fft(re, im);
      var m = new Float32Array(half);
      if (s > 0) for (i = 0; i < half; i++) m[i] = Math.sqrt(re[i] * re[i] + im[i] * im[i]) / s;
      mags.push(m); sums.push(s);
    });
    var ref = median(sums) || 0, active = sums.map(function (s) { return s > 0 && s >= 0.1 * ref; });
    return { fps: fps, W: W, H: ws.H, starts: ws.starts, nfft: nfft, df: fps / nfft, mag: mags, sum: sums, active: active };
  }

  /** 第 w 窗在频率 f（Hz）处的读数：取最近的两个频点里大的那个（窗的主瓣有 ±0.2 Hz，足够宽） */
  function magAt(S, w, f) {
    var x = f / S.df, k = Math.floor(x), m = S.mag[w];
    if (k < 1 || k + 1 >= m.length) return 0;
    return Math.max(m[k], m[k + 1]);
  }

  /**
   * 各窗的中位读数。scale 给了就按每一窗自己的速度比例读（scale[w]·f）：
   * 速度在漂的歌里，固定频率上的读数会被抹平，要跟着脉冲走才读得到
   */
  function level(S, f, scale, mask) {
    var v = [], on = mask || S.active;
    for (var w = 0; w < S.mag.length; w++) if (on[w]) v.push(magAt(S, w, scale ? f * scale[w] : f));
    return v.length ? median(v) : 0;
  }

  /** 任意一路包络在指定频率上的对齐度（不做整张谱，直接求和）。和 spectra 用同样的窗 */
  function levelOf(e, S, f, scale, mask) {
    var W = S.W, win = hann(W), v = [], on = mask || S.active;
    for (var w = 0; w < S.starts.length; w++) {
      if (!on[w]) continue;
      var a = S.starts[w], om = 2 * Math.PI * (scale ? f * scale[w] : f) / S.fps;
      var cr = 1, ci = 0, dr = Math.cos(om), di = Math.sin(om), sr = 0, si = 0, s = 0;
      for (var i = 0; i < W; i++) {
        var x = e[a + i] * win[i];
        sr += x * cr; si += x * ci; s += x;
        var nr = cr * dr - ci * di; ci = cr * di + ci * dr; cr = nr;
      }
      v.push(s > 0 ? Math.sqrt(sr * sr + si * si) / s : 0);
    }
    return v.length ? median(v) : 0;
  }

  // ---------- 脉冲：最整齐的那一层，以及它在每一窗里的实际频率 ----------

  var F_LO = 1.0, F_HI = 12;      // 找脉冲的范围：周期 83 毫秒到 1 秒

  /** 各窗中位谱（固定频率），以及它的“底噪”：频率和任何网格都无关时读数大概有多高 */
  function medianSpectrum(S) {
    var n = S.mag.length ? S.mag[0].length : 0, G = new Float32Array(n), col = [];
    for (var k = 0; k < n; k++) {
      col.length = 0;
      for (var w = 0; w < S.mag.length; w++) if (S.active[w]) col.push(S.mag[w][k]);
      G[k] = col.length ? median(col) : 0;
    }
    return G;
  }

  /**
   * 每一窗里脉冲的实际频率：在上一窗的频率附近（每一步最多变 6%）找峰，用动态规划连成一条最顺的线。
   * 返回每窗的频率（抛物线插值到频点之间）、该处的读数，以及整条线的强度（各窗读数的中位）
   */
  function ridge(S, fLo, fHi) {
    var k0 = Math.max(2, Math.floor(fLo / S.df)), k1 = Math.min(S.mag[0].length - 2, Math.ceil(fHi / S.df)), nS = k1 - k0 + 1, nW = S.mag.length;
    if (nS < 3 || !nW) return null;
    var score = new Float64Array(nS), next = new Float64Array(nS), back = [], STEP = 0.06, PEN = 4;
    var w, s, first = true;
    for (w = 0; w < nW; w++) {
      var m = S.mag[w], act = S.active[w];
      if (first) { for (s = 0; s < nS; s++) score[s] = act ? m[k0 + s] : 0; back.push(null); first = false; continue; }
      var bk = new Int32Array(nS);
      for (s = 0; s < nS; s++) {
        var k = k0 + s, reach = Math.max(1, Math.round(STEP * k)), lo = Math.max(0, s - reach), hi = Math.min(nS - 1, s + reach), best = -Infinity, bi = s;
        for (var p = lo; p <= hi; p++) {
          var v = score[p] - PEN * Math.abs(p - s) / k;
          if (v > best) { best = v; bi = p; }
        }
        next[s] = best + (act ? m[k] : 0); bk[s] = bi;
      }
      back.push(bk); score.set(next);
    }
    var end = 0;
    for (s = 1; s < nS; s++) if (score[s] > score[end]) end = s;
    var path = new Array(nW);
    path[nW - 1] = end;
    for (w = nW - 1; w > 0; w--) path[w - 1] = back[w][path[w]];
    var f = new Array(nW), v2 = new Array(nW);
    for (w = 0; w < nW; w++) {
      var kk = k0 + path[w], mm = S.mag[w], y0 = mm[kk - 1], y1 = mm[kk], y2 = mm[kk + 1], den = y0 - 2 * y1 + y2;
      var fr = den < 0 ? clamp(0.5 * (y0 - y2) / den, -0.5, 0.5) : 0;
      f[w] = (kk + fr) * S.df; v2[w] = y1;
    }
    var act2 = v2.filter(function (_, i) { return S.active[i]; });
    return { f: f, v: v2, strength: act2.length ? median(act2) : 0 };
  }

  /**
   * 整首歌只用一张固定间隔的网格去对：在 f0 附近细扫，找不分窗的傅里叶系数最大的频率。
   * coh：全曲对齐度（整首歌的起音有多少落在同一组格线上）；一张网格对不齐全曲（速度在变）时它远小于分窗的对齐度
   */
  function globalFit(e, fps, f0, span) {
    var n = e.length, dur = n / fps, sum = 0, i;
    for (i = 0; i < n; i++) sum += e[i];
    if (!(sum > 0) || !(f0 > 0)) return { f: f0, coh: 0, phase: 0 };
    function at(f) {
      var om = 2 * Math.PI * f / fps, cr = 1, ci = 0, dr = Math.cos(om), di = Math.sin(om), sr = 0, si = 0;
      for (var t = 0; t < n; t++) {
        var x = e[t];
        if (x) { sr += x * cr; si += x * ci; }
        var nr = cr * dr - ci * di; ci = cr * di + ci * dr; cr = nr;
        // 递推的舍入误差每隔一段清一次
        if ((t & 4095) === 4095) { cr = Math.cos(om * (t + 1)); ci = Math.sin(om * (t + 1)); }
      }
      return [Math.sqrt(sr * sr + si * si) / sum, Math.atan2(-si, sr)];
    }
    // 主瓣宽度约 1/时长：先按 1/(4·时长) 的步子扫 ±span，再在最大的那一格附近细扫
    var step = 1 / (4 * dur), half = Math.max(2, Math.ceil(f0 * (span || 0.01) / step)), best = { f: f0, coh: -1, phase: 0 };
    half = Math.min(half, 240);
    for (i = -half; i <= half; i++) {
      var f = f0 + i * step, r = at(f);
      if (r[0] > best.coh) best = { f: f, coh: r[0], phase: r[1] };
    }
    for (i = -8; i <= 8; i++) {
      var f2 = best.f + i * step / 8, r2v = at(f2);
      if (r2v[0] > best.coh) best = { f: f2, coh: r2v[0], phase: r2v[1] };
    }
    return best;
  }

  // ---------- 和弦循环的周期（不靠拍子） ----------

  /**
   * 和声隔多久原样回来一次：把色度序列和它自己错开 L 秒比（逐帧余弦相似度的平均），
   * 相似度的峰就是循环的周期和它的整数倍。取“够高的峰里最短的那个”。
   * 这是独立于拍子的一条证据：候选速度的小节长度应当能整除它
   * @returns {{sec:number, strength:number, contrast:number}|null}
   */
  function loopPeriod(chroma, n, fps, opts) {
    var minSec = (opts && opts.minSec) || 1.2, maxSec = Math.min((opts && opts.maxSec) || 20, n / fps / 3);
    if (!(maxSec > minSec + 1)) return null;
    // 先按 0.25 秒左右平滑、每帧归一；能量很低的帧不参与
    var R = Math.max(1, Math.round(fps * 0.12)), c = new Float32Array(n * 12), ok = new Uint8Array(n), en = new Float32Array(n), i, k, t;
    for (t = 0; t < n; t++) { var s0 = 0; for (k = 0; k < 12; k++) s0 += chroma[t * 12 + k]; en[t] = s0; }
    var ref = percentile(en, 0.6) || 1;
    for (t = 0; t < n; t++) {
      var a = Math.max(0, t - R), b = Math.min(n - 1, t + R), nn = 0, es = 0;
      for (k = 0; k < 12; k++) {
        var v = 0;
        for (i = a; i <= b; i++) v += chroma[i * 12 + k];
        c[t * 12 + k] = v; nn += v * v; es += v;
      }
      if (es / (b - a + 1) >= 0.1 * ref && nn > 0) { ok[t] = 1; nn = Math.sqrt(nn); for (k = 0; k < 12; k++) c[t * 12 + k] /= nn; }
    }
    var l0 = Math.round(minSec * fps), l1 = Math.round(maxSec * fps), sim = new Float32Array(l1 + 2);
    for (var L = l0 - 1; L <= l1 + 1; L++) {
      var sum = 0, cnt = 0;
      for (t = 0; t + L < n; t += 2) {
        if (!ok[t] || !ok[t + L]) continue;
        var d = 0, p = t * 12, q = (t + L) * 12;
        for (k = 0; k < 12; k++) d += c[p + k] * c[q + k];
        sum += d; cnt++;
      }
      sim[L] = cnt >= 0.25 * (n - L) / 2 ? sum / cnt : 0;
    }
    var vals = [];
    for (L = l0; L <= l1; L++) if (sim[L] > 0) vals.push(sim[L]);
    if (vals.length < 20) return null;
    var base = median(vals), top = percentile(vals, 1), contrast = top - base;
    if (contrast < 0.04) return null;
    for (L = l0; L <= l1; L++) {
      if (sim[L] < base + 0.8 * contrast || sim[L] < sim[L - 1] || sim[L] < sim[L + 1]) continue;
      var y0 = sim[L - 1], y1 = sim[L], y2 = sim[L + 1], den = y0 - 2 * y1 + y2, fr = den < 0 ? clamp(0.5 * (y0 - y2) / den, -0.5, 0.5) : 0;
      return { sec: (L + fr) / fps, strength: r2(y1), contrast: r2(contrast) };
    }
    return null;
  }

  // ---------- 主流程 ----------

  var BEAT_LO = 0.5, BEAT_HI = 3.6;   // 能当“拍”的那几层：30–216 BPM
  var GROUPS = [2, 3, 4, 6, 8];       // 脉冲几个一组：分别看这几种分组的对齐度

  /**
   * @param {object} lanes  { onset, kick, snare, hat, pitched }（Float32Array，同一个帧率；除 onset 外都可以没有）
   * @param {number} fps
   * @param {object} opts   { bpms: 老办法给出的候选速度（BPM，第一个是原来会选的那个）, loopSec: 和弦循环的周期（秒，没有就不给）,
   *                          minBpm, maxBpm: 候选的范围 }
   * @returns {{pulse, groups, candidates, stability, curve, ...}} 见各字段旁的说明
   */
  function analyze(lanes, fps, opts) {
    opts = opts || {};
    var e = peakEnv(lanes.onset, fps), S = spectra(e, fps), nAct = S.active.filter(Boolean).length;
    var out = { pulse: null, groups: null, pitched: null, candidates: [], stability: null, curve: [], windows: nAct, winSec: r1(S.W / fps), hopSec: r1(S.H / fps) };
    if (nAct < 2) return out;

    // 1. 脉冲：对齐度最高的那一层。先沿着它在每一窗里跟一遍（速度在漂的歌只有这条线读得到）
    var G = medianSpectrum(S), kHi = Math.min(G.length - 2, Math.floor(F_HI / S.df)), k, body = [];
    for (k = Math.ceil(0.5 / S.df); k <= kHi; k++) body.push(G[k]);
    var floor = percentile(body, 0.25);
    var R = ridge(S, F_LO, F_HI);
    if (!R) return out;
    var clearAt = Math.max(2 * floor, 0.08, 0.35 * R.strength), clear = [];
    for (var w = 0; w < S.starts.length; w++) clear.push(S.active[w] && R.v[w] >= clearAt);
    var actF = R.f.filter(function (_, i) { return clear[i]; });
    if (actF.length < 2) return out;
    var fRef = median(actF), scale = R.f.map(function (f, i) { return clear[i] ? f / fRef : 1; });
    var spread = (percentile(actF, 0.95) - percentile(actF, 0.05)) / fRef;
    var cv = 1.4826 * median(actF.map(function (f) { return Math.abs(f - fRef); })) / fRef;
    var steps = [];
    for (w = 1; w < R.f.length; w++) if (clear[w] && clear[w - 1]) steps.push(Math.abs(Math.log(R.f[w] / R.f[w - 1])));
    var jump = steps.length ? median(steps) : 0;
    // 一张固定间隔的网格能不能对齐全曲：全曲（不分窗）的对齐度和分窗的对齐度之比
    var cRidge = level(S, fRef, scale), gf = globalFit(e, fps, fRef, 0.012);
    var rigid = cRidge > 0 ? gf.coh / cRidge : 0;
    var pulseClear = cRidge >= Math.max(0.2, 3 * floor);
    var fixed = pulseClear && (rigid >= 0.6 || (cv <= 0.004 && spread <= 0.015));
    var fPulse = fRef;
    if (fixed && rigid >= 0.6) { fPulse = gf.f; scale = null; }
    var envs = {};
    function laneEnv(name) { return envs[name] || (envs[name] = peakEnv(lanes[name], fps)); }
    function L(f) { return f >= 0.3 && f <= F_HI ? level(S, f, scale) : 0; }
    function LL(lane, f) { return lanes[lane] && f >= 0.3 && f <= F_HI ? levelOf(laneEnv(lane), S, f, scale) : 0; }
    var thr = Math.max(2 * floor, 0.08);
    out.pulse = { hz: fPulse, period: 1 / fPulse, coherence: r2(L(fPulse)), floor: r2(floor), global: r2(gf.coh) };
    out.threshold = r2(thr);
    var groups = {};
    GROUPS.forEach(function (g) { groups[g] = r2(L(fPulse / g)); });
    out.groups = groups;

    // 有音高的音头自己最整齐的那一层（拨弦 loop 的音头间隔）
    var pitched = null;
    if (lanes.pitched) {
      var best = 0, bf = 0;
      [1 / 8, 1 / 6, 1 / 4, 1 / 3, 1 / 2, 2 / 3, 1, 2].forEach(function (m) {
        var f = fPulse * m, v = f >= 0.5 && f <= F_HI ? LL('pitched', f) : 0;
        if (v > best * 1.1) { best = v; bf = f; }
      });
      if (best >= Math.max(0.2, 3 * floor)) pitched = { hz: bf, coherence: best };
    }
    out.pitched = pitched ? { period: 1 / pitched.hz, coherence: r2(pitched.coherence) } : null;

    // 2. 候选：老办法给的速度和它们的 1/2、2/3、3/4、4/3、3/2、2 倍
    var lo = opts.minBpm || 40, hi = opts.maxBpm || 240, base = (opts.bpms || []).filter(function (b) { return b > 0; }), cands = [];
    function add(bpm, from, ratio) {
      if (!(bpm >= lo && bpm <= hi)) return;
      for (var i = 0; i < cands.length; i++) if (Math.abs(cands[i].bpm / bpm - 1) < 0.02) return;
      cands.push({ bpm: bpm, from: from, ratio: ratio });
    }
    base.forEach(function (b, i) { add(b, i === 0 ? 'estimate' : 'estimate2', 1); });
    base.forEach(function (b) { [2, 0.5, 1.5, 2 / 3, 4 / 3, 0.75].forEach(function (r) { add(b * r, 'ratio', r); }); });

    // 差一倍、两倍的候选是同一张网格：对齐度按“这一族”来量（2 的整数次幂倍的各层里最高的），不替它们分高下
    function family(fb, lane, mask) {
      // 窄脉冲的三次谐波也“整齐”，但它不是另一层细分：三分之一频率处更强的线把它解释掉了，不算这一族的支撑
      // mask：只看这几窗（查某一段时间里的网格），这时按固定频率读，不跟着全曲的脉冲走
      var raw = mask ? function (f) { return f >= 0.3 && f <= F_HI ? level(S, f, null, mask) : 0; } : lane ? function (f) { return LL(lane, f); } : L;
      var read = function (f) { var v = raw(f); return v > 0 && raw(f / 3) >= v ? 0 : v; };
      var bin = 0, binAt = 0, acc = 0, tern = 0, ternAt = 0, f;
      for (f = fb; f >= 0.3; f /= 2) { var v = read(f); if (v > bin) { bin = v; binAt = f; } if (f >= BEAT_LO && f <= BEAT_HI && v > acc) acc = v; }
      for (f = 2 * fb; f <= F_HI; f *= 2) { var v2 = read(f); if (v2 > bin) { bin = v2; binAt = f; } if (f >= BEAT_LO && f <= BEAT_HI && v2 > acc) acc = v2; }
      for (f = 3 * fb; f >= 1.5; f /= 2) { var v3 = read(f); if (v3 > tern) { tern = v3; ternAt = f; } }
      for (f = 6 * fb; f <= F_HI; f *= 2) { var v4 = read(f); if (v4 > tern) { tern = v4; ternAt = f; } }
      return { binary: bin, binaryAt: binAt, accent: acc, ternary: tern, ternaryAt: ternAt };
    }
    cands.forEach(function (c) {
      var fb = c.bpm / 60, F = family(fb);
      // 三连音细分（复合拍子）只在这一族自己的拍点上有重音时才算数：光是“每三个脉冲数一拍”不等于拍子
      var compound = F.ternary > F.binary && F.accent >= thr && F.accent >= 0.25 * F.ternary;
      c._fam = F; c._compound = compound;
      c.grid = compound ? F.ternary : F.binary;
      c._line = compound ? F.ternaryAt : F.binaryAt;
      c.accent = F.accent;
      c.levels = { beat: r2(L(fb)), half: r2(L(2 * fb)), quarter: r2(L(4 * fb)), third: r2(L(3 * fb)), two: r2(L(fb / 2)), four: r2(L(fb / 4)) };
    });
    var bestGrid = cands.reduce(function (m, c) { return Math.max(m, c.grid); }, 0);
    var passGrid = cands.filter(function (c) { return c.grid >= Math.max(thr, 0.5 * bestGrid); });
    var bestAcc = passGrid.reduce(function (m, c) { return Math.max(m, c.accent); }, 0);
    cands.forEach(function (c) {
      var fb = c.bpm / 60;
      c.gridOk = c.grid >= Math.max(thr, 0.5 * bestGrid);
      c.accentOk = c.accent >= Math.max(thr, 0.4 * bestAcc);
      c.supported = pulseClear && c.gridOk && c.accentOk;
      // 底鼓、军鼓、踩镲各自落不落在这一族的格线上
      c.lanes = {};
      ['kick', 'snare', 'hat'].forEach(function (name) {
        if (!lanes[name]) return;
        var Fl = family(fb, name);
        c.lanes[name] = r2(c._compound ? Math.max(Fl.binary, Fl.ternary) : Fl.binary);
      });
      // 和弦循环是不是整数个小节（4 拍一小节：4、8、16、32 拍；3 拍一小节：3、6、12、24 拍）。这一条分得出差 2/3 的候选。
      // 循环周期是按秒量的，只在速度固定时才能拿来对拍数
      if (opts.loopSec > 0 && fixed) {
        var beats = opts.loopSec * fb, p4 = Math.log(beats / 4) / Math.LN2, p3 = Math.log(beats / 3) / Math.LN2;
        var n4 = Math.abs(p4 - Math.round(p4)), n3 = Math.abs(p3 - Math.round(p3));
        c.loop = { beats: r2(beats), fit: n4 <= 0.06 ? 1 : n3 <= 0.06 ? 0.7 : 0 };
      } else c.loop = null;
      // 有音高的音头间隔是这个候选一拍的几分之几：1、1/2、1/4、2 是二分网格上的；2/3、1/3、3/2 只有复合拍子才说得通
      if (pitched) {
        var q = fb / pitched.hz, pq = Math.log(q) / Math.LN2, pq3 = Math.log(q * 3) / Math.LN2;
        c.ioi = { beats: r2(q), fit: Math.abs(pq - Math.round(pq)) <= 0.06 ? 1 : c._compound && Math.abs(pq3 - Math.round(pq3)) <= 0.06 ? 0.7 : 0 };
      } else c.ioi = null;
      // 验证分（0–1）：网格对齐（相对最好的候选）、拍点重音、鼓的各路、和弦循环、音头间隔，有哪条算哪条
      var parts = [[0.3, bestGrid > 0 ? Math.min(1, c.grid / bestGrid) : 0], [0.25, bestAcc > 0 ? Math.min(1, c.accent / bestAcc) : 0]];
      var ln = ['kick', 'hat'].filter(function (n) { return c.lanes[n] != null; });
      if (ln.length) parts.push([0.15, bestGrid > 0 ? Math.min(1, Math.max.apply(null, ln.map(function (n) { return c.lanes[n]; })) / bestGrid) : 0]);
      if (c.loop) parts.push([0.15, c.loop.fit]);
      if (c.ioi) parts.push([0.15, c.ioi.fit]);
      var wsum = parts.reduce(function (s, p) { return s + p[0]; }, 0);
      c.score = r2(parts.reduce(function (s, p) { return s + p[0] * p[1]; }, 0) / wsum);
      // 这一族最整齐的那一层是候选一拍的几分之一：用它把候选的数值对到网格上（估出来的 106.6 → 106.67）
      var per = c._line > 0 ? c._line / fb : 0, snapR = null;
      [1 / 4, 1 / 2, 1, 2, 3, 4, 6, 8, 12, 16, 24].forEach(function (m) { if (snapR === null && per > 0 && Math.abs(per / m - 1) <= 0.035) snapR = m; });
      c.pulsesPerBeat = snapR;
      c.compound = c._compound;
      c.grid = r2(c.grid); c.accent = r2(c.accent);
    });
    // 细调：当选的那一族最整齐的一层，在谱上找准峰的位置（固定速度时再用全曲一张网格细调）
    function refine(c) {
      if (!c || !c.pulsesPerBeat || !(c._line > 0)) return c ? c.bpm : 0;
      var f0 = c._line, bestF = f0, bestV = -1;
      for (var d = -0.03; d <= 0.0301; d += 0.0025) { var v = L(f0 * (1 + d)); if (v > bestV) { bestV = v; bestF = f0 * (1 + d); } }
      if (fixed && rigid >= 0.6) { var g = globalFit(e, fps, bestF, 0.006); if (g.coh >= 0.5 * bestV) bestF = g.f; }
      return 60 * bestF / c.pulsesPerBeat;
    }
    cands.forEach(function (c) { c.refined = c.supported ? refine(c) : c.bpm; delete c._fam; delete c._compound; delete c._line; });
    out.candidates = cands;

    // 某一段时间里（outside 为真时是这段时间以外），按 bpm 数拍有没有网格支撑：和上面候选的两条检验一样，只是只看这几窗。
    // 用来核对“中途换速度”：换过去的那个速度，得在它自己那一段里对得上网格
    out.support = function (bpm, t0, t1, outside) {
      var cnt = 0, mask = S.starts.map(function (a, w) {
        if (!S.active[w]) return false;
        var c0 = a / fps, c1 = (a + S.W) / fps;
        var ok = outside ? (c1 <= t0 + 0.01 || c0 >= t1 - 0.01) : (c0 >= t0 - 0.01 && c1 <= t1 + 0.01);
        if (ok) cnt++;
        return ok;
      });
      if (cnt < 2 || !(bpm > 0)) return null;
      var F = family(bpm / 60, null, mask);
      var compound = F.ternary > F.binary && F.accent >= thr && F.accent >= 0.25 * F.ternary;
      var grid = compound ? F.ternary : F.binary;
      return { grid: r2(grid), accent: r2(F.accent), ok: grid >= thr && F.accent >= thr, windows: cnt };
    };

    // 3. 稳定性：每一窗里脉冲的实际频率（相对全曲中位数的比例）
    var curve = [];
    for (w = 0; w < S.starts.length; w++) if (clear[w]) curve.push({ t: (S.starts[w] + S.W / 2) / fps, rel: R.f[w] / fRef, v: r2(R.v[w]) });
    var res = residuals(e, fps, S, R, clear, fixed && rigid >= 0.6 ? gf : null);
    out.stability = {
      fixed: fixed, pulseClear: pulseClear, cv: cv, spread: spread, jump: jump, rigid: r2(rigid),
      clearShare: nAct ? curve.length / nAct : 0, residualMs: res.rigid, localResidualMs: res.local, pulseHz: fRef
    };
    out.curve = curve;
    return out;
  }

  /**
   * 网格对齐残差：每个音头离最近一条格线多远（毫秒，取中位数）。
   * rigid：全曲只用一张固定间隔的网格（给了 gf 才算）；local：每一窗用它自己的网格。
   * 速度固定的歌两个数都只有几毫秒；速度在漂的歌，固定网格上的残差会接近四分之一个脉冲周期（等于随机）
   */
  function residuals(e, fps, S, R, clear, gf) {
    var n = e.length, ref = percentile(e, 0.98), peaks = [], i;
    for (i = 2; i < n - 2; i++) {
      if (e[i] < 0.25 * ref || e[i] <= e[i - 1] || e[i] < e[i + 1]) continue;
      var den = e[i - 1] - 2 * e[i] + e[i + 1], fr = den < 0 ? clamp(0.5 * (e[i - 1] - e[i + 1]) / den, -0.5, 0.5) : 0;
      peaks.push(i + fr);
    }
    function wrap(x) { return x - Math.round(x); }
    var rigid = null;
    if (gf && gf.f > 0 && peaks.length >= 8) {
      var t0 = -gf.phase / (2 * Math.PI * gf.f / fps);
      rigid = median(peaks.map(function (p) { return Math.abs(wrap((p - t0) * gf.f / fps)) / gf.f * 1000; }));
    }
    var loc = [], W = S.W, win = hann(W);
    for (var w = 0; w < S.starts.length; w++) {
      if (!clear[w]) continue;
      var a = S.starts[w], om = 2 * Math.PI * R.f[w] / fps, sr = 0, si = 0;
      for (i = 0; i < W; i++) { var x = e[a + i] * win[i]; sr += x * Math.cos(om * (a + i)); si += x * Math.sin(om * (a + i)); }
      var ph = Math.atan2(-si, sr), tw = -ph / om, c0 = a + W / 2 - S.H / 2, c1 = a + W / 2 + S.H / 2;
      for (i = 0; i < peaks.length; i++) if (peaks[i] >= c0 && peaks[i] < c1) loc.push(Math.abs(wrap((peaks[i] - tw) * R.f[w] / fps)) / R.f[w] * 1000);
    }
    return { rigid: rigid === null ? null : r1(rigid), local: loc.length >= 8 ? r1(median(loc)) : null, peaks: peaks.length };
  }

  /**
   * 速度是固定的、在漂，还是读不准。
   *   fixed   脉冲清楚，而且全曲能用一张固定间隔的网格对齐（或者各窗的局部速度几乎一样）
   *   drift   每一窗里脉冲都清楚，但局部速度的范围超过 2%，而且是连着变的（相邻两窗差得不多）——真实的速度变化
   *   unclear 脉冲不清楚，或者局部速度东一下西一下连不成线：读不准，不能当成漂移
   */
  function stabilityKind(T) {
    var st = T && T.stability;
    if (!st || !st.pulseClear) return 'unclear';
    if (st.fixed) return 'fixed';
    if (st.clearShare >= 0.6 && st.spread >= 0.02 && st.jump <= Math.max(0.012, 0.3 * st.spread)) return 'drift';
    return 'unclear';
  }

  /**
   * 各窗的局部速度有多少挤在两个“台阶”上（每个台阶 ±tol，默认 ±1.5%）。
   * 中途换速度的歌是两段各自稳住的速度，读数几乎全在两个台阶上（接近 1）；一路在变的（渐快、渐慢）读数摊成一条斜线，
   * 哪两个台阶都只装得下一小部分。用来把“换速度”和“漂移”分开。读数不到 4 个时返回 null
   */
  function plateauShare(T, tol) {
    var v = ((T && T.curve) || []).map(function (p) { return Math.log(p.rel); }).sort(function (a, b) { return a - b; });
    if (v.length < 4) return null;
    var w = 2 * Math.log(1 + (tol || 0.015)), n = v.length, got = 0;
    for (var pass = 0; pass < 2 && v.length; pass++) {
      var best = 0, b0 = 0, j = 0;
      for (var i = 0; i < v.length; i++) {
        while (j < v.length && v[j] - v[i] <= w) j++;
        if (j - i > best) { best = j - i; b0 = i; }
      }
      got += best;
      v.splice(b0, best);
    }
    return got / n;
  }

  /**
   * 速度曲线换成“按 bpm 这个数法”的 BPM，并概括成：范围（5%–95% 分位）、中位、开头和结尾、走向。
   * shape：accelerando（越来越快）/ ritardando（越来越慢）/ wander（来回浮动）
   */
  function tempoCurve(T, bpm) {
    var st = T && T.stability, pts = (T && T.curve) || [];
    if (!st || !(bpm > 0) || pts.length < 2) return null;
    // 脉冲是这个数法一拍的几分之一（或几倍）：取最近的常见比例
    var raw = 60 * st.pulseHz / bpm, ratio = raw, bestD = Infinity;
    [1 / 4, 1 / 3, 1 / 2, 2 / 3, 1, 1.5, 2, 3, 4, 6, 8, 12, 16].forEach(function (m) { var d = Math.abs(Math.log(raw / m)); if (d < bestD) { bestD = d; ratio = m; } });
    var curve = pts.map(function (p) { return [r1(p.t), r1(60 * st.pulseHz * p.rel / ratio)]; });
    var v = curve.map(function (p) { return p[1]; }), n = v.length, k = Math.max(2, Math.round(n * 0.2));
    var from = median(v.slice(0, k)), to = median(v.slice(n - k)), lo = percentile(v, 0.05), hi = percentile(v, 0.95);
    // 走向：时间和速度的秩相关
    var order = v.map(function (x, i) { return [x, i]; }).sort(function (a, b) { return a[0] - b[0]; }), rank = new Array(n);
    order.forEach(function (o, i) { rank[o[1]] = i; });
    var mt = (n - 1) / 2, num = 0, den = 0;
    for (var i = 0; i < n; i++) { num += (i - mt) * (rank[i] - mt); den += (i - mt) * (i - mt); }
    var rho = den > 0 ? num / den : 0;
    var shape = rho >= 0.7 && to >= 1.03 * from ? 'accelerando' : rho <= -0.7 && from >= 1.03 * to ? 'ritardando' : 'wander';
    return { curve: curve, lo: r1(lo), hi: r1(hi), median: r1(median(v)), mean: r1(v.reduce(function (a, b) { return a + b; }, 0) / n), from: r1(from), to: r1(to), shape: shape, pulsesPerBeat: ratio };
  }

  /** 每个段落里局部速度的中位数和范围（段落里至少要有两个读数） */
  function sectionTempos(curve, sections) {
    return (sections || []).map(function (s, i) {
      var v = curve.filter(function (p) { return p[0] >= s.start && p[0] < s.end; }).map(function (p) { return p[1]; });
      return v.length >= 2 ? { index: i, bpm: r1(median(v)), lo: r1(Math.min.apply(null, v)), hi: r1(Math.max.apply(null, v)), n: v.length } : { index: i, bpm: null, lo: null, hi: null, n: v.length };
    });
  }

  /**
   * 从候选里定下按哪一族数拍。保守：原来会选的那个（第一个候选）只要有网格支撑就不动；
   * 它没有支撑、别的候选有，才换——在有支撑的候选里取验证分最高的那一族，同一族里交给 prefer(bpm) 排（老办法的梳状分），
   * 分数接近时取快的那个（差一倍的两种数法是同一张网格，记快的还是慢的由 listen.js 按鼓型、踩镲、和声和低音另判）
   * @returns {{bpm:number, changed:boolean, why:string}}
   */
  function choose(T, old, opts) {
    var cs = (T && T.candidates) || [], cur = cs[0], lo = (opts && opts.minBpm) || 50, hi = (opts && opts.maxBpm) || 210;
    if (!cur || !T.stability || !T.stability.pulseClear) return { bpm: old, changed: false, why: 'no-pulse' };
    if (cur.supported) return { bpm: old, changed: false, why: 'supported' };
    var pool = cs.filter(function (c) { return c.supported && c.refined >= lo && c.refined <= hi; });
    if (!pool.length) return { bpm: old, changed: false, why: 'no-alternative' };
    var top = pool.reduce(function (m, c) { return Math.max(m, c.score); }, 0);
    pool = pool.filter(function (c) { return c.score >= top - 0.05; });
    var prefer = opts && opts.prefer;
    if (prefer) {
      var sc = pool.map(function (c) { return prefer(c.refined); }), mx = Math.max.apply(null, sc);
      pool = pool.filter(function (_, i) { return sc[i] >= 0.9 * mx; });
    }
    pool.sort(function (a, b) { return b.refined - a.refined; });
    return { bpm: pool[0].refined, changed: true, why: 'grid', from: old, pick: pool[0] };
  }

  var api = { analyze: analyze, choose: choose, loopPeriod: loopPeriod, stabilityKind: stabilityKind, plateauShare: plateauShare, tempoCurve: tempoCurve, sectionTempos: sectionTempos, _internals: { fft: fft, peakEnv: peakEnv, spectra: spectra, level: level, levelOf: levelOf, ridge: ridge, globalFit: globalFit, medianSpectrum: medianSpectrum } };
  root.TheOne = root.TheOne || {};
  root.TheOne.tempo = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
