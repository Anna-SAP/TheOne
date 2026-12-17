'use strict';
// 定调的三条规则和踩镲时间线，直接喂构造好的数据：
//   关系大小调（同一套音）看循环从哪个和弦起；循环的头按编曲的进出点对齐；
//   音高分布指的调解释不了和弦时，改按占时最长的和弦定；踩镲这一层在哪些小节、什么时候进来。
const test = require('node:test');
const assert = require('node:assert/strict');
const listen = require('../js/listen.js');
const { relativeTonic, alignLoop, keyByChordFit, hatLayer, CHORDS } = listen._internals;

const NOTE = { C: 0, 'C#': 1, D: 2, 'D#': 3, E: 4, F: 5, 'F#': 6, G: 7, 'G#': 8, A: 9, 'A#': 10, B: 11 };
const chordId = name => { const m = /^([A-G]#?)(m?)$/.exec(name); return CHORDS.findIndex(c => c.root === NOTE[m[1]] && c.q === (m[2] ? 'min' : 'maj')); };
const slot = name => { const c = CHORDS[chordId(name)]; return { root: c.root, minor: c.q === 'min', bass: c.root }; };
/** 一轮循环：names 一小节一个和弦，origin 是它从全曲第几小节起（对小节数取余） */
function loopOf(names, origin) {
  return { bars: names.length, chords: names.slice(), bass: names.map(n => n.replace(/m$/, '')), lengths: names.map(() => 1), slots: names.map(slot), origin: origin || 0, repeats: 8, cover: 0.9 };
}
/** B 大调 / G♯ 小调这一对里，音高分布指向 B 大调、两个主和弦占时差不多的那种局面 */
function bMajorKey(over) {
  return Object.assign({
    tonic: 11, mode: 'major', name: 'B 大调', clarity: 0.86, tonicShare: 0.27, relShare: 0.26, weights: { self: 0.27, rel: 0.3 },
    startsOn: false, endsOn: false, relStartsOn: true, relEndsOn: false, profile: { tonic: 11, mode: 'major', name: 'B 大调' }
  }, over || {});
}

test('关系大小调：两个主和弦占时分不出高下时，循环从小主和弦起就读成小调；逐条依据都记下来', () => {
  const rt = relativeTonic(bMajorKey(), loopOf(['G#m', 'E', 'B', 'F#'], 0), [0, 8, 16, 32, 48]);
  assert.equal(rt.flip, true, '从 B 大调翻到它的关系小调');
  assert.equal(rt.decidedBy, 'loopStart');
  const by = id => rt.basis.find(b => b.id === id);
  assert.deepEqual([by('loopStart').chord, by('loopStart').favors, by('loopStart').aligned], ['G#m', 'rel', 1]);
  assert.deepEqual([by('bassStart').order.join(' '), by('bassStart').favors], ['G# E B F#', 'rel']);
  assert.equal(by('chordShare').favors, null);
  assert.equal(by('ends').favors, 'rel', '全曲第一个和弦也是小主和弦');
  assert.equal(by('profile').favors, 'self', '只有音高分布这一条指向大调');
});

test('关系大小调：大主和弦明显占时更长（1.3 倍以上）时，循环从小主和弦起也不翻；循环从大主和弦起则确认大调', () => {
  const strong = bMajorKey({ tonicShare: 0.4, relShare: 0.2, weights: { self: 0.44, rel: 0.24 } });
  const a = relativeTonic(strong, loopOf(['G#m', 'E', 'B', 'F#'], 0), [0, 8, 16, 32]);
  assert.deepEqual([a.flip, a.decidedBy], [false, 'chordShare']);
  const b = relativeTonic(bMajorKey(), loopOf(['B', 'F#', 'G#m', 'E'], 0), [0, 8, 16, 32]);
  assert.deepEqual([b.flip, b.decidedBy], [false, 'loopStart']);
  assert.equal(b.basis.find(x => x.id === 'loopStart').favors, 'self');
});

test('关系大小调：段落起点大多不落在循环的头上，就不信“循环从哪个和弦起”这一条；没有循环时退回占时和音高分布', () => {
  // 段落起点落在循环的第 3 小节上：这份循环的相位靠不住
  const off = relativeTonic(bMajorKey(), loopOf(['G#m', 'E', 'B', 'F#'], 0), [2, 10, 18, 34, 50]);
  assert.equal(off.flip, false);
  assert.deepEqual([off.basis[0].id, off.basis[0].favors, off.basis[0].aligned], ['loopStart', null, 0]);
  assert.equal(off.decidedBy, 'profile');
  const none = relativeTonic(bMajorKey(), null, [0, 8, 16]);
  assert.equal(none.flip, false);
  assert.ok(!none.basis.some(b => b.id === 'loopStart'));
  assert.equal(none.decidedBy, 'profile');
  // 循环从别的和弦起（IV 级）：这一条对两边都不说话
  const iv = relativeTonic(bMajorKey(), loopOf(['E', 'B', 'F#', 'G#m'], 0), [0, 8, 16, 32]);
  assert.deepEqual([iv.flip, iv.basis[0].favors], [false, null]);
});

test('循环的头：从半路数起的循环，按段落起点和踩镲进出的小节对齐，和弦、低音、相位一起转过去', () => {
  // 第一个听得清的小节是全曲第 9 小节（和弦是一轮里的第 2 个）；编曲的进出点都在 8、16、24、56、64
  const key = { tonic: 2, mode: 'minor' };
  const L = loopOf(['A#', 'F', 'C', 'Dm'], 1);
  L.descending = true;
  assert.equal(alignLoop(L, [0, 8, 16, 24, 56, 64], key), 3);
  assert.deepEqual(L.chords, ['Dm', 'B♭', 'F', 'C'], '转到 Dm 起，并按 D 小调的调号拼成 B♭');
  assert.deepEqual(L.bass, ['D', 'B♭', 'F', 'C']);
  assert.deepEqual(L.slots.map(s => s.root), [2, 10, 5, 0]);
  assert.equal(L.origin, 0);
  assert.equal(L.descending, undefined, '“低音一路下行”是按原来的头数的，换了头不留');
});

test('循环的头：本来就和全曲的小节数对得齐的不动；进出点不够三个、或者没有六成落在同一个位置，也不动', () => {
  const key = { tonic: 7, mode: 'major' };
  const aligned = loopOf(['G', 'D', 'Em', 'C'], 0);
  assert.equal(alignLoop(aligned, [2, 6, 10, 14, 18], key), 0, '段落切在一轮中间（和声变化最大的地方）不能把对齐的循环转歪');
  assert.deepEqual(aligned.chords, ['G', 'D', 'Em', 'C']);
  const few = loopOf(['D', 'Em', 'C', 'G'], 1);
  assert.equal(alignLoop(few, [0, 8], key), 0);
  const mixed = loopOf(['D', 'Em', 'C', 'G'], 1);
  assert.equal(alignLoop(mixed, [4, 6, 7, 9, 12], key), 0, '进出点散在各个位置');
  assert.deepEqual(mixed.chords, ['D', 'Em', 'C', 'G']);
  // 那个位置在一个长和弦的中间：不转
  const held = loopOf(['Em', 'C', 'G', 'G'], 1);
  assert.equal(alignLoop(held, [4, 8, 12, 16], key), 0);
});

/** 逐拍的和弦序列：parts = [[和弦名, 拍数], …] 循环到 total 拍；一拍 0.5 秒 */
function beatsOf(parts, total) {
  const seq = [];
  while (seq.length < total) for (const [name, n] of parts) for (let i = 0; i < n && seq.length < total; i++) seq.push(name === 'N' ? -1 : chordId(name));
  return { seq, beats: Array.from({ length: total + 1 }, (_, i) => i * 0.5) };
}

test('按和弦定调：音高分布指向属调（B 小调读成 F♯ 大调），而占时最长的 Bm 当主和弦能解释九成以上的和弦，就换成 B 小调', () => {
  // Bm 一半，F♯（和声小调的属和弦）四分之一，D 和 F♯m 各八分之一
  const { seq, beats } = beatsOf([['Bm', 8], ['F#', 4], ['D', 2], ['F#m', 2]], 160);
  const fix = keyByChordFit({ tonic: 6, mode: 'major', clarity: 0.7 }, seq, beats);
  assert.deepEqual([fix.tonic, fix.mode], [11, 'minor']);
  assert.equal(CHORDS[fix.chord].name, 'Bm');
  assert.equal(fix.share, 0.5);
  assert.ok(fix.fit >= 0.85 && fix.profileFit < 0.5 && fix.fit - fix.profileFit >= 0.3, JSON.stringify(fix));
});

test('按和弦定调：原来的调解释得了和弦就不动；关系大小调不在这里换；占时最长的和弦不到四成、和弦认出来不到 20 秒也不换', () => {
  const minor = beatsOf([['Bm', 8], ['F#', 4], ['D', 2], ['F#m', 2]], 160);
  assert.equal(keyByChordFit({ tonic: 11, mode: 'minor', clarity: 0.7 }, minor.seq, minor.beats), null, '已经是 B 小调');
  assert.equal(keyByChordFit({ tonic: 2, mode: 'major', clarity: 0.7 }, minor.seq, minor.beats), null, 'D 大调是它的关系大调：交给关系大小调那条规则');
  // C 大调里 F 用得最多：F 当主和弦并不比 C 大调解释得更多
  const cMajor = beatsOf([['F', 6], ['C', 4], ['G', 4], ['Am', 2]], 160);
  assert.equal(keyByChordFit({ tonic: 0, mode: 'major', clarity: 0.8 }, cMajor.seq, cMajor.beats), null);
  // 四个和弦平分：没有哪个和弦占到四成
  const even = beatsOf([['Bm', 4], ['F#', 4], ['D', 4], ['F#m', 4]], 160);
  assert.equal(keyByChordFit({ tonic: 6, mode: 'major', clarity: 0.7 }, even.seq, even.beats), null);
  // 只认出 15 秒的和弦
  const short = beatsOf([['Bm', 8], ['F#', 4], ['D', 2], ['F#m', 2]], 30);
  assert.equal(keyByChordFit({ tonic: 6, mode: 'major', clarity: 0.7 }, short.seq, short.beats), null);
});

/** 鼓型网格里踩镲那一路：on[i] 为真的小节按 div 铺满，其余只有底噪 */
function hatGrid(on, div, opts) {
  const o = opts || {}, rows = on.map(yes => Array.from({ length: 16 }, (_, s) => {
    const hit = div === 16 || s % 2 === 0;
    return yes === true && hit ? 0.6 : yes === 0.5 && s % 4 === 0 ? 0.6 : 0.05;   // 0.5：只在四分的位置上有
  }));
  return { G: { steps: 16, rows: { hat: rows }, floor: { hat: on.map(() => o.floor || 0.05) } }, bars: on.map((_, i) => ({ t0: i * 1.5, t1: (i + 1) * 1.5 })) };
}

test('踩镲时间线：第 17 小节才进、中间退出一段再回来，报出各段的小节和时间、占多少小节、从哪里进', () => {
  const on = Array.from({ length: 48 }, (_, i) => (i >= 16 && i < 32) || i >= 40);
  const { G, bars } = hatGrid(on, 8);
  const H = hatLayer(G, bars, 8);
  assert.equal(H.div, 8);
  assert.deepEqual(H.spans.map(s => [s.b0, s.b1, s.t0, s.t1]), [[16, 32, 24, 48], [40, 48, 60, 72]]);
  assert.deepEqual([H.entry.bar, H.entry.t], [16, 24]);
  assert.equal(H.bars, 24);
  assert.equal(H.share, 0.5);
  assert.deepEqual(H.on.slice(14, 18), [false, false, true, true]);
});

test('踩镲时间线：孤零零的一小节不算，中间只空一小节的连起来；只打四分的不算八分踩镲；不够 4 小节的不算“进来了”', () => {
  // 第 5 小节孤零零一下；10–13、15–19 之间只空了第 14 小节
  const on = Array.from({ length: 24 }, (_, i) => i === 4 || (i >= 10 && i < 14) || (i >= 15 && i < 20));
  let { G, bars } = hatGrid(on, 8), H = hatLayer(G, bars, 8);
  assert.deepEqual(H.spans.map(s => [s.b0, s.b1]), [[10, 20]]);
  assert.equal(H.on[4], false);
  assert.equal(H.entry.bar, 10);
  // 每小节只在四分的位置有：八分的 8 格里只占一半，不到六成
  ({ G, bars } = hatGrid(Array.from({ length: 16 }, () => 0.5), 8));
  H = hatLayer(G, bars, 8);
  assert.deepEqual([H.spans.length, H.entry, H.share], [0, null, 0]);
  // 只出现了 3 小节：有这一段，但不当作“进来了”
  ({ G, bars } = hatGrid(Array.from({ length: 16 }, (_, i) => i >= 6 && i < 9), 16));
  H = hatLayer(G, bars, 16);
  assert.deepEqual([H.spans.map(s => [s.b0, s.b1]), H.entry], [[[6, 9]], null]);
  // 没有鼓型网格、细分不是八分 / 十六分：不报
  assert.equal(hatLayer(null, bars, 8), null);
  assert.equal(hatLayer(G, bars, 4), null);
});
