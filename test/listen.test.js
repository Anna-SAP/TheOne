'use strict';
// Song2Prompt 的"深听"引擎：用答案已知的合成示例检验拍子、调、段落、鼓型、和弦。
const test = require('node:test');
const assert = require('node:assert/strict');
const demo = require('../js/demo.js');
const listen = require('../js/listen.js');

const cache = new Map();
async function heard(i) {
  if (!cache.has(i)) {
    const song = demo.renderSong(demo.DEMOS[i]);
    cache.set(i, { song, res: await listen.deepListen(song) });
  }
  return cache.get(i);
}
const sameSet = (a, b) => assert.deepEqual([...a].sort((x, y) => x - y), [...b].sort((x, y) => x - y));

test('速度和拍号：三首示例的 BPM 误差都在 0.5 以内，都是 4/4，速度稳定', async () => {
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const { res: { f, d } } = await heard(i);
    const spec = demo.DEMOS[i];
    assert.ok(Math.abs(d.tempo.bpm - spec.bpm) < 0.5, `${spec.name}: ${d.tempo.bpm}`);
    assert.equal(d.meter, 4, spec.name);
    assert.equal(d.tempo.reliable, true, spec.name);
    assert.equal(d.tempo.halved, false, spec.name);
    assert.ok(d.tempo.drift < 0.002, `${spec.name}: 程序化的鼓，局部速度几乎不漂`);
    // 拍点间隔要和速度一致
    const ibi = (d.beats[d.beats.length - 1] - d.beats[0]) / (d.beats.length - 1);
    assert.ok(Math.abs(60 / ibi - spec.bpm) < 0.5, `${spec.name}: 拍点间隔 ${ibi}`);
    assert.ok(f.duration > 60);
  }
});

test('调：主音和大小调都对', async () => {
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const { res: { d } } = await heard(i);
    const spec = demo.DEMOS[i];
    assert.equal(d.key.tonic, spec.tonic, `${spec.name}: ${d.key.name}`);
    assert.equal(d.key.mode, spec.mode, `${spec.name}: ${d.key.name}`);
    assert.ok(d.key.clarity >= 0.5, `${spec.name}: 清晰度 ${d.key.clarity}`);
    assert.ok(Math.abs(d.tuning) < 10, `${spec.name}: 示例是标准音高，调律偏差 ${d.tuning} 音分`);
  }
});

test('段落：边界都落在真实段落边界的一小节以内', async () => {
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const { song, res: { d } } = await heard(i);
    const bar = 240 / demo.DEMOS[i].bpm;
    const truth = song.map.map(s => s.start);
    assert.equal(d.sections.length, truth.length, demo.DEMOS[i].name);
    d.sections.forEach((s, k) => assert.ok(Math.abs(s.start - truth[k]) <= bar, `${demo.DEMOS[i].name} 第 ${k + 1} 段：${s.start} vs ${truth[k]}`));
    // 段落首尾相接，覆盖全曲
    for (let k = 1; k < d.sections.length; k++) assert.ok(Math.abs(d.sections[k].start - d.sections[k - 1].end) < 0.01);
  }
});

test('段落命名：示例 A 是 前奏-主歌-副歌-主歌-副歌-桥段-副歌，副歌原样回来', async () => {
  const { res: { d } } = await heard(0);
  assert.deepEqual(d.sections.map(s => s.role), ['intro', 'verse', 'chorus', 'verse', 'chorus', 'bridge', 'chorus']);
  const letters = d.sections.map(s => s.letter);
  assert.equal(letters[1], letters[3], '两段主歌是同一段材料');
  assert.equal(letters[2], letters[4]);
  assert.equal(letters[2], letters[6], '三次副歌是同一段材料');
  assert.notEqual(letters[1], letters[2]);
  const ch = d.sections.filter(s => s.role === 'chorus'), vs = d.sections.filter(s => s.role === 'verse');
  assert.ok(Math.min(...ch.map(s => s.loud)) - Math.max(...vs.map(s => s.loud)) > 3, '副歌明显比主歌响');
});

