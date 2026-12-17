'use strict';
// 配器听辨：用答案已知的合成信号检验钢琴、失真吉他、铺底、低音类型和打击乐细节，
// 也检验“不该报的不报”（谐和的拨弦和弦不算钢琴、干净的锯齿波不算失真、纯鼓 / 噪声 / 静音什么都不报）。
const test = require('node:test');
const assert = require('node:assert/strict');
const demo = require('../js/demo.js');
const listen = require('../js/listen.js');
const timbre = require('../js/timbre.js');

const SR = 22050;
const hz = m => 440 * Math.pow(2, (m - 69) / 12);
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const ids = r => r.layers.map(l => l.id);
const layer = (r, id) => r.layers.find(l => l.id === id);

// ---------- 节拍网格与 ctx ----------

const PROG = [['C', [60, 64, 67]], ['Am', [57, 60, 64]], ['F', [53, 57, 60]], ['G', [55, 59, 62]]];
/** 120 BPM、4/4、nBars 小节（每小节 2 秒），四小节一段 */
function gridCtx(nBars, o) {
  o = o || {};
  const spb = 0.5, beats = [], bars = [], chords = [], sections = [];
  for (let b = 0; b < nBars; b++) {
    bars.push({ t0: b * 4 * spb, t1: (b + 1) * 4 * spb });
    for (let k = 0; k < 4; k++) {
      beats.push((b * 4 + k) * spb);
      chords.push({ t: (b * 4 + k) * spb, c: PROG[b % 4][0] });
    }
  }
  for (let s = 0; s * 4 < nBars; s++) {
    const b0 = s * 4, b1 = Math.min(nBars, b0 + 4);
    sections.push({ start: bars[b0].t0, end: bars[b1 - 1].t1, role: s % 2 ? 'chorus' : 'verse', b0, b1 });
  }
  return Object.assign({ sr: SR, beats, bars, meter: 4, sections, chords, key: { tonic: 0, mode: 'major', clarity: 0.8 },
    melody: null, lanes: null, pattern: null, bpm: 120, duration: nBars * 2, tuning: 0 }, o);
}
const inputOf = mono => ({ mono, chans: [mono, mono] });
/**
 * 用 listen.js 的深听拿真实的车道和鼓型（集成时 timbre 拿到的就是这些）。
 * truth 给出时，拍点、小节、段落用答案（kick 在 1、3 拍的鼓型，第一拍和第三拍谁是强拍本来就分不清，这里只考打击乐细节）
 */
async function heardCtx(mono, truth, chans) {
  const res = await listen.deepListen({ channels: chans || [mono, mono], sampleRate: SR }, null, { debug: true });
  const d = res.d, A = res._debug.A, lanes = {};
  for (const k of ['fps', 't0', 'n', 'onset', 'kick', 'snare', 'hat', 'pad', 'pow', 'flat', 'low', 'mid', 'high', 'sub', 'harmE', 'percE']) lanes[k] = A[k];
  const ctx = { sr: SR, beats: d.beats, bars: d.bars, meter: d.meter, sections: d.sections.map(s => ({ start: s.start, end: s.end, role: s.role, b0: s.b0, b1: s.b1 })),
    chords: d.chords.perBeat, key: d.key, melody: null, lanes, pattern: d.pattern, bpm: d.tempo.bpm, duration: res.f.duration, tuning: d.tuning };
  if (truth) {
    const g = gridCtx(truth.nBars), sh = t => t + truth.lead;
    ctx.beats = g.beats.map(sh);
    ctx.bars = g.bars.map(b => ({ t0: sh(b.t0), t1: sh(b.t1) }));
    ctx.sections = g.sections.map(s => Object.assign({}, s, { start: sh(s.start), end: sh(s.end) }));
    ctx.chords = []; ctx.bpm = 120; ctx.meter = 4;
  }
  return ctx;
}

// ---------- 合成器 ----------

/** 加法合成的一个音：分音 f_h = h·f0·√(1+B·h²)，每个分音各自指数衰减（高次衰减快） */
function partialNote(out, t0, midi, dur, o) {
  const f0 = hz(midi), B = o.B || 0, amp = o.amp || 0.1, s0 = Math.round(t0 * SR);
  const n = Math.min(out.length - s0, Math.round((dur + 0.25) * SR)), rel = Math.round(dur * SR);
  const r = o.rand;
  for (let h = 1; h <= 24; h++) {
    const f = h * f0 * Math.sqrt(1 + B * h * h);
    if (f > 5000) break;
    const a = amp / Math.pow(h, o.tilt || 0.8), k = (o.decay || 1.2) + (o.decayH || 0.35) * h, w = 2 * Math.PI * f / SR, ph = r() * 6.28;
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      let e = Math.exp(-k * t) * Math.min(1, i / (0.003 * SR));
      if (i > rel) e *= Math.exp(-(i - rel) / (0.06 * SR));
      out[s0 + i] += a * e * Math.sin(w * i + ph);
    }
  }
}
/**
 * 分解和弦：每小节八个八分音符（低八度根音、根三五、高八度根音、五三根），每个音响 0.9 秒、互相叠着。
 * 柱式和弦里几个音的泛音互相撞车，非谐和系数拟合不出来（真实曲目里抒情钢琴的柱式和弦也漏报），所以这里用分解和弦
 */
