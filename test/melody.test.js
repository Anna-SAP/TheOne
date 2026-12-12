'use strict';
// 主旋律线听写：用答案已知的合成信号检验音域、颤音 / 滑音、调式色彩、节奏位置、八度和“没有旋律”的情况。
const test = require('node:test');
const assert = require('node:assert/strict');
const demo = require('../js/demo.js');
const mel = require('../js/melody.js');

const SR = 22050;
const NN = mel.noteName;
const hz = m => 440 * Math.pow(2, (m - 69) / 12);
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/** 时长加权分位数 */
function wp(notes, p) {
  const a = notes.map(n => ({ v: n.midi, w: n.t1 - n.t0 })).sort((x, y) => x.v - y.v);
  const tot = a.reduce((s, x) => s + x.w, 0);
  let acc = 0;
  for (const x of a) { acc += x.w; if (acc >= p * tot - 1e-9) return x.v; }
  return a[a.length - 1].v;
}

// ---------- 合成信号 ----------

/** 谐波音源。notes: [{t0, dur, midi}]；o: {harm(h, f), H, amp, vib(音分), vibRate, glide(秒), attack} */
function voice(out, notes, o) {
  o = o || {};
  const n = out.length, harm = o.harm || (h => 1 / h), H = o.H || 12, amp = o.amp || 0.2;
  const pitch = new Float32Array(n).fill(NaN), env = new Float32Array(n);
  notes.forEach((nt, i) => {
    const s0 = Math.floor(nt.t0 * SR), s1 = Math.min(n, Math.floor((nt.t0 + nt.dur) * SR));
    const prev = i > 0 ? notes[i - 1] : null, connected = prev && Math.abs(prev.t0 + prev.dur - nt.t0) < 0.02;
    for (let s = s0; s < s1; s++) {
      const t = (s - s0) / SR;
      let m = nt.midi;
      if (o.glide && connected && t < o.glide) m = prev.midi + (nt.midi - prev.midi) * (0.5 - 0.5 * Math.cos(Math.PI * t / o.glide));
      if (o.vib && nt.dur >= 0.4 && t > 0.15) m += (o.vib / 100) * Math.min(1, (t - 0.15) / 0.15) * Math.sin(2 * Math.PI * (o.vibRate || 5.5) * (t - 0.15));
      pitch[s] = m;
      const att = Math.min(1, t / (o.attack || 0.02)), rel = Math.min(1, (nt.t0 + nt.dur - s / SR) / 0.03);
      env[s] = Math.max(env[s], att * rel);
    }
  });
  const ph = new Float64Array(H + 1);
  for (let s = 0; s < n; s++) {
    if (!(pitch[s] === pitch[s]) || env[s] <= 0) continue;
    const f = hz(pitch[s]);
    let v = 0;
    for (let h = 1; h <= H; h++) {
      ph[h] += 2 * Math.PI * f * h / SR;
      if (f * h < SR / 2) v += harm(h, f * h) * Math.sin(ph[h]);
    }
    out[s] += amp * env[s] * v;
  }
}
/** 持续的铺底和弦：[{t0, dur, midis}] */
function pad(out, chords, amp) {
  for (const c of chords) for (const m of c.midis) {
    const f = hz(m), s0 = Math.floor(c.t0 * SR), s1 = Math.min(out.length, Math.floor((c.t0 + c.dur) * SR));
    for (let s = s0; s < s1; s++) {
      const t = (s - s0) / SR, e = Math.min(1, t / 0.1) * Math.min(1, (s1 - s) / SR / 0.1);
      out[s] += amp * e * (Math.sin(2 * Math.PI * f * t) + 0.4 * Math.sin(4 * Math.PI * f * t) + 0.2 * Math.sin(6 * Math.PI * f * t));
    }
  }
}
/** 共振峰式的谐波包络（像元音 a） */
function formant(h, f) {
  const g = (fc, bw) => 1 / (1 + Math.pow((f - fc) / bw, 2));
  return 0.15 + g(750, 150) + 0.7 * g(1200, 200) + 0.3 * g(2600, 300);
}
/** 底鼓 + 军鼓 + 八分踩镲 */
function drums(out, bpm, seed) {
  const r = rng(seed), beat = 60 / bpm;
  for (let t = 0; t < out.length / SR; t += beat) {
    const s0 = Math.floor(t * SR);
    let ph = 0;
    for (let i = 0; i < 0.25 * SR && s0 + i < out.length; i++) { const tt = i / SR; ph += 2 * Math.PI * (45 + 110 * Math.exp(-tt * 28)) / SR; out[s0 + i] += 0.6 * Math.sin(ph) * Math.exp(-tt * 11); }
    if (Math.round(t / beat) % 2 === 1) for (let i = 0; i < 0.2 * SR && s0 + i < out.length; i++) out[s0 + i] += 0.35 * (r() * 2 - 1) * Math.exp(-i / SR / 0.05);
    for (let k = 0; k < 2; k++) {
      const s1 = s0 + Math.floor(k * beat / 2 * SR);
      let prev = 0;
      for (let i = 0; i < 0.05 * SR && s1 + i < out.length; i++) { const x = r() * 2 - 1; out[s1 + i] += 0.15 * (x - prev) * Math.exp(-i / SR / 0.012); prev = x; }
    }
  }
}
function beatsOf(bpm, dur) { const b = []; for (let t = 0; t < dur - 1e-9; t += 60 / bpm) b.push(t); return b; }
function ctxOf(bpm, dur, key) {
  return { sr: SR, tuning: 0, beats: bpm ? beatsOf(bpm, dur) : [], bars: [], sections: [{ start: 0, end: dur, role: 'verse' }],
    key: key || { tonic: 0, mode: 'major', clarity: 0.9 }, duration: dur, bpm: bpm || 0 };
}

