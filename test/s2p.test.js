'use strict';
// Song2Prompt 界面里不碰 DOM 的部分：读屏文字从数据来，多文件拖放挑音频，修饰键点击交给浏览器，段落名跟解读正文一致。
const test = require('node:test');
const assert = require('node:assert/strict');
const demo = require('../js/demo.js');
const listen = require('../js/listen.js');
const prompt = require('../js/prompt.js');
const s2p = require('../js/s2p.js');

const HZ = [63, 125, 250, 500, 1000, 2000, 4000, 8000];

test('倍频程图的读屏文字写出每一带的数，和图上写的一致，不出现 −0', () => {
  const oct = { hz: HZ, db: [-23.2, -20, -20.3, -26.6, -28.49, -30.5, -34, -44] };
  const label = s2p.octaveLabel(oct);
  assert.equal(label, '倍频程能量，相对最强的一带：63 Hz −3 dB，125 Hz 0 dB，250 Hz 0 dB，500 Hz −7 dB，1 kHz −8 dB，2 kHz −11 dB，4 kHz −14 dB，8 kHz −24 dB');
  assert.ok(!/−0\b/.test(label));
  assert.equal(s2p.relDb(-0.3), '0');
  assert.equal(s2p.relDb(-0.6), '−1');
  assert.equal(s2p.relDb(-10.5), '−11', '和原来图上的 toFixed(0) 一样，.5 往大里进');
  assert.equal(s2p.relDb(0), '0');
});

test('鼓型图的读屏文字列出每一路力度过半的位置', () => {
  const z = () => new Array(16).fill(0.1);
  const kick = z(), snare = z(), hat = new Array(16).fill(0.7);
  [0, 4, 8, 12].forEach(i => { kick[i] = 0.95; });
  [4, 12].forEach(i => { snare[i] = 1.1; });
  hat[5] = 0.4; hat[13] = 0.45;
  assert.equal(s2p.drumSummary({ kick, snare, hat }), '鼓型图，一小节 16 个十六分里力度过半的位置：底鼓 1、2、3、4；军鼓 / 拍手 2、4；踩镲 除了 2e、4e 每一格都有');
  const full = s2p.drumSummary({ kick: z(), snare: z(), hat: new Array(16).fill(0.9) });
  assert.match(full, /底鼓 没有；军鼓 \/ 拍手 没有；踩镲 每一格都有$/);
  // 三拍子的小节是 12 格
  const k12 = new Array(12).fill(0); k12[0] = 1; k12[6] = 0.6;
  assert.match(s2p.drumSummary({ kick: k12, snare: new Array(12).fill(0), hat: new Array(12).fill(0) }), /一小节 12 个十六分.*底鼓 1、2&/);
});

test('一次拖进好几个文件：先听第一个音频，其余的说清楚', () => {
  const f = (name, type) => ({ name, type: type || '' });
  let p = s2p.chooseFile([f('readme.txt', 'text/plain'), f('song.mp3', 'audio/mpeg')]);
  assert.equal(p.file.name, 'song.mp3');
  assert.equal(p.note, '跳过了不是音频的：readme.txt。');
  p = s2p.chooseFile([f('a.flac'), f('b.mp3')]);
  assert.equal(p.file.name, 'a.flac');
  assert.equal(p.note, '一次只听一首，先听第一首：a.flac。');
  p = s2p.chooseFile([f('cover.jpg', 'image/jpeg'), f('notes.txt')]);
  assert.equal(p.file.name, 'cover.jpg', '一个音频都没有：交回第一个，由界面报“不是音频文件”');
  assert.equal(p.note, '');
  assert.equal(s2p.chooseFile([f('x.wav')]).note, '');
  p = s2p.chooseFile([1, 2, 3, 4, 5].map(i => f('p' + i + '.png', 'image/png')).concat([f('song.m4a')]));
  assert.equal(p.file.name, 'song.m4a');
  assert.equal(p.note, '跳过了不是音频的：p1.png、p2.png、p3.png 等 5 个。');
});

test('带修饰键或不是左键的点击交给浏览器', () => {
  const ev = o => Object.assign({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }, o);
  assert.equal(s2p.plainClick(ev({})), true);
  for (const k of ['metaKey', 'ctrlKey', 'shiftKey', 'altKey']) assert.equal(s2p.plainClick(ev({ [k]: true })), false, k);
  assert.equal(s2p.plainClick(ev({ button: 1 })), false);
});

test('段落名：正文用了舞曲叫法才跟着用，没有的角色落到“其他”', () => {
  const base = { chorus: '副歌', pre: '预副歌', other: '过渡段' }, edm = { chorus: '副歌（Drop）', pre: '预副歌（Build）' };
  const form = body => [{ id: 'tempo', lead: '副歌（Drop）', body: [] }, { id: 'form', lead: '5 段', body: [body] }];
  let name = s2p.sectionNamer(form('0:00 前奏 → 0:30 副歌 8 小节'), base, edm);
  assert.equal(name('chorus'), '副歌');
  name = s2p.sectionNamer(form('0:00 前奏 → 0:30 副歌（Drop）8 小节'), base, edm);
  assert.equal(name('chorus'), '副歌（Drop）');
  assert.equal(name('pre'), '预副歌（Build）');
  assert.equal(name('mystery'), '过渡段');
  // 本地表和 prompt.js 覆盖同样的段落
  if (prompt.ROLE_ZH) assert.deepEqual(Object.keys(s2p.ROLE_ZH).sort(), Object.keys(prompt.ROLE_ZH).sort());
});

test('能量图和和弦条上的段落名，都是解读正文里的叫法', async () => {
  for (const spec of demo.DEMOS) {
    const res = await listen.deepListen(demo.renderSong(spec));
    const w = prompt.write(res, {});
    const name = s2p.sectionNamer(w.blocks, prompt.ROLE_ZH, prompt.ROLE_ZH_EDM);
    const text = id => { const b = w.blocks.find(x => x.id === id); return b ? [b.lead].concat(b.body).join('\n') : ''; };
    for (const sc of res.d.sections) assert.ok(text('form').includes(name(sc.role)), `${spec.name}: 图上的“${name(sc.role)}”不在段落解读里`);
    const harm = w.blocks.find(b => b.id === 'harmony');
    for (const pr of harm.progressions || []) assert.ok(text('harmony').includes(name(pr.role)), `${spec.name}: 和弦条的“${name(pr.role)}”不在和声解读里`);
  }
});