function brokenChords(nBars, o) {
  const out = new Float32Array(nBars * 2 * SR), r = rng(o.seed || 1);
  for (let b = 0; b < nBars; b++) {
    const ch = PROG[b % 4][1], seq = [ch[0] - 12, ch[0], ch[1], ch[2], ch[0] + 12, ch[2], ch[1], ch[0]];
    seq.forEach((m, j) => partialNote(out, b * 2 + j * 0.25, m, 0.9, Object.assign({ rand: r }, o)));
  }
  return out;
}
function biquad(x, c) {
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = c.b0 * x[i] + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}
function lp(f0, q) {
  const w = 2 * Math.PI * f0 / SR, al = Math.sin(w) / (2 * (q || 0.707)), cw = Math.cos(w), a0 = 1 + al;
  return { b0: (1 - cw) / 2 / a0, b1: (1 - cw) / a0, b2: (1 - cw) / 2 / a0, a1: -2 * cw / a0, a2: (1 - al) / a0 };
}
function hp(f0, q) {
  const w = 2 * Math.PI * f0 / SR, al = Math.sin(w) / (2 * (q || 0.707)), cw = Math.cos(w), a0 = 1 + al;
  return { b0: (1 + cw) / 2 / a0, b1: -(1 + cw) / a0, b2: (1 + cw) / 2 / a0, a1: -2 * cw / a0, a2: (1 - al) / a0 };
}
/** 锯齿波（相位累加） */
const sawRand = rng(99);
function sawInto(out, s0, s1, f, amp, envFn, r) {
  let ph = (r || sawRand)();
  for (let i = s0; i < s1 && i < out.length; i++) {
    ph += f / SR; if (ph >= 1) ph -= 1;
    out[i] += amp * envFn(i - s0) * (2 * ph - 1);
  }
}
/** 一根拨弦（卡普拉斯–斯特朗）：loop 越接近 1 响得越久 */
function ksString(out, s0, f, dur, amp, loop, r) {
  const L = Math.max(2, Math.floor(SR / f)), buf = new Float32Array(L + 1), n = Math.min(out.length - s0, Math.round(dur * SR));
  for (let i = 0; i <= L; i++) buf[i] = r() * 2 - 1;
  let p = 0;
  for (let i = 0; i < n; i++) {
    const nx = (p + 1) % (L + 1), v = buf[p];
    buf[p] = loop * 0.5 * (v + buf[nx]);
    out[s0 + i] += amp * v * Math.min(1, (n - i) / 200);
    p = nx;
  }
}
/**
 * 失真节奏吉他：强力和弦（根音 + 五度 + 八度）八分音符拨弦，过载削波；左右两轨各弹一遍（音准、时值略有出入），
 * 再过两级 4.5 kHz 低通当音箱。gain 小就是同样的两轨干净吉他
 */
function guitarTakes(nBars, gain) {
  const out = new Float32Array(nBars * 2 * SR), roots = [40, 43, 45, 38];
  [[0, 0, 1], [8, 0.011, 2]].forEach(([cents, off, seed]) => {
    const raw = new Float32Array(out.length), r = rng(seed);
    for (let b = 0; b < nBars; b++) {
      for (let q = 0; q < 8; q++) {
        const t = b * 2 + q * 0.25 + off + 0.004 * (r() - 0.5);
        [0, 7, 12].forEach((iv, j) => ksString(raw, Math.round((t + 0.004 * j) * SR), hz(roots[b % 4] + iv) * Math.pow(2, (cents + 4 * (r() - 0.5)) / 1200), 0.25, 0.25, 0.998, r));
      }
    }
    for (let i = 0; i < out.length; i++) out[i] += 0.5 * Math.tanh(gain * raw[i]);
  });
  return biquad(biquad(biquad(out, lp(4500, 0.8)), lp(4500, 0.8)), hp(80));
}
/** 慢起音的锯齿铺底：每小节一个三和弦，两层 ±0.3% 失谐（r：自带的随机相位；不给就用共享的 sawRand，老测试的相位不变） */
function sawPad(nBars, r) {
  const out = new Float32Array(nBars * 2 * SR);
  for (let b = 0; b < nBars; b++) {
    const s0 = Math.round(b * 2 * SR), len = Math.round(2.2 * SR), att = 0.25 * SR, rl = 0.2 * SR;
    const env = i => Math.min(1, i / att) * (i > len - rl ? Math.max(0, (len - i) / rl) : 1);
    PROG[b % 4][1].forEach(m => { [-0.003, 0.003].forEach(d => sawInto(out, s0, s0 + len, hz(m) * (1 + d), 0.05, env, r)); });
  }
  return biquad(out, lp(2500));
}
/** 卡普拉斯–斯特朗扫弦：每拍一下，六根弦依次 20 ms 起振，下扫上扫交替 */
function ksStrums(nBars) {
  const out = new Float32Array(nBars * 2 * SR), r = rng(7);
  const shapes = [[48, 52, 55, 60, 64, 67], [45, 52, 57, 60, 64, 69], [41, 48, 53, 57, 60, 65], [43, 47, 50, 55, 59, 67]];
  for (let b = 0; b < nBars; b++) {
    for (let k = 0; k < 4; k++) {
      const down = k % 2 === 0, sh = shapes[b % 4], t = b * 2 + k * 0.5;
      sh.forEach((m, j) => ksString(out, Math.round((t + 0.02 * (down ? j : sh.length - 1 - j)) * SR), hz(m), 0.5, 0.06, 0.996, r));
    }
  }
  return out;
}
/**
 * 八分音符的流行扫弦（卡普拉斯–斯特朗）：拍上下扫六根弦（重），反拍上扫高四根弦（轻），每根弦响 0.3 秒就被下一下扫弦闷掉。
 * 整小节看和弦一直在，但每一下都是先响后掉、下扫比上扫响：不是铺底；最低那根弦是和弦的根音，不是贝斯
 */