/** C 大调的一首“歌”：90 BPM，两句交替，句尾留换气；kind = singer / male / synth；vo = {vib 音分, rate Hz}（歌手的颤音） */
function song(kind, vo) {
  vo = vo || {};
  const bpm = 90, beat = 60 / bpm, dur = 48, out = new Float32Array(Math.floor(dur * SR));
  const p1 = [[0, 64, 1], [1, 65, 0.5], [1.5, 67, 1.5], [3, 69, 1], [4, 67, 2], [6, 64, 1.5]];
  const p2 = [[0, 67, 1], [1, 69, 1], [2, 72, 2], [4, 71, 1], [5, 69, 1], [6, 67, 1.5]];
  const notes = [];
  for (let p = 0; p < 8; p++) {
    const ph = p % 2 ? p2 : p1, t0 = (2 + p * 8) * beat;
    ph.forEach(([b, m, d], i) => {
      const next = ph[i + 1];
      const len = next && Math.abs(b + d - next[0]) < 1e-6 ? d * beat : d * beat * 0.92; // 句内连唱
      notes.push({ t0: t0 + b * beat, dur: len, midi: m - (kind === 'male' ? 12 : 0) });
    });
  }
  const chords = [];
  for (let b = 0; b < 16; b++) chords.push({ t0: b * 4 * beat, dur: 4 * beat, midis: [[48, 52, 55], [53, 57, 60], [55, 59, 62], [48, 52, 55]][b % 4] });
  pad(out, chords, 0.03);
  if (kind === 'synth') voice(out, notes, { harm: h => (h % 2 ? 1 : 0.5) / h, H: 10, amp: 0.12, attack: 0.005 });
  else voice(out, notes, { harm: (h, f) => formant(h, f) / Math.sqrt(h), H: 16, amp: 0.08, vib: vo.vib || 50, vibRate: vo.rate || 5.5, glide: 0.12, attack: 0.04 });
  return { mono: out, notes: notes.map(n => ({ t0: n.t0, t1: n.t0 + n.dur, midi: n.midi })), ctx: ctxOf(bpm, dur) };
}

const cache = new Map();
async function heardSong(kind) {
  if (!cache.has(kind)) { const s = song(kind); cache.set(kind, { s, r: await mel.analyze(s.mono, s.ctx) }); }
  return cache.get(kind);
}

// ---------- 示例歌：主旋律的已知音符（照抄 demo.js 里的 lead 设定） ----------

