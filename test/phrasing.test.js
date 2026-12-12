'use strict';
// 在同样的音符、速度和中声道上换掉侧声道，检验同音叠层的证据。
const test = require('node:test');
const assert = require('node:assert/strict');
const melody = require('../js/melody.js');

function song(kind, shift = 0, gain = 1) {
  const sr = 22050, bpm = 125, beat = 60 / bpm, bar = beat * 4, part = bar * 6;
  const n = Math.ceil(part * 3 * sr), mid = new Float32Array(n), left = new Float32Array(n), right = new Float32Array(n);
  const sections = ['verse', 'pre', 'chorus'].map((role, i) => ({ role, start: i * part, end: (i + 1) * part }));
  const bars = Array.from({ length: 18 }, (_, i) => ({ t0: i * bar, t1: (i + 1) * bar }));
  const low = [57, 60, 58, 57, 58, 60, 57, 58], high = [63, 65, 68, 65, 68, 65, 63, 65];
  let seed = 25;
  function noise() { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296 - 0.5; }
  for (let i = 0; i < n; i++) {
    const t = i / sr, local = t % part, chorus = t >= 2 * part, pre = t >= part && !chorus;
    const raised = kind === 'reverse' ? !chorus : chorus;
    const len = beat * (raised ? 1.5 : 0.5), pos = local % len;
    const env = Math.min(1, pos / 0.02, Math.max(0, (0.9 * len - pos) / 0.02));
    const seq = raised ? high : low;
    const pitch = (kind === 'drone' ? 56 : seq[Math.floor(local / len) % seq.length]) + shift;
    const freq = 440 * 2 ** ((pitch - 69) / 12);
    let lead = 0, extra = 0;
    for (let j = 1; j <= 10; j++) {
      const phase = 2 * Math.PI * freq * j * t;
      lead += Math.sin(phase) / j;
      extra += Math.sin(phase * (kind === 'unrelated' ? 1.31 : 1.002) + 0.9) / j;
    }
    const wide = kind === 'wide' || raised || (pre && local % bar > bar / 2 && (kind !== 'once' || local < bar));
    const side = (wide ? env * extra * 0.32 : 0) + noise() * 0.07;
    mid[i] = (lead * env + noise() * 0.05) * 0.2;
    // 实际传入时，中声道单独做过响度归一化。
    left[i] = gain * (mid[i] + side * 0.2);
    right[i] = gain * (mid[i] - side * 0.2);
  }
  return [mid, { sr, bpm, bars, sections, chans: [left, right] }];
}

async function hear(...args) {
  const result = await melody.analyze(...args);
  assert.ok(!result.error, result.error);
  return result.phrasing;
}

test('主歌短音、预副歌小节后半和副歌同音叠层，换调和改变电平仍可区分', async () => {
  for (const [shift, gain] of [[-5, 0.15], [7, 0.05]]) {
    const p = await hear(...song('doubled', shift, gain));
    assert.ok(p.rhythmic && p.lift && p.layered);
    assert.ok(p.verse.short > 0.8 && p.chorus.short < 0.2);
    assert.ok(p.verse.side < 0.2 && p.chorus.side > 0.8);
    assert.equal(p.verse.high, 60 + shift);
    assert.equal(p.chorus.high, 68 + shift);
    assert.equal(p.preTail.section, 1);
    assert.ok(p.preTail.last - p.preTail.first > 0.65);
  }
});

test('两侧另奏一条线、从头到尾一样宽、只在一次句尾加宽，都不当成反复的同音回应', async () => {
  for (const kind of ['unrelated', 'wide', 'once', 'reverse']) {
    const p = await hear(...song(kind));
    assert.equal(p.preTail, null, kind);
    assert.equal(p.layered, kind === 'once', kind);
    if (kind === 'reverse') assert.ok(!p.lift && !p.rhythmic);
  }
});

test('单声道只在副歌改变声像，两侧没有独立声部', async () => {
  const [mid, ctx] = song('doubled');
  for (let i = 0; i < mid.length; i++) {
    const pan = i >= ctx.sections[2].start * ctx.sr ? 0.5 : 0;
    ctx.chans[0][i] = mid[i] * (1 + pan);
    ctx.chans[1][i] = mid[i] * (1 - pan);
  }
  const p = await hear(mid, ctx);
  assert.ok(p.lift);
  assert.equal(p.layered, false);
  assert.equal(p.chorus.side, 0);
});

test('单音、单声道和缺少节拍时宁可不写主副歌唱法', async () => {
  assert.equal(await hear(...song('drone')), null);
  const [mid, ctx] = song('doubled');
  assert.equal(await hear(mid, { ...ctx, chans: [mid] }), null);
  assert.equal(await hear(mid, { ...ctx, bpm: 0 }), null);
});