test('段落命名：示例 B 的副歌在 1:23 进来；示例 C 是一整段循环', async () => {
  const b = (await heard(1)).res.d;
  const chorus = b.sections.filter(s => s.role === 'chorus');
  assert.equal(chorus.length, 1);
  assert.ok(Math.abs(chorus[0].start - (await heard(1)).song.map[4].start) < 2.7);
  assert.equal(b.sections[0].role, 'intro');
  const c = (await heard(2)).res.d;
  assert.deepEqual(c.sections.map(s => s.role), ['loop']);
});

test('鼓型：主歌底鼓在 1、3&，副歌四踩；军鼓在 2、4；踩镲主歌八分、副歌十六分', async () => {
  const { res: { d } } = await heard(0);
  const verse = d.sections.find(s => s.role === 'verse').pattern;
  const chorus = d.sections.find(s => s.role === 'chorus').pattern;
  sameSet(verse.kickHits, [0, 10]);
  assert.equal(verse.fourOnFloor, false);
  assert.equal(verse.hatDiv, 8);
  sameSet(chorus.kickHits, [0, 4, 8, 12]);
  assert.equal(chorus.fourOnFloor, true);
  assert.equal(chorus.hatDiv, 16);
  for (const p of [verse, chorus]) { sameSet(p.snareHits, [4, 12]); assert.equal(p.backbeat, true); }
  // 歌曲的主鼓型取鼓最满的段落
  assert.equal(d.pattern.fourOnFloor, true);
  // 没有鼓的前奏和桥段不给鼓型
  assert.ok(d.sections[0].drums < 0.1);
  assert.ok(d.sections[5].drums < 0.2);
});

test('律动：示例全是平直的（MPC 摇摆 50%），示例 C 的踩镲在反拍', async () => {
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const { res: { d } } = await heard(i);
    assert.equal(d.swing.pct, 50, demo.DEMOS[i].name);
  }
  assert.equal((await heard(2)).res.d.pattern.offbeatHats, true);
  assert.equal((await heard(0)).res.d.pattern.offbeatHats, false);
});

test('和弦：每段的循环和示例写进去的级数一致', async () => {
  const want = [
    { verse: 'Am F C G', chorus: 'F G Am Am', bridge: 'Dm Em' },
    { verse: 'D A Bm G', chorus: 'G A D Bm', intro: 'D A Bm G' },
    { loop: 'Em Em C D' }
  ];
  for (let i = 0; i < want.length; i++) {
    const { res: { d } } = await heard(i);
    for (const role of Object.keys(want[i])) {
      const s = d.sections.find(x => x.role === role);
      assert.ok(s, `${demo.DEMOS[i].name} 缺少 ${role}`);
      assert.equal(s.chords.map(b => b.join('/')).join(' '), want[i][role], `${demo.DEMOS[i].name} ${role}`);
      if (role !== 'chorus' || i === 0) {
        assert.ok(s.chordRepeats >= 2, `${demo.DEMOS[i].name} ${role} 应当原样循环`);
        assert.ok(s.chordCover >= 0.99);
      }
    }
    assert.ok(d.chords.seventh < 0.15, '示例只用三和弦');
  }
});

test('低频和声场：示例的低频是单声道，超低频不是主力', async () => {
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const { res: { d } } = await heard(i);
    assert.ok(d.low.width < 0.01, `${demo.DEMOS[i].name}: 低频侧声道 ${d.low.width}`);
    assert.ok(d.low.subShare > 0 && d.low.subShare < 0.4);
    assert.ok(d.width.mid > d.width.low, '中频比低频宽');
    assert.equal(d.texture.octave.length, d.texture.octaveHz.length);
    assert.ok(d.texture.octave.every(Number.isFinite), '每个倍频程都有读数');
  }
});

test('deepListen 的总览数据和"只选一首"共用同一个测量引擎', async () => {
  const analysis = require('../js/analysis.js');
  const song = demo.renderSong(demo.DEMOS[1]);
  const [{ f }, g] = await Promise.all([listen.deepListen(song), analysis.analyzeTrack(song)]);
  assert.equal(f.lufs, g.lufs);
  assert.equal(f.bpm, g.bpm);
  assert.deepEqual(f.key, g.key);
  assert.equal(g.raw, undefined, '不要求保留原始数据时，分析结果里不带 raw');
});

// ---------- 合成的边界输入：每个都对应一处修过的误读，答案是我们自己定的 ----------