const SCALE = { minor: [0, 2, 3, 5, 7, 8, 10], major: [0, 2, 4, 5, 7, 9, 11] };
const LEADS = {
  verse: { lead: [[0, 0, 1], [1.5, 2, 0.5], [2, 1, 1], [3, 0, 1], [4, 2, 1], [5.5, 4, 0.5], [6, 2, 2]], oct: 0 },
  chorus: { lead: [[0, 4, 0.5], [0.5, 4, 0.5], [1, 6, 1], [2, 4, 0.5], [2.5, 2, 0.5], [3, 4, 1], [4, 7, 1.5], [5.5, 6, 0.5], [6, 4, 1], [7, 2, 1]], oct: 1 },
  bridge: { lead: [[0, 2, 2], [2, 3, 2], [4, 4, 2], [6, 3, 2]], oct: 0 },
  loop: { lead: [[0, 0, 0.5], [1, 2, 0.5], [2, 0, 0.5], [3, 4, 0.5], [4, 0, 0.5], [5, 2, 0.5], [6, 0, 0.5], [7, 6, 0.5]], oct: 0 },
  intro: { lead: null }
};
function knownLead(spec) {
  const beat = 60 / spec.bpm, bar = 4 * beat, sc = SCALE[spec.mode], out = [];
  let t = 0;
  spec.sections.forEach((s, si) => {
    const k = LEADS[s.kind];
    for (let b = 0; b < s.bars; b += 2) {
      if (!k.lead) break;
      for (const n of k.lead) {
        if (n[0] >= s.bars * 4 - b * 4) continue;
        const d = n[1], i = ((d % 7) + 7) % 7;
        const t0 = t + b * bar + n[0] * beat;
        out.push({ t0, t1: t0 + n[2] * beat * 0.9, midi: 72 + 12 * k.oct + spec.tonic + sc[i] + 12 * Math.floor(d / 7), section: si, kind: s.kind });
      }
    }
    t += s.bars * bar;
  });
  return out;
}
const demoCache = new Map();
async function heardDemo(i) {
  if (!demoCache.has(i)) {
    const spec = demo.DEMOS[i], song = demo.renderSong(spec);
    const L = song.channels[0], R = song.channels[1], mono = new Float32Array(L.length);
    for (let k = 0; k < L.length; k++) mono[k] = (L[k] + R[k]) / 2;
    const dur = mono.length / SR, beat = 60 / spec.bpm, beats = [];
    for (let t = 0; t < dur; t += beat) beats.push(t);
    const bars = [];
    for (let k = 0; k + 4 < beats.length; k += 4) bars.push({ t0: beats[k], t1: beats[k + 4] });
    const ctx = { sr: SR, tuning: 0, beats, bars, sections: song.map.map(m => ({ start: m.start, end: m.end, role: m.kind })),
      key: { tonic: spec.tonic, mode: spec.mode, clarity: 0.8 }, duration: dur, bpm: spec.bpm };
    demoCache.set(i, { spec, ctx, known: knownLead(spec), r: await mel.analyze(mono, ctx) });
  }
  return demoCache.get(i);
}

/** 结果里所有数都是有限数（或 null） */
function assertFinite(obj, path) {
  if (obj === null || obj === undefined) return;
  if (typeof obj === 'number') { assert.ok(Number.isFinite(obj), `${path} = ${obj}`); return; }
  if (typeof obj === 'object') for (const k of Object.keys(obj)) assertFinite(obj[k], path + '.' + k);
}
function assertShape(r, nSec) {
  for (const k of ['present', 'voiced', 'notes', 'lo', 'hi', 'min', 'max', 'median', 'span', 'stepwise', 'leap', 'bigLeap', 'density', 'offbeat', 'anticip',
    'phrase', 'phraseBars', 'vibrato', 'glide', 'steady', 'scale', 'contour', 'repeat', 'vocalLike', 'vocalWhy', 'peak', 'sections']) assert.ok(k in r, '缺字段 ' + k);
  assert.equal(typeof r.present, 'boolean');
  for (const k of ['voiced', 'stepwise', 'leap', 'glide', 'steady', 'repeat', 'vocalLike']) assert.ok(r[k] >= 0 && r[k] <= 1, `${k} = ${r[k]}`);
  for (const k of ['vibrato', 'glide', 'phrase', 'register']) assert.ok(r.vocalWhy[k] >= 0 && r.vocalWhy[k] <= 1, `vocalWhy.${k}`);
  assert.ok(['rising', 'falling', 'arch', 'valley', 'flat', 'wave'].includes(r.contour), r.contour);
  assert.equal(r.sections.length, nSec);
  for (let i = 1; i < r.notes.length; i++) assert.ok(r.notes[i].t0 >= r.notes[i - 1].t0, '音符按时间排序');
  for (const n of r.notes) { assert.ok(n.t1 > n.t0); assert.ok(Number.isInteger(n.midi)); assert.ok(Math.abs(n.cents) <= 50); }
  assertFinite(r, 'melody');
}