function ksStrums8(nBars) {
  const out = new Float32Array(nBars * 2 * SR), r = rng(17);
  const shapes = [[48, 55, 60, 64, 67, 72], [45, 52, 57, 60, 64, 69], [41, 48, 53, 57, 60, 65], [43, 50, 55, 59, 62, 67]];
  for (let b = 0; b < nBars; b++) {
    for (let e = 0; e < 8; e++) {
      const down = e % 2 === 0, sh = shapes[b % 4], strings = down ? sh : sh.slice(2).reverse(), t = b * 2 + e * 0.25;
      strings.forEach((m, j) => ksString(out, Math.round((t + 0.015 * j) * SR), hz(m), 0.3, down ? 0.1 : 0.06, 0.996, r));
    }
  }
  return out;
}
/** 正弦超低频：每小节低音 1 秒，再滑到高八度（120 ms 滑音），小节末滑回下一个低音 */
function slidingSub(nBars) {
  const out = new Float32Array(nBars * 2 * SR), lows = [33, 31, 29, 28], gl = 0.12;
  let ph = 0;
  for (let i = 0; i < out.length; i++) {
    const t = i / SR, b = Math.floor(t / 2), tb = t - b * 2, lo = lows[b % 4], hi = lo + 12, nextLo = lows[(b + 1) % 4];
    let m;
    if (tb < 1) m = lo;
    else if (tb < 1 + gl) m = lo + 12 * (tb - 1) / gl;
    else if (tb < 2 - gl) m = hi;
    else m = hi + (nextLo - hi) * (tb - (2 - gl)) / gl;
    ph += hz(m) / SR;
    out[i] = 0.4 * Math.sin(2 * Math.PI * ph);
  }
  return out;
}
/** 拨弦贝斯：四分音符跟和弦根音，谐波丰富，每个音按 26 dB/s 衰减 */
function pluckedBass(nBars) {
  const out = new Float32Array(nBars * 2 * SR), r = rng(3), roots = [36, 33, 41, 43];
  for (let b = 0; b < nBars; b++) {
    for (let k = 0; k < 4; k++) {
      const m = roots[b % 4] + (k === 2 ? 7 : 0);
      partialNote(out, b * 2 + k * 0.5, m, 0.45, { rand: r, amp: 0.25, tilt: 1, decay: 3, decayH: 0.6 });
    }
  }
  return out;
}

// ---------- 鼓 ----------

function addAt(out, s0, n, fn) { for (let i = 0; i < n && s0 + i < out.length; i++) if (s0 + i >= 0) out[s0 + i] += fn(i); }
function kick(out, t) {
  let ph = 0;
  addAt(out, Math.round(t * SR), Math.round(0.35 * SR), i => { const tt = i / SR; ph += (45 + 110 * Math.exp(-tt / 0.03)) / SR; return 0.8 * Math.exp(-tt / 0.12) * Math.sin(2 * Math.PI * ph); });
}
function snare(out, t, r, amp) {
  addAt(out, Math.round(t * SR), Math.round(0.3 * SR), i => { const tt = i / SR; return (amp || 1) * (0.35 * (r() * 2 - 1) * Math.exp(-tt / 0.06) + 0.3 * Math.sin(2 * Math.PI * 190 * tt) * Math.exp(-tt / 0.05)); });
}
/** 拍手：四层间隔 9–11 ms 的短噪声，之后接一段短尾巴 */
function clap(out, t, r) {
  [0, 0.009, 0.019, 0.030].forEach((d, j) => addAt(out, Math.round((t + d) * SR), Math.round(0.012 * SR), i => 0.45 * (r() * 2 - 1) * Math.exp(-i / (0.0025 * SR)) * (j === 3 ? 0.9 : 1)));
  addAt(out, Math.round((t + 0.03) * SR), Math.round(0.25 * SR), i => 0.25 * (r() * 2 - 1) * Math.exp(-i / (0.05 * SR)));
}
function hat(out, t, r, amp) { addAt(out, Math.round(t * SR), Math.round(0.05 * SR), i => (amp || 0.12) * (r() * 2 - 1) * Math.exp(-i / (0.012 * SR))); }
function crash(out, t, r) { addAt(out, Math.round(t * SR), Math.round(2.5 * SR), i => 0.3 * (r() * 2 - 1) * Math.exp(-i / (0.8 * SR))); }
function tom(out, t, r, f) {
  addAt(out, Math.round(t * SR), Math.round(0.25 * SR), i => { const tt = i / SR; return 0.45 * Math.sin(2 * Math.PI * f * tt) * Math.exp(-tt / 0.1) + 0.1 * (r() * 2 - 1) * Math.exp(-tt / 0.03); });
}
/**
 * 鼓组：kick 1、3 拍，反拍 snare 或 clap，踩镲八分。o.fills：每段最后一小节后半变成十六分的通通鼓；
 * o.crash：每段开头一下镲片；o.rolls：每两小节第三拍踩镲 32 分音符连打。四小节一段。
 */
function drumLoop(nBars, o) {
  const raw = new Float32Array(nBars * 2 * SR + SR), r = rng(o.seed || 11), lead = 0.5;
  const hatBuf = new Float32Array(raw.length), noiseBuf = new Float32Array(raw.length);
  for (let b = 0; b < nBars; b++) {
    const t0 = lead + b * 2, fillBar = o.fills && b % 4 === 3;
    for (let k = 0; k < 4; k++) {
      const t = t0 + k * 0.5;
      if (fillBar && k >= 2) {
        for (let s = 0; s < 4; s++) tom(raw, t + s * 0.125, r, [220, 180, 150, 120][s]);
        continue;
      }
      if (k === 0 || k === 2) kick(raw, t);
      if (k === 1 || k === 3) (o.clap ? clap : snare)(raw, t, r);
      hat(hatBuf, t, r); hat(hatBuf, t + 0.25, r, 0.08);
      if (o.rolls && b % 2 === 1 && k === 2) for (let s = 1; s < 8; s++) hat(hatBuf, t + s * 0.0625, r, 0.1);
    }
    if (o.crash && b % 4 === 0 && b > 0) crash(noiseBuf, t0, r);
  }
  const hh = biquad(hatBuf, hp(7000)), cr = biquad(noiseBuf, hp(5000));
  for (let i = 0; i < raw.length; i++) raw[i] += hh[i] + cr[i];
  return raw;
}

// ---------- 测试 ----------

const cache = new Map();
function once(key, fn) { if (!cache.has(key)) cache.set(key, fn()); return cache.get(key); }

