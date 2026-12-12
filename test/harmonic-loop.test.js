'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { deepListen, _internals: { harmonicLoop } } = require('../js/listen.js');

const major = tonic => ({ tonic, mode: 'major', clarity: 0.85 });
function bar(root, third = 4, bass = root) {
  const chroma = new Float64Array(12), low = new Float64Array(12);
  for (const n of [root, root + third, root + 7]) chroma[n % 12] = 1 / Math.sqrt(3);
  low[bass % 12] = 1;
  return { chroma, bass: low };
}
const repeat = (bars, n = 3) => Array(n).fill(bars).flat();

test('四小节：小调、第二转位、连续延长，不因八小节也重复就报两遍', () => {
  const bars = repeat([bar(9, 3), bar(9, 3), bar(5, 4, 0), bar(7)]);
  const loop = harmonicLoop(bars, { tonic: 9, mode: 'minor', clarity: 0.8 });
  assert.equal(loop.bars, 4);
  assert.deepEqual(loop.chords, ['Am', 'F/C', 'G']);
  assert.deepEqual(loop.bass, ['A', 'C', 'G']);
  assert.deepEqual(loop.lengths, [2, 1, 1]);
  assert.equal(loop.repeats, 3);
  assert.equal(loop.cover, 1);
  assert.ok(loop.confidence >= 0.8 && loop.confidence <= 1);
  assert.equal(loop.descending, undefined);
});

test('转位：调内拼写，低音音级相同却跨八度上行时不能写成下行', () => {
  const bars = repeat([bar(8), bar(3, 4, 7), bar(5, 3), bar(1)]);
  const loop = harmonicLoop(bars, major(8), repeat([44, 43, 41, 49]));
  assert.deepEqual(loop.chords, ['A♭', 'E♭/G', 'Fm', 'D♭']);
  assert.deepEqual(loop.bass, ['A♭', 'G', 'F', 'D♭']);
  assert.equal(loop.descending, undefined);
  assert.equal(harmonicLoop(bars, major(8), repeat([44, 43, 41, 37])).descending, true);
});

test('两和弦各两小节也是四小节循环；每小节就换的两小节短循环不能凑数', () => {
  const loop = harmonicLoop(repeat([bar(0), bar(0), bar(5), bar(5)]), major(0));
  assert.deepEqual(loop.chords, ['C', 'F']);
  assert.deepEqual(loop.lengths, [2, 2]);
  assert.equal(harmonicLoop(repeat([bar(0), bar(5)], 8), major(0)), null);
});

test('同根三和弦换了大小，不能用前一段的循环覆盖后一段', () => {
  const first = [bar(0), bar(7), bar(9, 3), bar(5)];
  const second = [bar(0), bar(7, 3), bar(9, 3), bar(5)];
  assert.equal(harmonicLoop(repeat(first).concat(repeat(second)), major(0)), null);
  const single = harmonicLoop(repeat(first).concat(second), major(0));
  assert.equal(single.repeats, 3);
  assert.ok(single.cover < 1);
});

test('首小节被截去，跨边界的同一和弦合并；整轮计数、低音方向跟着对齐', () => {
  const bars = repeat([bar(0), bar(0), bar(7), bar(7), bar(9, 3), bar(9, 3), bar(5), bar(5)], 4).slice(1);
  const loop = harmonicLoop(bars, major(0));
  assert.deepEqual(loop.chords, ['C', 'G', 'Am', 'F']);
  assert.deepEqual(loop.lengths, [2, 2, 2, 2]);
  assert.equal(loop.repeats, 3);
  assert.equal(loop.cover, 1);
  const inverted = bars.map((b, i) => [1, 2].includes(i % 8) ? bar(7, 4, 11) : b);
  const heights = repeat([48, 48, 47, 47, 45, 45, 41, 41], 4).slice(1);
  assert.equal(harmonicLoop(inverted, major(0), heights).descending, true);
  assert.equal(harmonicLoop(inverted, major(0), heights.map(m => m === 41 ? 53 : m)).descending, undefined);
});

