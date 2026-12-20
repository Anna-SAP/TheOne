'use strict';
// Song2Prompt 界面里不碰 DOM 的部分：读屏文字从数据来，多文件拖放挑音频，修饰键点击交给浏览器，段落名跟解读正文一致。
const test = require('node:test');
const assert = require('node:assert/strict');
const demo = require('../js/demo.js');
const listen = require('../js/listen.js');
const prompt = require('../js/prompt.js');
const s2p = require('../js/s2p.js');

const HZ = [63, 125, 250, 500, 1000, 2000, 4000, 8000];

// 三首示例只听一遍，几个测试共用。听的时候顺手记下进度，和每个分析模块开始干活那一刻进度旁边写的是哪一句
// （包一层只是记录，原样转调用，结果不变）
const WATCH = [[require('../js/analysis.js'), 'analyzeTrack', 'one'], [require('../js/melody.js'), 'analyze', 'melody'],
  [require('../js/timbre.js'), 'analyze', 'timbre'], [require('../js/space.js'), 'analyze', 'space']];
let demoRuns = null;
function runs() {
  if (!demoRuns) demoRuns = (async () => {
    const out = [];
    for (const spec of demo.DEMOS) {
      const progress = [], started = {};
      const undo = WATCH.map(([mod, fn, id]) => {
        const orig = mod[fn];
        mod[fn] = function (...args) { started[id] = s2p.stageText(progress.length ? progress[progress.length - 1] : 0); return orig.apply(this, args); };
        return () => { mod[fn] = orig; };
      });
      let res;
      try { res = await listen.deepListen(demo.renderSong(spec), p => progress.push(p)); } finally { undo.forEach(f => f()); }
      out.push({ spec, res, progress, started, w: prompt.write(res, {}), wf: prompt.write(res, { vocal: 'female' }) });
    }
    return out;
  })();
  return demoRuns;
}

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
  for (const { spec, res, w } of await runs()) {
    const name = s2p.sectionNamer(w.blocks, prompt.ROLE_ZH, prompt.ROLE_ZH_EDM);
    const text = id => { const b = w.blocks.find(x => x.id === id); return b ? [b.lead].concat(b.body).join('\n') : ''; };
    for (const sc of res.d.sections) assert.ok(text('form').includes(name(sc.role)), `${spec.name}: 图上的“${name(sc.role)}”不在段落解读里`);
    const harm = w.blocks.find(b => b.id === 'harmony');
    for (const pr of harm.progressions || []) assert.ok(text('harmony').includes(name(pr.role)), `${spec.name}: 和弦条的“${name(pr.role)}”不在和声解读里`);
  }
});

test('鼓型图的读屏文字用鼓型块的 summary（就是正文那一句），没有 summary 才按格子数', () => {
  const z = () => new Array(16).fill(0.1);
  const kick = z(), snare = z(), hat = new Array(16).fill(0.45);
  [0, 8].forEach(i => { kick[i] = 0.9; });
  snare[4] = 0.8; snare[12] = 0.8;
  const grid = { kick, snare, hat };
  // 正文说踩镲铺满八分（格子只有 0.45，按“过半”的门槛会被说成“没有”）：读屏跟着正文走
  const summary = '底鼓落在 1、3，军鼓 / 拍手落在 2、4，踩镲铺满八分';
  assert.equal(s2p.drumLabel(grid, summary), '鼓型图，一小节 16 个十六分：' + summary);
  assert.equal(s2p.drumLabel(grid, summary + '。'), '鼓型图，一小节 16 个十六分：' + summary, '句号不重复');
  assert.equal(s2p.drumLabel(grid, ''), s2p.drumSummary(grid));
  assert.equal(s2p.drumLabel(grid, undefined), s2p.drumSummary(grid));
  assert.match(s2p.drumSummary(grid), /踩镲 没有/, '旧的门槛确实会和正文打架');
});

test('音名：C4 是中央 C，升降号和解读正文同一套写法', () => {
  assert.equal(s2p.noteName(60), 'C4');
  assert.equal(s2p.noteName(61), 'C♯4');
  assert.equal(s2p.noteName(63), 'E♭4');
  assert.equal(s2p.noteName(69), 'A4');
  assert.equal(s2p.noteName(59), 'B3');
  assert.equal(s2p.noteName(74.4), 'D5');
  assert.equal(s2p.noteName(36), 'C2');
});

const ARR = {
  sections: [
    { label: '前奏', start: 0, end: 4.2, role: 'intro' },
    { label: '主歌 1', start: 4.2, end: 19.5, role: 'verse' },
    { label: '副歌 1', start: 19.5, end: 35, role: 'chorus' },
    { label: '桥段', start: 66.4, end: 74, role: 'bridge' }
  ],
  rows: [
    { id: 'loud', zh: '响度', unit: 'dB', raw: [-12.7, -5, 2.04, -0.02], cells: [0.38, 0.63, 0.87, 0.8] },
    { id: 'drums', zh: '鼓', unit: '', raw: [0, 0.6, 1.2, 0.05], cells: [0, 0.6, 1, 0.05] },
    { id: 'perc', zh: '打击乐占比', unit: '%', raw: [0.05, 0.2, 0.31, 0.1], cells: [0.05, 0.2, 0.31, 0.1] },
    { id: 'piano', zh: '钢琴', cells: [1, 0.5, NaN, 0.25] },
    { id: 'empty', zh: '空的', cells: [] }
  ]
};

test('编曲图：每一格的读数，dB 带正负号、占比写百分数、没有原始值的写深浅', () => {
  const [loud, drums, perc, piano] = ARR.rows;
  assert.deepEqual([0, 1, 2, 3].map(j => s2p.arrCellText(loud, j)), ['−12.7 dB', '−5.0 dB', '+2.0 dB', '+0.0 dB']);
  assert.deepEqual([0, 1, 2, 3].map(j => s2p.arrCellText(perc, j)), ['5%', '20%', '31%', '10%']);
  assert.deepEqual([0, 1, 2, 3].map(j => s2p.arrCellText(drums, j)), ['0%', '60%', '100%', '5%'], '没有单位：按格子的深浅');
  assert.deepEqual([0, 1, 2, 3].map(j => s2p.arrCellText(piano, j)), ['100%', '50%', '—', '25%']);
});