test('接口：返回 layers / perBar / bass / perc，形状对，没有 NaN、没有 808，五分钟的歌 1.5 秒左右', async () => {
  const n = 16, mono = brokenChords(n, { B: 4e-4, seed: 2 });
  const r = await timbre.analyze(inputOf(mono), gridCtx(n), null);
  assert.ok(Array.isArray(r.layers) && r.layers.length >= 1);
  assert.equal(typeof r.perBar, 'object');
  for (const l of r.layers) {
    for (const k of ['id', 'en', 'zh', 'enSoft', 'zhSoft', 'role', 'why']) assert.equal(typeof l[k], 'string', k);
    assert.ok(l.conf >= 0.45 && l.conf <= 1);
    assert.ok(l.share >= 0 && l.share <= 1);
    assert.ok(/\d/.test(l.why), '依据要带测量数字：' + l.why);
    assert.equal(r.perBar[l.id].length, n);
    assert.ok(r.perBar[l.id].every(v => v >= 0 && v <= 1));
  }
  assert.ok(['sub', 'synth', 'plucked', 'none'].includes(r.bass.kind));
  for (const k of ['en', 'zh', 'why', 'glide', 'roots', 'walking', 'pedal', 'lo', 'hi']) assert.ok(k in r.bass, k);
  assert.equal(r.perc.perSection.length, 4);
  for (const k of ['clap', 'crash', 'fills', 'rolls']) assert.ok(k in r.perc, k);
  const json = JSON.stringify(r);
  assert.ok(!/NaN|Infinity/.test(json));
  assert.ok(!/808/.test(json), '不许出现 808');

  // 进度单调、最后到 1
  const ps = [];
  await timbre.analyze(inputOf(mono), gridCtx(n), x => ps.push(x));
  assert.ok(ps.length >= 3 && ps.every((x, i) => i === 0 || x >= ps[i - 1]) && ps[ps.length - 1] === 1);

  // 五分钟：Node 上预算 1.5 秒左右，测试机慢一些给到 4 秒
  const long = new Float32Array(300 * SR);
  for (let i = 0; i < long.length; i++) long[i] = mono[i % mono.length];
  const t1 = Date.now();
  await timbre.analyze(inputOf(long), gridCtx(150), null);
  assert.ok(Date.now() - t1 < 4000, '耗时 ' + (Date.now() - t1) + ' ms');
});

test('钢琴：分音被拉宽（B = 4×10⁻⁴）的衰减音报钢琴、量出来的 B 对得上；同样的包络但分音是整数倍的不报', async () => {
  const n = 16;
  for (const B of [4e-4, 2e-4]) {
    const piano = await timbre.analyze(inputOf(brokenChords(n, { B, seed: 2 })), gridCtx(n));
    const p = layer(piano, 'piano');
    assert.ok(p, 'B=' + B + ' 应当报钢琴：' + JSON.stringify(ids(piano)));
    assert.ok(p.conf >= 0.65, '置信 ' + p.conf);
    assert.ok(Math.abs(p.evidence.medianB - B * 1e4) < 0.35 * B * 1e4, '量出的 B ' + p.evidence.medianB + '×10⁻⁴');
    assert.ok(!ids(piano).includes('distorted_guitar') && !ids(piano).includes('pad'), JSON.stringify(ids(piano)));
    assert.equal(piano.bass.kind, 'none', '钢琴左手不当成贝斯：' + JSON.stringify(piano.bass));
    assert.ok(/钢琴/.test(piano.bass.why));
  }
  for (const seed of [2, 3]) {
    const harm = await timbre.analyze(inputOf(brokenChords(n, { B: 0, seed })), gridCtx(n));
    assert.ok(!ids(harm).includes('piano'), '整数倍分音不是钢琴：' + JSON.stringify(ids(harm)));
    assert.ok(!ids(harm).includes('pad'), '一秒就衰减掉的音不是铺底');
  }
});

test('扫弦（卡普拉斯–斯特朗、弦间 20 ms）：不误报钢琴，也不报失真', async () => {
  // 已知局限：每拍重扫一次的和弦电平撑得住，会被当成“持续的和声铺底”（这里 pad 0.76）；真实的原声吉他曲目是 0.24，没报
  const n = 16, r = await timbre.analyze(inputOf(ksStrums(n)), gridCtx(n));
  for (const id of ['piano', 'distorted_guitar']) assert.ok(!ids(r).includes(id), id + '：' + JSON.stringify(ids(r)));
});

test('失真吉他：两轨削波的强力和弦 + 音箱高频断崖报失真；同样两轨不削波就不报', async () => {
  const n = 16;
  const dist = await timbre.analyze(inputOf(guitarTakes(n, 60)), gridCtx(n));
  const d = layer(dist, 'distorted_guitar');
  assert.ok(d, '应当报失真吉他：' + JSON.stringify(dist.layers));
  assert.ok(d.conf >= 0.65 && d.evidence.share >= 0.5, JSON.stringify(d.evidence));
  assert.ok(d.evidence.flatness >= 0.3 && d.evidence.cliffDb <= -12, JSON.stringify(d.evidence));
  assert.ok(!ids(dist).includes('piano') && !ids(dist).includes('pad'), JSON.stringify(ids(dist)));

  const clean = await timbre.analyze(inputOf(guitarTakes(n, 1)), gridCtx(n));
  assert.ok(!ids(clean).includes('distorted_guitar'), '干净的吉他不是失真：' + JSON.stringify(ids(clean)));
  assert.ok(!ids(clean).includes('piano'));
});

test('铺底：慢起音的锯齿三和弦每小节撑满报 Pad', async () => {
  const n = 16, r = await timbre.analyze(inputOf(sawPad(n)), gridCtx(n));
  const p = layer(r, 'pad');
  assert.ok(p, '应当报 Pad：' + JSON.stringify(ids(r)));
  assert.ok(p.conf >= 0.65 && p.evidence.share >= 0.5, JSON.stringify(p));
  assert.ok(!ids(r).includes('piano') && !ids(r).includes('distorted_guitar'), JSON.stringify(ids(r)));
});

test('低音：带滑音的正弦超低频 → sub、滑音占多数；拨弦贝斯 → plucked、跟根音', async () => {
  const n = 16;
  const sub = await timbre.analyze(inputOf(slidingSub(n)), gridCtx(n));
  assert.equal(sub.bass.kind, 'sub', JSON.stringify(sub.bass));
  assert.ok(sub.bass.conf >= 0.65);
  assert.ok(sub.bass.glide > 0.3, '滑音 ' + sub.bass.glide);
  assert.equal(sub.bass.en, 'gliding sub bass');
  assert.ok(/滑/.test(sub.bass.zh) && /滑/.test(sub.bass.why));
  assert.ok(sub.bass.lo <= 30 && sub.bass.hi >= 40 && sub.bass.hi <= 46, sub.bass.lo + '–' + sub.bass.hi);

  const pl = await timbre.analyze(inputOf(pluckedBass(n)), gridCtx(n));
  assert.equal(pl.bass.kind, 'plucked', JSON.stringify(pl.bass));
  assert.equal(pl.bass.glide, 0);
  assert.ok(pl.bass.roots >= 0.6, '根音 ' + pl.bass.roots);
  assert.equal(pl.bass.pedal, false);
  assert.equal(pl.layers.length, 0, '单独的贝斯不报别的乐器：' + JSON.stringify(ids(pl)));
});