// ---------- 测试 ----------

test('示例歌：主旋律的音域上沿、中位音高、各段的中位音高都对得上已知的主旋律（副歌高八度）', async () => {
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const { spec, ctx, known, r } = await heardDemo(i);
    assertShape(r, ctx.sections.length);
    assert.equal(r.present, true, spec.name);
    const kHi = wp(known, 0.95), kLo = wp(known, 0.05);
    // 中位数：已知音符在 40–60 分位之间的那段（示例 A / C 的中位数正好落在两个音的交界上）
    const m40 = wp(known, 0.4), m60 = wp(known, 0.6);
    assert.ok(r.median >= m40 - 1 && r.median <= m60 + 1, `${spec.name}: 中位 ${NN(r.median)}，已知 ${NN(m40)}..${NN(m60)}`);
    assert.ok(Math.abs(r.hi - kHi) <= 1, `${spec.name}: 上沿 ${NN(r.hi)} vs ${NN(kHi)}`);
    // 下沿：主旋律休止时铺底和弦的最高声部会被接上，下沿会偏低几个半音（已知局限，见报告）
    assert.ok(r.lo <= kLo + 1 && r.lo >= kLo - 5, `${spec.name}: 下沿 ${NN(r.lo)} vs ${NN(kLo)}`);
    // 有主旋律的主歌 / 副歌：段内中位音高 ±1 个半音（不会差一个八度）
    ctx.sections.forEach((s, si) => {
      if (s.role !== 'verse' && s.role !== 'chorus') return;
      const kn = known.filter(n => n.section === si);
      const got = r.sections[si];
      assert.ok(got.voiced > 0.4, `${spec.name} 第 ${si} 段 ${s.role} 有声 ${got.voiced}`);
      assert.ok(Math.abs(got.median - wp(kn, 0.5)) <= 1, `${spec.name} 第 ${si} 段 ${s.role}: ${NN(got.median)} vs ${NN(wp(kn, 0.5))}`);
    });
    // 逐音：已知音符中点处听写出的音，大多数音高完全一致、几乎没有八度错误
    let hit = 0, oct = 0;
    for (const k of known) {
      const tm = (k.t0 + k.t1) / 2, d = r.notes.find(n => n.t0 <= tm && n.t1 >= tm);
      if (d && d.midi === k.midi) hit++;
      else if (d && Math.abs(d.midi - k.midi) % 12 === 0) oct++;
    }
    assert.ok(hit / known.length >= 0.75, `${spec.name}: 命中 ${hit}/${known.length}`);
    assert.ok(oct / known.length <= 0.05, `${spec.name}: 八度错 ${oct}`);
  }
  // 示例 A 的副歌比主歌高一个八度左右
  const { ctx, r } = await heardDemo(0);
  const verse = ctx.sections.findIndex(s => s.role === 'verse'), chorus = ctx.sections.findIndex(s => s.role === 'chorus');
  assert.ok(r.sections[chorus].median - r.sections[verse].median >= 10, '副歌高八度');
  assert.equal(ctx.sections[r.peak.section].role, 'chorus', '最高的长音在副歌');
});

test('示例歌的节奏位置：音头时刻和真实音头差不到 20 ms；反拍比例与已知旋律相差不到 0.15（连着的同音重复会被并成一个音，反拍略偏少）', async () => {
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const { spec, ctx, known, r } = await heardDemo(i);
    const bias = [];
    for (const k of known) { const d = r.notes.find(n => Math.abs(n.t0 - k.t0) < 0.15 && n.midi === k.midi); if (d) bias.push(d.t0 - k.t0); }
    bias.sort((a, b) => a - b);
    assert.ok(Math.abs(bias[bias.length >> 1]) < 0.02, `${spec.name}: 起点中位偏差 ${bias[bias.length >> 1]}`);
    const truth = mel._internals.rhythmOf(known, ctx);
    assert.ok(r.offbeat !== null && Math.abs(r.offbeat - truth.offbeat) <= 0.15, `${spec.name}: 反拍 ${r.offbeat} vs ${truth.offbeat}`);
    assert.ok(r.anticip <= 0.05, `${spec.name}: 抢拍 ${r.anticip}`);
  }
});