const SR = 22050;
function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const midiHz = m => 440 * Math.pow(2, (m - 69) / 12);
const TRIADS = { C: [60, 64, 67], G: [55, 59, 62], Am: [57, 60, 64], F: [53, 57, 60], E: [64, 68, 71], B: [59, 63, 66], 'C#m': [61, 64, 68], A: [57, 61, 64] };
/** 22.05 kHz 单声道的小混音台 */
function mix(sec, seed = 1) {
  const x = new Float32Array(Math.round(sec * SR)), r = rng(seed);
  const add = (t, n, fn) => { const i0 = Math.round(t * SR); for (let i = 0; i < n && i0 + i < x.length; i++) if (i0 + i >= 0) x[i0 + i] += fn(i / SR); };
  const m = {
    x, r,
    kick(t, click = 0.3) { let ph = 0; add(t, 0.35 * SR, u => { ph += 2 * Math.PI * (48 + 110 * Math.exp(-u / 0.03)) / SR; return 0.8 * Math.exp(-u / 0.13) * Math.sin(ph) + (u < 0.004 ? click * 0.8 * (2 * r() - 1) : 0); }); },
    snare(t) { add(t, 0.22 * SR, u => 0.45 * Math.exp(-u / 0.07) * (2 * r() - 1) + 0.13 * Math.exp(-u / 0.05) * Math.sin(2 * Math.PI * 190 * u)); },
    hat(t, dec = 0.03) { let p = 0; add(t, Math.min(0.4, 8 * dec) * SR, u => { const n = 2 * r() - 1, y = n - p; p = n; return (dec > 0.05 ? 0.2 : 0.22) * Math.exp(-u / dec) * y; }); },
    /** 带泛音的音：pad 是持续音（gain(t) 用来模拟旁链压缩），piano 按指数衰减 */
    note(t, dur, midi, amp, kind, gain) {
      const f = midiHz(midi), H = [1, 0.5, 0.33, 0.25, 0.2, 0.15];
      add(t, (dur + 0.05) * SR, u => {
        const env = kind === 'piano' ? Math.exp(-u / 0.5) * Math.min(1, u / 0.003) : Math.min(1, u / 0.02, Math.max(0, dur + 0.05 - u) / 0.05);
        let s = 0;
        for (let h = 0; h < H.length; h++) s += H[h] * Math.sin(2 * Math.PI * f * (h + 1) * u);
        return amp * env * s * (gain ? gain(t + u) : 1);
      });
    },
    sine(t, dur, midi, amp) { const f = midiHz(midi); add(t, dur * SR, u => amp * Math.min(1, u / 0.005, Math.max(0, dur - u) / 0.01) * Math.sin(2 * Math.PI * f * u)); },
    /** 四四拍的鼓：16 分格上的位置；swing 是反拍八分在拍里的位置（0.5 = 平直） */
    drums(bpm, t0, t1, pat, opt = {}) {
      const b = 60 / bpm, sw = opt.swing || 0.5, offs = [0, sw / 2, sw, sw + (1 - sw) / 2];
      for (let bar = t0; bar < t1 - 1e-6; bar += 4 * b) for (let s = 0; s < 16; s++) {
        const t = bar + (Math.floor(s / 4) + offs[s % 4]) * b;
        if (t >= t1) break;
        if ((pat.kick || []).includes(s)) m.kick(t, opt.click);
        if ((pat.snare || []).includes(s)) m.snare(t);
        if ((pat.hat || []).includes(s)) m.hat(t);
        if ((pat.ohat || []).includes(s)) m.hat(t, 0.12);
      }
    },
    /** 每小节一个和弦，外加低两个八度的根音 */
    chords(bpm, t0, t1, prog, opt = {}) {
      const len = 240 / bpm;
      for (let t = t0, i = 0; t < t1 - 1e-6; t += len, i++) {
        const c = TRIADS[prog[i % prog.length]];
        c.forEach(n => m.note(t, len, n, opt.amp || 0.05, 'pad', opt.gain));
        if (opt.bass !== 0) m.note(t, len, c[0] - 24, 0.12, 'pad', opt.gain);
      }
    },
    out: () => ({ channels: [x], sampleRate: SR })
  };
  return m;
}
const listenTo = m => listen.deepListen(m.out());
const nShare = d => d.chords.perBeat.filter(b => b.c === 'N').length / d.chords.perBeat.length;