const TRUTH = { lead: 0.5, nBars: 16 };
const mixOf = (...xs) => { const o = new Float32Array(Math.max(...xs.map(x => x.length))); xs.forEach(x => { for (let i = 0; i < x.length; i++) o[i] += x[i]; }); return o; };
const late = (x, s) => { const o = new Float32Array(x.length + Math.round(s * SR)); o.set(x, Math.round(s * SR)); return o; };

test('低音：没有贝斯的铺底 / 扫弦（加不加鼓），最低的和弦音不当成贝斯；同样的编配加上真贝斯照样报', async () => {
  // 以前：铺底 + 鼓报“拨弦贝斯 0.86”（F3–C4，其实是三和弦的最低音），独奏扫弦报“拨弦贝斯 0.9”（G2–C4，最低那根弦）
  const n = 16;
  const padDrums = mixOf(late(sawPad(n, rng(31)), 0.5), drumLoop(n, {}));
  const a = await timbre.analyze(inputOf(padDrums), await heardCtx(padDrums, TRUTH));
  assert.equal(a.bass.kind, 'none', JSON.stringify(a.bass));
  assert.equal(a.bass.conf, 0);
  assert.ok(/和弦的低音声部/.test(a.bass.why), a.bass.why);
  assert.ok(ids(a).includes('pad'), '铺底还在：' + JSON.stringify(ids(a)));

  const strum = await timbre.analyze(inputOf(ksStrums8(n)), gridCtx(n));
  assert.equal(strum.bass.kind, 'none', JSON.stringify(strum.bass));
  assert.ok(/和弦的低音声部/.test(strum.bass.why), strum.bass.why);
  const strumDrums = mixOf(late(ksStrums8(n), 0.5), drumLoop(n, {}));
  const sd = await timbre.analyze(inputOf(strumDrums), await heardCtx(strumDrums, TRUTH));
  assert.equal(sd.bass.kind, 'none', JSON.stringify(sd.bass));

  // 对照：同样的铺底 / 扫弦 + 鼓，再加一条低八度以上的拨弦贝斯（四分音符，全落在鼓点上）→ 照样报拨弦贝斯
  for (const bed of [sawPad(n, rng(31)), ksStrums8(n)]) {
    const x = mixOf(late(bed, 0.5), drumLoop(n, {}), late(pluckedBass(n), 0.5));
    const r = await timbre.analyze(inputOf(x), await heardCtx(x, TRUTH));
    assert.equal(r.bass.kind, 'plucked', JSON.stringify(r.bass));
    assert.ok(r.bass.lo <= 36 && r.bass.evidence.chordVoice < 0.3, JSON.stringify(r.bass.evidence));
  }
});

test('低音：钢琴底下单独的一条拨弦贝斯（低两个八度）不当成钢琴左手', async () => {
  // 以前只要听出钢琴（≥ 0.65），低音区的音一律算钢琴左手
  const n = 16, bass = new Float32Array(n * 2 * SR), r = rng(5);
  for (let b = 0; b < n; b++) for (let k = 0; k < 4; k++) partialNote(bass, b * 2 + k * 0.5, [36, 33, 29, 31][b % 4], 0.45, { rand: r, amp: 0.15, tilt: 1, decay: 1.5, decayH: 0.4 });
  const x = mixOf(brokenChords(n, { B: 4e-4, seed: 2 }), bass);
  const res = await timbre.analyze(inputOf(x), gridCtx(n));
  assert.ok(ids(res).includes('piano'), JSON.stringify(ids(res)));
  assert.equal(res.bass.kind, 'plucked', JSON.stringify(res.bass));
  assert.ok(/单独/.test(res.bass.why), res.bass.why);
});

/** 钢琴的音：分音拉宽（B = 4×10⁻⁴），基频每秒掉 15 dB 左右 */
const PNO = { B: 4e-4, decay: 1.2, decayH: 0.5, tilt: 0.8 };
/** 独奏钢琴“嘭–嚓–嚓–嚓”：左手第一拍弹根音（低两个八度），二到四拍弹三和弦，右手每小节一个长音的旋律 */
function oompahPiano(nBars) {
  const out = new Float32Array(nBars * 2 * SR), r = rng(4);
  for (let b = 0; b < nBars; b++) {
    const ch = PROG[b % 4][1];
    partialNote(out, b * 2, ch[0] - 24, 0.8, Object.assign({ rand: r, amp: 0.2 }, PNO));
    for (let k = 1; k < 4; k++) ch.forEach(m => partialNote(out, b * 2 + k * 0.5, m, 0.7, Object.assign({ rand: r, amp: 0.09 }, PNO)));
    partialNote(out, b * 2, [76, 74, 72, 74, 76, 79, 77, 76][b % 8], 1.8, Object.assign({ rand: r, amp: 0.2 }, PNO));
  }
  return out;
}
/** 一拍一下、很快掉下去的拨弦贝斯（基频每秒掉 7·k dB 左右，第四拍跳到五度上） */
function fastPluck(nBars, amp, k) {
  const out = new Float32Array(nBars * 2 * SR), r = rng(9);
  for (let b = 0; b < nBars; b++) for (let q = 0; q < 4; q++) partialNote(out, b * 2 + q * 0.5, [36, 33, 29, 31][b % 4] + (q === 3 ? 7 : 0), 0.45, { rand: r, amp, tilt: 1, decay: k, decayH: 1.5 });
  return out;
}