test('合成“歌手”：颤音速率 / 幅度、滑音都量得出来，像人声的程度明显高于同样音符的合成器主音', async () => {
  const { s, r: sing } = await heardSong('singer');
  const { r: syn } = await heardSong('synth');
  assertShape(sing, 1); assertShape(syn, 1);
  for (const r of [sing, syn]) {
    assert.equal(r.present, true);
    assert.equal(r.lo, 64, `下沿 ${NN(r.lo)}`); assert.equal(r.hi, 72, `上沿 ${NN(r.hi)}`);
    assert.ok(Math.abs(r.median - wp(s.notes, 0.5)) <= 1, `中位 ${NN(r.median)}`);
    assert.deepEqual(r.scale && r.scale.inKey, 1);
  }
  assert.ok(sing.vibrato.share >= 0.5, `颤音占比 ${sing.vibrato.share}`);
  assert.ok(Math.abs(sing.vibrato.rate - 5.5) <= 0.6, `颤音速率 ${sing.vibrato.rate}`);
  assert.ok(Math.abs(sing.vibrato.extent - 50) <= 10, `颤音幅度 ${sing.vibrato.extent}`);
  assert.ok(sing.glide > 0.3, `滑音 ${sing.glide}`);
  assert.ok(sing.steady < 0.3, `稳定 ${sing.steady}`);
  assert.ok(syn.steady > 0.6, `合成器稳定 ${syn.steady}`);
  assert.ok(syn.vibrato.share < 0.2, `合成器颤音 ${syn.vibrato.share}`);
  assert.ok(syn.glide < 0.1, `合成器滑音 ${syn.glide}`);
  assert.ok(sing.vocalLike - syn.vocalLike >= 0.4, `像人声：歌手 ${sing.vocalLike} vs 合成器 ${syn.vocalLike}`);
  // 音高稳、不滑也不颤的主音：只剩断句那一项，像人声的程度很低（音区只当门槛，不再白送分）
  assert.ok(sing.vocalLike >= 0.8 && syn.vocalLike <= 0.25, `像人声：歌手 ${sing.vocalLike}，合成器 ${syn.vocalLike}`);
  assert.ok(sing.vocalWhy.vibrato > syn.vocalWhy.vibrato && sing.vocalWhy.glide > syn.vocalWhy.glide);
  // 合成器主音没有滑音，起点能定准：反拍比例和真实值（1/12）一致
  const truth = mel._internals.rhythmOf(s.notes, s.ctx);
  assert.ok(Math.abs(syn.offbeat - truth.offbeat) <= 0.06, `反拍 ${syn.offbeat} vs ${truth.offbeat}`);
  // 旋律在两句之间重复
  assert.ok(syn.repeat >= 0.5, `重复 ${syn.repeat}`);
});

test('颤音幅度：±30 音分 4.5 Hz、±80 音分 6.5 Hz 的颤音（0.15 s 后才渐渐起来），幅度和速率都读得准', async () => {
  for (const [vib, rate] of [[30, 4.5], [80, 6.5]]) {
    const s = song('singer', { vib, rate });
    const r = await mel.analyze(s.mono, s.ctx);
    assert.ok(r.vibrato.share >= 0.5, `±${vib}: 颤音占比 ${r.vibrato.share}`);
    assert.ok(Math.abs(r.vibrato.rate - rate) <= 0.6, `±${vib}: 速率 ${r.vibrato.rate}`);
    assert.ok(Math.abs(r.vibrato.extent - vib) <= Math.max(8, 0.15 * vib), `±${vib}: 幅度 ${r.vibrato.extent}`);
  }
});

test('男声低一个八度：中位音高落在 G3 附近，不会被报高八度', async () => {
  const { r } = await heardSong('male');
  assert.equal(r.present, true);
  assert.ok(Math.abs(r.median - 55) <= 1, `中位 ${NN(r.median)}`);
  assert.ok(r.lo >= 50 && r.hi <= 61, `音域 ${NN(r.lo)}–${NN(r.hi)}`);
  assert.ok(r.vocalLike > 0.6, `像人声 ${r.vocalLike}`);
});

