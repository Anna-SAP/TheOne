'use strict';
// Song2Prompt 的提示词：每个词都要有测量依据，长度守住各工具的上限，人声只按用户的选择写。
const test = require('node:test');
const assert = require('node:assert/strict');
const demo = require('../js/demo.js');
const listen = require('../js/listen.js');
const prompt = require('../js/prompt.js');

const VOCALS = [undefined, 'female', 'male', 'duet', 'instrumental'];
const CJK = /[一-龥]/;

const cache = new Map();
async function heard(i) {
  if (!cache.has(i)) cache.set(i, await listen.deepListen(demo.renderSong(demo.DEMOS[i])));
  return cache.get(i);
}
async function eachOutput(fn) {
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const res = await heard(i);
    for (const vocal of VOCALS) fn(prompt.write(res, { vocal }), `${demo.DEMOS[i].name} / ${vocal || '不写人声'}`, res, vocal);
  }
}
/** 把 Style 里的描述词一个个拿掉，剩下的只能是分隔符 */
function leftover(style, words) {
  let s = style;
  for (const w of [...words].sort((a, b) => b.length - a.length)) s = s.split(w).join('');
  return s.replace(/[,\s]/g, '');
}

test('每个描述词都有英文、中文和测量依据', async () => {
  await eachOutput((w, name) => {
    assert.ok(w.tags.length >= 8, `${name}: 只有 ${w.tags.length} 个词`);
    for (const t of w.tags) {
      for (const k of ['en', 'zh', 'why', 'group']) assert.ok(typeof t[k] === 'string' && t[k].trim(), `${name}: ${t.en} 缺 ${k}`);
      assert.ok(!CJK.test(t.en), `${name}: 英文描述词里有中文：${t.en}`);
      if (t.group !== 'vocal') assert.ok(/[0-9]/.test(t.why) || t.why.length >= 6, `${name}: ${t.en} 的依据太空：${t.why}`);
    }
    const ens = w.tags.map(t => t.en);
    assert.equal(new Set(ens).size, ens.length, `${name}: 描述词重复`);
  });
});

test('Suno Style 不超长：完整版 ≤ 1000 字符，精简版 ≤ 200 字符（v4）', async () => {
  await eachOutput((w, name) => {
    assert.ok(w.prompts.suno.full.length <= 1000, `${name}: ${w.prompts.suno.full.length}`);
    assert.ok(w.prompts.suno.short.length <= 200, `${name}: ${w.prompts.suno.short.length}`);
    assert.ok(w.prompts.suno.short.length > 40);
  });
});

test('Suno Style 里的每个词都在依据表里，没有凭空的套话', async () => {
  await eachOutput((w, name) => {
    const words = w.tags.map(t => t.en);
    assert.equal(leftover(w.prompts.suno.full, words), '', `${name}: 完整版里有表外的词`);
    assert.equal(leftover(w.prompts.suno.short, words), '', `${name}: 精简版里有表外的词`);
    for (const t of w.tags) assert.ok(w.prompts.suno.full.includes(t.en), `${name}: 表里的 ${t.en} 没写进完整版`);
    // 曲风打头，速度紧跟
    assert.ok(w.prompts.suno.full.startsWith(w.genre.primary.en), name);
  });
});

test('提示词里写了速度和调，并且和测量值一致', async () => {
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const res = await heard(i), w = prompt.write(res);
    const bpm = String(Math.round(res.d.tempo.bpm)) + ' BPM';
    for (const p of [w.prompts.suno.full, w.prompts.suno.short, w.prompts.udio.en, w.prompts.musicful.en]) assert.ok(p.includes(bpm), `${demo.DEMOS[i].name}: ${p}`);
    const key = w.prompts.keyTag.en;
    assert.match(key, /^[A-G][♯♭]? (major|minor)$/);
    assert.ok(key.endsWith(demo.DEMOS[i].mode), `${demo.DEMOS[i].name}: ${key}`);
    for (const p of [w.prompts.suno.full, w.prompts.suno.short, w.prompts.udio.en]) assert.ok(p.includes(key), `${demo.DEMOS[i].name}: ${p}`);
  }
});

