'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { recoverFloor, patternOf, nameSections } = require('../js/listen.js')._internals;

// 合成三路起音都很密的舞曲，原始起音格分不清底鼓与反拍贝斯。
// 中间 12 小节每拍有低频鼓身，2、4 拍另有高频尾音。首尾只有旋律性起音。
function example({ bass = 'kick', backbeat = true } = {}) {
  const count = 20, fps = 86, step = 40;
  const beats = Array.from({ length: count * 4 + 1 }, (_, j) => (10 + step * j) / fps);
  const bars = Array.from({ length: count }, (_, i) => ({ i0: 4 * i }));
  const A = { fps, n: (beats.length + 1) * step, t0: 0 };
  for (const k of ['sub', 'low', 'snare', 'hat', 'high']) A[k] = new Float32Array(A.n).fill(0.0001);
  const G = { steps: 16, rows: { kick: [], snare: [], hat: [] }, activity: bars.map(() => 0.9), scale: { hat: 1 } };
  for (let i = 0; i < count; i++) {
    G.rows.kick.push(Array(16).fill(0.75));
    G.rows.snare.push(Array.from({ length: 16 }, (_, j) => j % 4 === 0 ? 0.8 : 0.3));
    G.rows.hat.push(Array(16).fill(0.7));
    for (let j = 0; j < 4; j++) {
      const c = Math.round(beats[4 * i + j] * fps);
      A.snare[c] = 1;
      A.hat[c] = A.hat[c + step / 2] = 0.8;
      if (i < 4 || i >= 16) continue;
      if (backbeat && j % 2 === 1) {
        A.hat.fill(0.4, c + 2, c + 6);
        A.high.fill(0.01, c + 2, c + 6);
      }
      for (const k of ['sub', 'low']) {
        if (bass === 'sustain') A[k].fill(0.02, c, c + step);
        else A[k].fill(0.02, c + 6, c + 12);
        if (bass === 'eighths') A[k].fill(0.02, c + step / 2 + 6, c + step / 2 + 12);
      }
    }
  }
  return { G, beats, bars, A };
}

test('低频鼓身和军鼓尾音从密集起音里找回四踩与二四拍，也区分抽鼓段', () => {
  const { G, bars, beats, A } = example();
  const body = bars.map((_, i) => i).slice(4, 16);
  assert.equal(patternOf(G, body).fourOnFloor, false);
  recoverFloor(G, bars, beats, A);
  const p = patternOf(G, body);
  assert.equal(p.fourOnFloor, true);
  assert.equal(p.backbeat, true);
  assert.deepEqual(p.kickHits, [0, 4, 8, 12]);
  assert.deepEqual(p.snareHits, [4, 12]);
  assert.equal(p.hatDiv, 8);
  assert.ok(G.floorDrift.drift < 0.001);
  assert.ok(G.activity.every((a, i) => (a >= 0.35) === body.includes(i)));
});

test('持续低音、满八分低音、缺少反拍尾音的四分重音都不能触发四踩复核', () => {
  for (const options of [{ bass: 'sustain' }, { bass: 'eighths' }, { backbeat: false }]) {
    const { G, bars, beats, A } = example(options);
    const original = structuredClone(G);
    recoverFloor(G, bars, beats, A);
    assert.deepEqual(G, original);
  }
});

test('开头和两次抽鼓段用同一素材，不应挤走主歌', () => {
  const bars = [], sections = [], hooks = [];
  for (const letter of [0, 1, 0, 2, 1, 0, 2]) {
    const b0 = bars.length, b1 = b0 + (letter === 1 ? 12 : 8);
    for (let b = b0; b < b1; b++) bars.push({ drums: letter === 0 ? 0.1 : 1, loud: letter - 1 });
    sections.push({ b0, b1, letter });
    if (letter === 2) hooks.push([b0, b1]);
  }
  nameSections(sections, bars, hooks, { floorRuns: true, chords: bars.map(() => [1]) });
  assert.deepEqual(sections.map(s => s.role), ['intro', 'verse', 'breakdown', 'chorus', 'verse', 'breakdown', 'chorus']);
});