test('调式色彩：五声音阶的旋律 penta ≥ 0.9；带 ♭3 / ♭5 / ♭7 的布鲁斯味旋律 blue > 0', async () => {
  const bpm = 100, beat = 60 / bpm, dur = 24;
  function line(midis, seed) {
    const out = new Float32Array(dur * SR), r = rng(seed), notes = [];
    let t = 0.5, i = 0;
    while (t < dur - 1) {
      const d = [0.5, 1, 1, 1.5][Math.floor(r() * 4)] * beat;
      notes.push({ t0: t, dur: d * 0.9, midi: midis[i++ % midis.length] });
      t += d;
    }
    const chords = [];
    for (let b = 0; b * 4 * beat < dur; b++) chords.push({ t0: b * 4 * beat, dur: 4 * beat, midis: [[48, 52, 55], [45, 48, 52]][b % 2] });
    pad(out, chords, 0.025);
    voice(out, notes, { harm: h => 1 / h, H: 10, amp: 0.12 });
    return out;
  }
  const penta = await mel.analyze(line([72, 74, 76, 79, 81, 79, 76, 74, 72, 69, 72, 76], 5), ctxOf(bpm, dur));
  assert.ok(penta.scale && penta.scale.penta >= 0.9, `五声 ${JSON.stringify(penta.scale)}`);
  assert.equal(penta.scale.blue, 0);
  const blues = await mel.analyze(line([72, 75, 77, 78, 79, 82, 79, 75, 72, 70, 72, 75], 6), ctxOf(bpm, dur));
  assert.ok(blues.scale && blues.scale.blue > 0.1, `布鲁斯 ${JSON.stringify(blues.scale)}`);
  assert.ok(blues.scale.inKey < penta.scale.inKey);
  // 调不清楚就不下结论
  const vague = await mel.analyze(line([72, 74, 76], 7), ctxOf(bpm, dur, { tonic: 0, mode: 'major', clarity: 0.2 }));
  assert.equal(vague.scale, null);
});

test('八度：铺底的最高声部在下面八度平行跟着旋律走，主旋律也不会被报低一个八度', async () => {
  const bpm = 110, beat = 60 / bpm, dur = 24, out = new Float32Array(dur * SR);
  const tune = [76, 79, 81, 79, 76, 74, 72, 74, 76, 76, 74, 72], notes = [], shadow = [];
  for (let t = 0.5, i = 0; t < dur - 1; t += beat, i++) {
    notes.push({ t0: t, dur: beat * 0.95, midi: tune[i % tune.length] });
    shadow.push({ t0: t, dur: beat * 0.95, midi: tune[i % tune.length] - 12 });
  }
  const chords = [];
  for (let b = 0; b * 4 * beat < dur; b++) chords.push({ t0: b * 4 * beat, dur: 4 * beat, midis: [48, 55, 60] });
  pad(out, chords, 0.03);
  voice(out, shadow, { harm: h => 1 / (h * h), H: 6, amp: 0.1, attack: 0.03 });   // 下八度、音色暗一些的跟随声部
  voice(out, notes, { harm: h => 1 / h, H: 10, amp: 0.1, attack: 0.01 });
  const r = await mel.analyze(out, ctxOf(bpm, dur));
  const want = wp(notes.map(n => ({ t0: n.t0, t1: n.t0 + n.dur, midi: n.midi })), 0.5);
  assert.equal(r.present, true);
  assert.ok(Math.abs(r.median - want) <= 1, `中位 ${NN(r.median)}，应为 ${NN(want)}`);
  assert.ok(r.lo >= 71, `下沿 ${NN(r.lo)}`);
});

test('没有旋律的：纯鼓、白噪声、静音都报“没有主旋律”，不抛错、很快', async () => {
  const dur = 20, n = dur * SR, r = rng(11);
  const cases = {
    静音: new Float32Array(n),
    白噪声: Float32Array.from({ length: n }, () => (r() * 2 - 1) * 0.3),
    鼓: (() => { const o = new Float32Array(n); drums(o, 124, 3); return o; })()
  };
  for (const [name, x] of Object.entries(cases)) {
    const t = Date.now();
    const res = await mel.analyze(x, ctxOf(124, dur));
    assert.ok(Date.now() - t < 2000, `${name}: ${Date.now() - t} ms`);
    assert.equal(res.present, false, name);
    assert.ok(!res.error, name + ' ' + res.error);
    assertShape(res, 1);
    assert.ok(res.voiced < 0.2, `${name}: 有声 ${res.voiced}`);
  }
});

