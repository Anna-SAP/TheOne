'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const melody = require('../js/melody.js');

// 四小节音型在结尾连奏三次。不给主副歌标签，仅凭中声道和左右声道作比较。
function render(kind) {
  const sr = 11025, bpm = 132, bar = 240 / bpm, bars = 32;
  const n = Math.ceil(sr * bar * bars), mid = new Float32Array(n), left = new Float32Array(n), right = new Float32Array(n);
  const riff = [62, 60, 59, 60, 64, 62, 59, 60, 67, 64, 60, 62, 64, 62, 60, 59];
  for (let i = 0; i < n; i++) {
    const t = i / sr, b = Math.floor(t / bar), fast = b < 8, wide = b >= 20;
    const change = (kind === 'raise' || kind === 'split') && b >= 8 && b < 16;
    const len = bar / (fast ? 12 : 4), k = Math.floor(t / len), p = t / len - k;
    const gain = Math.min(1, p * 20, Math.max(0, (0.88 - p) * 20));
    let m = fast ? [56, 57, 56, 55][k % 4] : riff[k % riff.length];
    if (kind === 'different' && wide) m += Math.floor((b - 20) / 4) * 3;
    if (kind === 'monoPitch' && wide) m = 61;
    if (kind === 'raise' && change) m += 12;
    const phase = t * Math.PI * 2 * 440 * 2 ** ((m - 69) / 12);
    let lead = 0, extra = 0;
    for (let h = 1; h <= 9; h++) {
      lead += Math.sin(h * phase) / h;
      extra += Math.sin(h * phase * 1.002 + 1) / h;
    }
    const side = wide && kind !== 'dry' ? 0.35 * extra : 0;
    if (change && kind === 'split') lead += 1.45 * Math.sin(2.5 * phase);
    if (kind === 'overtone' && b >= 24 && b < 28) lead += 1.5 * Math.sin(phase * 3);
    mid[i] = gain * 0.2 * lead;
    left[i] = mid[i] + gain * 0.2 * side;
    right[i] = mid[i] - gain * 0.2 * side;
  }
  return [mid, { sr, bpm, chans: [left, right],
    sections: [{ role: 'other', start: 0, end: bar * bars }],
    bars: Array.from({ length: bars }, (_, i) => ({ t0: i * bar, t1: (i + 1) * bar })) }];
}

test('高音领奏盖住中置旋律时不把整条线当成同一声部，主线自己升八度时不误判', async () => {
  for (const kind of ['split', 'raise']) {
    const { context: c } = await melody.analyze(...render(kind));
    assert.equal(c.mixed, kind === 'split');
    assert.ok(c.fast.duration < 0.2 && c.fast.concentration >= 0.8);
    assert.equal(c.fast.median, 56);
    assert.ok(c.singalong.median >= 60 && c.singalong.duration > 0.3);
    assert.ok(c.singalong.side - c.fast.side >= 0.5);
    assert.equal(c.singalong.bars, 4);
    assert.equal(c.singalong.repeats, 3);
  }
});

test('尾段第二轮第三谐波压过基频，有中置旁证仍能对上三轮，原始音高照留', async () => {
  const m = await melody.analyze(...render('overtone'));
  assert.equal(m.context.singalong.repeats, 3);
  assert.ok(m.notes.some(n => n.midi >= 78));
});

test('每轮换调、单音重复或没有侧声叠层，都不报尾段的同音高反复', async () => {
  for (const kind of ['different', 'monoPitch', 'dry']) {
    const m = await melody.analyze(...render(kind));
    assert.ok(m.present, kind);
    assert.equal(m.context, null, kind);
  }
});