test('三首示例写出来的提示词各不相同，曲风判断也不同', async () => {
  const out = [];
  for (let i = 0; i < demo.DEMOS.length; i++) out.push(prompt.write(await heard(i)));
  assert.equal(new Set(out.map(w => w.prompts.suno.full)).size, 3);
  assert.equal(new Set(out.map(w => w.prompts.udio.en)).size, 3);
  assert.equal(new Set(out.map(w => w.genre.primary.id)).size, 3, out.map(w => w.genre.primary.id).join(' / '));
  // 示例 A 有四踩和明显的主副歌，示例 C 是一首从头到尾的循环
  assert.ok(out[0].prompts.suno.full.includes('four-on-the-floor kick'));
  assert.ok(out[0].prompts.suno.full.includes('big chorus lift'));
  assert.ok(out[2].prompts.suno.full.includes('single-loop'), out[2].prompts.suno.full);
});

test('人声只按用户的选择写', async () => {
  await eachOutput((w, name, res, vocal) => {
    const all = [w.prompts.suno.full, w.prompts.suno.short, w.prompts.udio.en, w.prompts.musicful.en].join(' | ');
    if (!vocal) {
      assert.ok(!/vocal|singer|singing|rap/i.test(all), `${name}: 用户没选人声，提示词里却写了`);
      assert.equal(w.prompts.vocal, null);
      assert.equal(w.prompts.suno.exclude, '');
    } else if (vocal === 'instrumental') {
      assert.ok(w.prompts.suno.full.includes('instrumental') && w.prompts.suno.short.includes('instrumental'), name);
      assert.match(w.prompts.suno.exclude, /vocals/);
      assert.match(w.prompts.udio.en, /No vocals/);
    } else {
      const v = w.prompts.vocal.en;
      for (const p of [w.prompts.suno.full, w.prompts.suno.short, w.prompts.musicful.en]) assert.ok(p.includes(v), `${name}: ${p}`);
      assert.ok(w.prompts.udio.en.toLowerCase().includes(v.toLowerCase()), name);
      assert.equal(w.prompts.suno.exclude, '');
      assert.ok(w.tags.some(t => t.group === 'vocal' && t.why.includes('你选')), `${name}: 人声那一行要说明是用户选的`);
    }
  });
});

test('不写艺人名，也不写"像某某"', async () => {
  await eachOutput((w, name) => {
    const all = [w.prompts.suno.full, w.prompts.udio.en, w.prompts.musicful.en, w.prompts.lyrics.rich].join(' ');
    assert.ok(!/\b(style of|sounds? like|inspired by|in the vein of|reminiscent of|a la)\b/i.test(all), name);
  });
});

test('歌词框的段落标签跟着听到的结构走，以 [End] 收尾', async () => {
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const w = prompt.write(await heard(i));
    const bare = w.prompts.lyrics.bare.split('\n'), rich = w.prompts.lyrics.rich.split('\n');
    assert.equal(bare.length, rich.length);
    bare.forEach(l => assert.match(l, /^\[[A-Z][A-Za-z -]*\]$/));
    rich.forEach(l => assert.match(l, /^\[[A-Z][^\]]*\]$/));
    assert.equal(bare[bare.length - 1], '[End]');
    assert.equal(bare.length, w.structure.list.length + 1);
  }
  const a = prompt.write(await heard(0)).prompts.lyrics.bare;
  assert.equal(a, '[Intro]\n[Verse]\n[Drop]\n[Verse]\n[Drop]\n[Bridge]\n[Drop]\n[End]');
});

