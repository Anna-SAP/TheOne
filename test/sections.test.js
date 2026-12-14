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

// 下面两组读数取自一首 67.5 BPM 抒情慢歌的整首混音（钢琴、人声、混响都在）：
// 按 135 BPM 的格子数时，第 1 拍的“军鼓”有 0.70，是底鼓击头和强拍上的钢琴、人声字头漏进 1–5 kHz 的；
// 奇数十六分格 0.24 左右，正好是格与格正中间量到的底噪（0.26），并没有人在打十六分踩镲
const FAST_GRID = {
  kick: [.93, .28, .27, .16, .47, .19, .22, .17, .40, .18, .25, .16, .49, .22, .59, .26],
  snare: [.70, .29, .33, .27, .49, .25, .34, .23, .88, .27, .32, .28, .45, .28, .51, .29],
  hat: [.65, .24, .30, .26, .46, .21, .34, .16, .73, .25, .25, .28, .43, .25, .55, .30]
};

test('真实混音按两倍速数时：扣掉底鼓漏进军鼓频段的那一份，第 3 拍的军鼓才显出半速；底噪不算十六分踩镲', () => {
  const p = describePattern({ ...FAST_GRID, hatFloor: 0.26 }, 16);
  assert.equal(p.backbeat, false);
  assert.equal(p.halfTime, true);
  assert.equal(p.hatDiv, 8);
  assert.ok(!p.snareHits.includes(0), `军鼓 ${p.snareHits}`);
  // 不知道底噪时（合成鼓、手搭的格子）照旧按原始读数比
  assert.equal(describePattern(FAST_GRID, 16).hatDiv, 16);
});

test('同一首歌按慢速数：军鼓只落在 2、4 拍，强拍上漏进来的底鼓击头不记成军鼓', () => {
  const p = describePattern({
    kick: [1.01, .17, .30, .17, .32, .16, .28, .77, .67, .28, .75, .27, .50, .26, .64, .53],
    snare: [.76, .26, .32, .31, 1.09, .26, .34, .54, .59, .39, .64, .36, 1.08, .35, .43, .55],
    hat: [.85, .24, .41, .37, .88, .24, .42, .50, .61, .45, .62, .42, .87, .38, .58, .67]
  }, 16);
  assert.equal(p.backbeat, true);
  assert.equal(p.fourOnFloor, false);
  assert.deepEqual(p.snareHits, [4, 12]);
});

test('底鼓不打的格子没有可扣的：手搭的四踩加 2、4 拍拍手、和半速军鼓都照旧', () => {
  const kick = Array(16).fill(0), snare = Array(16).fill(0), hat = Array(16).fill(0);
  [0, 4, 8, 12].forEach(i => { kick[i] = 1; });
  snare[4] = snare[12] = 1;
  const clap = describePattern({ kick, snare, hat }, 16);
  assert.ok(clap.fourOnFloor && clap.backbeat);
  assert.deepEqual(clap.snareHits, [4, 12]);
  const k2 = Array(16).fill(0), s2 = Array(16).fill(0);
  k2[0] = 1; s2[8] = 1;
  const half = describePattern({ kick: k2, snare: s2, hat }, 16);
  assert.equal(half.halfTime, true);
  assert.deepEqual(half.snareHits, [8]);
});
