'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const timbre = require('../js/timbre.js');

const SR = 22050;
const riff = [72, 74, 79, 76, 74, 76, 79, 72];
const other = [81, 79, 76, 74, 72, 81, 77, 74];

// 两秒一小节，按小节替换振荡器或旋律。底下同一条正弦低音，叠少量起音噪声。
function synth(parts) {
  const mono = new Float32Array(parts.length * 2 * SR);
  let seed = 7;
  for (let i = 0; i < mono.length; i++) {
    const t = i / SR, b = Math.floor(t / 2), part = parts[b], pos = t - b * 2;
    const len = part.len || 0.25, n = Math.floor(pos / len), dt = pos - n * len;
    const midi = (part.notes || riff)[n] + (part.shift || 0);
    const phase = 2 * Math.PI * dt * 440 * 2 ** ((midi - 69) / 12);
    const envelope = Math.max(0, Math.min(1, dt * 250, (len * 0.84 - dt) * 250));
    const v = part.wave === 'sine' ? Math.sin(phase)
      : part.wave === 'saw' ? (phase / Math.PI) % 2 - 1
      : part.wave === 'triangle' ? 2 / Math.PI * Math.asin(Math.sin(phase))
      : Math.sign(Math.sin(phase));
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    mono[i] = 0.18 * v * envelope + 0.12 * Math.sin(2 * Math.PI * 82 * t)
      + 0.08 * (seed / 4294967296 - 0.5) * Math.exp(-dt * 28);
  }
  return mono;
}

async function hear(parts, grid = true) {
  const bars = parts.map((_, i) => ({ t0: i * 2, t1: i * 2 + 2 }));
  const beats = Array.from({ length: parts.length * 4 }, (_, i) => i * 0.5);
  const ctx = grid ? { bpm: 120, meter: 4, bars, beats, tuning: 0 } : {};
  const result = await timbre.analyze({ mono: synth(parts) }, ctx);
  assert.equal(result._error, undefined);
  return result.chip;
}

test('方波短句定位，对照同音色不同旋律和同旋律不同音色，只有相同短句算回归', async () => {
  const parts = [{}, { wave: 'saw' }, { notes: other }, { shift: 0 }].flatMap(x => Array(4).fill(x));
  const chip = await hear(parts);
  assert.ok(chip && chip.conf >= 0.65 && chip.conf <= 1);
  assert.ok(chip.evidence.oddGapDb > 9);
  assert.equal(chip.perBar.length, parts.length);
  assert.ok(chip.perBar.every((v, i) => v >= 0 && v <= 1 && (v >= 0.5) === (i < 4 || i >= 8)));
  assert.ok(chip.matches.some(m => m.a === 0 && m.b === 12 && m.score > 0.8));
  assert.ok(!chip.matches.some(m => m.a === 0 && m.b === 8));
  assert.ok(!/bit|位深/i.test(chip.why));
});

test('没有可靠拍网也能描述方波音色，但不按假设的拍子报旋律回归', async () => {
  const chip = await hear(Array(8).fill({ shift: -3 }), false);
  assert.ok(chip && chip.evidence.bars >= 6);
  assert.deepEqual(chip.matches, []);
});

test('相同时值的正弦、锯齿、三角波、方波低音、单音警报或长音都不报方波短句', async () => {
  for (const part of [{ wave: 'sine' }, { wave: 'saw' }, { wave: 'triangle' }, { shift: -36 },
    { notes: Array(8).fill(72) }, { len: 0.5 }]) {
    assert.equal(await hear(Array(6).fill(part)), undefined, JSON.stringify(part));
  }
});

test('长音的泛音被间歇遮住，基频没有收住，不能把同一长音切成很多短音', async () => {
  const mono = Float32Array.from({ length: 12 * SR }, (_, i) => {
    const t = i / SR, f = 440 * 2 ** ((riff[Math.floor(t / 2)] - 69) / 12);
    const phase = 2 * Math.PI * f * t;
    const even = t % 0.25 < 0.1 ? Math.sin(phase * 2) : 0;
    return 0.2 * (Math.sign(Math.sin(phase)) + even);
  });
  const r = await timbre.analyze({ mono }, {});
  assert.equal(r._error, undefined);
  assert.equal(r.chip, undefined);
});