test('编曲图：列是段落（名字、起点、副歌标出来），行是声部，格子深浅夹在 0–1，空行不画', () => {
  const m = s2p.arrangementModel(ARR);
  assert.deepEqual(m.cols.map(c => c.label), ['前奏', '主歌 1', '副歌 1', '桥段']);
  assert.deepEqual(m.cols.map(c => c.time), ['0:00', '0:04', '0:20', '1:06']);
  assert.deepEqual(m.cols.map(c => c.main), [false, false, true, false]);
  assert.deepEqual(m.rows.map(r => r.label), ['响度', '鼓', '打击乐占比', '钢琴']);
  assert.deepEqual(m.rows[1].cells.map(c => c.v), [0, 0.6, 1, 0.05]);
  assert.equal(m.rows[3].cells[2].v, 0, 'NaN 画成空格');
  assert.equal(m.rows[0].cells[1].title, '响度 · 主歌 1（0:04 起）· −5.0 dB');
  for (const r of m.rows) for (const c of r.cells) assert.ok(c.v >= 0 && c.v <= 1);
  assert.equal(s2p.arrangementModel({ sections: [], rows: ARR.rows }), null);
  assert.equal(s2p.arrangementModel({ sections: ARR.sections, rows: [] }), null);
  assert.equal(s2p.arrangementModel({ sections: ARR.sections, rows: [{ id: 'x', zh: 'x', cells: [] }] }), null);
  assert.equal(s2p.arrangementModel(null), null);
});

test('编曲图的说明只讲图上有的那几种行', () => {
  const both = s2p.arrangementCaption(ARR);
  assert.match(both, /dB/);
  assert.match(both, /比例/);
  const dbOnly = s2p.arrangementCaption({ rows: [ARR.rows[0]] });
  assert.match(dbOnly, /dB/);
  assert.ok(!/比例/.test(dbOnly));
  const layersOnly = s2p.arrangementCaption({ rows: [ARR.rows[3]] });
  assert.ok(!/dB/.test(layersOnly));
  assert.match(layersOnly, /比例/);
});

const MEL = {
  lo: 57, hi: 76,
  sections: [
    { label: '前奏', lo: null, hi: null, median: null },
    { label: '主歌 1', lo: 57, hi: 72, median: 64 },
    { label: '副歌 1', lo: 60, hi: 76, median: 69 },
    { label: '桥段', lo: 62, hi: 62, median: 62 }
  ]
};

test('音域图：纵轴上下各留两个半音、标出每个 C，竖条从最低音画到最高音，最高的那段标出来', () => {
  const m = s2p.melodyModel(MEL);
  assert.equal(m.min, 55);
  assert.equal(m.max, 78);
  assert.deepEqual(m.ticks.map(t => t.name), ['C4', 'C5']);
  assert.equal(m.ticks[0].pos, Math.round(1000 * (60 - 55) / 23) / 10);
  const [intro, verse, chorus, bridge] = m.cols;
  assert.equal(intro.lo, null);
  assert.equal(intro.text, '几乎没有主旋律');
  assert.equal(verse.text, 'A3–C5，中位 E4');
  assert.equal(chorus.hiName, 'E5');
  assert.deepEqual(m.cols.map(c => !!c.peak), [false, false, true, false]);
  // 每个音占一个半音的高度：只有一个音的桥段也有一截
  assert.ok(bridge.top - bridge.bottom > 3);
  assert.ok(verse.bottom < chorus.bottom && verse.top < chorus.top);
  for (const c of m.cols) if (c.lo != null) {
    assert.ok(c.bottom >= 0 && c.top <= 100 && c.med >= c.bottom && c.med <= c.top, c.label);
  }
});

test('音域图：音域很窄也画够 14 个半音；一段旋律都没有就不画', () => {
  const m = s2p.melodyModel({ lo: 64, hi: 67, sections: [{ label: '循环', lo: 64, hi: 67, median: 65 }] });
  assert.ok(m.max - m.min >= 14);
  assert.ok(m.ticks.length >= 1, '任意 12 个连续半音里都有一个 C');
  assert.equal(s2p.melodyModel({ lo: null, hi: null, sections: [{ label: '前奏', lo: null, hi: null, median: null }] }), null);
  assert.equal(s2p.melodyModel({ sections: [] }), null);
  assert.equal(s2p.melodyModel(null), null);
  assert.equal(s2p.melodyLabel(null), '');
  // 中位数缺了也照画，只是不画横线
  const n = s2p.melodyModel({ lo: 60, hi: 72, sections: [{ label: 'A', lo: 60, hi: 72, median: null }] });
  assert.equal(n.cols[0].med, null);
  assert.equal(n.cols[0].text, 'C4–C5');
});

test('音域图：全曲音域用块里的稳健音域（和正文一致），纵轴照样装下各段的极端音', () => {
  const m = s2p.melodyModel({ lo: 61, hi: 80, sections: [{ label: '主歌', lo: 60, hi: 77, median: 66 }, { label: '副歌', lo: 61, hi: 85, median: 70 }] });
  assert.equal(m.lo, 61);
  assert.equal(m.hi, 80);
  assert.ok(m.max >= 87 && m.min <= 58);
  assert.ok(m.cols[1].top <= 100);
  assert.match(s2p.melodyLabel({ lo: 61, hi: 80, sections: [{ label: '副歌', lo: 61, hi: 85, median: 70 }] }), /^主旋律音域图，全曲 C♯4–A♭5。按段落：副歌 C♯4–C♯6，中位 B♭4$/);
});

// 和 prompt.js 给旋律块的 range.notes 一样的两张表
const SHARP = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const FLAT = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];

test('音域图按这首歌的拼法写音名：升号调全是 ♯、降号调全是 ♭，刻度、条上的音名、读屏文字都一样', () => {
  const secs = [{ label: '主歌 1', lo: 60, hi: 80, median: 66 }, { label: '副歌 1', lo: 60, hi: 85, median: 68 }];
  // C♯ 大调：正文写 C♯4–G♯5，图上不能冒出 A♭5
  const sharp = { lo: 61, hi: 80, notes: SHARP, flat: false, sections: secs };
  const label = s2p.melodyLabel(sharp);
  assert.equal(label, '主旋律音域图，全曲 C♯4–G♯5。按段落：主歌 1 C4–G♯5，中位 F♯4；副歌 1 C4–C♯6，中位 G♯4');
  assert.ok(!/♭/.test(label), label);
  const m = s2p.melodyModel(sharp);
  assert.deepEqual([m.loName, m.hiName], ['C♯4', 'G♯5']);
  assert.deepEqual(m.cols.map(c => c.hiName), ['G♯5', 'C♯6']);
  for (const c of m.cols.concat(m.ticks)) assert.ok(!/♭/.test(c.text || c.name), c.text || c.name);
  // 降号调：同一组音高全写成 ♭
  const flat = s2p.melodyLabel({ lo: 61, hi: 80, notes: FLAT, flat: true, sections: secs });
  assert.equal(flat, '主旋律音域图，全曲 D♭4–A♭5。按段落：主歌 1 C4–A♭5，中位 G♭4；副歌 1 C4–D♭6，中位 A♭4');
  assert.ok(!/♯/.test(flat), flat);
  // 没给音名表或给的不像一张表：退回中性拼法，照样能画
  for (const notes of [undefined, null, SHARP.slice(0, 11), SHARP.map((n, i) => (i === 3 ? 'Dis' : n)), SHARP.map((n, i) => (i === 3 ? 4 : n))]) {
    assert.equal(s2p.melodyLabel({ lo: 61, hi: 80, notes, sections: secs }), '主旋律音域图，全曲 C♯4–A♭5。按段落：主歌 1 C4–A♭5，中位 F♯4；副歌 1 C4–C♯6，中位 A♭4', String(notes));
  }
});

