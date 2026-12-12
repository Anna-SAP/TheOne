'use strict';
// 空间与时间上的处理：用答案已知的合成信号检验混响衰减时间、淡出 / 急停 / 余音 / 循环结尾、
// 上升音效、段前断点、噼啪与底噪、低通开头、回声；也检验“不该报的不报”和各种坏输入不抛错。
const test = require('node:test');
const assert = require('node:assert/strict');
const space = require('../js/space.js');

const SR = 22050;
const hz = m => 440 * Math.pow(2, (m - 69) / 12);
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function gauss(r) { let u = 0; for (let i = 0; i < 6; i++) u += r(); return (u - 3) * Math.SQRT2; }

// ---------- 卷积（FFT） ----------

function fft(re, im, inv) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = 2 * Math.PI / len * (inv ? 1 : -1), wr = Math.cos(ang), wi = Math.sin(ang), h = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < h; j++) {
        const a = i + j, b = a + h, xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
  if (inv) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}
/** 一个干声同时和两条冲激响应卷积（左右声道），x 只做一次 FFT */
function convolve2(x, hL, hR) {
  let n = 1; while (n < x.length + Math.max(hL.length, hR.length)) n <<= 1;
  const xr = new Float64Array(n), xi = new Float64Array(n); xr.set(x); fft(xr, xi, false);
  return [hL, hR].map(h => {
    const hr = new Float64Array(n), hi = new Float64Array(n); hr.set(h); fft(hr, hi, false);
    for (let i = 0; i < n; i++) { const r = xr[i] * hr[i] - xi[i] * hi[i], im = xr[i] * hi[i] + xi[i] * hr[i]; hr[i] = r; hi[i] = im; }
    fft(hr, hi, true);
    return Float32Array.from(hr.subarray(0, x.length));
  });
}
/** 指数衰减噪声冲激响应：直达声 1 + 尾巴（尾巴总能量相对直达声 wetDb） */
function ir(rt, wetDb, seed) {
  const r = rng(seed), len = Math.floor(Math.min(4, rt * 1.5) * SR), h = new Float32Array(len), a = 6.908 / rt;
  let e = 0;
  for (let i = 1; i < len; i++) { const v = gauss(r) * Math.exp(-a * i / SR); h[i] = v; e += v * v; }
  const g = Math.sqrt(Math.pow(10, wetDb / 10) / e);
  for (let i = 1; i < len; i++) h[i] *= g;
  h[0] = 1;
  return h;
}

// ---------- 合成素材 ----------

/** 干声：不规则的谐波短音 + 噪声咔嗒，中间留一些空 */
function dryTrack(sec, seed) {
  const r = rng(seed), n = Math.floor(sec * SR), x = new Float32Array(n);
  let t = 0.3;
  while (t < sec - 0.5) {
    const s0 = Math.floor(t * SR);
    if (r() < 0.6) {
      const f0 = 150 + 650 * r(), dur = 0.06 + 0.3 * r(), amp = 0.2 + 0.2 * r(), len = Math.floor(dur * SR);
      for (let i = 0; i < len && s0 + i < n; i++) {
        const tt = i / SR, env = Math.min(1, tt / 0.005) * Math.min(1, (dur - tt) / 0.006);
        let v = 0; for (let h = 1; h <= 10; h++) if (f0 * h < 10000) v += Math.sin(2 * Math.PI * f0 * h * tt) / h;
        x[s0 + i] += amp * env * v;
      }
    } else {
      const dec = 0.004 + 0.02 * r(), amp = 0.4 + 0.3 * r();
      for (let i = 0; i < dec * 6 * SR && s0 + i < n; i++) x[s0 + i] += amp * (r() * 2 - 1) * Math.exp(-i / SR / dec);
    }
    t += r() < 0.12 ? 0.8 + 1.2 * r() : 0.15 + 0.5 * r();
  }
  return x;
}

/** 带限锯齿波的单周期表（谐波到 8 kHz） */
function sawTable(f) {
  const N = 2048, tab = new Float32Array(N + 1), H = Math.floor(8000 / f);
  for (let h = 1; h <= H; h++) for (let i = 0; i <= N; i++) tab[i] += Math.sin(2 * Math.PI * h * i / N) / h;
  return tab;
}
/**
 * “底子”：120 BPM 起的四四拍，锯齿和弦（左右略开）+ 每拍贝斯 + 底鼓 / 军鼓 / 八分踩镲。
 * opts: {tail 秒, drums, seed, chordAmp}。返回 {L, R, n, beats, bars, beat, bpm}
 */