test('八小节不同后半句保留；个别旋律或经过低音不改写循环', () => {
  const cycle = [bar(0), bar(7), bar(9, 3), bar(4, 3), bar(5), bar(0), bar(5), bar(7)];
  const bars = repeat(cycle);
  bars[2] = bar(2, 3);
  const loop = harmonicLoop(bars, major(0));
  assert.equal(loop.bars, 8);
  assert.deepEqual(loop.chords, ['C', 'G', 'Am', 'Em', 'F', 'C', 'F', 'G']);
  assert.ok(loop.cover < 1);
});

test('八小节旋律不能把四小节和声循环拉长', () => {
  const phrase = [bar(0), bar(7), bar(9, 3), bar(5)];
  const varied = phrase.map(({ chroma, bass }) => {
    const upper = chroma.map(v => v * 0.8);
    upper[7] += 0.6;
    const norm = Math.hypot(...upper);
    return { chroma: upper.map(v => v / norm), bass };
  });
  const loop = harmonicLoop(repeat(phrase.concat(varied)), major(0));
  assert.equal(loop.bars, 4);
  assert.equal(loop.repeats, 6);
});

test('换调、明显调外和弦、缺音、低音模糊或不足两轮都不推断', () => {
  const cycle = [bar(0), bar(7), bar(9, 3), bar(5)];
  const other = [bar(4), bar(11), bar(1, 3), bar(9)];
  assert.equal(harmonicLoop(repeat(cycle).concat(repeat(other)), major(0)), null);
  assert.equal(harmonicLoop(cycle, major(0)), null);
  assert.equal(harmonicLoop(repeat(cycle), { ...major(0), clarity: 0.4 }), null);
  for (const wrong of [bar(6), bar(7, 3), bar(9, 4, 7)]) {
    assert.equal(harmonicLoop(repeat([cycle[0], wrong, ...cycle.slice(2)]), major(0)), null);
  }
  const weak = bar(7);
  weak.chroma[11] = 0;
  assert.equal(harmonicLoop(repeat([cycle[0], weak, ...cycle.slice(2)]), major(0)), null);
  cycle[0].bass[7] = 1;
  assert.equal(harmonicLoop(repeat(cycle), major(0)), null);
});

test('实际走完频谱和网格：G 大调每两小节换和弦，第二个和弦低音是 F♯', async () => {
  // 四声部正弦，低声部始终下行。相同的音高在高低频上分属不同八度。
  const notes = [[43, 55, 59, 62], [42, 54, 57, 62], [40, 52, 55, 59], [36, 52, 55, 60]];
  const sr = 22050, n = 24, samples = new Float32Array((2 * n + 1) * sr);
  for (let b = 0; b < n; b++) {
    for (const [i, midi] of notes[Math.floor(b / 2) % 4].entries()) {
      const step = 2 * Math.PI * 440 * 2 ** ((midi - 69) / 12) / sr;
      for (let j = 0; j < 2 * sr; j++) samples[b * 2 * sr + j] += (i ? 0.09 : 0.18) * Math.sin(j * step);
    }
    for (let beat = 0; beat < 4; beat++) {
      const offset = b * 2 * sr + beat * sr / 2;
      for (let j = 0; j < sr * 0.2; j++) {
        const t = j / sr;
        samples[offset + j] += (beat % 2 ? 0.34 : 0.45) * Math.exp(-25 * t) * Math.sin(2 * Math.PI * (beat % 2 ? 212 : 66) * t);
        if (beat % 2) samples[offset + j] += 0.3 * Math.exp(-32 * t) * Math.sin(j * 0.6 + j * j * 0.24);
      }
    }
  }
  const { d } = await deepListen({ channels: [samples], sampleRate: sr });
  const loop = d.chords.loop;
  assert.equal(loop.bars, 8);
  assert.deepEqual(loop.chords, ['G', 'D/F♯', 'Em', 'C']);
  assert.deepEqual(loop.lengths, [2, 2, 2, 2]);
  assert.equal(loop.descending, true);
  assert.equal(loop.repeats, 3);
});