test('示例：音域图上的每个音名都是这首歌那套拼法，全曲音域和旋律块的“音域”一模一样（升号调、降号调都试）', async () => {
  const keyed = (res, tonic, mode) => { const r = structuredClone(res); Object.assign(r.d.key, { tonic, mode }); return r; };
  let checked = 0;
  for (const { spec, res } of await runs()) {
    // 示例自己的调，再强行改成 C♯ 大调（升号）和 E♭ 大调（降号）：音高一样，拼法跟着调走
    for (const [r, why] of [[res, '原调'], [keyed(res, 1, 'major'), 'C♯ 大调'], [keyed(res, 3, 'major'), 'E♭ 大调']]) {
      const mel = prompt.write(r, {}).blocks.find(b => b.id === 'melody');
      if (!mel || !mel.range || !s2p.melodyModel(mel.range)) continue;
      const tag = spec.name + ' · ' + why, notes = mel.range.notes, label = s2p.melodyLabel(mel.range);
      assert.equal(notes.length, 12, tag);
      for (const n of label.match(/[A-G][♯♭]?(?=-?\d)/g)) assert.ok(notes.includes(n), `${tag}: 图上的 ${n} 不是这首歌的拼法（${notes.join(' ')}）`);
      assert.ok(!(/♯/.test(label) && /♭/.test(label)), `${tag}: 一张图里 ♯ ♭ 混用：${label}`);
      const range = (mel.stats.find(x => x[0] === '音域') || [])[1];
      if (range && /–/.test(range)) assert.ok(label.startsWith('主旋律音域图，全曲 ' + range + '。'), `${tag}: 图 ${label.slice(0, 30)} ≠ 正文 ${range}`);
      checked++;
    }
  }
  assert.ok(checked >= 6, '至少两首示例有主旋律：' + checked);
});

test('音域图的读屏文字：全曲音域，再逐段说', () => {
  assert.equal(s2p.melodyLabel(MEL), '主旋律音域图，全曲 A3–E5。按段落：前奏 几乎没有主旋律；主歌 1 A3–C5，中位 E4；副歌 1 C4–E5，中位 A4；桥段 只有 D4 一个音');
});

test('升华版：只把整条命中的新词标出来，拼回去就是原文', () => {
  const text = 'pop, 92 BPM, big chorus lift, explosive chorus lift, mono low end, wider stereo image';
  const segs = s2p.markPhrases(text, ['explosive chorus lift', 'wider stereo image', 'not there', '']);
  assert.equal(segs.map(x => x.text).join(''), text);
  assert.deepEqual(segs.filter(x => x.mark).map(x => x.text), ['explosive chorus lift', 'wider stereo image']);
  // 'chorus lift' 只是别的词的一部分，不标
  assert.deepEqual(s2p.markPhrases(text, ['chorus lift']).filter(x => x.mark), []);
  // 开头那条也认
  assert.deepEqual(s2p.markPhrases(text, ['pop']).map(x => x.mark), [true, false]);
  assert.deepEqual(s2p.markPhrases('a, b', []), [{ text: 'a, b', mark: false }]);
});

test('Style 拆回一条一条：自带逗号的描述词按依据表合成一条，取最长的', () => {
  const text = 'techno, 130 BPM, narrow, mono-focused mix, loud modern master';
  assert.deepEqual(s2p.splitStyle(text, ['techno', '130 BPM', 'narrow, mono-focused mix', 'loud modern master']), ['techno', '130 BPM', 'narrow, mono-focused mix', 'loud modern master']);
  // 'narrow' 自己也是一条时仍取能拼成的最长那条
  assert.deepEqual(s2p.splitStyle(text, ['narrow', 'narrow, mono-focused mix']), ['techno', '130 BPM', 'narrow, mono-focused mix', 'loud modern master']);
  // 不认识的就按逗号切，拼回去还是原文
  assert.deepEqual(s2p.splitStyle(text, []), ['techno', '130 BPM', 'narrow', 'mono-focused mix', 'loud modern master']);
  assert.deepEqual(s2p.splitStyle('', ['a']), []);
});

const clash = (a, b) => { const c = prompt.conflicts([a, b]); return c.length ? c[0].why : null; };

test('升华版逐条比：换下的原词归到那一处改动，写出为什么不能同时写；为了不超上限拿掉的另列', () => {
  const full = 'techno, 130 BPM, narrow, mono-focused mix, loud modern master';
  const known = ['techno', '130 BPM', 'narrow, mono-focused mix', 'loud modern master', 'wider stereo image', 'more dynamic, breathing mix'];
  const E = { en: 'techno, 130 BPM, wider stereo image', changes: [{ en: 'wider stereo image', zh: '更宽的立体声场', why: '原曲侧声道只占 1%' }, { en: 'more dynamic, breathing mix', zh: 'x', why: 'y' }] };
  const d = s2p.elevateDiff(E, full, known, clash);
  assert.deepEqual(d.changes.map(c => [c.en, c.replaces]), [
    ['wider stereo image', [{ en: 'narrow, mono-focused mix', why: '宽声场和窄声场' }]],
    ['more dynamic, breathing mix', [{ en: 'loud modern master', why: '压满的母带和大动态' }]]
  ]);
  assert.deepEqual(d.changes[0].zh, '更宽的立体声场');
  assert.deepEqual([d.dropped, d.overLimit], [[], false]);
  // 和哪一处改动都不打架、拿掉的：另列；放回去会超过 1000 字符才算“为了不超上限”
  const long = 'x'.repeat(980);
  const d2 = s2p.elevateDiff({ en: long + ', wider stereo image', changes: [{ en: 'wider stereo image' }] }, long + ', soft pads, narrow, mono-focused mix', known.concat([long, 'soft pads']), clash);
  assert.deepEqual([d2.changes[0].replaces.map(r => r.en), d2.dropped, d2.overLimit], [['narrow, mono-focused mix'], ['soft pads'], true]);
  const d3 = s2p.elevateDiff({ en: 'pop, wider stereo image', changes: [{ en: 'wider stereo image' }] }, 'pop, soft pads', ['pop', 'soft pads', 'wider stereo image'], clash);
  assert.deepEqual([d3.dropped, d3.overLimit], [['soft pads'], false]);
  // 只加不减：什么都不列
  const d4 = s2p.elevateDiff({ en: 'pop, soft pads, wider stereo image', changes: [{ en: 'wider stereo image' }] }, 'pop, soft pads', ['pop', 'soft pads', 'wider stereo image'], clash);
  assert.deepEqual([d4.changes[0].replaces, d4.dropped], [[], []]);
});