function bed(nBars, bpm, opts) {
  opts = opts || {};
  const r = rng(opts.seed || 9), beat = 60 / bpm, bar = 4 * beat, tail = opts.tail == null ? 2 : opts.tail;
  const n = Math.ceil((nBars * bar + tail) * SR), L = new Float32Array(n), R = new Float32Array(n);
  const prog = [[57, 60, 64], [53, 57, 60], [48, 52, 55], [55, 59, 62]], tabs = {}, ca = opts.chordAmp == null ? 0.05 : opts.chordAmp;
  for (let b = 0; b < nBars; b++) {
    const t0 = b * bar, ch = prog[b % 4], s0 = Math.floor(t0 * SR), len = Math.floor(bar * SR);
    ch.forEach((m, vi) => {
      const f = hz(m) * (1 + 0.0007 * vi), tab = tabs[m] || (tabs[m] = sawTable(hz(m))), pan = 0.3 + 0.2 * vi, inc = f * 2048 / SR;
      let ph = 0;
      for (let i = 0; i < len && s0 + i < n; i++) {
        const env = Math.min(1, i / SR / 0.02) * Math.min(1, (len - i) / SR / 0.01), k = ph | 0, fr = ph - k;
        const v = ca * env * (tab[k] + (tab[k + 1] - tab[k]) * fr);
        L[s0 + i] += v * (1 - pan); R[s0 + i] += v * pan;
        ph += inc; if (ph >= 2048) ph -= 2048;
      }
    });
    for (let k = 0; k < 4; k++) {
      const ts = t0 + k * beat, f = hz(ch[0] - 24), q0 = Math.floor(ts * SR), ql = Math.floor(beat * 0.9 * SR);
      for (let i = 0; i < ql && q0 + i < n; i++) {
        const t = i / SR, env = Math.min(1, t / 0.005) * Math.exp(-t * 3) * Math.min(1, (ql - i) / SR / 0.01);
        const v = 0.25 * env * (Math.sin(2 * Math.PI * f * t) + 0.3 * Math.sin(4 * Math.PI * f * t));
        L[q0 + i] += v; R[q0 + i] += v;
      }
    }
    if (opts.drums === false) continue;
    for (let k = 0; k < 8; k++) {
      const ts = t0 + k * beat / 2, q0 = Math.floor(ts * SR);
      if (k % 2 === 0) { let ph = 0; for (let i = 0; i < 0.25 * SR && q0 + i < n; i++) { const t = i / SR; ph += 2 * Math.PI * (45 + 110 * Math.exp(-t * 28)) / SR; const v = 0.5 * Math.sin(ph) * Math.exp(-t * 11); L[q0 + i] += v; R[q0 + i] += v; } }
      if (k === 2 || k === 6) for (let i = 0; i < 0.2 * SR && q0 + i < n; i++) { const v = 0.3 * (r() * 2 - 1) * Math.exp(-i / SR / 0.06); L[q0 + i] += v; R[q0 + i] += v; }
      let prev = 0;
      for (let i = 0; i < 0.06 * SR && q0 + i < n; i++) { const x = r() * 2 - 1, v = 0.12 * (x - prev) * Math.exp(-i / SR / 0.015); prev = x; L[q0 + i] += v * 0.7; R[q0 + i] += v * 1.3; }
    }
  }
  const beats = [], bars = [];
  for (let k = 0; k <= nBars * 4; k++) beats.push(k * beat);
  for (let b = 0; b < nBars; b++) bars.push({ t0: b * bar, t1: (b + 1) * bar });
  return { L, R, n, beats, bars, beat, bar, bpm };
}
const copy = B => Object.assign({}, B, { L: Float32Array.from(B.L), R: Float32Array.from(B.R) });
/** 截到前 sec 秒 */
function cut(B, sec) {
  const n = Math.min(B.n, Math.floor(sec * SR));
  return Object.assign({}, B, { L: B.L.slice(0, n), R: B.R.slice(0, n), n, bars: B.bars.filter(b => b.t1 <= sec + 1e-6), beats: B.beats.filter(t => t < sec) });
}
/** sections: [[b0, b1], ...]（小节号） */
function ctxOf(B, sections) {
  const dur = B.n / SR;
  const secs = (sections || [[0, B.bars.length]]).map(([b0, b1], i, arr) => ({
    start: i === 0 ? 0 : B.bars[b0].t0, end: i === arr.length - 1 ? dur : B.bars[b1].t0, role: i === 0 ? 'intro' : 'verse', b0, b1
  }));
  return { sr: SR, beats: B.beats, bars: B.bars, meter: 4, sections: secs, bpm: B.bpm, duration: dur, lufs: -14 };
}
/** analysis.js 的约定：mono 归一到 RMS 0.1，chans 是原始左右声道 */
function input(L, R) {
  const n = L.length, mono = new Float32Array(n);
  let ss = 0;
  for (let i = 0; i < n; i++) { mono[i] = (L[i] + R[i]) / 2; ss += mono[i] * mono[i]; }
  const g = ss > 0 ? 0.1 / Math.sqrt(ss / n) : 1;
  for (let i = 0; i < n; i++) mono[i] *= g;
  return { mono, chans: [L, R] };
}
function gain(B, fn) { for (let i = 0; i < B.n; i++) { const g = fn(i / SR); B.L[i] *= g; B.R[i] *= g; } }
/** 白噪声上升音效：[t0, t1] 电平抬 30 dB，一阶高通截止 500 Hz → 6 kHz */
function riser(B, t0, t1, amp) {
  const r = rng(4), s0 = Math.floor(t0 * SR), s1 = Math.floor(t1 * SR);
  let x1 = 0, y1 = 0;
  for (let i = s0; i < s1 && i < B.n; i++) {
    const p = (i - s0) / (s1 - s0), a = Math.exp(-2 * Math.PI * 500 * Math.pow(12, p) / SR);
    const x = r() * 2 - 1, y = a * (y1 + x - x1); x1 = x; y1 = y;
    const v = amp * Math.pow(10, (-30 + 30 * p) / 20) * y; B.L[i] += v; B.R[i] += v;
  }
}
/** 时变四阶低通，截止 fc(t)，只处理 tEnd 之前 */
function lowpass(B, fcOf, tEnd) {
  for (const X of [B.L, B.R]) for (let st = 0; st < 2; st++) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0, c = null;
    for (let i = 0; i < B.n && i / SR <= tEnd; i++) {
      if (i % 64 === 0) {
        const w = 2 * Math.PI * Math.min(10000, fcOf(i / SR)) / SR, al = Math.sin(w) / Math.SQRT2, cs = Math.cos(w), a0 = 1 + al;
        c = [(1 - cs) / 2 / a0, (1 - cs) / a0, (1 - cs) / 2 / a0, -2 * cs / a0, (1 - al) / a0];
      }
      const xi = X[i], v = c[0] * xi + c[1] * x1 + c[2] * x2 - c[3] * y1 - c[4] * y2;
      x2 = x1; x1 = xi; y2 = y1; y1 = v; X[i] = v;
    }
  }
}
const run = (B, ctx) => space.analyze(input(B.L, B.R), ctx || ctxOf(B));