test('低音：独奏钢琴的“嘭–嚓–嚓”（左手第一拍一个低音、后面几拍弹和弦）不分出一条贝斯', async () => {
  // 以前：低音区六成是和弦音、本该判“钢琴左手”，却把下面那条 F1–C2 单独分出来报成“拨弦贝斯 0.82”。
  // 左手的低音和钢琴自己的音一样每秒掉 15 dB 左右，是同一件乐器
  const n = 16, r = await timbre.analyze(inputOf(oompahPiano(n)), gridCtx(n));
  assert.ok(ids(r).includes('piano'), JSON.stringify(ids(r)));
  assert.equal(r.bass.kind, 'none', JSON.stringify(r.bass));
  assert.ok(/左手/.test(r.bass.why), r.bass.why);
});

test('低音：分解和弦的钢琴底下一下一下很快掉下去的拨弦贝斯，不当成钢琴左手', async () => {
  // 以前：分解和弦一直在低音区里，整条线中位被拉高、和弦音不到两成半，听出钢琴（≥ 0.65）就一律算钢琴左手。
  // 现在钢琴最低起音下面一个八度以外的那些音每秒掉 60 dB 以上，钢琴自己的音只掉 14–16 dB：单独分出来报
  const n = 16;
  for (const [amp, k] of [[0.2, 6], [0.3, 8]]) {
    const x = mixOf(brokenChords(n, { B: 4e-4, seed: 2 }), fastPluck(n, amp, k));
    const res = await timbre.analyze(inputOf(x), gridCtx(n));
    assert.ok(ids(res).includes('piano'), JSON.stringify(ids(res)));
    assert.equal(res.bass.kind, 'plucked', amp + '/' + k + '：' + JSON.stringify(res.bass));
    assert.ok(res.bass.lo <= 31 && res.bass.hi <= 43, res.bass.lo + '–' + res.bass.hi);
    const sp = res.bass.evidence.split;
    assert.ok(sp && sp.lineDecay <= -40 && sp.pianoDecay >= -25, JSON.stringify(sp));
    assert.ok(/不是钢琴左手/.test(res.bass.why), res.bass.why);
  }
});

test('铺底：八分音符的扫弦（拍上重扫、反拍轻扫，每一下先响后掉）不报 Pad，加鼓、加贝斯也不报', async () => {
  // 以前：扫弦 + 鼓报 Pad 0.7，再加贝斯报 0.9（整小节看和弦一直在、前后 30% 电平差不到 3 dB）
  const n = 16;
  const solo = await timbre.analyze(inputOf(ksStrums8(n)), gridCtx(n));
  assert.ok(!ids(solo).includes('pad'), JSON.stringify(solo.layers.map(l => [l.id, l.conf])));
  for (const withBass of [false, true]) {
    const x = withBass ? mixOf(late(ksStrums8(n), 0.5), drumLoop(n, {}), late(pluckedBass(n), 0.5)) : mixOf(late(ksStrums8(n), 0.5), drumLoop(n, {}));
    const r = await timbre.analyze(inputOf(x), await heardCtx(x, TRUTH));
    assert.ok(!ids(r).includes('pad'), (withBass ? '加贝斯：' : '') + JSON.stringify(r.layers.map(l => [l.id, l.conf])));
  }
  // 对照：慢起音的锯齿铺底 + 鼓 + 同一条拨弦贝斯（贝斯的泛音正好落在大三和弦上）→ Pad 照报
  const pad = mixOf(late(sawPad(n, rng(31)), 0.5), drumLoop(n, {}), late(pluckedBass(n), 0.5));
  const p = await timbre.analyze(inputOf(pad), await heardCtx(pad, TRUTH));
  assert.ok(ids(p).includes('pad'), JSON.stringify(ids(p)));
});

test('低音：808 式的滑音正好落在底鼓上也算滑音', async () => {
  // 以前换音处只要有底鼓就整个跳过：滑音的起点、终点都踩着底鼓的时候，一次换音都不算，滑音 0
  const n = 16, x = mixOf(late(slidingSub(n), 0.5), drumLoop(n, {}));
  const r = await timbre.analyze(inputOf(x), await heardCtx(x, TRUTH));
  assert.equal(r.bass.kind, 'sub', JSON.stringify(r.bass));
  assert.ok(r.bass.glide >= 0.4 && r.bass.evidence.transitions >= 6, JSON.stringify([r.bass.glide, r.bass.evidence]));
  // 对照：同样的底鼓配上直接跳八度、不滑的超低频 → 不报滑音（底鼓自己的音高下扫不能当成滑音）
  const jump = new Float32Array(n * 2 * SR);
  let ph = 0;
  for (let i = 0; i < jump.length; i++) { const t = i / SR, b = Math.floor(t / 2), lo = [33, 31, 29, 28][b % 4]; ph += hz(t - b * 2 < 1 ? lo : lo + 12) / SR; jump[i] = 0.4 * Math.sin(2 * Math.PI * ph); }
  const y = mixOf(late(jump, 0.5), drumLoop(n, {}));
  const j = await timbre.analyze(inputOf(y), await heardCtx(y, TRUTH));
  assert.equal(j.bass.glide, 0, JSON.stringify([j.bass.glide, j.bass.evidence]));
});

/** 正弦超低频：每小节一个根音（C2 A1 F1 G1，相邻只差 2–5 个半音），小节末用 gl 秒滑到下一个根音，正好落在下一小节第一拍的底鼓上；gl = 0 是硬换音 */
function rootSub(nBars, gl) {
  const out = new Float32Array(nBars * 2 * SR), roots = [36, 33, 29, 31];
  let ph = 0;
  for (let i = 0; i < out.length; i++) {
    const t = i / SR, b = Math.floor(t / 2), tb = t - b * 2, r = roots[b % 4], nx = roots[(b + 1) % 4];
    const m = gl > 0 && tb > 2 - gl ? r + (nx - r) * (tb - (2 - gl)) / gl : r;
    ph += hz(m) / SR;
    out[i] = 0.4 * Math.sin(2 * Math.PI * ph) + 0.04 * Math.sin(4 * Math.PI * ph);
  }
  return out;
}

