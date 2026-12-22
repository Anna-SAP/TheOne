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

test('中途换速度：90 → 140，两段各报自己的速度（不混八度），换过速度的那一段不报鼓型和和弦循环', async () => {
  const m = mix(100);
  m.drums(90, 0, 50, { kick: [0, 8], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14] });
  m.drums(140, 50, 100, { kick: [0, 4, 8, 12], snare: [4, 12], hat: [2, 6, 10, 14] });
  const { d } = await listenTo(m);
  assert.ok(Array.isArray(d.tempo.changing) && d.tempo.changing.length === 2, JSON.stringify(d.tempo.changing));
  const [a, b] = d.tempo.changing;
  // 全曲的网格是 140 的一半（70）：140 那一段照样报 140，不跟着全曲报成 70
  assert.ok(Math.abs(a - 90) / 90 < 0.03, `前半段 ${a}`);
  assert.ok(Math.abs(b - 140) / 140 < 0.03, `后半段 ${b}`);
  assert.equal(d.tempo.free, true);
  assert.equal(d.tempo.reliable, false);
  // 网格（鼓型图、段落按它数）就是 140 那一段自己的速度，不是全曲混着数出来的 70
  assert.ok(Math.abs(d.tempo.bpm - b) < 0.5, `网格 ${d.tempo.bpm} vs ${b}`);
  // 前半段的小节是按另一个速度铺的：鼓型和和弦循环都不在上面读
  const off = d.sections.filter(s => Math.min(s.end, 50) - s.start > 0.5 * (s.end - s.start));
  assert.ok(off.length >= 1, d.sections.map(s => s.start).join(' '));
  off.forEach(s => { assert.equal(s.pattern, null); assert.deepEqual(s.chords, []); assert.equal(s.chordRepeats, 0); assert.equal(s.chordCover, 0); });
});

test('中途换速度的八度：100 → 150、80 → 120、150 → 100 的方向和数都对，网格是其中一段自己的速度', async () => {
  // 底鼓、军鼓、八分踩镲铺满的 150：每一窗的梳状分在 75 处更高，以前报成“100 变到 75”，方向反了；
  // 80 → 120 以前全曲网格读成 160，文字里“速度从 80 变到 120”和“按 160 BPM 的网格数”自相矛盾
  const BB = { kick: [0, 8], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14] };
  const FOUR8 = { kick: [0, 4, 8, 12], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14] };
  const FOUR = { kick: [0, 4, 8, 12], snare: [4, 12], hat: [2, 6, 10, 14] };
  for (const [x, px, y, py] of [[100, BB, 150, FOUR8], [80, BB, 120, FOUR], [150, FOUR, 100, BB]]) {
    const m = mix(100);
    m.drums(x, 0, 50, px);
    m.drums(y, 50, 100, py);
    const { d } = await listenTo(m);
    const ch = d.tempo.changing;
    assert.ok(Array.isArray(ch) && ch.length === 2, `${x} → ${y}: ${JSON.stringify(ch)}`);
    assert.ok(Math.abs(ch[0] - x) / x < 0.03 && Math.abs(ch[1] - y) / y < 0.03, `${x} → ${y}: 报成 ${ch}`);
    assert.ok(ch.some(v => Math.abs(d.tempo.bpm - v) < 0.5), `${x} → ${y}: 网格 ${d.tempo.bpm} 不是任何一段的速度 ${ch}`);
  }
});