test('鼓型判读：拍头底鼓和中位数比；反拍开镲漏进军鼓频段时，踩镲细分照样读得出来', () => {
  const { describePattern } = listen._internals;
  const z = () => new Array(16).fill(0);
  // 第 1 拍叠了贝斯的低频起音，另外三拍只有它的一半多一点：还是四踩
  const k = z(); k[0] = 0.99; k[4] = 0.57; k[8] = 0.53; k[12] = 0.55;
  assert.equal(describePattern({ kick: k, snare: z(), hat: z() }, 16).fourOnFloor, true);
  // 底鼓只在 1、3 拍：不是四踩
  const rock = z(); rock[0] = 1; rock[8] = 1; rock[4] = 0.1; rock[12] = 0.1;
  assert.equal(describePattern({ kick: rock, snare: z(), hat: z() }, 16).fourOnFloor, false);
  // 反拍开镲：踩镲和"军鼓"两路都在 2、6、10、14 上
  const s = z(), h = z();
  for (const i of [2, 6, 10, 14]) { s[i] = 0.9; h[i] = 1; }
  for (const i of [0, 4, 8, 12]) { s[i] = 0.2; h[i] = 0.1; }
  const p = describePattern({ kick: k, snare: s, hat: h }, 16);
  assert.equal(p.hatDiv, 8);
  assert.equal(p.offbeatHats, true);
});

test('白噪声和直流：没有拍子，没有七和弦、和弦全是 N，频谱平坦度在 0–1 之间', async () => {
  const noise = mix(40, 7);
  for (let i = 0; i < noise.x.length; i++) noise.x[i] = 0.3 * (2 * noise.r() - 1);
  const { d } = await listenTo(noise);
  assert.equal(d.tempo.bpm, 0);
  assert.equal(d.pattern, null);
  assert.ok(d.chords.seventh < 0.1, `七音占比 ${d.chords.seventh}`);
  assert.ok(nShare(d) > 0.6, `N 只占 ${nShare(d)}`);
  d.sections.forEach(s => assert.deepEqual(s.chords, []));
  const dc = mix(30);
  dc.x.fill(0.3);
  const f = (await listenTo(dc)).d.texture.flatness;
  assert.ok(f >= 0 && f <= 1, `平坦度 ${f}`);
});

test('没有鼓组：独奏钢琴的八分琶音不给鼓型；只有底鼓的四踩照样给', async () => {
  const arp = mix(60), P = ['C', 'Am', 'F', 'G'];
  for (let t = 0, i = 0; t < 60; t += 2.5, i++) {
    const c = TRIADS[P[i % 4]];
    for (let q = 0; q < 8; q++) arp.note(t + q * 2.5 / 8, 2.5 / 8, c[q % 3] + (q >= 3 ? 12 : 0), 0.1, 'piano');
  }
  const a = (await listenTo(arp)).d;
  assert.ok(a.tempo.bpm > 0, '琶音有拍子');
  assert.equal(a.pattern, null);
  a.sections.forEach(s => assert.equal(s.pattern, null));
  assert.ok(a.pump.db < 1, `没有东西被压：${a.pump.db} dB`);
  const kick = mix(50);
  kick.drums(128, 0, 50, { kick: [0, 4, 8, 12] });
  const k = (await listenTo(kick)).d;
  assert.ok(k.pattern && k.pattern.fourOnFloor, '只有底鼓也是四踩');
});