test('只有伴奏、没有主旋律（铺底 / 失谐铺底 / 柱式和弦 + 贝斯 + 鼓）：不报主旋律；同样的伴奏上加一条旋律就报', async () => {
  const bpm = 100, beat = 60 / bpm, dur = 40;
  const prog = [[60, 64, 67], [57, 60, 64], [53, 57, 60], [55, 59, 62]];
  function bed(kind) {
    const out = new Float32Array(dur * SR), chords = [], bass = [];
    for (let b = 0; b * 4 * beat < dur; b++) {
      const ch = prog[b % 4];
      if (kind === 'block') for (const k of [0, 2]) chords.push({ t0: (b * 4 + k) * beat, dur: 2 * beat * 0.9, midis: ch });
      else chords.push({ t0: b * 4 * beat, dur: 4 * beat + 0.2, midis: ch });
      for (let q = 0; q < 4; q++) bass.push({ t0: (b * 4 + q) * beat, dur: beat * 0.9, midi: ch[0] - 24 });
    }
    // 失谐铺底：每个和弦音三个声部相差 ±9 音分，互相拍频，某一刻会有一个和弦音暂时冒出来
    if (kind === 'detune') for (const det of [-0.09, 0, 0.09]) pad(out, chords.map(c => ({ t0: c.t0, dur: c.dur, midis: c.midis.map(x => x + det) })), 0.02);
    else pad(out, chords, 0.05);
    voice(out, bass, { harm: h => 1 / (h * h), H: 8, amp: 0.15, attack: 0.005 });
    drums(out, bpm, 5);
    return out;
  }
  for (const kind of ['pad', 'detune', 'block']) {
    const r = await mel.analyze(bed(kind), ctxOf(bpm, dur));
    assertShape(r, 1);
    assert.equal(r.present, false, `${kind}: 报了主旋律 ${NN(r.lo)}–${NN(r.hi)}，压得住的比例 ${r.dominant}`);
    assert.ok(r.dominant < 0.1, `${kind}: 压得住的比例 ${r.dominant}`);
    assert.ok(r.vocalLike < 0.1, `${kind}: 像人声 ${r.vocalLike}`);
    assert.ok(r.glide < 0.1, `${kind}: 换和弦的交叉淡化不算滑音 ${r.glide}`);
  }
  // 同一个失谐铺底上加一条普通的旋律：照样报出来、音域对
  const out = bed('detune'), notes = [];
  const tune = [72, 74, 76, 79, 76, 74, 72, 69];
  for (let t = 0.5, i = 0; t < dur - 1; t += beat, i++) if (i % 8 !== 7) notes.push({ t0: t, dur: beat * 0.9, midi: tune[i % tune.length] });
  voice(out, notes, { harm: h => 1 / h, H: 10, amp: 0.1, attack: 0.01 });
  const r = await mel.analyze(out, ctxOf(bpm, dur));
  assert.equal(r.present, true);
  assert.ok(r.dominant >= 0.6, `压得住的比例 ${r.dominant}`);
  assert.ok(Math.abs(r.median - 74) <= 1 && r.hi <= 80, `音域 ${NN(r.lo)}–${NN(r.hi)}，中位 ${NN(r.median)}`);
});

test('坏输入：NaN、太短、空 ctx、没有速度，都给合法结果；进度回调走到 1', async () => {
  const n = 10 * SR;
  const withNaN = Float32Array.from({ length: n }, (_, i) => i % 1000 === 0 ? NaN : 0.1 * Math.sin(2 * Math.PI * 440 * i / SR));
  const a = await mel.analyze(withNaN, ctxOf(120, 10));
  assertShape(a, 1);
  assert.ok(a.notes.length >= 1 && a.notes.every(x => x.midi === 69), '440 Hz 的长音是 A4');
  const short = await mel.analyze(new Float32Array(SR), {});
  assertShape(short, 0);
  assert.equal(short.present, false);
  const empty = await mel.analyze(null, {});
  assertShape(empty, 0);
  // 没有速度：节奏位置给 null，其他照常
  const { s } = await heardSong('synth');
  const prog = [];
  const noTempo = await mel.analyze(s.mono, Object.assign({}, s.ctx, { bpm: 0, beats: [] }), p => prog.push(p));
  assert.equal(noTempo.offbeat, null); assert.equal(noTempo.anticip, null);
  assert.equal(noTempo.present, true);
  assert.equal(prog[prog.length - 1], 1);
  for (let i = 1; i < prog.length; i++) assert.ok(prog[i] >= prog[i - 1], '进度不倒退');
});