test('示例：依据表就是 Style 本身，拆条和它一一对上；升华版卡片列出的“加了 / 换下 / 拿掉”正好补齐两版的差别', async () => {
  let seen = 0;
  for (const { spec, res } of await runs()) {
    for (const vocal of [undefined, 'female', 'male', 'duet', 'instrumental']) {
      const w = prompt.write(res, { vocal }), P = w.prompts, known = w.tags.map(t => t.en), name = spec.name + ' ' + vocal;
      assert.deepEqual(s2p.splitStyle(P.suno.full, known), w.tags.filter(t => t.group !== 'elevate').map(t => t.en), name);
      if (!P.elevate) continue;
      seen++;
      const E = P.elevate, d = s2p.elevateDiff(E, P.suno.full, known, clash);
      const after = s2p.splitStyle(E.en, known);
      after.forEach(p => assert.ok(known.includes(p), name + ' 升华版里有依据表以外的词：' + p));
      // 完整版 − 换下的 − 拿掉的 + 新加的 = 升华版（按条数比，不管顺序）
      const gone = d.changes.flatMap(c => c.replaces.map(r => r.en)).concat(d.dropped);
      const rest = s2p.splitStyle(P.suno.full, known).slice();
      gone.forEach(g => { const i = rest.indexOf(g); assert.ok(i >= 0, name + ' 列了完整版里没有的词：' + g); rest.splice(i, 1); });
      assert.deepEqual(rest.concat(E.changes.map(c => c.en)).sort(), after.slice().sort(), name);
      d.changes.forEach(c => c.replaces.forEach(r => assert.ok(r.why, name + ' 换下 ' + r.en + ' 没写原因')));
    }
  }
  assert.ok(seen > 0, '示例里至少有一个升华版');
});

const STAGE_ORDER = ['测响度、速度和调', '细听：鼓、和弦、低频', '跟拍、切段落', '听主旋律', '认乐器', '听混响和空间', '写描述词'];

test('进度旁边的说明随进度往后走，不回头', () => {
  const ps = []; for (let p = 0; p <= 1.0001; p += 0.005) ps.push(p);
  const seq = ps.map(p => s2p.stageText(p));
  const order = [...new Set(seq)];
  assert.deepEqual(order, STAGE_ORDER);
  seq.forEach((t, i) => { if (i) assert.ok(order.indexOf(t) >= order.indexOf(seq[i - 1])); });
});

test('进度旁边的说明按 listen.STAGES 的分界换字，不另抄一份数', () => {
  const S = listen.STAGES, keys = ['one', 'passes', 'grid', 'melody', 'timbre'];
  // listen 那边每个分界这里都有说明，这里用到的分界 listen 那边都有，而且一个比一个靠后
  assert.deepEqual(Object.keys(S).sort(), keys.slice().sort(), 'listen.STAGES 多了或少了一步：s2p.js 的 STAGE_TEXT 要跟着改');
  keys.forEach((k, i) => { assert.ok(S[k] > (i ? S[keys[i - 1]] : 0) && S[k] < 1, k); });
  // 每个分界前后正好换一句
  keys.forEach((k, i) => {
    assert.equal(s2p.stageText(S[k] - 1e-6), STAGE_ORDER[i], k + ' 之前');
    assert.equal(s2p.stageText(S[k]), STAGE_ORDER[i + 1], k + ' 之后');
  });
  assert.equal(s2p.stageText(0.9999), '听混响和空间');
  assert.equal(s2p.stageText(1), '写描述词');
  // listen 那边挪了分界，说明跟着挪（不是这边写死的数）
  const moved = { one: 0.1, passes: 0.3, grid: 0.35, melody: 0.5, timbre: 0.7 };
  assert.deepEqual([0.05, 0.2, 0.32, 0.4, 0.6, 0.8, 1].map(p => s2p.stageText(p, moved)), STAGE_ORDER);
  // 少了某一步就跳过那一句，不拿别的分界顶替
  const noMel = { one: 0.1, passes: 0.3, grid: 0.35, timbre: 0.7 };
  assert.deepEqual([0.05, 0.2, 0.32, 0.4, 0.8, 1].map(p => s2p.stageText(p, noMel)), STAGE_ORDER.filter(t => t !== '听主旋律'));
});

test('示例：真跑 deepListen 时，每一句都出现、按顺序走，而且旋律 / 配器 / 空间开始干活时写的正是那一步', async () => {
  for (const { spec, progress, started } of await runs()) {
    const seq = progress.map(p => s2p.stageText(p));
    const order = [...new Set(seq)];
    assert.deepEqual(order, STAGE_ORDER, spec.name);
    seq.forEach((t, i) => { if (i) assert.ok(order.indexOf(t) >= order.indexOf(seq[i - 1]), spec.name + ' 回头了：' + seq[i - 1] + ' → ' + t); });
    assert.deepEqual(started, { one: '测响度、速度和调', melody: '听主旋律', timbre: '认乐器', space: '听混响和空间' }, spec.name);
  }
});

test('示例：依据表的每个类别都有中文名；“我听这几层”覆盖每个解读块；编曲图的段落名和鼓型图的读屏文字都在正文里', async () => {
  const names = s2p.LAYERS.map(l => l[0]);
  for (const { spec, w, wf } of await runs()) {
    for (const t of w.tags.concat(wf.tags)) assert.ok(s2p.GROUP_ZH[t.group], `${spec.name}: 类别 ${t.group} 没有中文名`);
    for (const b of w.blocks) {
      // 最前面那一块说的是这次有没有分轨、结论有多大把握，不是“听”的某一层
      if (b.id === 'genre' || b.id === 'limits' || b.id === 'evidence') continue;
      assert.ok(names.includes(b.title), `${spec.name}: 解读块“${b.title}”不在“我听这几层”里`);
    }
    const text = id => { const b = w.blocks.find(x => x.id === id); return b ? [b.lead].concat(b.body).join('\n') : ''; };
    const arr = w.blocks.find(b => b.id === 'arrangement');
    if (arr && arr.grid) {
      const m = s2p.arrangementModel(arr.grid);
      if (m) for (const c of m.cols) assert.ok(text('arrangement').includes(c.label), `${spec.name}: 编曲图的“${c.label}”不在编曲解读里`);
    }
    const dr = w.blocks.find(b => b.id === 'drums');
    if (dr && dr.grid && dr.summary) {
      assert.ok(text('drums').includes(dr.summary), `${spec.name}: 鼓型图的读屏文字不在正文里`);
      assert.ok(s2p.drumLabel(dr.grid, dr.summary).includes(dr.summary));
    }
    const mel = w.blocks.find(b => b.id === 'melody');
    if (mel && mel.range && s2p.melodyModel(mel.range)) assert.match(s2p.melodyLabel(mel.range), /^主旋律音域图，全曲 /);
  }
});