test('交叉节奏不是换速度：130 BPM 的歌，没有鼓的前奏里附点四分音型（窗口读成 86.7 = 2/3）不报“从 87 换到 130”', async () => {
  // 以前：前奏两窗读成 86.7，自己的梳状分是全曲网格的两倍以上，2/3 又不在“差一倍 / 一半”的排除名单里，就报成换速度
  const m = mix(100), b = 60 / 130, fig = [72, 75, 79, 77];
  for (let t = 0, i = 0; t < 100; t += 1.5 * b, i++) m.note(t, 1.2 * b, fig[i % 4], 0.12, 'piano');
  m.drums(130, 40, 100, { kick: [0, 4, 8, 12], snare: [4, 12], hat: [2, 6, 10, 14] });
  const { d } = await listenTo(m);
  assert.equal(d.tempo.changing, null, JSON.stringify(d.tempo.changing));
  assert.ok(Math.abs(d.tempo.bpm - 130) < 1, `速度 ${d.tempo.bpm}`);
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

// ---------- 旋律、配器、空间三个模块接进来以后 ----------

/** 结果里所有数都是有限数（或 null） */
function assertFinite(obj, path) {
  if (obj === null || obj === undefined) return;
  if (typeof obj === 'number') { assert.ok(Number.isFinite(obj), `${path} = ${obj}`); return; }
  if (typeof obj === 'object') for (const k of Object.keys(obj)) assertFinite(obj[k], path + '.' + k);
}
const numOrNull = (x, path) => assert.ok(x === null || Number.isFinite(x), `${path} = ${x}`);

test('新字段：每首示例都带主旋律、配器、空间，每个段落都带 arr，类型都对、没有 NaN', async () => {
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const { res: { d } } = await heard(i), name = demo.DEMOS[i].name;
    // 主旋律：melody.js 的结果原样放进来，逐段的读数和段落一一对应
    assert.equal(typeof d.melody.present, 'boolean', name);
    assert.ok(Array.isArray(d.melody.notes) && d.melody.notes.length > 0, name);
    assert.equal(d.melody.sections.length, d.sections.length, name);
    assertFinite(d.melody, name + '.melody');
    // 配器：只列置信度 ≥ 0.45 的家族；逐小节活跃度和小节对齐；打击乐的逐段标记和段落对齐
    const ins = d.instruments;
    assert.ok(Array.isArray(ins.layers), name);
    for (const L of ins.layers) {
      assert.equal(typeof L.id, 'string');
      assert.ok(L.conf >= 0.45 && L.conf <= 1, `${name} ${L.id} ${L.conf}`);
      assert.ok(typeof L.en === 'string' && typeof L.zh === 'string' && typeof L.why === 'string', `${name} ${L.id}`);
      assert.equal(ins.perBar[L.id].length, d.bars.length, `${name} ${L.id} 逐小节`);
    }
    assert.ok(['sub', 'synth', 'plucked', 'none'].includes(ins.bass.kind), ins.bass.kind);
    assert.equal(ins.perc.perSection.length, d.sections.length, name);
    assertFinite(ins, name + '.instruments');
    // 空间：约定的那几项都在（逐段的在 arr 里）
    for (const k of ['reverb', 'echo', 'width', 'noise', 'wobble', 'sweeps', 'risers', 'gaps', 'ending', 'intro']) assert.ok(k in d.space, `${name} 缺 space.${k}`);
    for (const k of ['sweeps', 'risers', 'gaps']) assert.ok(Array.isArray(d.space[k]), `${name} space.${k}`);
    assert.ok(['fade', 'ringout', 'cold', 'loop'].includes(d.space.ending.kind), `${name} 结尾 ${d.space.ending.kind}`);
    assert.ok(['cold', 'fadein', 'filtered', 'sparse', 'full'].includes(d.space.intro.kind), `${name} 开头 ${d.space.intro.kind}`);
    assert.equal(d.space.error, undefined, d.space.error);
    assert.equal(ins.error, undefined, ins.error);
    assertFinite(d.space, name + '.space');
    // 每段的编曲
    const ids = ins.layers.map(L => L.id);
    d.sections.forEach((s, k) => {
      const a = s.arr, where = `${name} 第 ${k + 1} 段`;
      assert.ok(a, where + ' 缺 arr');
      assert.ok(a.layers.every(id => ids.includes(id)), where + ' 只列报出来的乐器');
      const prev = k ? d.sections[k - 1].arr.layers : [];
      assert.deepEqual(a.enter, k ? a.layers.filter(id => !prev.includes(id)) : [], where + ' enter');
      assert.deepEqual(a.exit, k ? prev.filter(id => !a.layers.includes(id)) : [], where + ' exit');
      for (const id of ids) assert.equal(a.layers.includes(id), a.act[id] >= 0.5, where + ' ' + id);
      assert.ok(a.lead === null || (a.lead.voiced >= 0 && a.lead.voiced <= 1), where + ' lead');
      for (const b of ['sub', 'low', 'harm', 'perc', 'high']) numOrNull(a.levels[b], where + ' levels.' + b);
      for (const b of ['level', 'width', 'bright', 'density']) numOrNull(a[b], where + ' ' + b);
      for (const b of ['crashIn', 'fillOut', 'riserOut']) assert.equal(typeof a[b], 'boolean', where + ' ' + b);
      assert.ok(Number.isFinite(a.gapOut) && a.gapOut >= 0, where + ' gapOut');
      assert.ok(a.sweep === null || a.sweep === 'open' || a.sweep === 'close', where + ' sweep');
      assertFinite(a, where + '.arr');
    });
    // 示例都是铺底和弦从头铺到尾的合成器编曲（配器模块自己的测试里也是这样）
    assert.ok(ids.includes('pad'), `${name}: ${ids.join(',')}`);
  }
  // 示例 A：副歌比主歌响，arr 里的电平也这么说；前奏没有主旋律
  const a = (await heard(0)).res.d;
  const lv = role => a.sections.filter(s => s.role === role).map(s => s.arr.level);
  assert.ok(Math.min(...lv('chorus')) - Math.max(...lv('verse')) > 3, `副歌 ${lv('chorus')} 主歌 ${lv('verse')}`);
  assert.ok(a.sections[0].arr.lead === null || a.sections[0].arr.lead.lo === null, '前奏没有主旋律');
});

// 示例的主旋律（照抄 demo.js 的 lead 设定：[拍, 音阶级数, 时值]，基准 MIDI 72 + 12 × 八度 + 主音，每两小节一遍）
const LEADS = {
  verse: { lead: [[0, 0, 1], [1.5, 2, 0.5], [2, 1, 1], [3, 0, 1], [4, 2, 1], [5.5, 4, 0.5], [6, 2, 2]], oct: 0 },
  chorus: { lead: [[0, 4, 0.5], [0.5, 4, 0.5], [1, 6, 1], [2, 4, 0.5], [2.5, 2, 0.5], [3, 4, 1], [4, 7, 1.5], [5.5, 6, 0.5], [6, 4, 1], [7, 2, 1]], oct: 1 },
  bridge: { lead: [[0, 2, 2], [2, 3, 2], [4, 4, 2], [6, 3, 2]], oct: 0 },
  loop: { lead: [[0, 0, 0.5], [1, 2, 0.5], [2, 0, 0.5], [3, 4, 0.5], [4, 0, 0.5], [5, 2, 0.5], [6, 0, 0.5], [7, 6, 0.5]], oct: 0 },
  intro: { lead: null }
};
const SCALE = { minor: [0, 2, 3, 5, 7, 8, 10], major: [0, 2, 4, 5, 7, 9, 11] };
function knownLead(spec) {
  const beat = 60 / spec.bpm, bar = 4 * beat, sc = SCALE[spec.mode], out = [];
  let t = 0;
  spec.sections.forEach((s, si) => {
    const k = LEADS[s.kind];
    for (let b = 0; k.lead && b < s.bars; b += 2) for (const n of k.lead) {
      if (n[0] >= s.bars * 4 - b * 4) continue;
      const deg = n[1], i = ((deg % 7) + 7) % 7;
      out.push({ dur: n[2] * beat * 0.9, midi: 72 + 12 * k.oct + spec.tonic + sc[i] + 12 * Math.floor(deg / 7), section: si });
    }
    t += s.bars * bar;
  });
  return out;
}
/** 按时值加权的分位数 */
function wp(notes, p) {
  const a = notes.map(n => ({ v: n.midi, w: n.dur })).sort((x, y) => x.v - y.v), tot = a.reduce((s, x) => s + x.w, 0);
  let acc = 0;
  for (const x of a) { acc += x.w; if (acc >= p * tot - 1e-9) return x.v; }
  return a[a.length - 1].v;
}

test('主旋律：经过真实的跟拍和分段，示例的音域、中位音、每段的音区都对得上写进去的主旋律', async () => {
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const { res: { d } } = await heard(i), spec = demo.DEMOS[i], known = knownLead(spec), m = d.melody;
    assert.equal(m.present, true, spec.name);
    assert.ok(Math.abs(m.hi - wp(known, 0.95)) <= 1, `${spec.name}: 上沿 ${m.hi} vs ${wp(known, 0.95)}`);
    assert.ok(m.median >= wp(known, 0.4) - 1 && m.median <= wp(known, 0.6) + 1, `${spec.name}: 中位 ${m.median}`);
    // 下沿：主旋律休止时铺底和弦的最高声部会被接上，会偏低几个半音（melody.js 的已知局限）
    const kLo = wp(known, 0.05);
    assert.ok(m.lo <= kLo + 1 && m.lo >= kLo - 5, `${spec.name}: 下沿 ${m.lo} vs ${kLo}`);
    // 段落数和示例一致（前面的测试保证），逐段对：有主旋律的主歌 / 副歌，arr.lead 的中位音 ±1 个半音
    spec.sections.forEach((s, si) => {
      if (s.kind !== 'verse' && s.kind !== 'chorus') return;
      const lead = d.sections[si].arr.lead, kn = known.filter(n => n.section === si);
      assert.ok(lead && lead.voiced > 0.4, `${spec.name} 第 ${si + 1} 段 ${s.kind}`);
      assert.ok(Math.abs(lead.median - wp(kn, 0.5)) <= 1, `${spec.name} 第 ${si + 1} 段 ${s.kind}: ${lead.median} vs ${wp(kn, 0.5)}`);
    });
  }
  // 示例 A 的副歌高一个八度
  const a = (await heard(0)).res.d.sections;
  const med = role => a.find(s => s.role === role).arr.lead.median;
  assert.ok(med('chorus') - med('verse') >= 10, `副歌 ${med('chorus')} 主歌 ${med('verse')}`);
});

