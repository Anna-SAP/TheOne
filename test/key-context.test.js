'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { CHORDS, _internals: { keyContext } } = require('../js/listen.js');

// 已知和弦时长及对应的两层色度，模拟全局音高分布把时值占比最高的和弦根音读成主音。
function inspect(phrase, original, opts = {}) {
  const full = Array(opts.repeats || 4).fill(phrase).flat();
  const ids = full.map(name => CHORDS.findIndex(c => c.name === name));
  const old = CHORDS.find(c => c.name === original);
  const profile = { tonic: old.root, mode: old.q === 'maj' ? 'major' : 'minor', name: old.name };
  const key = { ...profile, profile, clarity: opts.clarity ?? 0.9, startsOn: full[0] === original, endsOn: full.at(-1) === original };
  const sum = new Float64Array(12);
  const rows = ids.map(id => {
    const chord = CHORDS[id], bass = new Float64Array(12);
    if (!opts.noBass) bass[chord.root] = 1;
    chord.tpl.forEach((v, i) => { sum[i] += v; });
    return { bass, chroma: chord.tpl };
  });
  const seq = ids.flatMap(id => [id, id, id, id]);
  const beats = Array.from({ length: seq.length + 1 }, (_, i) => i / 2);
  return keyContext(key, seq, beats, rows, null, sum);
}

test('自然小调中每轮占两小节的 VII 级大三和弦不决定调性，移调后依旧成立', () => {
  for (const [phrase, original, tonic] of [
    [['F', 'G', 'Am', 'G'], 'G', 9],
    [['C', 'D', 'Em', 'D'], 'D', 4],
    [['E♭', 'F', 'Gm', 'F'], 'F', 7]
  ]) {
    const { key, loop } = inspect(phrase, original);
    assert.equal(key.tonic, tonic);
    assert.equal(key.mode, 'minor');
    assert.equal(key.profile.name, original);
    assert.equal(key.switched, false);
    assert.deepEqual(key.context, { chordFit: 1, previousFit: 0.75, bassFit: 1, previousBassFit: 0.75 });
    assert.deepEqual(loop.chords, phrase);
    assert.equal(loop.repeats, 4);
  }
});

test('落在大调主和弦时保留大调；已有调与循环一致时不校正', () => {
  const cycle = ['C', 'G', 'Am', 'F'];
  const { key } = inspect(cycle, 'G');
  assert.equal(key.tonic, 0);
  assert.equal(key.mode, 'major');
  assert.equal(inspect(cycle, 'C'), null);
});

test('弱证据、仅两轮、没有可用低音均不改调', () => {
  const cycle = ['F', 'G', 'Am', 'G'];
  for (const opts of [{ clarity: 0.4 }, { repeats: 2 }, { noBass: true }]) {
    assert.equal(inspect(cycle, 'G', opts), null);
  }
});

test('局部借用、和声小调的属和弦、首尾稳定落在原主音、两段换调，均不改写全曲', () => {
  assert.equal(inspect(['C', 'G', 'Am', 'F', 'C', 'G', 'B♭', 'F'], 'C'), null);
  assert.equal(inspect(['Am', 'Dm', 'F', 'E'], 'Am'), null);
  assert.equal(inspect(['G', 'F', 'Am', 'G'], 'G'), null);
  assert.equal(inspect(['F', 'G', 'Am', 'G', 'G', 'A', 'Bm', 'A'], 'G'), null);
});