test('低音：只差几个半音的滑音（两个峰分不开）落在底鼓上照样算；同样的音硬换不算', async () => {
  // 以前两个音相距不到 24 Hz（低音区几个半音）的换音一律不判，滑 0.25 秒也是滑音 0；
  // 现在看音高从 10% 走到 90% 用了多久：硬换音被 186 ms 的窗抹成 2–3 帧，0.25 秒的滑音走 10 帧左右
  const n = 16;
  const x = mixOf(late(rootSub(n, 0.25), 0.5), drumLoop(n, {}));
  const g = await timbre.analyze(inputOf(x), await heardCtx(x, TRUTH));
  assert.equal(g.bass.kind, 'sub', JSON.stringify(g.bass));
  assert.ok(g.bass.glide >= 0.5 && g.bass.evidence.transitions >= 6, JSON.stringify([g.bass.glide, g.bass.evidence]));
  assert.equal(g.bass.en, 'gliding sub bass');
  const y = mixOf(late(rootSub(n, 0), 0.5), drumLoop(n, {}));
  const s = await timbre.analyze(inputOf(y), await heardCtx(y, TRUTH));
  assert.equal(s.bass.kind, 'sub', JSON.stringify(s.bass));
  assert.ok(s.bass.glide < 0.3 && s.bass.en !== 'gliding sub bass', JSON.stringify([s.bass.glide, s.bass.evidence]));
});

test('低音：铺底下面一拍一下、很快掉下去的拨弦贝斯（踩在底鼓和军鼓上）照样报，音区是贝斯自己的', async () => {
  // 以前：贝斯掉下去以后最低的谱峰换成了铺底的最低音，两条线混在一起，整条线被报成 F1–C4 的“合成器贝斯”
  // （音都太短、量不出衰减，只凭泛音多就说“电平撑住”）；更早是把铺底的最低音（F3–C4）报成贝斯。贝斯踩在底鼓上的短音还被当成鼓身丢掉
  const n = 16, bass = new Float32Array(n * 2 * SR), r = rng(8);
  for (let b = 0; b < n; b++) for (let k = 0; k < 4; k++) partialNote(bass, b * 2 + k * 0.5, [36, 33, 29, 31][b % 4] + (k === 3 ? 7 : 0), 0.45, { rand: r, amp: 0.2, tilt: 1, decay: 6, decayH: 1.5 });
  const x = mixOf(late(sawPad(n, rng(31)), 0.5), drumLoop(n, {}), late(bass, 0.5));
  const res = await timbre.analyze(inputOf(x), await heardCtx(x, TRUTH));
  assert.equal(res.bass.kind, 'plucked', JSON.stringify(res.bass));
  assert.ok(res.bass.lo <= 31 && res.bass.hi <= 43, res.bass.lo + '–' + res.bass.hi);
  assert.ok(res.bass.evidence.split && res.bass.evidence.decay <= -20, JSON.stringify(res.bass.evidence));
});
const loopA = () => once('A', async () => { const m = drumLoop(16, { fills: true, crash: true }); return { m, r: await timbre.analyze(inputOf(m), await heardCtx(m, TRUTH)) }; });
const loopB = () => once('B', async () => { const m = drumLoop(16, { clap: true, rolls: true }); return { m, r: await timbre.analyze(inputOf(m), await heardCtx(m, TRUTH)) }; });

test('打击乐：军鼓不是拍手，拍手是拍手', async () => {
  const { r: a } = await loopA(), { r: b } = await loopB();
  assert.ok(a.perc.clap !== null && a.perc.clap <= 0.2, '军鼓 ' + a.perc.clap + ' ' + JSON.stringify(a.perc.evidence.clap));
  assert.ok(b.perc.clap !== null && b.perc.clap >= 0.6, '拍手 ' + b.perc.clap + ' ' + JSON.stringify(b.perc.evidence.clap));
  assert.ok(/拍手/.test(b.perc.why.clap));
});

test('打击乐：段落开头的镲片、段落结尾的加花、踩镲滚奏', async () => {
  const { r: a } = await loopA(), { r: b } = await loopB();
  assert.deepEqual(a.perc.perSection.map(s => s.crashIn), [false, true, true, true], JSON.stringify(a.perc.evidence.crash));
  assert.deepEqual(a.perc.perSection.map(s => s.fillOut), [true, true, true, false], JSON.stringify(a.perc.evidence.fills));
  assert.equal(a.perc.crash, 1);
  assert.equal(a.perc.fills, 1);
  assert.equal(a.perc.rolls, false);
  assert.equal(b.perc.crash, 0, JSON.stringify(b.perc.evidence.crash));
  assert.equal(b.perc.fills, 0, JSON.stringify(b.perc.evidence.fills));
  assert.equal(b.perc.rolls, true, JSON.stringify(b.perc.evidence.rolls));
});

test('纯鼓、白噪声、静音、太短：什么乐器都不报，也不抛错', async () => {
  const { r: a } = await loopA(), { r: b } = await loopB();
  assert.deepEqual(ids(a), []);
  assert.deepEqual(ids(b), []);
  assert.equal(a.bass.kind, 'none', '底鼓不是贝斯：' + JSON.stringify(a.bass));

  const r = rng(9), noise = new Float32Array(30 * SR);
  for (let i = 0; i < noise.length; i++) noise[i] = 0.2 * (r() * 2 - 1);
  const nz = await timbre.analyze(inputOf(noise), gridCtx(15));
  assert.deepEqual(ids(nz), []);
  assert.equal(nz.bass.kind, 'none');

  const sil = await timbre.analyze(inputOf(new Float32Array(30 * SR)), gridCtx(15));
  assert.deepEqual(ids(sil), []);
  assert.equal(sil.bass.kind, 'none');
  assert.equal(sil.perc.perSection.length, 4);

  const short = await timbre.analyze(inputOf(brokenChords(4, { B: 4e-4, seed: 1 }).subarray(0, 8 * SR)), gridCtx(4));
  assert.deepEqual(ids(short), []);

  // 乱给的输入也不抛
  const bad = await timbre.analyze({ mono: new Float32Array(10) }, null);
  assert.deepEqual(bad.layers, []);
  const nan = new Float32Array(20 * SR).fill(NaN);
  const rn = await timbre.analyze(inputOf(nan), gridCtx(10));
  assert.deepEqual(rn.layers, []);
});