test('进度：从 0 附近一路只增不减走到 1；没有拍子的白噪声里三个模块都不报东西', async () => {
  const m = mix(40, 3), seen = [];
  for (let i = 0; i < m.x.length; i++) m.x[i] = 0.3 * (2 * m.r() - 1);
  const { d } = await listen.deepListen(m.out(), p => seen.push(p));
  assert.ok(seen.length > 10 && seen[0] < 0.1, `${seen.length} 次，第一次 ${seen[0]}`);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1], `第 ${i} 次进度往回走：${seen[i - 1]} → ${seen[i]}`);
  assert.equal(seen[seen.length - 1], 1);
  assert.equal(d.melody.present, false);
  assert.deepEqual(d.instruments.layers, []);
  assert.deepEqual(d.space.risers, []);
  assert.deepEqual(d.space.sweeps, []);
  d.sections.forEach(s => { assert.deepEqual(s.arr.layers, []); assert.equal(s.arr.lead, null); });
});

test('页面在细听引擎之前加载旋律、配器、空间三个模块', () => {
  const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'index.html'), 'utf8');
  const order = [...html.matchAll(/<script src="js\/([a-z0-9]+)\.js"><\/script>/g)].map(x => x[1]);
  for (const mod of ['melody', 'timbre', 'space']) {
    assert.ok(order.includes(mod), `缺少 js/${mod}.js`);
    assert.ok(order.indexOf(mod) < order.indexOf('listen'), `${mod} 要在 listen 之前`);
  }
});