test('编曲图：能量与频段一组、声部一组，组内顺序不变；只有一组时不分组', () => {
  const m = s2p.arrangementModel(ARR);
  assert.deepEqual(m.groups.map(g => [g.id, g.label, g.rows.map(r => r.label)]), [
    ['energy', '能量与频段', ['响度', '鼓', '打击乐占比']],
    ['part', '声部', ['钢琴']]
  ]);
  assert.deepEqual(m.rows.map(r => r.group), ['energy', 'energy', 'energy', 'part']);
  // 声部行排在能量行前面也照样分好，画出来和 rows 的顺序一致
  const mixed = s2p.arrangementModel({ sections: ARR.sections, rows: [ARR.rows[3], { id: 'melody', zh: '主旋律', unit: '%', raw: [0, 0.5, 0.9, 0.2], cells: [0, 0.5, 0.9, 0.2] }, ARR.rows[0]] });
  assert.deepEqual(mixed.rows.map(r => r.label), ['响度', '钢琴', '主旋律']);
  assert.deepEqual(mixed.groups.map(g => g.rows.length), [1, 2]);
  assert.equal(s2p.arrangementModel({ sections: ARR.sections, rows: ARR.rows.slice(0, 3) }).groups, null, '只有能量行');
  assert.equal(s2p.arrangementModel({ sections: ARR.sections, rows: [ARR.rows[3]] }).groups, null, '只有声部行');
});

test('音域图：段落多时只给到顶的段落标音名，相邻两段都到顶只标前一段', () => {
  const sec = (label, lo, hi) => ({ label, lo, hi, median: lo + 2 });
  const m = s2p.melodyModel({ lo: 60, hi: 76, sections: [sec('A', 60, 76), sec('B', 61, 76), sec('C', 62, 70), sec('D', 60, 76), sec('E', 60, 76), sec('F', 60, 76)] });
  assert.deepEqual(m.cols.map(c => !!c.peak), [true, true, false, true, true, true]);
  assert.deepEqual(m.cols.map(c => !!c.key), [true, false, false, true, false, true]);
  // 不到顶的从不标
  for (const c of m.cols) if (c.key) assert.ok(c.peak);
  // 没有主旋律的段落不算“前一段标了”
  const n = s2p.melodyModel({ lo: 60, hi: 72, sections: [sec('A', 60, 72), { label: 'B', lo: null, hi: null, median: null }, sec('C', 60, 72)] });
  assert.deepEqual(n.cols.map(c => !!c.key), [true, false, true]);
});

test('图表排版按段落数：超过 8 段窄屏竖排，超过 16 段宽屏也竖排', () => {
  assert.equal(s2p.chartDensity(1), '');
  assert.equal(s2p.chartDensity(8), '');
  assert.equal(s2p.chartDensity(9), ' is-dense');
  assert.equal(s2p.chartDensity(16), ' is-dense');
  assert.equal(s2p.chartDensity(17), ' is-dense is-crowded');
});

test('制作人描述独占首行，旧结果缺少双语描述时仍以 Suno 卡片开头', () => {
  const legacy = { suno: { full: 'x', short: 'y', exclude: 'vocals' } };
  const original = s2p.cardPlan(legacy);
  assert.deepEqual(s2p.cardPlan({ ...legacy, producer: { en: 'text', zh: '描述' } }), [{ id: 'producer', wide: true }, ...original]);
  for (const producer of [undefined, {}, { en: '' }, { en: 'text' }, { zh: '描述' }]) {
    assert.deepEqual(s2p.cardPlan({ ...legacy, producer }), original);
  }
});

test('人声画像的小工具：四个音高并成“音域”一条，主歌 / 副歌的三项各并成一条；动过几项数得对', () => {
  assert.equal(s2p.profileEntryId('highNote'), 'range');
  assert.equal(s2p.profileEntryId('coreLow'), 'range');
  assert.equal(s2p.profileEntryId('chorus.delivery'), 'chorus');
  assert.equal(s2p.profileEntryId('verse.power'), 'verse');
  assert.equal(s2p.profileEntryId('texture'), 'texture');
  assert.equal(s2p.profileCount({ vocal: 'male' }), 0);
  assert.equal(s2p.profileCount({ voiceProfile: { texture: ['warm'], vibrato: '', nope: 'x' } }), 2);
  assert.equal(s2p.profileCount({ voiceDetails: { language: 'english', tone: 'nasal' } }), 3);
});

test('人声画像的词表：项目和选项唯一，每个选项都能对应一条你选的描述词（英文短语从词表来）', async () => {
  const [{ res }] = await runs();
  const cats = prompt.VOICE_PROFILE;
  assert.equal(cats.length, 12);
  const ids = cats.flatMap(c => c.fields.map(f => f.id));
  assert.equal(new Set(ids).size, ids.length);
  for (const cat of cats) {
    for (const field of cat.fields) {
      if (field.type === 'note') continue;
      assert.ok(field.id && field.label && field.en && field.choices.length >= 2, field.id);
      assert.equal(new Set(field.choices.map(c => c.id)).size, field.choices.length, field.id);
      for (const choice of field.choices) {
        assert.ok(choice.id && choice.zh && choice.en && !/[一-龥]/.test(choice.en), field.id + '/' + choice.id);
        const voiceProfile = { [field.id]: field.type === 'multi' ? [choice.id] : choice.id };
        if (cat.rapOnly) voiceProfile.delivery = ['rap'];   // 说唱专项：有说唱才生效
        // 声部跟着男声 / 女声走：女高 / 女中 / 女低只在女声下可选
        const vocal = field.id === 'voiceType' && ['soprano', 'mezzo', 'alto'].includes(choice.id) ? 'female' : 'male';
        const { tags } = prompt.write(res, { vocal, voiceProfile });
        const zh = field.compose ? choice.zh : choice.zhTag;
        assert.ok(tags.some(t => t.user && t.profile === s2p.profileEntryId(field.id) && t.en.includes(choice.word) && t.zh.replace(/ /g, '').includes(zh.replace(/ /g, '')) && t.why.includes('你选')), field.label + '/' + choice.zh);
      }
    }
  }
});