// 一份共用的底子（24 小节 + 5 秒空白），各场景从它复制
const BASE = bed(24, 120, { tail: 5 });

function hasNaN(o) {
  if (typeof o === 'number') return !isFinite(o);
  if (Array.isArray(o)) return o.some(hasNaN);
  if (o && typeof o === 'object') return Object.keys(o).some(k => hasNaN(o[k]));
  return false;
}
function checkShape(r, nSec) {
  assert.ok(r && typeof r === 'object');
  for (const k of ['reverb', 'width', 'noise', 'sweeps', 'risers', 'gaps', 'ending', 'intro', 'perSection']) assert.ok(k in r, '缺字段 ' + k);
  assert.ok('echo' in r && 'wobble' in r);
  assert.ok(Array.isArray(r.sweeps) && Array.isArray(r.risers) && Array.isArray(r.gaps));
  assert.equal(r.perSection.length, nSec);
  r.perSection.forEach(p => {
    for (const k of ['sub', 'low', 'harm', 'perc', 'high']) assert.ok(k in p.levels);
    for (const k of ['width', 'bright', 'density', 'sweep', 'riserOut', 'gapOut']) assert.ok(k in p, '分段缺 ' + k);
  });
  assert.equal(typeof r.reverb.why, 'string');
  assert.equal(typeof r.noise.lofi, 'boolean');
  assert.ok(!hasNaN(r), '结果里不该有 NaN / Infinity');
}

// ---------- 混响 ----------

test('混响：干声与 RT 0.4 / 1.2 / 2.5 秒的立体声混响，衰减时间单调变长、类型对得上', async () => {
  const dry = dryTrack(24, 3), est = [];
  const d = await space.analyze({ mono: dry, chans: [dry, dry] }, {});
  assert.ok(d.reverb.rt < 0.3, '干声读 ' + d.reverb.rt);
  assert.ok(d.reverb.class === 'dry' || d.reverb.class === null);
  for (const [rt, cls] of [[0.4, 'room'], [1.2, 'plate'], [2.5, 'hall']]) {
    const [L, R] = convolve2(dry, ir(rt, -6, 7), ir(rt, -6, 8));
    const r = await space.analyze(input(L, R), {});
    est.push(r.reverb.rt);
    assert.ok(Math.abs(Math.log2(r.reverb.rt / rt)) < 0.3, `RT ${rt} 读成 ${r.reverb.rt}`);
    assert.equal(r.reverb.class, cls, `RT ${rt}：${r.reverb.why}`);
    assert.ok(r.reverb.diffuse > 0.2, '立体声混响的尾巴应该左右不相干：' + r.reverb.diffuse);
    assert.ok(r.reverb.wet > 0 && r.reverb.wet < 1);
    assert.match(r.reverb.why, /秒/);
  }
  assert.ok(est[0] < est[1] && est[1] < est[2], '应单调：' + est.join(' / '));
});

test('混响：更湿的混响，尾巴相对原声更响', async () => {
  const dry = dryTrack(24, 11), tails = [];
  for (const wet of [-12, 0]) {
    const [L, R] = convolve2(dry, ir(1.2, wet, 7), ir(1.2, wet, 8));
    tails.push((await space.analyze(input(L, R), {})).reverb.tailDb);
  }
  assert.ok(tails[0] !== null && tails[1] !== null);
  assert.ok(tails[1] - tails[0] >= 6, '湿 12 dB 的尾巴应高出不少：' + tails.join(' / '));
});

