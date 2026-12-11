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