test('主旋律：音高平、长音撑得住、电平不动 → 合成器主音；同样的音高换成衰减的击弦音不报', async () => {
  // melody 由 melody.js 给（这里直接给答案）：8 秒起 40 个 0.35 秒的音
  const n = 16, notes = [];
  for (let i = 0; i < 40; i++) notes.push({ t0: 8 + i * 0.4, t1: 8 + i * 0.4 + 0.35, midi: 72 + [0, 2, 4, 7, 4][i % 5] });
  const steadyMel = { present: true, notes, steady: 0.95, vibrato: { share: 0.02 }, glide: 0.03, vocalLike: 0.1 };
  const synth = sawPad(n), struck = sawPad(n), r = rng(4);
  for (const nt of notes) {
    const s0 = Math.round(nt.t0 * SR), s1 = Math.round(nt.t1 * SR);
    sawInto(synth, s0, s1, hz(nt.midi), 0.08, i => Math.min(1, i / 60, (s1 - s0 - i) / 60));
    partialNote(struck, nt.t0, nt.midi, nt.t1 - nt.t0, { rand: r, amp: 0.15, decay: 6, decayH: 1 });
  }
  const a = await timbre.analyze(inputOf(synth), gridCtx(n, { melody: steadyMel }));
  const s = layer(a, 'synth_lead');
  assert.ok(s && s.conf >= 0.65, JSON.stringify(a.layers.map(l => [l.id, l.conf, l.evidence])));
  assert.ok(s.evidence.sustained >= 0.8 && s.evidence.still >= 0.6, JSON.stringify(s.evidence));
  assert.equal(a.perBar.synth_lead[0], 0);
  assert.ok(a.perBar.synth_lead[6] > 0.5);
  assert.ok(ids(a).includes('pad'), '底下的铺底还在');

  const b = await timbre.analyze(inputOf(struck), gridCtx(n, { melody: steadyMel }));
  assert.ok(!ids(b).includes('synth_lead'), '击弦的旋律音高也平，但会衰减：' + JSON.stringify(b.layers.map(l => [l.id, l.evidence])));
  const voice = await timbre.analyze(inputOf(synth), gridCtx(n, { melody: Object.assign({}, steadyMel, { steady: 0.3, vibrato: { share: 0.5 }, glide: 0.3, vocalLike: 0.8 }) }));
  assert.ok(!ids(voice).includes('synth_lead'), '有颤音、滑音的旋律不是合成器');
  const none = await timbre.analyze(inputOf(synth), gridCtx(n, { melody: null }));
  assert.ok(!ids(none).includes('synth_lead'), '没有 melody 就不判');
});

test('三首示例：都报 Pad，贝斯是合成器贝斯、没有滑音、跟根音；不报钢琴和失真', async () => {
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const song = demo.renderSong(demo.DEMOS[i]), [L, R] = song.channels, mono = new Float32Array(L.length);
    for (let k = 0; k < L.length; k++) mono[k] = (L[k] + R[k]) / 2;
    const ctx = await heardCtx(mono, null, [L, R]);
    const r = await timbre.analyze({ mono, chans: [L, R] }, ctx);
    const name = demo.DEMOS[i].name;
    assert.ok(ids(r).includes('pad'), name + '：' + JSON.stringify(ids(r)));
    assert.ok(!ids(r).includes('piano') && !ids(r).includes('distorted_guitar'), name + '：' + JSON.stringify(ids(r)));
    assert.equal(r.bass.kind, 'synth', name + '：' + JSON.stringify(r.bass));
    assert.equal(r.bass.glide, 0, name);
    assert.ok(r.bass.roots >= 0.8, name + ' 根音 ' + r.bass.roots);
    assert.ok(r.perc.clap === null || r.perc.clap < 0.6, name + ' 拍手 ' + r.perc.clap);
    assert.equal(r.perc.perSection.length, ctx.sections.length);
  }
});

/** 808 式的低音：一小节一个超低频的音，起音之后拖着往下掉（decayDb：每秒掉多少 dB）；lows 是各小节的音高 */
function decayingSub(nBars, lows, decayDb, hold) {
  const out = new Float32Array(nBars * 2 * SR), k = decayDb / 8.686;
  for (let b = 0; b < nBars; b++) {
    const f = hz(lows[b % lows.length]), a = b * 2 * SR, len = Math.round((hold || 1.9) * SR);
    for (let i = 0; i < len; i++) {
      const t = i / SR;
      out[a + i] += 0.5 * Math.min(1, t / 0.004) * Math.min(1, (len - i) / 200) * Math.exp(-k * t) * (Math.sin(2 * Math.PI * f * t) + 0.12 * Math.sin(4 * Math.PI * f * t));
    }
  }
  return out;
}

test('808 式的低音：音区在超低频、每个音起音后拖着往下掉才叫 808；一直撑住的是超低频长音，音区高的是普通贝斯', async () => {
  const n = 16, LOW = [32, 28, 35, 30];   // G♯1 E1 B1 F♯1
  const r808 = await timbre.analyze(inputOf(decayingSub(n, LOW, 12)), gridCtx(n));
  assert.equal(r808.bass.style, '808', JSON.stringify(r808.bass));
  assert.equal(r808.bass.en, 'deep 808 bass');
  assert.equal(r808.bass.zh, '低沉的 808 式贝斯');
  assert.match(r808.bass.why, /808 式的低音/);
  assert.ok(r808.bass.conf >= 0.45, String(r808.bass.conf));
  // 同样的音区，一直撑住不掉：不叫 808
  const held = await timbre.analyze(inputOf(decayingSub(n, LOW, 0.5)), gridCtx(n));
  assert.notEqual(held.bass.style, '808', JSON.stringify(held.bass));
  assert.ok(!/808/.test(held.bass.en), held.bass.en);
  // 同样往下掉，但音区在 E2–B2（普通贝斯的音区）：不叫 808
  const high = await timbre.analyze(inputOf(decayingSub(n, [44, 40, 47, 42], 12)), gridCtx(n));
  assert.notEqual(high.bass.style, '808', JSON.stringify(high.bass));
  assert.ok(!/808/.test(high.bass.en), high.bass.en);
});