test('混响：没有混响的密集编曲（尾巴左右一致）不报房间 / 大厅', async () => {
  const r = await run(cut(copy(BASE), 40));
  assert.ok(r.reverb.class === null || r.reverb.class === 'dry', r.reverb.class + '：' + r.reverb.why);
});

/** 稀疏的衰减音（每 1.2 秒一个，0.35 秒长）+ 底鼓 / 军鼓交替：长混响的尾巴在中频叠成一层床 */
function sparseHits(sec, seed) {
  const r = rng(seed), n = Math.floor(sec * SR), x = new Float32Array(n), notes = [60, 64, 67, 72, 67, 64, 62, 65, 69, 74, 69, 65];
  for (let t = 0.5, k = 0; t < sec - 3; t += 1.2, k++) {
    const s0 = Math.floor(t * SR), f = hz(notes[k % notes.length]);
    for (let i = 0; i < 0.35 * SR; i++) {
      const tt = i / SR; let v = 0;
      for (let h = 1; h <= 8; h++) v += Math.pow(0.6, h - 1) * Math.sin(2 * Math.PI * f * h * tt);
      x[s0 + i] += 0.3 * v * Math.exp(-tt * 8) * Math.min(1, tt / 0.003);
    }
    if (k % 2 === 0) { let ph = 0; for (let i = 0; i < 0.3 * SR; i++) { const tt = i / SR; ph += 2 * Math.PI * (50 + 100 * Math.exp(-tt * 30)) / SR; x[s0 + i] += 0.5 * Math.exp(-tt * 9) * Math.sin(ph); } }
    else for (let i = 0; i < 0.25 * SR; i++) { const tt = i / SR; x[s0 + i] += 0.35 * Math.exp(-tt * 25) * (r() * 2 - 1) + 0.3 * Math.exp(-tt * 20) * Math.sin(2 * Math.PI * 190 * tt); }
  }
  return x;
}

test('混响：稀疏的音 + 鼓，1.8 / 2.5 秒的长混响报大厅（中频被尾巴垫高、读短时用读得长的高频），不报 null', async () => {
  const dry = sparseHits(40, 13);
  for (const rt of [1.8, 2.5]) {
    const [L, R] = convolve2(dry, ir(rt, -3, 7), ir(rt, -3, 8));
    const r = await space.analyze(input(L, R), {});
    assert.equal(r.reverb.class, 'hall', `RT ${rt}：${r.reverb.rt} ${r.reverb.why}`);
    assert.ok(Math.abs(Math.log2(r.reverb.rt / rt)) < 0.3, `RT ${rt} 读成 ${r.reverb.rt}`);
  }
  // 同一份干声（左右完全一样）：不报大厅
  const d = await space.analyze({ mono: dry, chans: [dry, Float32Array.from(dry)] }, {});
  assert.ok(d.reverb.class === 'dry' || d.reverb.class === null, d.reverb.class + '：' + d.reverb.why);
});

// ---------- 结尾 ----------

test('结尾：循环到底被截断 → loop；急停 → cold', async () => {
  const loop = await run(cut(copy(BASE), 40));
  assert.equal(loop.ending.kind, 'loop', loop.ending.why);
  const B = cut(copy(BASE), 42);
  gain(B, t => t < 40 ? 1 : 0);
  const cold = await run(B, ctxOf(cut(copy(BASE), 40)));
  assert.equal(cold.ending.kind, 'cold', cold.ending.why);
  assert.ok(cold.ending.sec < 1);
});

test('结尾：12 秒直线淡出 → fade，长度大致对', async () => {
  const B = cut(copy(BASE), 49);
  gain(B, t => t < 36 ? 1 : Math.max(0, (48 - t) / 12));
  const r = await run(B);
  assert.equal(r.ending.kind, 'fade', r.ending.why);
  assert.ok(r.ending.sec >= 8 && r.ending.sec <= 14, '淡出长度 ' + r.ending.sec);
  // 淡出里高频底子跟着推子走，不是上升音效
  const s = await run(B, ctxOf(B, [[0, 16], [16, 24]]));
  assert.equal(s.risers.length, 0, JSON.stringify(s.risers));
});

// ---------- 开头：淡入 ----------

test('开头淡入：整首从无声推上来 10 秒 → fadein，原因里写的是量到的起点电平；淡入里不报上升音效', async () => {
  for (const curve of [x => x, x => x * x]) {
    const B = cut(copy(BASE), 41);
    gain(B, t => t < 10 ? curve(t / 10) : 1);
    // 段落边界落在淡入中间（第 8 秒）：边界前的窗口里高频一路抬，但那是推子
    const r = await run(B, ctxOf(B, [[0, 4], [4, 20]]));
    assert.equal(r.intro.kind, 'fadein', r.intro.why);
    const m = r.intro.why.match(/比正常低 (\d+) dB/);
    assert.ok(m && +m[1] >= 15 && +m[1] <= 45, r.intro.why);
    assert.equal(r.risers.length, 0, JSON.stringify(r.risers));
  }
});