test('提示词卡片的顺序：Suno 完整版 → 精简版（→ Exclude）→ 升华版 → 完整描述 → Udio → Musicful → 歌词框', () => {
  const P = { suno: { full: 'x', short: 'y' }, brief: { en: 'b' }, elevate: { en: 'e', changes: [{ en: 'c' }] } };
  assert.deepEqual(s2p.cardPlan(P).map(c => c.id), ['full', 'short', 'elevate', 'brief', 'udio', 'musicful', 'lyricsRich', 'lyricsBare']);
  // 精简版旁边没有 Exclude 时占满一行；有 Exclude 时两张并排；歌词框两版并排
  const wide = plan => Object.fromEntries(plan.map(c => [c.id, c.wide]));
  assert.deepEqual(wide(s2p.cardPlan(P)), { full: true, short: true, elevate: true, brief: true, udio: true, musicful: true, lyricsRich: false, lyricsBare: false });
  const inst = s2p.cardPlan({ suno: { full: 'x', short: 'y', exclude: 'vocals' }, brief: { en: 'b' }, elevate: null });
  assert.deepEqual(inst.map(c => c.id), ['full', 'short', 'exclude', 'brief', 'udio', 'musicful', 'lyricsRich', 'lyricsBare']);
  assert.deepEqual([wide(inst).short, wide(inst).exclude], [false, false]);
  // 升华版没有改动、完整描述是空的：这两张不出
  assert.deepEqual(s2p.cardPlan({ suno: { full: 'x', short: 'y' }, brief: { en: '' }, elevate: { en: 'e', changes: [] } }).map(c => c.id), ['full', 'short', 'udio', 'musicful', 'lyricsRich', 'lyricsBare']);
});

test('示例：三首 × 五种人声选择，卡片顺序都对；半宽的卡片成对出现，不会单独空出半行', async () => {
  for (const { spec, res } of await runs()) {
    for (const vocal of [undefined, 'female', 'male', 'duet', 'instrumental']) {
      const w = prompt.write(res, { vocal });
      const plan = s2p.cardPlan(w.prompts), ids = plan.map(c => c.id);
      assert.deepEqual(ids.slice(0, 3), ['producer', 'full', 'short'], spec.name);
      const at = id => ids.indexOf(id);
      if (w.prompts.elevate) assert.ok(at('elevate') > at('short') && at('elevate') < at('brief'), spec.name);
      assert.ok(at('brief') > 0 && at('brief') < at('udio') && at('udio') < at('musicful') && at('musicful') < at('lyricsRich'), spec.name);
      assert.equal(ids.includes('exclude'), vocal === 'instrumental', spec.name + ' ' + vocal);
      // 半宽的卡片在两张宽卡之间总是偶数张
      let run = 0;
      for (const c of plan.concat([{ wide: true }])) { if (c.wide) { assert.equal(run % 2, 0, spec.name + ' ' + vocal + ' ' + ids.join(',')); run = 0; } else run++; }
    }
  }
});

test('页面文案只说量得到的：配器分两种情况写（分轨时在伴奏轨上认，整曲分析时只有四类家族），不提没写进描述的滤波扫频，底部仍写着不上传', () => {
  const fs = require('node:fs'), path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const foot = /<p data-for="s2p"[^>]*>([\s\S]*?)<\/p>/.exec(html)[1];
  const layers = Object.fromEntries(s2p.LAYERS);
  // 整曲分析（没能分轨）时，乐器只按声学特征推断这四类家族：两处文案都要写明是哪四类、在什么情况下
  for (const fam of ['钢琴', '失真吉他', 'Pad', '合成器主音']) {
    assert.ok(layers['配器'].includes(fam), '我听这几层：配器缺 ' + fam);
    assert.ok(foot.includes(fam), '页脚缺 ' + fam);
  }
  assert.match(layers['配器'], /没能分轨时，只按声学特征推断[^。]*四类家族/);
  assert.match(foot, /改用整曲分析[^。]*乐器只按声学特征推断[^。]*四类家族/);
  // 分轨时乐器由声音类别模型在伴奏轨上认：页脚列出的每一类都是模型里真有的类别，不多承诺
  const INST_ZH = { 钢琴: 'piano', 风琴: 'organ', 合成器: 'synthesizer', 吉他: 'guitar', 贝斯: 'bass', 鼓和镲: 'drums', 小提琴: 'violin', 大提琴: 'cello', 长笛: 'flute', 单簧管: 'clarinet',
    萨克斯: 'saxophone', 小号: 'trumpet', 长号: 'trombone', 手风琴: 'accordion', 班卓琴: 'banjo', 曼陀林: 'mandolin', 尤克里里: 'ukulele', 音板类打击乐: 'mallet_percussion' };
  const listed = /能认约 20 类：([^）]+)）/.exec(foot)[1].split('、');
  const classes = require('../js/tagdata.js').probe.classes;
  assert.equal(classes.length, 20);
  for (const zh of listed) assert.ok(INST_ZH[zh] && classes.includes(INST_ZH[zh]), '页脚列了模型里没有的乐器：' + zh);
  assert.ok(classes.includes('cymbals') && classes.includes('voice'));
  assert.match(layers['配器'], /在伴奏轨上逐个时间窗听有哪些乐器/);
  assert.match(layers['旋律与人声'], /先在本机把人声和伴奏分开/);
  // 分离、置信度和降级都要写明；模型是从本站下载的，体积写出来
  assert.match(foot, /每条结论都带证据的时间、测量值和置信度/);
  assert.match(foot, /设备跑不动或分离失败时自动改用整曲分析，并标明哪些结论因此变弱/);
  assert.match(foot, /只会从本站下载[^。]*约 17\.5 MB/);
  for (const text of [foot, s2p.LAYERS.map(l => l.join('')).join('')]) {
    assert.ok(!/扫频/.test(text), '滤波扫频没有写进描述，不该在文案里承诺');
    assert.ok(!/上升音效/.test(text), '和解读正文同一个叫法：上扬音效');
  }
  assert.match(foot, /只在你的浏览器里分析，不会上传/);
  assert.match(foot, /升华版/);
  assert.match(foot, /手动确认/);
  assert.match(html, /src="js\/producer\.js"[\s\S]*src="js\/prompt\.js"[\s\S]*src="js\/s2p\.js"/);
  const lede = /<main id="view-s2p"[\s\S]*?<p class="lede">([\s\S]*?)<\/p>/.exec(html)[1];
  assert.match(lede, /浏览器里/);
  assert.match(lede, /制作人描述/);
});

// ---- 分离的进度、结果页顶部的说明、逐项结论的表 ----

test('分离那一行的说明：下载写出已下 / 总共多少 MB 并说明只下一次；分离和识别写第几段、还要多久', () => {
  assert.equal(s2p.sepStageText(null), '准备分离人声和伴奏');
  assert.equal(s2p.sepStageText({ phase: 'download', loaded: 4e6, total: 17468018 }), '下载分离模型 4.0 / 17.5 MB（只在第一次下载，之后走浏览器缓存）');
  assert.equal(s2p.sepStageText({ phase: 'download' }), '下载分离模型');
  assert.equal(s2p.sepStageText({ phase: 'init' }), '启动分离引擎');
  assert.equal(s2p.sepStageText({ phase: 'separate', done: 3, segments: 24, eta: 12.4 }), '分离人声和伴奏：第 3 / 24 段，大约还要 12 秒');
  assert.equal(s2p.sepStageText({ phase: 'separate', done: 23, segments: 24, eta: 1.2 }), '分离人声和伴奏：第 23 / 24 段', '只剩一两秒就不写还要多久');
  assert.equal(s2p.sepStageText({ phase: 'tag', done: 10, segments: 98 }), '识别乐器和声音类别：10 / 98 个时间窗');
  assert.match(s2p.sepStageText({ phase: 'stems' }), /^分轨分析/);
  assert.equal(s2p.sepStageText({ phase: 'wait' }), '分好了，等整曲听完');
  assert.equal(s2p.sepStageText({ phase: 'nope' }), '准备分离人声和伴奏');
});