/** 四阶巴特沃斯低通（两级二阶，Q = 0.707），原地改 */
function lowpass4(x, fc) {
  const w = 2 * Math.PI * fc / SR, al = Math.sin(w) / (2 * Math.SQRT1_2), c = Math.cos(w), a0 = 1 + al;
  const b0 = (1 - c) / 2 / a0, b1 = (1 - c) / a0, a1 = -2 * c / a0, a2 = (1 - al) / a0;
  for (let k = 0; k < 2; k++) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) { const v = b0 * x[i] + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = x[i]; y2 = y1; y1 = v; x[i] = v; }
  }
}

test('高频被切掉的鼓（4 kHz 四阶低通，踩镲几乎听不见）：2、4 拍军鼓和速度照样读得出；144 的半速律动照样记成 72', async () => {
  const bb = mix(50);
  bb.drums(90, 0, 50, { kick: [0, 8], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14] });
  bb.chords(90, 0, 50, ['Am', 'F', 'C', 'G'], { amp: 0.04 });
  lowpass4(bb.x, 4000);
  const a = (await listenTo(bb)).d;
  assert.ok(Math.abs(a.tempo.bpm - 90) < 0.5, `速度 ${a.tempo.bpm}`);
  assert.ok(a.pattern, '有鼓型');
  assert.equal(a.pattern.backbeat, true);
  sameSet(a.pattern.kickHits, [0, 8]);
  assert.ok(a.pattern.snareHits.includes(4) && a.pattern.snareHits.includes(12), `军鼓 ${a.pattern.snareHits}`);
  // 144 BPM 的半速律动（军鼓只在第 3 拍）：以前判半速要先过 hasKit，低通后过不了，就成了“144 BPM、没有鼓”
  const ht = mix(50);
  ht.drums(144, 0, 50, { kick: [0, 6, 10], snare: [8], hat: [0, 2, 4, 6, 8, 10, 12, 14] });
  ht.chords(144, 0, 50, ['Am', 'F', 'C', 'G'], { amp: 0.04 });
  lowpass4(ht.x, 4000);
  const h = (await listenTo(ht)).d;
  assert.ok(Math.abs(h.tempo.bpm - 72) < 0.5, `速度 ${h.tempo.bpm}`);
  assert.equal(h.tempo.halved, true);
  assert.ok(h.pattern && h.pattern.backbeat, '半速记谱后军鼓在 2、4 拍');
  sameSet(h.pattern.kickHits, [0, 3, 5, 8, 11, 13]);
});

/**
 * 像真实混音的一首歌：鼓之外还有落在拍上的钢琴和弦（强拍的击头漏进军鼓频段）、军鼓的混响尾巴，
 * 以及随机时刻的人声齿音（高通噪声）。后两样把踩镲那一路整体垫起一层底噪。合成鼓单独放时这些都没有
 */