test('泵感：旁链压过的长音读得出几 dB，没压的（哪怕军鼓密）读作 0', async () => {
  const b = 60 / 124, duck = t => 1 - 0.75 * Math.pow(Math.max(0, 1 - (t % b) / b / 0.45), 1.5);
  const res = [];
  for (const gain of [null, duck]) {
    const m = mix(50);
    m.drums(124, 0, 50, { kick: [0, 4, 8, 12], hat: [2, 6, 10, 14] });
    m.chords(124, 0, 50, ['Am', 'F', 'C', 'G'], { amp: 0.08, bass: 0, gain });
    res.push((await listenTo(m)).d);
  }
  assert.ok(res[0].pump.db < 1, `没压：${res[0].pump.db} dB`);
  assert.ok(res[1].pump.db >= 2.5, `压了：${res[1].pump.db} dB`);
  // 反拍开镲漏进军鼓频段，鼓型照样读出八分反拍
  assert.equal(res[0].pattern.hatDiv, 8);
  assert.equal(res[0].pattern.offbeatHats, true);
  // dembow：军鼓尾巴不算泵感
  const dem = mix(50);
  dem.drums(95, 0, 50, { kick: [0, 4, 8, 12], snare: [3, 6, 11, 14], hat: [0, 2, 4, 6, 8, 10, 12, 14] });
  dem.chords(95, 0, 50, ['Am', 'F', 'C', 'G'], { amp: 0.03, bass: 0 });
  assert.ok((await listenTo(dem)).d.pump.db < 1);
});

test('摇摆：62% 的八分踩镲照样读成八分，底鼓还在 1、3 拍', async () => {
  const m = mix(50);
  m.drums(90, 0, 50, { kick: [0, 8], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14] }, { swing: 0.62 });
  m.chords(90, 0, 50, ['Am', 'F', 'C', 'G'], { amp: 0.04 });
  const { d } = await listenTo(m);
  assert.ok(Math.abs(d.swing.pct - 62) <= 3, `摇摆 ${d.swing.pct}%`);
  assert.equal(d.pattern.hatDiv, 8);
  sameSet(d.pattern.kickHits, [0, 8]);
});

test('半拍错位：没有咔哒声的底鼓 + 反拍开镲，网格挪回拍头，还是四踩', async () => {
  const m = mix(60);
  m.drums(124, 0, 60, { kick: [0, 4, 8, 12], ohat: [2, 6, 10, 14] }, { click: 0 });
  m.chords(124, 0, 60, ['Am', 'F', 'C', 'G'], { amp: 0.04 });
  const { d } = await listenTo(m);
  sameSet(d.pattern.kickHits, [0, 4, 8, 12]);
  assert.equal(d.pattern.fourOnFloor, true);
  assert.equal(d.pattern.offbeatHats, true);
});

test('中途换速度：90 → 140，报出两个速度，不再标成稳定', async () => {
  const m = mix(100);
  m.drums(90, 0, 50, { kick: [0, 8], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14] });
  m.drums(140, 50, 100, { kick: [0, 4, 8, 12], snare: [4, 12], hat: [2, 6, 10, 14] });
  const { d } = await listenTo(m);
  assert.ok(Array.isArray(d.tempo.changing) && d.tempo.changing.length === 2, JSON.stringify(d.tempo.changing));
  const [a, b] = d.tempo.changing;
  // 两个速度各自可能差一个八度，但彼此不是 2:1，也不相等
  assert.ok([90, 180, 45].some(v => Math.abs(a - v) / v < 0.03), `前半段 ${a}`);
  assert.ok(Math.abs(b / a - 1) > 0.15 && Math.abs(b / a - 2) > 0.15 && Math.abs(b / a - 0.5) > 0.08, `${a} → ${b}`);
  assert.equal(d.tempo.free, true);
  assert.equal(d.tempo.reliable, false);
});

test('转调：C 大调 48 秒后转到 E 大调，转调前那一段带上自己的调', async () => {
  const m = mix(96);
  m.drums(120, 0, 96, { kick: [0, 4, 8, 12], snare: [4, 12], hat: [2, 6, 10, 14] });
  m.chords(120, 0, 48, ['C', 'G', 'Am', 'F'], { amp: 0.06 });
  m.chords(120, 48, 96, ['E', 'B', 'C#m', 'A'], { amp: 0.06 });
  const { d } = await listenTo(m);
  assert.equal(d.tempo.changing, null);
  assert.equal(d.key.name, 'E 大调');
  const first = d.sections[0], last = d.sections[d.sections.length - 1];
  assert.ok(first.end <= 50 && last.start >= 46, d.sections.map(s => s.start).join(' '));
  assert.deepEqual(first.key && [first.key.tonic, first.key.mode, first.key.name, first.key.en], [0, 'major', 'C 大调', 'C major']);
  assert.equal(typeof first.key.tonic, typeof d.key.tonic, '和全曲的调同一种写法');
  assert.ok(first.key.clarity >= 0.6);
  assert.equal(last.key, null, '和全曲同调的段落不带调');
});