test('分离那一行的进度条：下载 → 启动 → 分离 → 识别 → 分轨分析，一路只增不减，最后到 1', () => {
  const steps = [];
  for (const phase of ['download', 'init', 'separate', 'tag', 'wait', 'stems']) for (const ratio of [0, 0.5, 1]) steps.push(s2p.sepRatio({ phase, ratio }));
  for (let i = 1; i < steps.length; i++) assert.ok(steps[i] >= steps[i - 1] - 1e-12, `第 ${i} 步倒退了：${steps[i - 1]} → ${steps[i]}`);
  assert.equal(steps[0], 0);
  assert.equal(steps[steps.length - 1], 1);
  assert.ok(Math.abs(s2p.sepRatio({ phase: 'separate', ratio: 0.5 }) - 0.45) < 1e-9);
  assert.equal(s2p.sepRatio({ phase: 'separate', ratio: 7 }), 0.7, '比例越界也夹在这一段里');
  assert.equal(s2p.sepRatio({ phase: 'separate', ratio: NaN }), 0.2);
  assert.equal(s2p.sepRatio(null), 0);
  assert.equal(s2p.sepRatio({ phase: 'x', ratio: 1 }), 0);
});

test('结果页顶部的说明：分轨成功、分得不干净、没有分轨（自动降级）各说各的；能重试的原因才给重试', () => {
  const notes = ['第一句', '第二句'];
  const ok = s2p.separationNotice({ mode: 'stems', notes, quality: { tier: 'good', sdr: 8.2 } }, { ok: true });
  assert.deepEqual([ok.kind, ok.retry], ['ok', false]);
  assert.match(ok.title, /^已自动分离出人声和伴奏/);
  assert.deepEqual(ok.lines, notes);
  assert.equal(s2p.separationNotice({ mode: 'stems', notes, quality: { tier: 'fair' } }).kind, 'ok');
  const weak = s2p.separationNotice({ mode: 'stems', notes, quality: { tier: 'poor', sdr: 4.1 } }, { ok: true });
  assert.equal(weak.kind, 'weak');
  assert.match(weak.title, /分得不干净/);
  assert.match(weak.title, /低置信度/);
  // 没有分轨：标题写明已经自动改用整曲分析、哪一类结论变弱；不是只抛一个错
  for (const reason of ['download', 'corrupt', 'init', 'crash', 'slow', 'skipped', 'analysis']) {
    const n = s2p.separationNotice({ mode: 'mix', notes }, { ok: false, reason });
    assert.deepEqual([n.kind, n.retry], ['degraded', true], reason);
    assert.match(n.title, /已自动改用整曲分析/);
    assert.match(n.title, /人声和配器的结论变弱/);
    assert.deepEqual(n.lines, notes);
  }
  // 重试也没用的原因（浏览器不支持、内存不够、太长、本地文件、你自己取消）：不给重试
  for (const reason of ['unsupported', 'memory', 'long', 'local', 'cancelled']) assert.equal(s2p.separationNotice({ mode: 'mix', notes }, { ok: false, reason }).retry, false, reason);
  const demoN = s2p.separationNotice({ mode: 'mix', notes }, { ok: false, reason: 'demo' });
  assert.deepEqual([demoN.kind, demoN.retry], ['info', false]);
  assert.match(demoN.title, /示例曲目没有做分离/);
  // 旧结果没有这份数据：不抛错
  const none = s2p.separationNotice(undefined, undefined);
  assert.deepEqual([none.kind, none.lines.length], ['degraded', 0]);
});

test('逐项结论按分区分组，每组数出高 / 中 / 低各几条；证据的时间写成 0:18–0:27，整曲范围写“全曲”', () => {
  const rows = [
    { id: 'a', area: 'vocal', areaZh: '人声', level: 'high' }, { id: 'b', area: 'vocal', areaZh: '人声', level: 'low' }, { id: 'c', area: 'vocal', areaZh: '人声', level: 'medium' },
    { id: 'd', area: 'arrangement', areaZh: '编曲：乐器与进出', level: 'medium' }, { id: 'e', area: 'harmony', areaZh: '和声', level: 'high' }
  ];
  const g = s2p.findingGroups(rows);
  assert.deepEqual(g.map(x => [x.area, x.title, x.rows.length]), [['vocal', '人声', 3], ['arrangement', '编曲：乐器与进出', 1], ['harmony', '和声', 1]]);
  assert.deepEqual(g[0].counts, { high: 1, medium: 1, low: 1 });
  assert.deepEqual(s2p.findingGroups(null), []);
  assert.equal(s2p.evidenceSpan({ t0: 17.5, t1: 26.9 }, 244), '0:18–0:27');
  assert.equal(s2p.evidenceSpan({ t0: 0, t1: 243.7 }, 244), '全曲');
  assert.equal(s2p.evidenceSpan({ t0: 0, t1: 12 }, 244), '0:00–0:12', '从头开始但不是整曲');
  assert.equal(s2p.evidenceSpan({ t0: 92.5, t1: 93.2 }, 244), '1:33', '不到一秒的证据只写一个时间点');
  assert.equal(s2p.evidenceSpan({ t0: 59.6, t1: 60.4 }, 244), '1:00');
  assert.equal(s2p.evidenceSpan(null, 244), '');
  assert.equal(s2p.evidenceSpan({ t0: 3 }, 244), '');
});

test('试听一条证据：够 3 秒的照原样放；太短的前后放宽到 3 秒，不会放到 0 秒以前', () => {
  assert.deepEqual(s2p.evidencePlay({ t0: 18, t1: 26 }), { start: 18, len: 8 });
  assert.deepEqual(s2p.evidencePlay({ t0: 92.5, t1: 93.2 }), { start: 91.4, len: 3 });
  assert.deepEqual(s2p.evidencePlay({ t0: 0.2, t1: 0.9 }), { start: 0, len: 3 });
  assert.deepEqual(s2p.evidencePlay({ t0: 10, t1: 10 }), { start: 8.8, len: 3 }, '起止相同也当半秒算');
});

test('依据表的类别名：分轨之后多出来的类别（和声、编曲、背景音…）也都有中文名', () => {
  const evidence = require('../js/evidence.js');
  for (const area of evidence.AREA_ORDER) assert.ok(s2p.GROUP_ZH[area], `分区 ${area} 当类别用时没有中文名`);
  for (const g of ['genre', 'tempo', 'key', 'rhythm', 'sound', 'form', 'vocal', 'melody', 'instrument', 'space', 'arrange', 'harmony', 'elevate']) assert.ok(s2p.GROUP_ZH[g], g);
});