function realMix(bpm, pat, opt = {}) {
  const sec = 60, m = mix(sec, 11 + bpm), b = 60 / bpm, P = ['C', 'Am', 'F', 'G'];
  m.drums(bpm, 0, sec, pat, { click: opt.click });
  if (opt.tail) for (let bar = 0; bar < sec; bar += 4 * b) for (const s of pat.snare || []) {
    const i0 = Math.round((bar + s * b / 4) * SR);
    for (let i = 0, p = 0; i < 1.2 * SR && i0 + i < m.x.length; i++) { const n = 2 * m.r() - 1; m.x[i0 + i] += 0.03 * Math.exp(-i / (0.4 * SR)) * (n - p); p = n; }
  }
  for (let t = 0, i = 0; t < sec - 1e-6; t += 4 * b, i++) {
    const c = TRIADS[P[i % 4]];
    for (const q of opt.piano || [0, 1, 2, 3]) c.forEach(n => m.note(t + q * b, 1.5 * b, n, 0.05, 'piano'));
    m.note(t, 4 * b, c[0] - 24, 0.1, 'pad');
  }
  for (let t = 0; t < sec; t += 0.2 + 0.6 * m.r()) {
    const i0 = Math.round(t * SR);
    for (let i = 0, p = 0; i < 0.08 * SR && i0 + i < m.x.length; i++) { const n = 2 * m.r() - 1; m.x[i0 + i] += 0.06 * Math.min(1, i / (0.01 * SR)) * Math.exp(-i / (0.04 * SR)) * (n - p); p = n; }
  }
  return m;
}

test('真实混音里的慢歌：底鼓击头和强拍和弦漏进军鼓频段、人声齿音垫起踩镲底噪，2、4 拍军鼓的 72 / 68 BPM 仍按慢速数', async () => {
  // 以前：第 1 拍的“军鼓”读数被底鼓和钢琴击头抬到第 3 拍真军鼓的八成，过不了“第 3 拍比第 1 拍响 1.4 倍”；
  // 底噪又让没打的十六分格读成“铺满十六分”，把半速一票否决。结果整首按 144 / 136 BPM 数，鼓型成了“第 3 拍的半速军鼓”
  for (const [bpm, pat, opt] of [
    [72, { kick: [0, 8, 10], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14] }, { tail: true }],
    [68, { kick: [0, 3, 10], snare: [4, 12], hat: [...Array(16).keys()] }, { click: 1.2, piano: [0, 2], tail: true }]
  ]) {
    const { d } = await listenTo(realMix(bpm, pat, opt));
    assert.ok(Math.abs(d.tempo.bpm - bpm) < 0.5, `${bpm}: 速度 ${d.tempo.bpm}`);
    assert.equal(d.tempo.halved, true, `${bpm}: 网格 ${d.tempo.gridBpm} 应当按半速记`);
    assert.ok(d.pattern && d.pattern.backbeat, `${bpm}: 军鼓在 2、4 拍`);
    assert.ok(!d.pattern.fourOnFloor, `${bpm}: 不是四踩`);
    // 底鼓打着的强拍不算军鼓；68 那首的底鼓紧挨在第 2 拍前一格（1 拍的 a），击头又响，也不能把第 2 拍的军鼓挤掉
    assert.ok(!d.pattern.snareHits.includes(0) && !d.pattern.snareHits.includes(8), `${bpm}: 军鼓 ${d.pattern.snareHits}`);
    sameSet(d.pattern.snareHits, [4, 12]);
  }
});

test('同样的真实混音配器，快歌不会被减半：120 BPM 的 2、4 拍军鼓、128 BPM 的四踩加拍手都按原速数', async () => {
  for (const [bpm, pat] of [
    [120, { kick: [0, 8, 10], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14] }],
    [128, { kick: [0, 4, 8, 12], snare: [4, 12], ohat: [2, 6, 10, 14] }]
  ]) {
    const { d } = await listenTo(realMix(bpm, pat, { piano: [0, 2] }));
    assert.ok(Math.abs(d.tempo.bpm - bpm) < 0.5, `${bpm}: 速度 ${d.tempo.bpm}`);
    assert.equal(d.tempo.halved, false, String(bpm));
    assert.ok(d.pattern && d.pattern.backbeat, `${bpm}: 军鼓在 2、4 拍`);
    assert.equal(d.pattern.fourOnFloor, bpm === 128, String(bpm));
    sameSet(d.pattern.snareHits, [4, 12]);
  }
});