test('解读分八块，每块有标题和正文；和声只报稳定的循环', async () => {
  await eachOutput((w, name) => {
    assert.deepEqual(w.blocks.map(b => b.id), ['tempo', 'drums', 'form', 'low', 'harmony', 'sound', 'genre', 'limits'], name);
    for (const b of w.blocks) {
      assert.ok(b.title && b.lead && b.body.length, `${name}: ${b.id}`);
      b.body.forEach(t => assert.ok(typeof t === 'string' && t.length > 4, `${name}: ${b.id}`));
    }
    const h = w.blocks.find(b => b.id === 'harmony');
    (h.progressions || []).forEach(p => assert.ok(p.steady, `${name}: 不稳定的循环不该列出来`));
  });
  const h = prompt.write(await heard(0)).blocks.find(b => b.id === 'harmony');
  assert.ok(h.body.some(t => t.includes('1564 进行的轮换')), h.body.join('\n'));
});

test('中文文案：中英文之间有空格，全角标点两边没有空格', async () => {
  await eachOutput((w, name) => {
    const zh = [w.prompts.suno.zh, w.prompts.udio.zh, w.prompts.musicful.zh, w.quick]
      .concat(w.tags.map(t => t.zh), w.tags.map(t => t.why))
      .concat(...w.blocks.map(b => [b.lead].concat(b.body, b.stats.map(s => s.join(' ')))));
    for (const t of zh) {
      assert.ok(!/[一-龥][A-Za-z0-9]|[A-Za-z0-9%][一-龥]/.test(t), `${name}: 缺空格：${t}`);
      assert.ok(!/[，。；：、！？）] | [，。；：、！？（]/.test(t), `${name}: 标点旁多了空格：${t}`);
    }
  });
});

test('调性不清楚时，提示词里不写调；速度不稳时写成自由速度', async () => {
  const res = await heard(0);
  const vague = { f: res.f, d: Object.assign({}, res.d, { key: Object.assign({}, res.d.key, { clarity: 0.3 }) }) };
  const w = prompt.write(vague);
  assert.equal(w.prompts.keyTag, null);
  assert.ok(!/\b(major|minor)\b/.test(w.prompts.suno.full), w.prompts.suno.full);
  assert.ok(!/\bdark\b/.test(w.prompts.suno.full), '调不清楚就不按大小调选情绪词');

  const loose = { f: res.f, d: Object.assign({}, res.d, { tempo: Object.assign({}, res.d.tempo, { free: true, reliable: false }) }) };
  const t = prompt.write(loose).prompts.tempoTag;
  assert.match(t.en, /^rubato around \d+ BPM$/);
});

test('和弦进行的名字：只用核实过的叫法，轮换也认得出', () => {
  const { nameProgression, parseChord, degree, roman } = prompt._internals;
  const C = { tonic: 0, mode: 'major' }, Am = { tonic: 9, mode: 'minor' };
  const name = (s, k) => nameProgression(s.split(' ').map(parseChord), k);
  assert.deepEqual(name('C G Am F', C), { name: '1564 进行', exact: true });
  assert.deepEqual(name('Am F C G', C), { name: '1564 进行', exact: false, from: '6' });
  assert.equal(name('F G Em Am', C).name, '王道进行（4536）');
  assert.equal(name('C Am F G', C).name, '1645 进行（50 年代进行）');
  assert.equal(name('Am F G C', C).name, '小室进行（6451）');
  assert.equal(name('C G Am Em F C F G', C).name, '卡农进行');
  assert.equal(name('Dm G C', C).name, '2-5-1');
  assert.equal(name('C G A F', C), null, 'A 大三和弦不是 C 大调里的 6 级，不能叫 1564');
  assert.equal(name('C G', C), null);
  // 小调按关系大调数级数，罗马数字按自然小调
  const am = 'Am F C G'.split(' ').map(parseChord);
  assert.deepEqual(am.map(c => degree(c, Am)), ['6m', '4', '1', '5']);
  assert.deepEqual(am.map(c => roman(c, Am)), ['i', 'VI', 'III', 'VII']);
  assert.deepEqual('C F G'.split(' ').map(parseChord).map(c => roman(c, C)), ['I', 'IV', 'V']);
});