test('开头不是淡入：安静但平稳的前奏再一步、或者几级台阶进全编，不报 fadein', async () => {
  const cases = [
    t => t < 8 ? 0.45 : 1,                                   // −7 dB 的前奏 4 小节，再一步全编
    t => t < 8 ? 0.18 : 1,                                   // −15 dB
    t => t < 4 ? 0.2 : t < 8 ? 0.35 : t < 12 ? 0.6 : 1,      // 每两小节上一级台阶（−14 / −9 / −4 / 0 dB）
    t => t < 8 ? 0.08 * Math.pow(10, t / 8 * 4 / 20) : 1    // −22 dB 起平平地走 4 小节（只抬 4 dB），再一步全编
  ];
  for (const fn of cases) {
    const B = cut(copy(BASE), 41);
    gain(B, fn);
    const r = await run(B, ctxOf(B, [[0, 4], [4, 20]]));
    assert.notEqual(r.intro.kind, 'fadein', r.intro.why);
  }
});

test('结尾：最后一下和弦自然响 3 秒 → ringout', async () => {
  const B = cut(copy(BASE), 44.5);
  gain(B, t => t < 40 ? 1 : 0);
  const s0 = 40 * SR;
  [45, 57, 60, 64].forEach(m => {
    const f = hz(m);
    for (let i = 0; s0 + i < B.n; i++) {
      const t = i / SR, v = 0.12 * Math.exp(-t * 2.3) * Math.min(1, t / 0.003) * (Math.sin(2 * Math.PI * f * t) + 0.5 * Math.sin(4 * Math.PI * f * t) + 0.25 * Math.sin(6 * Math.PI * f * t));
      B.L[s0 + i] += v; B.R[s0 + i] += v;
    }
  });
  const r = await run(B, ctxOf(cut(copy(BASE), 40)));
  assert.equal(r.ending.kind, 'ringout', r.ending.why);
  assert.ok(r.ending.sec >= 1.2 && r.ending.sec <= 4.5, '余音 ' + r.ending.sec);
  assert.equal(r.ending.fastStop, false, r.ending.why);

  // 同一和弦，起音后很快收住，只剩一条低电平的尾巴。
  gain(B, t => t >= 39.5 && t < 40 ? 2 : t < 40.12 ? 1 : 0.15);
  const stopped = await run(B, ctxOf(cut(copy(BASE), 40)));
  assert.equal(stopped.ending.kind, 'ringout', stopped.ending.why);
  assert.equal(stopped.ending.fastStop, true, stopped.ending.why);
});

// ---------- 段落之间：上升音效、断点 ----------

test('上升音效：响段之前两小节的噪声上升被找到，对照组没有', async () => {
  const B = cut(copy(BASE), 33);
  gain(B, t => t < 16 ? 0.5 : 1);
  const plain = copy(B);
  riser(B, 12, 16, 0.4);
  const secs = [[0, 8], [8, 16]];
  const r = await run(B, ctxOf(B, secs));
  assert.equal(r.risers.length, 1, JSON.stringify(r.risers));
  assert.equal(r.risers[0].section, 1);
  assert.ok(r.risers[0].t0 >= 11 && r.risers[0].t0 <= 13 && Math.abs(r.risers[0].t1 - 16) <= 0.6, JSON.stringify(r.risers[0]));
  assert.equal(r.perSection[0].riserOut, true);
  assert.equal(r.perSection[1].riserOut, false);
  const c = await run(plain, ctxOf(plain, secs));
  assert.equal(c.risers.length, 0, JSON.stringify(c.risers));
});

test('上升音效：一小节的上升接一拍空白再进响段，照样找到', async () => {
  // 以前“小节里面也在抬”只认从第 2 拍到最后一拍凑满的小节：提前一拍收尾的一小节窗永远算 0，这种最常见的“上升 + 断一拍”全被拦掉
  const B = cut(copy(BASE), 33);
  gain(B, t => t < 16 ? (t >= 15.5 ? 0 : 0.5) : 1);
  riser(B, 13.5, 15.5, 0.4);
  const r = await run(B, ctxOf(B, [[0, 8], [8, 16]]));
  assert.equal(r.risers.length, 1, JSON.stringify(r.risers));
  assert.ok(Math.abs(r.risers[0].t0 - 13.5) <= 0.6 && Math.abs(r.risers[0].t1 - 15.5) <= 0.1, JSON.stringify(r.risers[0]));
});

test('上升音效要是噪声：同样一路抬 30 dB 的高频，换成一根根泛音（扫弦、人声、弦乐渐强那种）不报', async () => {
  // 以前只看 6 kHz 以上的底子往上走、2 kHz 以下不跟着抬，乐音渐强的泛音也算“上升音效”（male-folk 主歌中间报了一处）
  const B = cut(copy(BASE), 33);
  gain(B, t => t < 16 ? 0.5 : 1);
  const s0 = Math.floor(12 * SR), s1 = Math.floor(16 * SR);
  for (let i = s0; i < s1; i++) {
    const t = i / SR, p = (i - s0) / (s1 - s0);
    let v = 0;
    for (let h = 10; h * 440 < 10000; h++) v += Math.sin(2 * Math.PI * 440 * h * t + h) / Math.sqrt(h);
    v *= 0.08 * Math.pow(10, (-30 + 30 * p) / 20);
    B.L[i] += v; B.R[i] += v;
  }
  const secs = [[0, 8], [8, 16]];
  const r = await run(B, ctxOf(B, secs));
  assert.equal(r.risers.length, 0, JSON.stringify(r.risers));
  // 对照：同样的位置换成噪声上升音效，照样报，平坦度写在结果里
  const N = cut(copy(BASE), 33);
  gain(N, t => t < 16 ? 0.5 : 1);
  riser(N, 12, 16, 0.4);
  const n = await run(N, ctxOf(N, secs));
  assert.equal(n.risers.length, 1, JSON.stringify(n.risers));
  assert.ok(n.risers[0].noise >= 0.3, JSON.stringify(n.risers[0]));
});