test('“只选一首”的打分和 Song2Prompt 报同一个速度：真实混音里 72 / 68 BPM 的慢歌不再报成两倍速，120 BPM 的快歌不被减半', async () => {
  // 以前“只选一首”只用 analysis.js 自己的估计：这两首慢歌在那里是 144 / 136 BPM，Song2Prompt 却按鼓型记成 72 / 68。
  // 现在两边走同一段判定（listen.js 的 decideTempo），打分拿到的 f.bpm 就是 Song2Prompt 报的数
  const analysis = require('../js/analysis.js');
  for (const [bpm, pat, opt, halved] of [
    [72, { kick: [0, 8, 10], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14] }, { tail: true }, true],
    [68, { kick: [0, 3, 10], snare: [4, 12], hat: [...Array(16).keys()] }, { click: 1.2, piano: [0, 2], tail: true }, true],
    [120, { kick: [0, 8, 10], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14] }, { piano: [0, 2] }, false]
  ]) {
    const song = realMix(bpm, pat, opt).out();
    const g = await analysis.analyzeTrack(song), f = await listen.measureTempo(song), { d } = await listen.deepListen(song);
    assert.equal(f.bpm, d.tempo.bpm, `${bpm}: 打分 ${f.bpm}，Song2Prompt ${d.tempo.bpm}`);
    assert.ok(Math.abs(f.bpm - bpm) < 0.5, `${bpm}: 打分用的速度 ${f.bpm}`);
    assert.equal(f.tempo.halved, halved, String(bpm));
    // 原来的估计留着：慢歌那里正是两倍速，快歌那里本来就对
    assert.equal(f.bpmEstimate, g.bpm);
    assert.ok(Math.abs(g.bpm / bpm - (halved ? 2 : 1)) < 0.02, `${bpm}: analysis.js 的估计 ${g.bpm}`);
    // 速度以外的测量一个不动，也不带原始数据
    const { bpm: _b, bpmEstimate: _e, tempo: _t, ...rest } = f, { bpm: _g, ...grest } = g;
    assert.deepEqual(rest, grest);
    assert.equal(f.raw, undefined);
  }
  // 三首示例：两边同一个数，都在写进去的速度 0.5 以内
  for (let i = 0; i < 3; i++) {
    const { song, res } = await heard(i), f = await listen.measureTempo(song);
    assert.equal(f.bpm, res.d.tempo.bpm, demo.DEMOS[i].name);
    assert.ok(Math.abs(f.bpm - demo.DEMOS[i].bpm) < 0.5, `${demo.DEMOS[i].name}: ${f.bpm}`);
  }
});

test('measureTempo：没有拍子的白噪声没有验证过的数可换，速度保持 analysis.js 的估计；进度只增不减走到 1', async () => {
  const analysis = require('../js/analysis.js');
  const noise = mix(40, 7);
  for (let i = 0; i < noise.x.length; i++) noise.x[i] = 0.3 * (2 * noise.r() - 1);
  const song = noise.out(), seen = [];
  const f = await listen.measureTempo(song, p => seen.push(p)), g = await analysis.analyzeTrack(song);
  assert.equal(f.tempo.source, 'none');
  assert.equal(f.bpm, g.bpm);
  assert.ok(seen.length > 3 && seen.every((p, i) => i === 0 || p >= seen[i - 1]), '进度只增不减');
  assert.equal(seen[seen.length - 1], 1);
});

test('“只选一首”的界面用 measureTempo 测速度，页面在 app.js 之前加载细听引擎', () => {
  const fs = require('node:fs'), path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const order = [...html.matchAll(/<script src="js\/([a-z0-9]+)\.js"><\/script>/g)].map(x => x[1]);
  for (const mod of ['tempo', 'listen']) assert.ok(order.indexOf(mod) >= 0 && order.indexOf(mod) < order.indexOf('app'), `${mod} 要在 app 之前`);
  const app = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
  assert.match(app, /listen\.measureTempo\(/);
});

test('高频整个被切掉的鼓（3 kHz 四阶低通，24 dB/倍频程）：踩镲那一路空了也照样读出 2、4 拍军鼓；没有鼓的琶音照样没有鼓型', async () => {
  // 以前“弱证据”要求踩镲那一路还剩一成，这么陡的低通把它压到 0.05–0.07，lo-fi 就成了“无鼓”
  for (const [bpm, pat, kicks] of [[90, { kick: [0, 8], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14] }, [0, 8]], [72, { kick: [0, 7, 10], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14] }, [0, 7, 10]]]) {
    const m = mix(50);
    m.drums(bpm, 0, 50, pat, { swing: bpm === 72 ? 0.58 : 0.5 });
    m.chords(bpm, 0, 50, ['Am', 'F', 'C', 'G'], { amp: bpm === 72 ? 0.08 : 0.04 });
    lowpass4(m.x, 3000);
    const { d } = await listenTo(m);
    assert.ok(Math.abs(d.tempo.bpm - bpm) < 0.5, `${bpm}: 速度 ${d.tempo.bpm}`);
    assert.ok(d.texture.octave[7] - Math.max(...d.texture.octave) <= -35, `${bpm}: 8 kHz 倍频程应当几乎是空的`);
    assert.ok(d.pattern && d.pattern.backbeat, `${bpm}: 鼓型 ${JSON.stringify(d.pattern && d.pattern.snareHits)}`);
    sameSet(d.pattern.kickHits, kicks);
  }
  // 同样暗的琶音（没有瞬态能量可言）不会因为高频没了就被当成鼓
  const arp = mix(50), P = ['C', 'Am', 'F', 'G'];
  for (let t = 0, i = 0; t < 50; t += 2.5, i++) {
    const c = TRIADS[P[i % 4]];
    for (let q = 0; q < 8; q++) arp.note(t + q * 2.5 / 8, 2.5 / 8, c[q % 3] + (q >= 3 ? 12 : 0), 0.1, 'piano');
  }
  lowpass4(arp.x, 3000);
  const a = (await listenTo(arp)).d;
  assert.equal(a.pattern, null);
  a.sections.forEach(s => assert.equal(s.pattern, null));
});

