'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { segment, nameSections, describePattern } = require('../js/listen.js')._internals;

// 全曲共用和声、基本鼓型；正文只差一两分贝。逐小节合成特征，不依赖外部录音。
function fixture() {
  const bars = [], kick = [];
  function add(count, loud, lowFloor, width, drums = 1, extra = false) {
    for (let i = 0; i < count; i++) {
      bars.push({ loud, lowFloor, width, drums, hi: -28, chroma: [1, 0.7], bass: [1, 0],
        timbre: [loud / 4, drums * 1.2] });
      const row = Array(16).fill(0);
      row[0] = row[6] = drums;
      if (extra) row[12] = drums;
      kick.push(row);
    }
  }
  function read(hooks = []) {
    const { segs } = segment(bars, hooks, [], kick);
    nameSections(segs, bars, hooks, { chords: bars.map(() => [0]), loop: false });
    return segs;
  }
  return { add, read, kick };
}

test('极轻的头尾不掩盖正文里的低频铺底和声场变化，连续副歌换底鼓时保留两个鼓型', () => {
  const song = fixture();
  song.add(4, -15, -45, 0, 0);
  for (let i = 0; i < 2; i++) {
    song.add(12, -1.5, -33, 0.07);
    song.add(4, -0.5, -28, 0.07);
    song.add(8, 0.6, -28, 0.18);
  }
  song.add(8, 0.6, -28, 0.18, 1, true);
  song.add(2, -40, -60, 0, 0);
  const sections = song.read([[20, 28], [44, 52]]);
  assert.deepEqual(sections.map(s => s.b0), [0, 4, 16, 20, 28, 40, 44, 52, 60]);
  assert.deepEqual(sections.map(s => s.role), ['intro', 'verse', 'pre', 'chorus', 'verse', 'pre', 'chorus', 'chorus', 'outro']);
  assert.equal(new Set(sections.filter(s => s.role === 'chorus').map(s => s.letter)).size, 1);
});

test('单小节鼓花和重复片段提示不能把固定循环切成主副歌', () => {
  const song = fixture();
  song.add(40, 0, -22, 0.1);
  song.kick[15].fill(1);
  assert.deepEqual(song.read([[8, 16], [24, 32]]).map(s => s.role), ['loop']);
});

test('单声道里两段只差半分贝时，还能依据反复出现的低频铺底辨别副歌', () => {
  const song = fixture();
  for (let i = 0; i < 2; i++) {
    song.add(8, -0.25, -31, 0);
    song.add(8, 0.25, -24, 0);
  }
  const sections = song.read([[8, 16], [24, 32]]);
  assert.deepEqual(sections.map(s => s.role), ['verse', 'chorus', 'verse', 'chorus']);
});

test('军鼓尾音抬高紧跟的弱格时仍是八分踩镲，连续打击才是十六分', () => {
  const kick = Array(16).fill(0), snare = Array(16).fill(0);
  snare[4] = snare[12] = 1;
  const hat = Array.from({ length: 16 }, (_, i) => i % 2 ? 0.2 : 0.4);
  hat[5] = hat[13] = 0.5;
  assert.equal(describePattern({ kick, snare, hat }, 16).hatDiv, 8);
  for (let i = 1; i < hat.length; i += 2) hat[i] = 0.36;
  assert.equal(describePattern({ kick, snare, hat }, 16).hatDiv, 16);
});