test('没有拍子的长音铺底：段落照样覆盖全曲，但不按小节报和弦循环', async () => {
  const m = mix(50), P = ['C', 'Am', 'F', 'G'];
  for (let t = 0, i = 0; t < 50; t += 3.3, i++) TRIADS[P[i % 4]].forEach(n => m.note(t, 3.3, n, 0.06));
  const { d } = await listenTo(m);
  assert.equal(d.tempo.bpm, 0);
  assert.ok(Math.abs(d.sections[d.sections.length - 1].end - 50) < 1);
  d.sections.forEach(s => { assert.deepEqual(s.chords, []); assert.equal(s.chordRepeats, 0); assert.equal(s.chordCover, 0); });
});

test('超低频持续度：四踩底鼓加反拍短贝斯不再读成一整条长音', async () => {
  const m = mix(50), b = 60 / 138;
  m.drums(138, 0, 50, { kick: [0, 4, 8, 12], snare: [4, 12], hat: [2, 6, 10, 14] });
  for (let t = 0; t < 50; t += b) m.sine(t + b / 2, 0.4 * b, 33, 0.35);
  const { d } = await listenTo(m);
  assert.ok(d.low.sustain < 0.85, `持续度 ${d.low.sustain}`);
  assert.ok(d.pump.db < 1, `反拍贝斯不是旁链：${d.pump.db} dB`);
});

test('调律偏了 20 音分：调照样读对；首尾和弦落在主和弦上有标记', async () => {
  for (const i of [0, 1]) {
    const song = demo.renderSong(demo.DEMOS[i]), r = Math.pow(2, -20 / 1200);
    const channels = song.channels.map(x => {
      const y = new Float32Array(Math.floor((x.length - 1) / r));
      for (let j = 0; j < y.length; j++) { const p = j * r, k = Math.floor(p), a = p - k; y[j] = x[k] * (1 - a) + x[k + 1] * a; }
      return y;
    });
    const { d } = await listen.deepListen({ channels, sampleRate: song.sampleRate });
    assert.ok(Math.abs(d.tuning + 20) < 3, `调律 ${d.tuning}`);
    assert.equal(d.key.tonic, demo.DEMOS[i].tonic, `${demo.DEMOS[i].name}: ${d.key.name}`);
    assert.equal(d.key.mode, demo.DEMOS[i].mode, `${demo.DEMOS[i].name}: ${d.key.name}`);
  }
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const { res: { d } } = await heard(i);
    assert.equal(typeof d.key.startsOn, 'boolean');
    assert.equal(typeof d.key.endsOn, 'boolean');
    assert.equal(d.tempo.changing, null);
    d.sections.forEach(s => assert.equal(s.key, null, '示例不转调'));
  }
  // 示例 A 从 i 级开始、在 i 级结束
  const a = (await heard(0)).res.d;
  assert.equal(a.key.startsOn, true);
  assert.equal(a.key.endsOn, true);
});

test('拍号：没有和声的 4/4 鼓循环不会翻成 3/4；带鼓的 3/4 还是 3/4', async () => {
  const loop = mix(90);
  loop.drums(122, 0, 90, { kick: [0, 4, 8, 12], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14] });
  const a = (await listenTo(loop)).d;
  assert.equal(a.meter, 4, JSON.stringify(a.meterEvidence));
  assert.equal(a.pattern.fourOnFloor, true);
  const waltz = mix(60), b = 60 / 150, P = ['Am', 'F', 'C', 'G'];
  for (let t = 0, k = 0; t < 60; t += b, k++) {
    if (k % 3 === 0) waltz.kick(t); else waltz.snare(t);
    waltz.hat(t); waltz.hat(t + b / 2);
    if (k % 3 === 0) { const c = TRIADS[P[(k / 3) % 4]]; c.forEach(n => waltz.note(t, 3 * b, n, 0.05)); waltz.note(t, 3 * b, c[0] - 24, 0.12); }
  }
  assert.equal((await listenTo(waltz)).d.meter, 3);
});