test('上升音效：前后是同一种段落（主歌接主歌）的边界不找上升音效', async () => {
  const B = cut(copy(BASE), 33);
  gain(B, t => t < 16 ? 0.5 : 1);
  riser(B, 12, 16, 0.4);
  const ctx = ctxOf(B, [[0, 4], [4, 8], [8, 16]]);
  ctx.sections[1].role = 'verse'; ctx.sections[2].role = 'verse';
  const r = await run(B, ctx);
  assert.equal(r.risers.length, 0, JSON.stringify(r.risers));
  ctx.sections[2].role = 'chorus';
  const c = await run(B, ctx);
  assert.equal(c.risers.length, 1, JSON.stringify(c.risers));
  assert.equal(c.risers[0].section, 2);
});

test('上升音效：高频一小节一跳、小节里平着（换和弦的台阶）不算', async () => {
  const B = cut(copy(BASE), 33);
  gain(B, t => t < 16 ? 0.5 : 1);
  // 进段前两小节：一层高通噪声每小节头抬 8 dB，小节里不动
  const r = rng(6);
  let x1 = 0, y1 = 0;
  const a = Math.exp(-2 * Math.PI * 4000 / SR);
  for (let i = Math.floor(12 * SR); i < 16 * SR; i++) {
    const t = i / SR, step = t < 14 ? 0 : 1, x = r() * 2 - 1, y = a * (y1 + x - x1);
    x1 = x; y1 = y;
    const v = 0.05 * Math.pow(10, 8 * step / 20) * Math.min(1, (t - 12) / 0.05) * y;
    B.L[i] += v; B.R[i] += v;
  }
  const res = await run(B, ctxOf(B, [[0, 8], [8, 16]]));
  assert.equal(res.risers.length, 0, JSON.stringify(res.risers));
});

test('断点：进副歌前空一拍被找到', async () => {
  const B = cut(copy(BASE), 33);
  gain(B, t => t >= 15.5 && t < 16 ? 0 : 1);
  const r = await run(B, ctxOf(B, [[0, 8], [8, 16]]));
  assert.equal(r.gaps.length, 1, JSON.stringify(r.gaps));
  assert.equal(r.gaps[0].before, 1);
  assert.ok(Math.abs(r.gaps[0].t - 15.5) < 0.1 && Math.abs(r.gaps[0].dur - 0.5) < 0.15, JSON.stringify(r.gaps[0]));
  assert.ok(r.perSection[0].gapOut > 0.3);
  const c = await run(cut(copy(BASE), 33), ctxOf(B, [[0, 8], [8, 16]]));
  assert.equal(c.gaps.length, 0);
});

// ---------- 开头：低通 ----------

test('低通开头：截止 300 Hz 逐渐打开 → 扫频 open + 开头 filtered；一直闷着也算 filtered', async () => {
  const B = cut(copy(BASE), 33);
  lowpass(B, t => 300 * Math.pow(33, t / 16), 16);
  const r = await run(B, ctxOf(B, [[0, 8], [8, 16]]));
  assert.equal(r.intro.kind, 'filtered', r.intro.why);
  assert.ok(r.sweeps.some(s => s.dir === 'open' && s.t0 < 8 && s.t1 > 8), JSON.stringify(r.sweeps));
  assert.equal(r.perSection[0].sweep, 'open');
  assert.equal(r.risers.length, 0, '打开的低通不算上升音效');
  const F = cut(copy(BASE), 33);
  lowpass(F, () => 800, 16);
  const f = await run(F, ctxOf(F, [[0, 8], [8, 16]]));
  assert.equal(f.intro.kind, 'filtered', f.intro.why);
  const plain = await run(cut(copy(BASE), 33), ctxOf(F, [[0, 8], [8, 16]]));
  assert.notEqual(plain.intro.kind, 'filtered');
  assert.equal(plain.sweeps.length, 0);
});

// ---------- 质感：噼啪、底噪 ----------