test('高频被切掉的扫弦（卡普拉斯–斯特朗、弦间 20 ms、4 kHz / 3 kHz 低通）：读数和低通过的鼓一样弱，但读不出 2、4 拍军鼓，不给鼓型', async () => {
  // 3 kHz 时 8 kHz 倍频程已经空了，踩镲那一路不再当证据，只剩瞬态占比（0.37）和鼓型把关
  for (const fc of [4000, 3000]) {
    const x = new Float32Array(50 * SR), r = rng(7), b = 60 / 100;
    const ks = (s0, f, amp) => {
      const L = Math.max(2, Math.floor(SR / f)), buf = new Float32Array(L + 1), n = Math.min(x.length - s0, Math.round(1.2 * SR));
      for (let i = 0; i <= L; i++) buf[i] = r() * 2 - 1;
      for (let i = 0, p = 0; i < n; i++) { const nx = (p + 1) % (L + 1), v = buf[p]; buf[p] = 0.997 * 0.5 * (v + buf[nx]); x[s0 + i] += amp * v * Math.min(1, (n - i) / 200); p = nx; }
    };
    const shapes = [[48, 52, 55, 60, 64, 67], [45, 52, 57, 60, 64, 69], [41, 48, 53, 57, 60, 65], [43, 47, 50, 55, 59, 67]];
    // 八分音符扫弦：拍上下扫、拍间上扫，1、3 拍最重
    for (let k = 0; k * b / 2 < 49.4; k++) {
      const down = k % 2 === 0, sh = shapes[Math.floor(k / 8) % 4], acc = k % 4 === 0 ? 1 : down ? 0.6 : 0.4;
      sh.forEach((m, j) => ks(Math.round((k * b / 2 + 0.02 * (down ? j : sh.length - 1 - j) + 0.003 * (r() - 0.5)) * SR), midiHz(m), 0.06 * acc));
    }
    lowpass4(x, fc);
    const { d } = await listen.deepListen({ channels: [x], sampleRate: SR });
    assert.ok(Math.abs(d.tempo.bpm - 100) < 1, `${fc}: 速度 ${d.tempo.bpm}`);
    assert.equal(d.pattern, null, String(fc));
    d.sections.forEach(s => assert.equal(s.pattern, null));
  }
});

// ---- 分轨之后回头修整曲分析里的三样：段落叫什么、有没有踩镲、主旋律的音域 ----

test('分轨之后改段落名：有人唱的“间奏”是唱段，没人唱的“主歌”不是主歌；副歌、桥段不动', () => {
  const sync = listen._internals.syncRoles;
  const secs = roles => roles.map((role, i) => ({ role, start: i * 20, end: i * 20 + 20 }));
  const run = (roles, sung, vocal) => {
    const d = { sections: secs(roles) };
    sync(d, { vocal: vocal || { present: true, sung: 120 }, levels: sung.map(x => (x == null ? null : { sung: x })) });
    return d.sections;
  };
  // 叫“间奏 / 其他”的段落里有四成以上的时间在唱：紧接着副歌的改叫预副歌，其余改叫主歌
  let out = run(['intro', 'verse', 'other', 'interlude', 'chorus', 'outro'], [0, 0.8, 0.7, 0.6, 0.9, 0]);
  assert.deepEqual(out.map(s => s.role), ['intro', 'verse', 'verse', 'pre', 'chorus', 'outro']);
  assert.deepEqual(out.map(s => s.roleMix), [undefined, undefined, 'other', 'interlude', undefined, undefined], '原来的叫法留在 roleMix');
  // 开头没人唱的“主歌”并进前奏；连着前奏、没人唱的“间奏”也算前奏；人声进来以后没人唱的主歌改叫间奏
  out = run(['intro', 'interlude', 'verse', 'verse', 'verse', 'chorus'], [0, 0.01, 0.02, 0.7, 0.03, 0.8]);
  assert.deepEqual(out.map(s => s.role), ['intro', 'intro', 'intro', 'verse', 'interlude', 'chorus']);
  // 副歌和桥段没人唱也不改（舞曲的副歌可以是没有人声的 Drop）；唱了三成的间奏不够四成，不改
  out = run(['verse', 'chorus', 'bridge', 'interlude', 'chorus'], [0.8, 0, 0, 0.3, 0.9]);
  assert.deepEqual(out.map(s => s.role), ['verse', 'chorus', 'bridge', 'interlude', 'chorus']);
  // 不到 6 秒的“主歌”没人唱，不改（太短，量不准）
  const short = { sections: [{ role: 'verse', start: 0, end: 20 }, { role: 'verse', start: 20, end: 25 }, { role: 'chorus', start: 25, end: 45 }] };
  sync(short, { vocal: { present: true, sung: 30 }, levels: [{ sung: 0.8 }, { sung: 0 }, { sung: 0.9 }] });
  assert.deepEqual(short.sections.map(s => s.role), ['verse', 'verse', 'chorus']);
  // 这首歌没有人声（或者只唱了几秒）、段落数对不上：一概不动
  assert.deepEqual(run(['intro', 'verse', 'other'], [0, 0, 0.9], { present: false, sung: 0 }).map(s => s.role), ['intro', 'verse', 'other']);
  assert.deepEqual(run(['intro', 'verse', 'other'], [0, 0, 0.9], { present: true, sung: 6 }).map(s => s.role), ['intro', 'verse', 'other']);
  const d = { sections: secs(['intro', 'verse', 'other']) };
  sync(d, { vocal: { present: true, sung: 60 }, levels: [{ sung: 0 }, { sung: 0 }] });
  assert.deepEqual(d.sections.map(s => s.role), ['intro', 'verse', 'other']);
  sync(d, null);
  sync({}, { vocal: { present: true, sung: 60 }, levels: [] });
});