// ---------- 速度：头部一行、候选表、速度曲线表（纯函数） ----------

test('速度头部一行：固定 / 两种数法 / 实测在变 / 中途换了 / 读不准 / 没有拍子，各有各的写法，不拿一个数糊过去', () => {
  const H = s2p.tempoHead;
  assert.deepEqual(H(null, null), { value: '—', note: '没有稳定的拍子' });
  assert.deepEqual(H({ bpm: 0 }, { kind: 'none' }), { value: '—', note: '没有稳定的拍子' });
  assert.deepEqual(H({ bpm: 120.2 }, { kind: 'fixed' }), { value: '120 BPM', note: '全曲固定' });
  // 记快的：半速感写在后面；记慢的：快的数法也写出来
  assert.deepEqual(H({ bpm: 160, feel: { kind: 'half-time', bpm: 80 }, other: { bpm: 80, reading: 'backbeat' } }, { kind: 'fixed' }), { value: '160 BPM', note: '全曲固定，半速感 80' });
  assert.deepEqual(H({ bpm: 80, feel: null, other: { bpm: 160, reading: 'half-time' } }, { kind: 'fixed' }), { value: '80 BPM', note: '全曲固定，也可数成 160（半速感）' });
  // 实测漂移：渐快 / 渐慢写起止，来回浮动写范围
  const drift = shape => ({ kind: 'drift', drift: { shape, from: 107.4, to: 152.3, lo: 105.8, hi: 153.8, median: 129.8, mean: 129.8, sections: [], curve: [] } });
  assert.deepEqual(H({ bpm: 130, free: true }, drift('accelerando')), { value: '107→152 BPM', note: '实测在变：渐快' });
  assert.deepEqual(H({ bpm: 130, free: true }, drift('ritardando')).note, '实测在变：渐慢');
  assert.equal(H({ bpm: 130, free: true }, drift('wander')).value, '106–154 BPM');
  assert.deepEqual(H({ bpm: 140, free: true, changing: [90, 140] }, { kind: 'change' }), { value: '90→140 BPM', note: '中途换了速度' });
  // 读不准：写“约”，不写成自由速度，也不装成固定
  assert.deepEqual(H({ bpm: 107.3, free: true }, { kind: 'unclear' }), { value: '约 107 BPM', note: '把握不大' });
  assert.deepEqual(H({ bpm: 107.3, free: true }, null), { value: '约 107 BPM', note: '把握不大' });
});

test('候选速度表：一行一个候选，分数统一成两位小数，没有网格支撑的写明不能当选；不到两个候选不出表', () => {
  assert.equal(s2p.tempoTableModel(null), null);
  assert.equal(s2p.tempoTableModel({ candidates: [{ bpm: 120, chosen: true, supported: true, score: 1 }] }), null);
  const rows = s2p.tempoTableModel({ candidates: [
    { bpm: 160, relationZh: '选定', chosen: true, supported: true, score: 0.99, grid: 0.76, accent: 0.32, lanes: { kick: 0.55, snare: 0.82, hat: 0.7 }, loopBeats: 15.97, loopFit: 1, ioiBeats: 1, ioiFit: 1 },
    { bpm: 80, relationZh: '同一张网格的半速数法', chosen: false, supported: true, score: 0.99, grid: 0.76, accent: 0.32, lanes: null, loopBeats: null, ioiBeats: null },
    { bpm: 106.6, relationZh: '主值的 2/3，把另一层细分当成了拍', chosen: false, supported: false, score: 0.12, grid: 0.08, accent: 0.05, lanes: { kick: 0.24, snare: 0.09, hat: 0.12 }, loopBeats: 10.65, loopFit: 0, ioiBeats: 0.67, ioiFit: 0 }] });
  assert.deepEqual(rows[0], { bpm: '160.0 BPM', relation: '选定', score: '0.99', grid: '0.76', accent: '0.32', lanes: '0.55 / 0.82 / 0.70', loop: '16 拍（1.00）', ioi: '1 拍（1.00）', verdict: '选定', chosen: true, supported: true });
  assert.deepEqual([rows[1].verdict, rows[1].lanes, rows[1].loop, rows[1].ioi], ['有网格支撑', '—', '—', '—']);
  assert.deepEqual([rows[2].bpm, rows[2].score, rows[2].verdict, rows[2].loop, rows[2].ioi], ['106.6 BPM', '0.12', '无网格支撑，不能当选', '10.7 拍（0.00）', '0.67 拍（0.00）']);
});

test('速度曲线表：只有判成实测漂移才有；每段一行（中位 + 这一段的最低–最高），摘要里范围、中位、平均一起给', () => {
  const D = { shape: 'accelerando', from: 107.9, to: 189.2, lo: 106.6, hi: 191.1, median: 125.3, mean: 138.9,
    sections: [{ index: 0, label: '前奏', t0: 0, t1: 31, bpm: 107.7, lo: 106.9, hi: 108.4 }, { index: 1, label: '副歌', t0: 31, t1: 75, bpm: 143.1, lo: 131.2, hi: 160 }],
    curve: [[5, 107.5], [7.5, 107.9], [10, 108.2], [12.5, 110], [15, 113.4]] };
  assert.equal(s2p.driftTableModel({ kind: 'fixed', drift: D }), null, '固定速度不出分段 BPM');
  assert.equal(s2p.driftTableModel({ kind: 'unclear', drift: null }), null);
  assert.equal(s2p.driftTableModel({ kind: 'drift', drift: Object.assign({}, D, { sections: [] }) }), null);
  const M = s2p.driftTableModel({ kind: 'drift', drift: D });
  assert.equal(M.summary, '全曲范围 106.6–191.1 BPM（各窗读数的 5%–95% 分位）；中位 125.3、平均 138.9（只是摘要，不能单独代表这首歌）');
  assert.deepEqual(M.rows, [{ label: '前奏', span: '0:00–0:31', bpm: '107.7 BPM', range: '106.9–108.4' }, { label: '副歌', span: '0:31–1:15', bpm: '143.1 BPM', range: '131.2–160.0' }]);
  // 曲线的纵轴按读数自己的最低、最高画（全曲范围是分位数，按它画会把超出去的那几窗切掉）
  assert.deepEqual([M.curve.points.length, M.curve.lo, M.curve.hi, M.curve.t0, M.curve.t1], [5, 107.5, 113.4, 5, 15]);
  // 读数不到 4 个：不画曲线，表照出
  assert.equal(s2p.driftTableModel({ kind: 'drift', drift: Object.assign({}, D, { curve: D.curve.slice(0, 3) }) }).curve, null);
});