test('噼啪 + 嘶声：开头 3 秒只有底噪，之后是音乐；干净的对照什么都不报', async () => {
  const lead = 3, B0 = bed(16, 120, { tail: 1 }), n = B0.n + lead * SR;
  const L = new Float32Array(n), R = new Float32Array(n);
  L.set(B0.L, lead * SR); R.set(B0.R, lead * SR);
  const r = rng(77);
  for (let i = 0; i < n; i++) { const h = 0.003 * (r() * 2 - 1); L[i] += h; R[i] += h * 0.9; }
  let t = 0.1;
  while (t < n / SR - 0.1) {
    const s0 = Math.floor(t * SR), a = (0.05 + 0.25 * r()) * (r() < 0.5 ? 1 : -1);
    L[s0] += a; R[s0] += a; L[s0 + 1] -= 0.5 * a; R[s0 + 1] -= 0.5 * a;
    t += -Math.log(1 - r()) / 8;
  }
  const shift = x => x + lead;
  const ctx = { sr: SR, beats: [0, 1, 2, 3, 4, 5].map(k => k * 0.5).concat(B0.beats.map(shift)), bars: [{ t0: 0, t1: 2 }, { t0: 2, t1: 3 }].concat(B0.bars.map(b => ({ t0: b.t0 + lead, t1: b.t1 + lead }))), meter: 4, bpm: 120, duration: n / SR };
  ctx.sections = [{ start: 0, end: n / SR, role: 'verse', b0: 0, b1: ctx.bars.length }];
  const res = await space.analyze(input(L, R), ctx);
  assert.ok(res.noise.crackle >= 1.5, '噼啪 ' + res.noise.crackle + '：' + res.noise.why);
  assert.ok(res.noise.hiss !== null && res.noise.hiss < -10, '底噪 ' + res.noise.hiss);
  assert.match(res.noise.why, /黑胶/);
  const c = await run(bed(16, 120, { tail: 1 }));
  assert.equal(c.noise.crackle, null);
  assert.equal(c.noise.lofi, false);
});

test('噼啪：干净的电子鼓循环（采样结尾掉进数字静音、每拍同一个位置“咔”一下）不报黑胶噼啪', async () => {
  const bpm = 120, beat = 0.5, n = 40 * SR, x = new Float32Array(n), r = rng(31);
  for (let b = 0; b < 78; b++) {
    const s0 = Math.floor(b * beat * SR);
    // 底鼓：0.35 秒的采样，结尾直接截断（还剩 4% 的振幅）
    let ph = 0;
    for (let i = 0; i < 0.35 * SR; i++) { const t = i / SR; ph += 2 * Math.PI * (50 + 100 * Math.exp(-t * 30)) / SR; x[s0 + i] += 0.8 * Math.exp(-t * 9) * Math.sin(ph); }
    if (b % 2) for (let i = 0; i < 0.25 * SR; i++) { const t = i / SR; x[s0 + i] += 0.5 * (Math.exp(-t * 25) * (r() * 2 - 1) + Math.exp(-t * 20) * Math.sin(2 * Math.PI * 190 * t)); }
    for (const off of [0, 0.25]) { const h0 = Math.floor((b * beat + off) * SR); let p = 0; for (let i = 0; i < 0.06 * SR; i++) { const w = r() * 2 - 1; x[h0 + i] += 0.15 * Math.exp(-i / SR * 60) * (w - p); p = w; } }
  }
  const beats = [], bars = [];
  for (let k = 0; k <= 80; k++) beats.push(k * beat);
  for (let k = 0; k < 20; k++) bars.push({ t0: 2 * k, t1: 2 * k + 2 });
  const res = await space.analyze(input(x, Float32Array.from(x)), { sr: SR, beats, bars, meter: 4, bpm, duration: 40, sections: [{ start: 0, end: 40, role: 'loop', b0: 0, b1: 20 }] });
  assert.equal(res.noise.crackle, null, res.noise.why);
});

test('lo-fi 闷顶：整首低通 3 kHz → lofi，截止频率大致对', async () => {
  const B = cut(copy(BASE), 33);
  lowpass(B, () => 3000, 99);
  const r = await run(B);
  assert.equal(r.noise.lofi, true, r.noise.why);
  assert.ok(r.noise.cutoffHz >= 2000 && r.noise.cutoffHz <= 4500, '截止 ' + r.noise.cutoffHz);
});

// ---------- 回声 ----------

/** 稀疏的拨弦旋律（每小节一两下），在很轻的和弦上 */
function plucks(B, amp) {
  const r = rng(21), x = new Float32Array(B.n), notes = [69, 72, 76, 79, 81, 74];
  for (let b = 0; b < B.bars.length; b++) {
    const k = r() < 0.5 ? 1 : 2;
    for (let q = 0; q < k; q++) {
      const ts = B.bars[b].t0 + Math.floor(r() * 4) * B.beat + q * 2 * B.beat, f = hz(notes[Math.floor(r() * notes.length)]), s0 = Math.floor(ts * SR);
      for (let i = 0; i < 0.25 * SR && s0 + i < B.n; i++) {
        const t = i / SR; let v = 0;
        for (let h = 1; h < 8; h++) v += Math.sin(2 * Math.PI * f * h * t) / h;
        x[s0 + i] += amp * v * Math.min(1, t / 0.003) * Math.exp(-t / 0.05);
      }
    }
  }
  return x;
}
test('回声：附点八分的延迟（每次轻 6 dB）被认出来并对上速度；没有延迟时不报', async () => {
  const B = bed(24, 120, { drums: false, tail: 2 });
  for (let i = 0; i < B.n; i++) { B.L[i] *= 0.15; B.R[i] *= 0.15; }
  const p = plucks(B, 0.3), d = Math.floor(0.375 * SR), h = new Float32Array(6 * d + 1);
  h[0] = 1; for (let k = 1; k <= 6; k++) h[k * d] = Math.pow(0.5, k);
  const [wet] = convolve2(p, h, h);
  const mix = x => { const L = Float32Array.from(B.L), R = Float32Array.from(B.R); for (let i = 0; i < B.n; i++) { L[i] += x[i]; R[i] += x[i]; } return input(L, R); };
  const r = await space.analyze(mix(wet), ctxOf(B));
  assert.ok(r.echo, '应认出回声');
  assert.equal(r.echo.beats, 0.75, JSON.stringify(r.echo));
  assert.ok(r.echo.fbDb <= -3 && r.echo.fbDb >= -9, JSON.stringify(r.echo));
  const c = await space.analyze(mix(p), ctxOf(B));
  assert.equal(c.echo, null);
});