test('分轨之后：伴奏轨上 6 kHz 以上几乎没有新能量时，鼓型标上“没有踩镲”；鼓型不分明时不标', () => {
  const sync = listen._internals.syncHats;
  const mk = () => ({ pattern: { levels: { hat: 0.5 } }, sections: [{ pattern: { levels: { hat: 0.4 } } }, { pattern: null }] });
  let d = mk();
  sync(d, { drumSound: { contrast: 8, hats: -34 } });
  assert.equal(d.pattern.noHats, true);
  assert.equal(d.sections[0].pattern.noHats, true);
  assert.equal(d.pattern.levels.hat, 0.5, '读数本身不动');
  d = mk(); sync(d, { drumSound: { contrast: 8, hats: -20 } });
  assert.equal(d.pattern.noHats, undefined, '高频里有东西：不标');
  d = mk(); sync(d, { drumSound: { contrast: 2, hats: -34 } });
  assert.equal(d.pattern.noHats, undefined, '鼓型不分明：不下结论');
  d = mk(); sync(d, { drumSound: null });
  assert.equal(d.pattern.noHats, undefined);
});

test('分轨之后：主旋律的音域、最高音、颤音换成人声轨上的读数，整曲上原来的那份留在 melodyMix', () => {
  const sync = listen._internals.syncMelody;
  const m = { present: true, lo: 50, hi: 80, median: 62, sections: [{ voiced: 0.5, density: 2.1 }, { voiced: 0.9, density: 3.3 }] };
  const d = { melody: m, sections: [{ start: 0, end: 30 }, { start: 30, end: 60 }] };
  const S = {
    voice: { range: { lo: 53.2, hi: 75.4, p5: 57.1, p95: 72.8, median: 63.6, hiAt: 41.2, bySection: [null, { lo: 55.2, hi: 75.4, median: 66.1 }] }, vibrato: { share: 0.14, rate: 6.1, extent: 27 } },
    levels: [{ sung: 0 }, { sung: 0.82 }]
  };
  sync(d, S);
  assert.equal(d.melodyMix, m);
  assert.equal(d.melody.source, 'vocal-stem');
  assert.deepEqual([d.melody.lo, d.melody.hi, d.melody.min, d.melody.max, d.melody.median, d.melody.span], [57, 73, 53, 75, 64, 16]);
  assert.deepEqual(d.melody.peak, { midi: 75, t: 41.2, section: 1 });
  assert.deepEqual(d.melody.vibrato, { share: 0.14, rate: 6.1, extent: 27 });
  assert.deepEqual(d.melody.sections[0], { voiced: 0, lo: null, hi: null, median: null, density: 2.1 }, '没唱的段落留空');
  assert.deepEqual(d.melody.sections[1], { voiced: 0.82, lo: 55, hi: 75, median: 66, density: 3.3 });
  // 没有人声的读数（纯音乐、分离失败）：原样不动
  const d2 = { melody: m, sections: [] };
  sync(d2, { voice: null });
  assert.equal(d2.melody, m);
  assert.equal(d2.melodyMix, undefined);
});