test('速度：5 分钟的歌在 Node 里 2 秒内听完', async () => {
  const { s } = await heardSong('synth');
  const long = new Float32Array(300 * SR);
  for (let i = 0; i < long.length; i++) long[i] = s.mono[i % s.mono.length];
  const t = Date.now();
  const r = await mel.analyze(long, Object.assign({}, s.ctx, { duration: 300, beats: beatsOf(90, 300) }));
  const ms = Date.now() - t;
  assert.ok(ms < 2000, `${ms} ms`);
  assert.equal(r.present, true);
});

/** 钢琴式的音：分音略微拉伸（非谐和）、各自指数衰减，高次分音衰减更快 */
function struck(out, t0, midi, dur, amp) {
  const f0 = hz(midi), B = 4e-4 * Math.pow(2, (midi - 60) / 24), s0 = Math.floor(t0 * SR), n = Math.min(out.length - s0, Math.floor(dur * SR));
  for (let h = 1; h <= 12; h++) {
    const fh = f0 * h * Math.sqrt(1 + B * h * h);
    if (fh > 5000) break;
    const a = amp * Math.pow(0.6, h - 1), dec = 1.2 + 0.5 * h, w = 2 * Math.PI * fh / SR;
    for (let i = 0; i < n; i++) out[s0 + i] += a * Math.exp(-dec * i / SR) * Math.min(1, i / SR / 0.003) * Math.sin(w * i + h);
  }
}

test('钢琴领奏：旋律音衰减下去时冒出来的和弦音不算进音程——一小节一个音的级进旋律不报成“大跳”', async () => {
  // 3/4、120 BPM：第 1 拍左手低音 + 右手旋律音，第 2、3 拍和弦。以前这条线在旋律音弱下去时跳下去垫一个和弦音
  // （E5 → G4 → D5），量成级进 0、大跳 100%；旋律本身级进 86%
  const bpm = 120, beat = 60 / bpm, bar = 3 * beat, nb = 40, dur = nb * bar + 2;
  const prog = [[48, [0, 4, 7]], [45, [0, 3, 7]], [41, [0, 4, 7]], [43, [0, 4, 7]]];
  for (const [tune, want] of [[[76, 74, 72, 74, 76, 79, 77, 76], 'step'], [[72, 79, 76, 84, 77, 72, 79, 67], 'leap']]) {
    const out = new Float32Array(Math.floor(dur * SR));
    for (let b = 0; b < nb; b++) {
      const t0 = b * bar, [root, tri] = prog[b % 4];
      struck(out, t0, root - 12, beat + 0.3, 0.35);
      for (let q = 1; q < 3; q++) for (const i of tri) struck(out, t0 + q * beat, root + 12 + i, beat + 0.2, 0.135);
      struck(out, t0, tune[b % 8], bar, 0.4);
    }
    const ctx = ctxOf(bpm, dur);
    ctx.bars = Array.from({ length: nb }, (_, b) => ({ t0: b * bar, t1: (b + 1) * bar }));
    const r = await mel.analyze(out, ctx);
    assert.equal(r.present, true, want);
    if (want === 'step') {
      assert.ok(r.stepwise >= 0.7 && r.leap <= 0.15, `级进 ${r.stepwise}，大跳 ${r.leap}（${r.notes.slice(0, 12).map(n => NN(n.midi)).join(' ')}）`);
      assert.ok(r.bigLeap <= 4, `最大音程 ${r.bigLeap}`);
    } else assert.ok(r.leap >= 0.6 && r.stepwise <= 0.2, `真的大跳旋律照样报大跳：级进 ${r.stepwise}，大跳 ${r.leap}`);
  }
});