// ---------- 分段 ----------

test('分段：perSection 和 sections 对齐，响度 / 密度 / 亮度跟着编曲走', async () => {
  const B = cut(copy(BASE), 33);
  gain(B, t => t < 16 ? 0.3 : 1);
  const A = await run(B, ctxOf(B, [[0, 8], [8, 16]]));
  checkShape(A, 2);
  assert.ok(A.perSection[1].level - A.perSection[0].level > 6, JSON.stringify(A.perSection.map(p => p.level)));
  // 后半段去掉鼓：密度下降
  const D = bed(16, 120, { tail: 1 }), N = bed(16, 120, { tail: 1, drums: false });
  for (let i = 16 * SR; i < D.n; i++) { D.L[i] = N.L[i]; D.R[i] = N.R[i]; }
  const r = await run(D, ctxOf(D, [[0, 8], [8, 16]]));
  assert.ok(r.perSection[0].density > r.perSection[1].density, JSON.stringify(r.perSection.map(p => p.density)));
  assert.ok(r.perSection[0].width !== null);
});

// ---------- 坏输入 ----------

test('坏输入：静音、白噪声、直流、很短、单声道、缺 ctx 都不抛错，形状完整、没有 NaN', async () => {
  const n = 20 * SR, r = rng(5);
  const silence = new Float32Array(n), noise = new Float32Array(n), dc = new Float32Array(n).fill(0.3);
  for (let i = 0; i < n; i++) noise[i] = r() * 2 - 1;
  const short = noise.slice(0, 1.5 * SR), mid = noise.slice(0, 8 * SR);
  const cases = [
    [{ mono: silence, chans: [silence, silence] }, {}],
    [{ mono: noise, chans: [noise] }, { bpm: 120 }],
    [{ mono: dc }, { sections: [{ start: 0, end: 20, role: 'intro' }, { start: 10, end: 20, role: 'verse' }] }],
    [{ mono: short }, { sections: [{ start: 0, end: 1.5 }] }],
    [{ mono: mid, chans: [mid, mid] }, null],
    [{ mono: noise, chans: [noise, silence] }, { bpm: 120, beats: [0, 0.5, 1], bars: [{ t0: 0, t1: 2 }], lanes: { n: 0 } }],
    [null, {}],
    [{ mono: new Float32Array(0) }, {}]
  ];
  for (const [inp, ctx] of cases) {
    const res = await space.analyze(inp, ctx);
    const nSec = ctx && ctx.sections ? ctx.sections.length : 0;
    checkShape(res, nSec);
  }
  const s = await space.analyze({ mono: silence, chans: [silence, silence] }, {});
  assert.equal(s.reverb.class, null);
  assert.equal(s.noise.crackle, null);
  assert.equal(s.echo, null);
  // 坏文件里混进 NaN / Infinity 样本：当 0 处理，不能因为滤波链被 NaN 污染就报出一大堆噼啪
  const B = bed(8, 120, { tail: 1 }), L = Float32Array.from(B.L), R = Float32Array.from(B.R), M = new Float32Array(B.n);
  for (let i = 0; i < B.n; i++) M[i] = (B.L[i] + B.R[i]) / 2;
  M[1000] = NaN; M[2000] = Infinity; L[3000] = NaN; R[4000] = -Infinity;
  const bad = await space.analyze({ mono: M, chans: [L, R] }, ctxOf(B));
  checkShape(bad, ctxOf(B).sections.length);
  assert.equal(bad.noise.crackle, null, bad.noise.why);
});

test('进度单调，五分钟的歌一秒左右算完', async () => {
  const B = bed(150, 120, { tail: 1 }), seen = [];
  const t0 = Date.now();
  const r = await space.analyze(input(B.L, B.R), ctxOf(B, [[0, 16], [16, 48], [48, 80], [80, 112], [112, 150]]), p => seen.push(p));
  const ms = Date.now() - t0;
  checkShape(r, 5);
  assert.ok(seen.length >= 3 && seen[seen.length - 1] === 1);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1], '进度倒退');
  assert.ok(ms < 4000, '5 分钟用了 ' + ms + ' ms');
});
