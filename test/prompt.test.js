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
    // 升华版自己加的词（group 'elevate'）只进升华版，其余每个词都写进完整版
    for (const t of w.tags) {
      if (t.group === 'elevate') assert.ok(w.prompts.elevate && w.prompts.elevate.en.includes(t.en), `${name}: 升华版的 ${t.en} 没写进升华版`);
      else assert.ok(w.prompts.suno.full.includes(t.en), `${name}: 表里的 ${t.en} 没写进完整版`);
    }
    if (w.prompts.elevate) assert.equal(leftover(w.prompts.elevate.en, words), '', `${name}: 升华版里有表外的词`);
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
  assert.ok(out[0].prompts.suno.full.includes('hard-hitting drop'), out[0].prompts.suno.full);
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

test('解读按固定顺序分块（最前面是“这次有没有分轨”，原来的八块不变，加上编曲、旋律与人声、配器、空间与效果），每块有标题和正文；和声只报稳定的循环', async () => {
  await eachOutput((w, name) => {
    // 最前面一块说明这次有没有分轨、哪些结论因此变弱；原来的八块都在、意思不变；编曲块插在段落和低频之间，旋律、配器在和声之后，空间在音色之后
    assert.deepEqual(w.blocks.map(b => b.id), ['evidence', 'tempo', 'drums', 'form', 'arrangement', 'low', 'harmony', 'melody', 'instruments', 'sound', 'space', 'genre', 'limits'], name);
    // 示例和测试都没有分轨：这一块要照实说是整曲分析、哪几类结论变弱，并且说明低置信度的不进提示词
    const ev = w.blocks[0];
    assert.equal(w.evidence.mode, 'mix', name);
    assert.match(ev.lead, /只有整曲分析/, name);
    assert.match(ev.body.join(''), /没有分轨/, name);
    assert.match(ev.body.join(''), /置信度下调/, name);
    assert.match(ev.body.join(''), /低置信度的结论只留在表里，不进任何提示词/, name);
    assert.deepEqual(['melody', 'instruments', 'space'].map(id => w.blocks.find(b => b.id === id).title), ['旋律与人声', '配器', '空间与效果'], name);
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
    const P = w.prompts;
    const zh = [P.suno.zh, P.suno.shortZh, P.udio.zh, P.musicful.zh, w.quick, P.brief.zh].concat(P.brief.parts.map(x => x.zh))
      .concat(P.elevate ? [P.elevate.zh].concat(P.elevate.changes.map(c => c.zh), P.elevate.changes.map(c => c.why)) : [])
      .concat(w.structure.list.map(x => x.descZh || ''), block(w, 'drums').summary || '')
      .concat(w.tags.map(t => t.zh), w.tags.map(t => t.why))
      .concat(...w.blocks.map(b => [b.lead].concat(b.body, b.stats.map(s => s.join(' ')))));
    for (const t of zh) {
      assert.ok(!/[一-龥][A-Za-z0-9]|[A-Za-z0-9%][一-龥]/.test(t), `${name}: 缺空格：${t}`);
      assert.ok(!/[，。；：、！？）] | [，。；：、！？（]/.test(t), `${name}: 标点旁多了空格：${t}`);
    }
  });
});

test('调性不清楚时，提示词里不写调；速度读不准时写“约 N BPM”，不拿自由速度（rubato）去盖', async () => {
  const res = await heard(0);
  const vague = { f: res.f, d: Object.assign({}, res.d, { key: Object.assign({}, res.d.key, { clarity: 0.3 }) }) };
  const w = prompt.write(vague);
  assert.equal(w.prompts.keyTag, null);
  assert.ok(!/\b(major|minor)\b/.test(w.prompts.suno.full), w.prompts.suno.full);
  assert.ok(!/\bdark\b/.test(w.prompts.suno.full), '调不清楚就不按大小调选情绪词');

  const loose = { f: res.f, d: Object.assign({}, res.d, { tempo: Object.assign({}, res.d.tempo, { free: true, reliable: false }) }) };
  const lw = prompt.write(loose), t = lw.prompts.tempoTag;
  // 没有实测到速度在变：只是读不准。写成“约 N BPM”，各家提示词和一句话速览里都不出现 rubato / 自由速度
  assert.match(t.en, /^around \d+ BPM$/);
  assert.match(t.zh, /^约 \d+ BPM（把握不大）$/);
  assert.ok(!/rubato|free tempo/i.test([lw.prompts.suno.full, lw.prompts.suno.short, lw.prompts.udio.en, lw.prompts.musicful.en, lw.prompts.brief.en].join('\n')), lw.prompts.suno.full);
  assert.ok(!/自由速度|速度自由/.test(lw.quick + lw.prompts.suno.zh), lw.quick);
  assert.equal(block(lw, 'tempo').kind, 'unclear');
  assert.match(block(lw, 'tempo').lead, /^约 \d+ BPM，把握不大/);
  assert.equal(block(lw, 'tempo').drift, null, '读不准的时候不给分段 BPM');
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

// ---------- 边界情况：拿示例的测量结果改几个字段，造出没鼓、没调、没拍子、噪声、转调、换速度这些输入 ----------

function variant(res, fn) { const r = structuredClone(res); fn(r); return r; }
/** 输出里所有给人看的字符串 */
function texts(w) {
  const P = w.prompts, out = [P.suno.full, P.suno.short, P.suno.zh, P.suno.shortZh, P.udio.en, P.udio.zh, P.musicful.en, P.musicful.zh, P.lyrics.bare, P.lyrics.rich, w.quick, P.brief.en, P.brief.zh];
  if (P.elevate) { out.push(P.elevate.en, P.elevate.zh); P.elevate.changes.forEach(c => out.push(c.en, c.zh, c.why)); }
  if (w.vocalHint) out.push(w.vocalHint);
  w.tags.forEach(t => out.push(t.en, t.zh, t.why));
  w.blocks.forEach(b => { out.push(b.lead); out.push(...b.body); b.stats.forEach(s => out.push(...s)); });
  w.structure.list.forEach(s => out.push(s.desc, s.zh, s.descZh || ''));
  // 制作人描述、逐项结论与证据那张表（结论、描述词、证据的说明、测量值、注意事项）、分轨说明
  out.push(P.producer.en, P.producer.zh, ...w.evidence.notes);
  w.findings.forEach(r => {
    out.push(r.topic, r.claim, r.claimEn, r.tag || '', r.tagZh || '', r.detail || '', r.areaZh, r.levelZh, r.sourceZh, ...r.caveats);
    r.evidence.forEach(e => out.push(e.zh || ''));
    r.measureList.forEach(m => out.push(m.label, m.text));
  });
  return out;
}
/**
 * 情绪词（dark / uplifting / tender…）是按大小调和能量档位推出来的，放在哪首歌上都成立，现在不进任何输出。
 * 推这些词的规则还在内部（能量档位仍然要用）：这几条测试直接读内部算出来的词，确认规则本身没变
 */
function moodOf(res) {
  const I = prompt._internals, F = I.features(res), G = I.scoreGenres(F);
  F.primary = G[0];
  return I.moodTags(F, G[0]).tags.filter(t => t.group === 'mood');
}
const block = (w, id) => w.blocks.find(b => b.id === id);
const blockText = (w, id) => { const b = block(w, id); return [b.lead].concat(b.body, b.stats.map(s => s.join(' '))).join('\n'); };
/** 没有鼓组：打击乐很少、整首读不出鼓型，但段落里还留着零星的鼓型标志（独奏钢琴也会被读出“半速”） */
function drumless(res) {
  return variant(res, r => {
    r.d.pattern = null; r.d.songPattern = null; r.d.texture.perc = 0.15;
    r.d.sections.forEach(s => { s.pattern = { fourOnFloor: true, backbeat: false, halfTime: true, dembow: false, hatDiv: 16 }; s.drums = s.role === 'bridge' ? 0.1 : 1.2; });
  });
}
const DRUM_EN = /\b(drums?|kicks?|snares?|hi-hats?|four-on-the-floor|backbeat|half-time|dembow|808)\b/i;

test('没有鼓组：歌词框和 Style 里不出现任何鼓的词，低频和速度的解读也不提底鼓', async () => {
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const w = prompt.write(drumless(await heard(i))), name = demo.DEMOS[i].name;
    assert.ok(!DRUM_EN.test(w.prompts.lyrics.rich), `${name}: ${w.prompts.lyrics.rich}`);
    w.structure.list.forEach(s => assert.ok(!DRUM_EN.test(s.desc), `${name}: ${s.desc}`));
    assert.ok(!/stripped-back|driving/.test(w.prompts.suno.full), `${name}: ${w.prompts.suno.full}`);
    assert.ok(!/底鼓|程序化鼓|808/.test(blockText(w, 'low') + blockText(w, 'tempo')), name);
    assert.equal(block(w, 'drums').grid, null, `${name}: 没有鼓就不给鼓型图`);
    assert.ok(!['rock', 'lofi', 'boombap', 'rnb', 'trap', 'dnb', 'house', 'techno', 'trance', 'reggaeton'].includes(w.genre.primary.id), `${name}: ${w.genre.primary.id}`);
  }
});

test('鼓型的说法：dembow 先于四踩；只有底鼓时不编出军鼓；不写 808 和 claps，反拍只指 & 的位置', async () => {
  const a = await heard(0);
  // 雷鬼动的副歌也是每拍一个底鼓，段落标签要写 dembow
  const dem = prompt.write(variant(a, r => r.d.sections.forEach(s => { if (s.pattern && s.pattern.fourOnFloor) s.pattern.dembow = true; })));
  dem.structure.list.filter(s => s.tag === 'Drop').forEach(s => assert.ok(/dembow/.test(s.desc) && !/four-on-the-floor/.test(s.desc), s.desc));
  // 只有底鼓：军鼓那一路读到的是底鼓漏进来的能量
  const kick = prompt.write(variant(a, r => Object.assign(r.d.pattern, {
    fourOnFloor: true, backbeat: false, halfTime: false, dembow: false, hatDiv: 4, offbeatHats: false, kickHits: [0, 4, 8, 12], snareHits: [0, 4, 8, 12],
    grid: Object.assign({}, r.d.pattern.grid, { snare: r.d.pattern.grid.snare.map((x, j) => j % 4 ? 0 : 1) })
  })));
  assert.match(blockText(kick, 'drums'), /军鼓 \/ 拍手没有固定落点/);
  assert.ok(!kick.tags.some(t => /backbeat|snare/.test(t.en)), kick.prompts.suno.full);
  await eachOutput((w, name) => {
    for (const t of texts(w)) {
      assert.ok(!/808|\bclaps?\b/i.test(t), `${name}: ${t}`);
      assert.ok(!/2、4 拍的反拍|反拍军鼓|2、4 拍反拍|2、4 拍拍手/.test(t), `${name}: ${t}`);
      assert.ok(!/(^|[^\d.])(16|8|4) 分/.test(t), `${name}: 细分要写成十六分 / 八分 / 四分：${t}`);
      assert.ok(!/Swing|齿音|离散/.test(t), `${name}: ${t}`);
    }
  });
});

test('调不可信或听不出音高：不写调、不写和弦进行，和声块照实说', async () => {
  const a = await heard(0);
  // 清晰度低：快评里不写调，和弦只报名字，不报级数
  const vague = prompt.write(variant(a, r => { r.d.key.clarity = 0.3; }));
  assert.ok(!/大调|小调/.test(vague.quick), vague.quick);
  assert.ok(!/progression|major|minor/.test(vague.prompts.suno.full), vague.prompts.suno.full);
  const h = block(vague, 'harmony');
  assert.match(h.lead, /只当参考/);
  h.progressions.forEach(p => assert.ok(p.hedged && p.roman.every(x => x === ''), JSON.stringify(p)));
  // 几乎全是打击乐：调、和弦、七音、泵感都不报
  const perc = prompt.write(variant(a, r => { r.d.texture.perc = 0.9; r.d.chords.seventh = 1; r.d.pump = Object.assign({}, r.d.pump, { db: 8 }); }));
  assert.equal(perc.prompts.keyTag, null);
  assert.ok(!/progression|jazzy|sidechain|major|minor/.test(perc.prompts.suno.full), perc.prompts.suno.full);
  assert.equal(block(perc, 'harmony').lead, '听不出调');
  assert.deepEqual(block(perc, 'harmony').progressions, []);
  assert.ok(!/和弦/.test(block(perc, 'genre').body.join('')), block(perc, 'genre').body.join('\n'));
});

test('宽频噪声：归到噪音，不写超低频、爵士味和自由速度，也不说“压过”', async () => {
  const w = prompt.write(variant(await heard(1), r => {
    r.d.texture.flatness = 0.55; r.d.texture.perc = 0.5; r.d.chords.seventh = 1; r.d.key.clarity = 0.32;
    r.d.tempo = Object.assign({}, r.d.tempo, { bpm: 0, free: true, reliable: false, changing: null }); r.f.pulse = 0.08;
    r.d.pattern = null; r.d.songPattern = null; r.d.loop = true;
    r.d.sections = [Object.assign(r.d.sections[0], { role: 'loop', start: 0, end: r.f.duration, pattern: null, chords: [], chordRepeats: 0 })];
    r.f.lufs = -18; r.f.plr = 4; r.d.low.subShare = 0.6; r.d.low.sustain = 0.99;
  }));
  assert.equal(w.genre.primary.id, 'noise');
  assert.ok(!/sub|jazzy|rubato|contemplative/.test(w.prompts.suno.full), w.prompts.suno.full);
  assert.ok(!/压过之后/.test(blockText(w, 'sound')), blockText(w, 'sound'));
  assert.ok(!/也像/.test(blockText(w, 'genre')));
});

test('桥段和铺垫段：和弦新不新要比过才说，响度没抬就不说“一路抬”', async () => {
  const a = await heard(0), form = w => block(w, 'form').body.join('\n');
  // 桥段用的就是主歌的和弦
  const same = prompt.write(variant(a, r => { r.d.sections.find(s => s.role === 'bridge').chords = [['Am'], ['F']]; }));
  assert.match(form(same), /用的还是主歌、(副歌|Drop 主段)里的和弦/);
  assert.ok(!/没出现过/.test(form(same)), form(same));
  // 桥段一半新一半旧：只点名新的那个
  const half = prompt.write(variant(a, r => { r.d.sections.find(s => s.role === 'bridge').chords = [['Am'], ['B♭']]; }));
  assert.match(form(half), /其中 B♭ 在主歌、(副歌|Drop 主段)里没出现过/);
  // 预副歌的响度平着走
  const flat = prompt.write(variant(a, r => { Object.assign(r.d.sections[3], { role: 'pre', slope: 0 }); }));
  assert.ok(!/一路抬/.test(form(flat)), form(flat));
  assert.match(form(flat), /响度基本持平/);
});

test('声场、响度和亮度的说法跟着数字走：低频宽就不说收在中间，太轻就不报 −100 LUFS', async () => {
  const a = await heard(0);
  const wide = prompt.write(variant(a, r => { r.d.width = { low: 0.3, mid: 0.2, high: 0.12 }; r.f.width = 0.25; }));
  const s = blockText(wide, 'sound') + wide.tags.map(t => t.why).join('\n');
  assert.ok(!/低频(压|收)在(正)?中间|高频铺得很开/.test(s), s);
  assert.match(s, /最宽的反而是低频/);
  // 压得很死、只是整体调小了：不是“动态充足”
  const squashed = prompt.write(variant(a, r => { r.f.lufs = -18; r.f.plr = 1.4; r.f.lra = 0.1; }));
  assert.ok(!/dynamic|open transients/.test(squashed.prompts.suno.full), squashed.prompts.suno.full);
  assert.match(blockText(squashed, 'sound'), /压过之后整体调小/);
  // 静音一样轻的文件、平坦度算炸了、峰值比是负数
  const odd = prompt.write(variant(a, r => { r.f.lufs = -100; r.f.plr = -0.2; r.d.texture.flatness = 4.5e21; }));
  for (const t of texts(odd)) assert.ok(!/−100|-100|e\+|-0\.2|−0\.2/.test(t), t);
  assert.match(block(odd, 'sound').lead, /量不出响度/);
});

test('速度：中途换速度写成两个数；没有拍子就不分主副歌、不数小节、不报和弦走向', async () => {
  const a = await heard(0);
  const sw = prompt.write(variant(a, r => { r.d.tempo = Object.assign({}, r.d.tempo, { changing: [90, 140], free: true, reliable: false }); }));
  assert.equal(sw.prompts.tempoTag.en, 'tempo shift from 90 to 140 BPM');
  assert.equal(sw.prompts.tempoTag.zh, '速度从 90 变到 140 BPM');
  assert.ok(sw.prompts.suno.full.includes('tempo shift from 90 to 140 BPM') && !/rubato/.test(sw.prompts.suno.full), sw.prompts.suno.full);
  assert.match(sw.quick, /速度从 90 变到 140 BPM/);
  assert.match(block(sw, 'tempo').lead, /速度从 90 变到 140 BPM/);

  const none = prompt.write(variant(a, r => {
    r.d.tempo = Object.assign({}, r.d.tempo, { bpm: 0, free: true, reliable: false, changing: null }); r.f.pulse = 0.01;
    r.d.pattern = null; r.d.songPattern = null; r.d.texture.perc = 0.2;
    r.d.sections.forEach(s => { s.chords = []; s.chordRepeats = 0; s.pattern = null; });
  }));
  assert.equal(none.prompts.lyrics.bare, '[Instrumental]\n[End]');
  assert.ok(!/\d+ 小节/.test(blockText(none, 'form')), blockText(none, 'form'));
  assert.ok(!/progression|BPM/.test(none.prompts.suno.full), none.prompts.suno.full);
  assert.ok(!/\d+ BPM/.test(none.quick), none.quick);
});

test('转调：按各段自己的调数级数，写出转调；一段到底但不是循环时不说“没有换段”', async () => {
  const a = await heard(0);
  const E = { tonic: 4, mode: 'major', name: 'E 大调', en: 'E major', clarity: 0.8 };
  const mod = prompt.write(variant(a, r => r.d.sections.forEach(s => {
    if (s.role === 'chorus') { s.key = E; s.chords = [['A'], ['B'], ['C♯m'], ['C♯m']]; }
  })));
  // 转调的描述词现在写出转到哪个调（全部副歌都转，不是只有最后一遍）
  assert.ok(mod.tags.some(t => t.en === 'key change to E major' && t.zh === '中途转调到 E 大调'), mod.prompts.suno.full);
  const h = block(mod, 'harmony').body.join('\n');
  assert.match(h, /这一段在 E 大调，按它数：IV–V–vi/);
  assert.match(h, /中途转调/);
  // 只切出一段、又不是循环（比如 20 秒的片段）：不写单一循环
  const one = prompt.write(variant(a, r => { r.d.loop = false; r.d.sections = [Object.assign(r.d.sections[1], { start: 0, end: r.f.duration })]; }));
  assert.ok(!/single-loop/.test(one.prompts.suno.full), one.prompts.suno.full);
  assert.ok(!/从头到尾/.test(blockText(one, 'form') + one.quick), blockText(one, 'form'));
  // 短片段：前奏后面跟两小节副歌，副歌不能被并进前奏
  const clip = prompt.write(variant(a, r => { r.d.loop = false; r.d.sections = [r.d.sections[0], Object.assign(r.d.sections[2], { bars: 2 })]; r.d.sections[0].bars = 4; }));
  assert.ok(!/single-loop/.test(clip.prompts.suno.full), clip.prompts.suno.full);
  assert.equal(clip.prompts.lyrics.bare, '[Intro]\n[Drop]\n[End]');
});

test('中文文案：词与词之间不留空格、括号不套括号、中文译名里不带逗号；冠词和情绪词不出错', async () => {
  const outs = [];
  await eachOutput((w, name) => outs.push([w, name]));
  const a = await heard(0);
  for (const r of [drumless(a), variant(a, x => { x.d.key.clarity = 0.3; }), variant(a, x => { x.d.tempo = Object.assign({}, x.d.tempo, { free: true, reliable: false }); })]) outs.push([prompt.write(r), 'variant']);
  for (const [w, name] of outs) {
    for (const t of texts(w)) assert.ok(!/[一-龥] +[一-龥]/.test(t), `${name}: 中文之间多了空格：${t}`);
    assert.ok(!/（[^）]*（/.test(w.quick), `${name}: ${w.quick}`);
    w.tags.forEach(t => assert.ok(!/，/.test(t.zh), `${name}: 译名里有逗号：${t.zh}`));
    // “制作上：”那句用顿号把音色词串起来，音色词自己不能再带顿号
    w.tags.filter(t => t.group === 'sound').forEach(t => assert.ok(!/、/.test(t.zh), `${name}: ${t.zh}`));
    assert.ok(!/\b[Aa]n (eu|uni|use|one)/.test(w.prompts.udio.en), w.prompts.udio.en);
    const moods = w.tags.filter(t => t.group === 'mood').map(t => t.en);
    if (moods.some(m => /chill|mellow|tender|calm/.test(m))) assert.ok(!moods.includes('anthemic'), `${name}: ${moods}`);
    w.tags.filter(t => t.en === 'warm' && /慢歌/.test(t.why)).forEach(t => assert.ok(+t.why.match(/(\d+) BPM/)[1] <= 90, t.why));
  }
  // 示例 C 也像旋律科技：不能一边说“和弦在走”，一边说“但和弦一直在换”
  const c = prompt.write(await heard(2));
  assert.ok(!/和弦一直在换/.test(block(c, 'genre').body.join('')), block(c, 'genre').body.join('\n'));
});

test('关系调读法照实说：主和弦占比低时不说“一直围着它转”，关系调写全名', async () => {
  const w = prompt.write(variant(await heard(0), r => Object.assign(r.d.key, { switched: true, tonicShare: 0.1, startsOn: false, endsOn: true })));
  const h = block(w, 'harmony').body.join('\n'), why = w.prompts.keyTag.why;
  assert.ok(!/一直围着/.test(h + why), h);
  assert.match(h, /和弦更偏向 Am（占和弦时长的 10%，最后落在它上面）/);
  assert.match(h, /关系大调（C 大调）/);
});

test('超低频几乎没有时不报持续度，也不按持续度写描述词', async () => {
  const w = prompt.write(variant(await heard(0), r => { r.d.low.subShare = 0.02; r.d.low.sustain = 0.99; }));
  assert.ok(!/持续度|长音多/.test(blockText(w, 'low')), blockText(w, 'low'));
  assert.ok(!/sub/.test(w.prompts.suno.full), w.prompts.suno.full);
});

test('段落的中文名只有一套：prompt 和 s2p 用同一张表，歌词框的译名跟着英文标签走', async () => {
  assert.equal(prompt.ROLE_ZH.chorus, '副歌');
  assert.equal(prompt.ROLE_ZH_EDM.chorus, 'Drop 主段');
  const w = prompt.write(await heard(0));
  w.structure.list.forEach(s => { if (s.tag === 'Drop') assert.equal(s.zh, 'Drop 主段'); });
  assert.match(w.prompts.udio.zh, /主歌 → Drop 主段/);
});

// ---------- 更细的描述：精简版中文、完整描述、升华版、编曲块、人声提示、矛盾检查 ----------

test('精简版和完整版的中文逐词对得上英文，顺序一致；完整版先曲风、再速度、再调、再情绪', async () => {
  await eachOutput((w, name) => {
    const S = w.prompts.suno, zhToEn = new Map(w.tags.map(t => [t.zh, t.en]));
    assert.equal(S.zh.split('，').map(z => zhToEn.get(z)).join(', '), S.full, `${name}: ${S.zh}`);
    assert.equal(S.shortZh.split('，').map(z => zhToEn.get(z)).join(', '), S.short, `${name}: ${S.shortZh}`);
    const at = en => S.full.indexOf(en);
    const mood = w.tags.find(t => t.group === 'mood');
    if (w.prompts.tempoTag) assert.ok(at(w.prompts.tempoTag.en) < at(w.prompts.keyTag ? w.prompts.keyTag.en : mood.en), name);
    if (w.prompts.keyTag && mood) assert.ok(at(w.prompts.keyTag.en) < at(mood.en), name);
    assert.ok(w.prompts.udio.en.length <= 1100, `${name}: ${w.prompts.udio.en.length}`);
    assert.ok(w.prompts.musicful.en.length <= 350, `${name}: ${w.prompts.musicful.en.length}`);
  });
});

test('长度预算：超了就整条拿掉优先级最低的词，不在词中间截断，顺序不变', () => {
  const { fit } = prompt._internals;
  const items = Array.from({ length: 80 }, (_, i) => ({ en: `phrase ${i} with a few words`, pri: (i * 7) % 11 }));
  const out = fit(items, 1000), s = out.map(x => x.en).join(', ');
  assert.ok(s.length <= 1000 && s.length > 900, String(s.length));
  out.forEach(x => assert.ok(items.includes(x)));
  assert.deepEqual(out.map(x => items.indexOf(x)), out.map(x => items.indexOf(x)).sort((a, b) => a - b));
  const dropped = items.filter(x => !out.includes(x));
  assert.ok(Math.max(...dropped.map(x => x.pri)) <= Math.min(...out.map(x => x.pri)), '先拿掉的是优先级低的');
  assert.deepEqual(fit(items.slice(0, 3), 1000), items.slice(0, 3));
});

test('矛盾检查：互相打架的词成对找出来，和测量对不上的词也找得出来', () => {
  const { conflicts } = prompt;
  assert.deepEqual(conflicts(['house', '124 BPM', 'four-on-the-floor kick', 'wide stereo image', 'mono low end']), []);
  const pairs = [
    ['beatless', 'backbeat on 2 and 4'], ['dry mix', 'medium hall reverb'], ['loud, heavily compressed master', 'dynamic, uncompressed mix'],
    ['wide stereo image', 'narrow, mono-focused mix'], ['warm, rolled-off highs', 'bright, airy top end'],
    ['straight quantized groove', 'slight human tempo drift'], ['rubato around 86 BPM', '3/4 time'],
    ['hypnotic single-loop arrangement', 'big chorus lift'], ['ending that fades away', 'ends on a full chorus'],
    ['deep sustained sub bass', 'short, punchy low-end hits'], ['bass-heavy mix', 'light low end'], ['calm', 'euphoric'],
    ['static one-chord harmony', 'I–V–vi–IV verse progression'], ['plain triads', 'seventh-chord colour'], ['mono low end', 'stereo-wide low end'],
    ['drumless verses', 'sparser kick in the verses']
  ];
  for (const [a, b] of pairs) {
    const c = conflicts(['pop', a, '100 BPM', b]);
    assert.equal(c.length, 1, `${a} / ${b}`);
    assert.deepEqual([c[0].a, c[0].b], [a, b]);
    assert.ok(c[0].why, `${a} / ${b}`);
  }
  // 响的母带也可以段落之间反差大：不算矛盾
  assert.deepEqual(conflicts(['loud modern master', 'big dynamic contrast']), []);
  // 对照这首歌的事实：说桥段抽掉鼓，桥段其实有鼓；说前奏没鼓，前奏其实有鼓；整首没鼓却写了鼓
  const secs = [{ role: 'intro', drums: 1 }, { role: 'verse', drums: 1 }, { role: 'bridge', drums: 0.9 }];
  const f = conflicts(['stripped-back bridge', 'beatless intro', 'four-on-the-floor kick'], { drums: true, sections: secs });
  assert.deepEqual(f.map(x => [x.a, x.b]), [['stripped-back bridge', null], ['beatless intro', null]]);
  assert.deepEqual(conflicts(['four-on-the-floor kick', 'pop'], { drums: false, sections: [] }).map(x => x.a), ['four-on-the-floor kick']);
  assert.deepEqual(conflicts(['drums enter at the first chorus'], { drums: true, sections: [{ role: 'intro', drums: 0.1 }] }).length, 1);
  assert.deepEqual(conflicts(['stripped-back bridge', 'beatless intro'], { drums: true, sections: [{ role: 'intro', drums: 0.1 }, { role: 'bridge', drums: 0.2 }] }), []);
});

test('写出来的所有提示词（示例和各种变体）里没有互相打架的词', async () => {
  const outs = [];
  await eachOutput((w, name, res) => outs.push([w, name, res]));
  const a = await heard(0), b = await heard(1);
  const vs = [drumless(a), drumless(b), variant(a, r => { r.d.key.clarity = 0.3; }), variant(a, r => { r.d.tempo = Object.assign({}, r.d.tempo, { free: true, reliable: false }); }),
    variant(a, r => { r.d.tempo = Object.assign({}, r.d.tempo, { changing: [90, 140], free: true, reliable: false }); }),
    variant(a, r => { r.f.lufs = -6; r.f.plr = 4; r.d.width = { low: 0.01, mid: 0.02, high: 0.02 }; r.f.width = 0.01; }),
    variant(a, r => r.d.sections.forEach(s => { if (s.role === 'chorus') s.loud -= 6; })), variant(await heard(2), r => { r.d.texture.perc = 0.9; })];
  for (const r of vs) outs.push([prompt.write(r), 'variant', r]);
  for (const [w, name, res] of outs) {
    const ctx = { sections: res.d.sections };
    const full = w.tags.filter(t => t.group !== 'elevate').map(t => t.en);
    assert.deepEqual(prompt.conflicts(full, ctx), [], `${name}: ${w.prompts.suno.full}`);
    if (w.prompts.elevate) {
      const up = w.tags.filter(t => w.prompts.elevate.en.includes(t.en)).map(t => t.en);
      assert.deepEqual(prompt.conflicts(up, ctx), [], `${name}: ${w.prompts.elevate.en}`);
    }
  }
});

test('完整描述：按固定顺序分段、每段带标签，数字和测量一致；没测到的那段不写', async () => {
  const LABELS = { overview: ['Overview:', '概览：'], groove: ['Groove & drums:', '律动与鼓：'], harmony: ['Harmony:', '和声：'], melody: ['Melody & vocal:', '旋律与人声：'], instruments: ['Instrumentation:', '配器：'], arrangement: ['Arrangement:', '编曲：'], mix: ['Mix & production:', '混音与制作：'] };
  const ORDER = Object.keys(LABELS);
  await eachOutput((w, name, res, vocal) => {
    const B = w.prompts.brief, ids = B.parts.map(p => p.id);
    assert.deepEqual(ids, ORDER.filter(id => ids.includes(id)), name);
    for (const id of ['overview', 'groove', 'harmony', 'arrangement', 'mix']) assert.ok(ids.includes(id), `${name}: 缺 ${id}`);
    for (const p of B.parts) {
      assert.ok(p.en.startsWith(LABELS[p.id][0] + ' '), `${name}: ${p.en}`);
      assert.ok(p.zh.startsWith(LABELS[p.id][1]), `${name}: ${p.zh}`);
      assert.ok(!CJK.test(p.en), `${name}: 英文里有中文：${p.en}`);
    }
    assert.equal(B.en, B.parts.map(p => p.en).join('\n\n'));
    assert.equal(B.zh, B.parts.map(p => p.zh).join('\n\n'));
    if (!vocal && !res.d.melody && !w.tags.some(t => t.group === 'melody')) assert.ok(!ids.includes('melody'), `${name}: 没选人声、也没测旋律，不该写旋律段`);
    if (vocal && vocal !== 'instrumental') assert.ok(ids.includes('melody'), name);
    assert.ok(B.en.includes(Math.round(res.d.tempo.bpm) + ' BPM'), name);
    assert.ok(B.zh.includes(res.d.key.name), name);
    assert.ok(B.en.includes('−' + Math.abs(res.f.lufs).toFixed(1) + ' LUFS'), name);
    assert.ok(B.en.length > 1200, `${name}: ${B.en.length}`);
  });
  // 没有鼓：律动段照实说没有鼓组，不报鼓位
  const none = prompt.write(drumless(await heard(1)));
  const g = none.prompts.brief.parts.find(p => p.id === 'groove');
  assert.ok(!/kick|snare|hi-hat/.test(g.en), g.en);
});

test('升华版：只在量到短板时出现，每条改动都带原曲的数字，其余和完整版一样', async () => {
  await eachOutput((w, name) => {
    const E = w.prompts.elevate;
    if (!E) return;
    assert.ok(E.en.length <= 1000, name);
    assert.ok(E.changes.length >= 1 && E.changes.length <= 4, name);
    assert.deepEqual(Object.keys(E).sort(), ['changes', 'en', 'zh']);
    for (const c of E.changes) {
      assert.ok(E.en.includes(c.en) && E.zh.includes(c.zh), `${name}: ${c.en}`);
      assert.match(c.why, /\d/);
      assert.ok(w.tags.some(t => t.group === 'elevate' && t.en === c.en && t.why === c.why), `${name}: ${c.en} 不在依据表里`);
      assert.ok(!w.prompts.suno.full.includes(c.en), `${name}: ${c.en} 不该出现在完整版`);
    }
    const kept = w.tags.filter(t => t.group !== 'elevate' && E.en.includes(t.en)).length;
    assert.ok(kept >= w.tags.filter(t => t.group !== 'elevate').length - E.changes.length, name);
  });
  const a = await heard(0);
  // 副歌只比主歌响 1 dB：不再说“大幅抬升”，升华版要更有爆发力
  const flat = prompt.write(variant(a, r => r.d.sections.forEach(s => { if (s.role === 'chorus') s.loud -= 6; })));
  assert.ok(!/big chorus lift|hard-hitting drop/.test(flat.prompts.suno.full), flat.prompts.suno.full);
  const ex = flat.prompts.elevate.changes.find(c => c.en === 'explosive drop lift');
  assert.ok(ex, JSON.stringify(flat.prompts.elevate.changes));
  assert.match(ex.why, /只比主歌响 1\.0 dB/);
  // 声场够宽、抬升够大、动态也够：没有可升华的地方
  const fine = prompt.write(variant(a, r => { r.f.width = 0.2; r.d.width = { low: 0, mid: 0.2, high: 0.25 }; }));
  assert.equal(fine.prompts.elevate, null);
  assert.ok(!fine.tags.some(t => t.group === 'elevate'));
});

test('人声提示：没有旋律测量就是 null；有旋律时一句话说音区和唱法，男女留给用户选', async () => {
  const a = await heard(0);
  assert.equal(prompt.write(variant(a, r => { delete r.d.melody; })).vocalHint, null);
  assert.equal(prompt.write(variant(a, r => { r.d.melody = { present: false }; })).vocalHint, null);
  const mel = { present: true, lo: 55, hi: 74, median: 69, vibrato: { share: 0.5, rate: 5.6, extent: 40 }, glide: 0.4, steady: 0.1, vocalLike: 0.7 };
  const w = prompt.write(variant(a, r => { r.d.melody = mel; }));
  assert.equal(w.vocalHint, '主旋律 G3–D5，中位 A4，带 5.6 Hz 颤音、滑音多：像人声（男女我分不出，你来选）');
  const synth = prompt.write(variant(a, r => { r.d.melody = Object.assign({}, mel, { vibrato: { share: 0, rate: null, extent: null }, glide: 0, steady: 0.9, vocalLike: 0.1 }); }));
  assert.match(synth.vocalHint, /^主旋律 G3–D5，中位 A4，音高很稳：更像乐器/);
  // 提示不替用户选人声：提示词里照样不写人声
  assert.ok(!/vocal/i.test(w.prompts.suno.full), w.prompts.suno.full);
});

test('编曲块：每段一列、每层一行，格子是 0–1 的活跃度；鼓型块的 summary 就是正文里那句鼓位', async () => {
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const res = await heard(i), w = prompt.write(res), b = block(w, 'arrangement'), name = demo.DEMOS[i].name;
    assert.equal(b.title, '编曲');
    assert.ok(b.lead && b.body.length && b.stats.length, name);
    assert.equal(b.grid.sections.length, res.d.sections.length, name);
    b.grid.sections.forEach((s, j) => { assert.ok(s.label, name); assert.ok(Math.abs(s.start - res.d.sections[j].start) < 0.01 && Math.abs(s.end - res.d.sections[j].end) < 0.01, name); });
    // 能量层之后是报出来的乐器家族（三首示例都听出了 Pad），最后一行是主旋律
    const ids = b.grid.rows.map(r => r.id);
    assert.deepEqual(ids.slice(0, 6), ['loud', 'drums', 'low', 'mid', 'high', 'perc'], name);
    assert.ok(ids.includes('pad') && ids[ids.length - 1] === 'melody', `${name}: ${ids.join(' ')}`);
    const layerIds = w.tags.filter(t => t.group === 'instrument').length ? (res.d.instruments.layers || []).filter(L => L.conf >= 0.45).map(L => L.id) : [];
    assert.deepEqual(ids.slice(6, -1).sort(), layerIds.sort(), name);
    b.grid.rows.forEach(r => { assert.ok(r.zh, name); assert.equal(r.cells.length, b.grid.sections.length); r.cells.forEach(c => assert.ok(c === null || (c >= 0 && c <= 1), `${name}: ${r.id} ${c}`)); });
    const d = block(w, 'drums');
    assert.ok(d.summary && d.body.some(t => t.includes(d.summary)), `${name}: ${d.summary}`);
  }
  // 示例 A：前奏和桥段没有鼓，格子里看得出来
  const a = block(prompt.write(await heard(0)), 'arrangement');
  const drums = a.grid.rows.find(r => r.id === 'drums').cells;
  assert.ok(drums[0] < drums[1] && drums[5] < drums[4], drums.join(' '));
  assert.match(a.lead, /桥段抽掉鼓/);
  // 没有鼓组：没有鼓那一行，鼓型块的 summary 照实说
  const none = prompt.write(drumless(await heard(1)));
  assert.ok(!block(none, 'arrangement').grid.rows.some(r => r.id === 'drums'));
  const nd = block(none, 'drums');
  assert.equal(nd.summary, '底鼓、军鼓、踩镲三路都没有在固定位置上反复出现');
  assert.ok(nd.body.some(t => t.includes(nd.summary)), nd.body.join(''));
  assert.equal(nd.grid, null);
});

test('歌词框：重复的段落带编号，和段落表一致；每段的描述不超过 90 个字符', async () => {
  const w = prompt.write(await heard(0));
  const heads = w.prompts.lyrics.rich.split('\n').map(l => l.match(/^\[([^:\]]+)/)[1]);
  assert.deepEqual(heads, ['Intro', 'Verse 1', 'Drop 1', 'Verse 2', 'Drop 2', 'Bridge', 'Drop 3', 'End']);
  assert.deepEqual(w.structure.list.map(s => s.label), heads.slice(0, -1));
  for (let i = 0; i < demo.DEMOS.length; i++) {
    prompt.write(await heard(i)).structure.list.forEach(s => {
      assert.ok(s.desc.length <= 90, s.desc);
      assert.ok(typeof s.descZh === 'string', s.tag);
    });
  }
  // 桥段的描述说出鼓撤掉、低频撤掉、比上一段轻多少
  const br = w.structure.list.find(s => s.role === 'bridge');
  assert.match(br.desc, /drums drop out/);
  assert.match(br.desc, /pulls back \(−\d+ dB\)/);
});

test('审查修正：桥段比较、打击乐为主、长音不说压过、留白、dembow、往下走的预副歌', async () => {
  const a = await heard(0), form = w => block(w, 'form').body.join('\n');
  // (a) 主歌的和弦不成循环：只拿副歌比；桥段自己不成循环：不说新不新
  const noVerse = prompt.write(variant(a, r => { r.d.sections.forEach(s => { if (s.role === 'verse') s.chordRepeats = 0; }); r.d.sections.find(s => s.role === 'bridge').chords = [['Am'], ['B♭']]; }));
  assert.match(form(noVerse), /其中 B♭ 在 ?(副歌|Drop 主段)里没出现过/);
  const loose = prompt.write(variant(a, r => { const s = r.d.sections.find(s => s.role === 'bridge'); s.chords = [['Am'], ['B♭']]; s.chordRepeats = 0; }));
  assert.ok(!/没出现过|用的还是/.test(form(loose)), form(loose));
  assert.ok(!loose.tags.some(t => /^bridge moves/.test(t.en)));
  // (b)(c) 几乎全是打击乐的循环：曲风依据不提和弦和大小调，低频不叫贝斯线，循环那句不提和弦
  const perc = prompt.write(variant(await heard(2), r => { r.d.texture.perc = 0.9; }));
  assert.ok(!/和弦|小调|大调/.test(block(perc, 'genre').body.join('')), block(perc, 'genre').body.join('\n'));
  assert.ok(!/贝斯/.test(blockText(perc, 'low')), blockText(perc, 'low'));
  assert.match(form(perc), /鼓型、响度都在同一个状态里/);
  // (d) 没有鼓、起音稀的长音：峰值比小也不说“压过之后整体调小”
  const pad = prompt.write(variant(drumless(a), r => { r.f.lufs = -22; r.f.plr = 6; r.f.onsetRate = 1; }));
  assert.ok(!/压过之后/.test(blockText(pad, 'sound')), blockText(pad, 'sound'));
  assert.match(blockText(pad, 'sound'), /说明不了压没压/);
  // (e) “留白多”只给起音真的稀的
  const why = r => moodOf(r).map(t => t.why).join('\n');
  const padRes = variant(drumless(a), r => { r.f.lufs = -22; r.f.plr = 6; r.f.onsetRate = 1; });
  assert.match(why(padRes), /留白多/);
  const busyRes = variant(drumless(a), r => { r.f.lufs = -22; r.f.plr = 6; r.f.onsetRate = 2.5; });
  assert.ok(!/留白多/.test(why(busyRes)), why(busyRes));
  // (f) dembow 每拍也有底鼓，不说“改成四踩”
  const dem = prompt.write(variant(a, r => r.d.sections.forEach(s => { if (s.pattern && s.pattern.fourOnFloor) s.pattern.dembow = true; })));
  assert.ok(!/改成四踩|换成了四踩/.test(blockText(dem, 'drums') + dem.quick), blockText(dem, 'drums'));
  assert.match(blockText(dem, 'drums'), /(副歌|Drop) 换成 dembow|副歌换成 dembow/);
  // (g) 预副歌段内往下走：照实说往下走，不说“基本持平”
  const neg = prompt.write(variant(a, r => { Object.assign(r.d.sections[3], { role: 'pre', slope: -3 }); }));
  assert.match(form(neg), /段内响度反而往下走了 3\.0 dB/);
  assert.ok(!/基本持平|一路抬/.test(form(neg)), form(neg));
});

// ---------- 主旋律、配器、空间：新的测量怎么写进提示词 ----------

/** 把示例的主旋律换成一条量好的“人声样”的旋律（中位 med，音域 med−8 到 med+12） */
function withMelody(res, med, over) {
  return variant(res, r => {
    r.d.melody = Object.assign({}, r.d.melody, {
      present: true, voiced: 0.7, lo: med - 8, hi: med + 12, median: med, span: 20, min: med - 10, max: med + 13,
      stepwise: 0.66, leap: 0.2, bigLeap: 7, density: 2.4, offbeat: 0.5, anticip: 0.1, phrase: 1.8, phraseBars: 0.9,
      vibrato: { share: 0.3, rate: 5.5, extent: 30 }, glide: 0.4, steady: 0.3, scale: { inKey: 0.95, penta: 0.75, blue: 0.02 },
      contour: 'arch', repeat: 0.2, vocalLike: 0.85, peak: null, confidence: 1
    }, over || {});
  });
}
/** 把某个乐器家族的置信度改成 conf（没有这个家族就加上） */
function withLayer(res, id, conf) {
  return variant(res, r => {
    const I = r.d.instruments;
    const L = I.layers.find(x => x.id === id);
    if (L) L.conf = conf;
    else I.layers.push({ id, en: id === 'piano' ? 'piano' : 'distorted electric guitars', zh: id === 'piano' ? '钢琴' : '失真电吉他', enSoft: id === 'piano' ? 'struck keys' : 'saturated, distorted midrange', zhSoft: id === 'piano' ? '击弦键盘音色' : '失真饱和的中频音色', role: 'chords', conf, share: 0.8, why: '测试用的依据 0.8', evidence: {} });
  });
}
const VOICE_WORDS = /\b(vocals?|singer|singing|soprano|mezzo|alto|tenor|baritone)\b|bass range/i;

test('新字段：旋律与人声、配器、空间与效果三块都在，旋律块带音域图数据，完整描述的旋律和配器两段有量到的数', async () => {
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const res = await heard(i), w = prompt.write(res), name = demo.DEMOS[i].name;
    const mel = block(w, 'melody'), ins = block(w, 'instruments'), sp = block(w, 'space');
    assert.equal(mel.title, '旋律与人声'); assert.equal(ins.title, '配器'); assert.equal(sp.title, '空间与效果');
    assert.ok(mel.range && Number.isFinite(mel.range.lo) && Number.isFinite(mel.range.hi), name);
    assert.equal(mel.range.sections.length, res.d.sections.length, name);
    mel.range.sections.forEach(s => { assert.ok(s.label, name); if (s.lo != null) assert.ok(s.lo <= s.median && s.median <= s.hi, `${name}: ${JSON.stringify(s)}`); });
    // 旋律块的音域和人声提示、描述词里的音域是同一对数（描述词按这首歌的调拼音名，# / b 写法）；
    // 只有一个例外：描述词写了“副歌冲到”比 95% 分位还高的长音时，音域上沿写到那个音（见下面“冲到”那条测试）
    const n = x => prompt._internals.noteName(x, 0, res.d.key), M = res.d.melody;
    const soarTop = M.peak && M.peak.midi > M.hi && w.prompts.suno.full.includes('soars to ' + n(M.peak.midi)) ? M.peak.midi : M.hi;
    assert.ok(w.tags.some(t => t.en.includes(n(M.lo) + '–' + n(soarTop))), name);
    const parts = Object.fromEntries(w.prompts.brief.parts.map(p => [p.id, p]));
    assert.match(parts.melody.en, /spans [A-G][♯♭]?\d–[A-G][♯♭]?\d \(5th–95th percentile/, name);
    assert.match(parts.instruments.en, /sustained pads \(confidence 0\.\d\d: /, name);
    assert.match(parts.mix.en, /Space: /, name);
    // 编曲块多了乐器家族和主旋律两类行，值都在 0–1
    const g = block(w, 'arrangement').grid;
    ['pad', 'melody'].forEach(id => assert.ok(g.rows.some(r => r.id === id), `${name}: 编曲图缺 ${id}`));
    // 听不出的：照实说现在量了什么、还量不了什么，隐私那句还在
    const lim = blockText(w, 'limits');
    assert.match(lim, /主旋律/); assert.match(lim, /乐器家族/); assert.match(lim, /混响/);
    assert.match(lim, /谁在唱、男声还是女声/); assert.match(lim, /音频只在你的浏览器里分析，没有上传到任何地方/);
  }
  // 老结果（没有主旋律、配器、空间的测量）：三块不出，其余照旧
  const old = prompt.write(variant(await heard(0), r => { delete r.d.melody; delete r.d.instruments; delete r.d.space; r.d.sections.forEach(s => { delete s.arr; }); }));
  assert.deepEqual(old.blocks.map(b => b.id), ['evidence', 'tempo', 'drums', 'form', 'arrangement', 'low', 'harmony', 'sound', 'genre', 'limits']);
  assert.ok(old.prompts.suno.full.length > 100);
});

test('落地：升华版自己加的每个词都在依据表里、依据里有数；新分组的词依据都有数', async () => {
  const outs = [];
  await eachOutput((w, name) => outs.push([w, name]));
  const a = await heard(0);
  // 主旋律只跨 6 个半音、副歌比主歌还低：升华版要放宽音域、把副歌抬上去
  const narrow = prompt.write(variant(withMelody(a, 67, { lo: 64, hi: 70, span: 6 }), r => r.d.sections.forEach(s => {
    if (s.arr && s.arr.lead) Object.assign(s.arr.lead, s.role === 'chorus' ? { median: 64, lo: 62, hi: 67, voiced: 0.8 } : { median: 67, lo: 64, hi: 70, voiced: 0.8 });
  })));
  outs.push([narrow, 'narrow']);
  const ch = narrow.prompts.elevate.changes.map(c => c.en);
  assert.ok(ch.includes('wider melodic range in the drop'), ch.join(' | '));
  assert.ok(ch.includes('drop melody lifted above the verse'), ch.join(' | '));
  for (const [w, name] of outs) {
    if (w.prompts.elevate) assert.equal(leftover(w.prompts.elevate.en, w.tags.map(t => t.en)), '', `${name}: 升华版里有表外的词`);
    for (const t of w.tags) {
      if (['melody', 'instrument', 'space', 'elevate'].includes(t.group) || (t.group === 'vocal' && !t.user)) assert.ok(/[0-9]/.test(t.why), `${name}: ${t.en} 的依据没有数：${t.why}`);
    }
    if (w.prompts.elevate) w.prompts.elevate.changes.forEach(c => assert.ok(/[0-9]/.test(c.why), `${name}: ${c.en}`));
  }
});

test('乐器：置信度 ≥ 0.65 直说，0.45–0.65 用含糊的说法，低于 0.45 一个字都不写', async () => {
  const a = await heard(0);
  const all = w => texts(w).filter(t => !CJK.test(t)).join('\n') + '\n' + w.prompts.brief.en;
  const sure = prompt.write(withLayer(a, 'pad', 0.8)), soft = prompt.write(withLayer(a, 'pad', 0.55)), gone = prompt.write(withLayer(a, 'pad', 0.3));
  assert.ok(sure.prompts.suno.full.includes('sustained pads'), sure.prompts.suno.full);
  assert.ok(!soft.prompts.suno.full.includes('sustained pads') && soft.prompts.suno.full.includes('sustained chordal bed'), soft.prompts.suno.full);
  assert.ok(!/sustained pads|chordal bed|\bpads?\b/.test(all(gone)), all(gone).match(/.{0,40}(pads?|chordal bed).{0,40}/));
  assert.ok(!block(gone, 'arrangement').grid.rows.some(r => r.id === 'pad'));
  // 钢琴：0.5 的钢琴只能说“击弦键盘”；0.3 的不出现在任何英文输出里
  const p5 = prompt.write(withLayer(a, 'piano', 0.5)), p3 = prompt.write(withLayer(a, 'piano', 0.3));
  assert.ok(p5.prompts.suno.full.includes('struck keys') && !/\bpiano\b/.test(p5.prompts.suno.full), p5.prompts.suno.full);
  assert.ok(!/\bpiano\b|struck keys/.test(all(p3)), 'piano 0.3');
  // 贝斯类型也一样：0.5 的合成器贝斯不写“synth bass”
  const b5 = prompt.write(variant(a, r => { r.d.instruments.bass.conf = 0.5; }));
  assert.ok(!/synth bass/.test(b5.prompts.suno.full), b5.prompts.suno.full);
  // 矛盾检查也对照这些事实：没报出来的家族写进去就算错
  const ctx = { layers: ['pad'], bass: { kind: 'synth', conf: 0.5 }, melody: true };
  assert.deepEqual(prompt.conflicts(['piano', 'distorted electric guitars', 'sustained pads', 'synth bass'], ctx).map(c => c.a), ['piano', 'distorted electric guitars', 'synth bass']);
});

test('人声：只在选了人声、并且量到了像人声的主旋律时，才按数字规则写声部和音域；没选就只说“主旋律”', async () => {
  const a = await heard(1);
  const styleOf = (r, vocal) => prompt.write(r, { vocal }).prompts.suno.full;
  const n = x => prompt._internals.noteName(x, 0, a.d.key);
  // 女声：中位 64 → alto，67 → mezzo，72 → soprano；男声：55 → bass，58 → baritone，63 → tenor（音域取中位 −7 到 +9，都落在各自声部的音域里）
  const cases = [['female', 64, 'alto'], ['female', 67, 'mezzo'], ['female', 72, 'soprano'], ['male', 55, 'bass'], ['male', 58, 'baritone'], ['male', 63, 'tenor']];
  for (const [vocal, med, word] of cases) {
    const full = styleOf(withMelody(a, med, { lo: med - 7, hi: med + 9, span: 16 }), vocal);
    assert.ok(full.includes(`${vocal} vocals, ${word} range ${n(med - 7)}–${n(med + 9)}`), `${vocal} ${med}: ${full}`);
    assert.ok(/expressive vibrato/.test(full) && /smooth slides between notes/.test(full), full);
  }
  // 中位分到的声部装不下音域：换成装得下的（男声中位 G3、最高到 G4 → 男中音，不说男低音）
  assert.ok(styleOf(withMelody(a, 55), 'male').includes('male vocals, baritone range B2–G4'));
  // 哪个声部都装不下（女声 A♭2–A♭4、男声中位 F♯4、女声中位 A3）：不写声部、不写音域，也不在人声旁边写“主旋律在某音区”；
  // 这条线像人声，唱法照写；完整描述交代为什么
  for (const [vocal, med, over] of [['female', 60, { lo: 44, hi: 68 }], ['male', 66, {}], ['female', 57, {}], ['male', 72, {}]]) {
    const w = prompt.write(withMelody(a, med, over), { vocal }), full = w.prompts.suno.full;
    assert.ok(!/(alto|mezzo|soprano|bass|baritone|tenor) range|melody range|lead melody in the|soars to/.test(full), `${vocal} ${med}: ${full}`);
    assert.ok(/expressive vibrato/.test(full), full);
    assert.match(w.prompts.brief.en, /does not fit a (fe)?male voice/);
    assert.match(w.prompts.brief.zh, /和(女|男)声对不上/);
  }
  // 不像人声（0.2）：选了女声也不把音域算到人声上；这条线当器乐领奏写（示例 B 报了合成器主音，就叫它），排在配器里、不挨着人声
  const inst = prompt.write(withMelody(a, 67, { vocalLike: 0.2 }), { vocal: 'female' }), items = inst.prompts.suno.full.split(', ');
  assert.ok(!/(mezzo|alto|soprano) range|lead melody/.test(inst.prompts.suno.full), inst.prompts.suno.full);
  const li = items.findIndex(x => /^(synth lead|steady-pitched (instrumental )?lead line|instrumental lead line) in the mid register \(B3–G5\)$/.test(x));
  assert.ok(li > items.indexOf('female vocals') + 1, inst.prompts.suno.full);
  assert.match(inst.prompts.brief.en, /not treated as your singer: it behaves like an instrument \(voice-likeness 0\.20\)/);
  // 跨度超过两个八度：只有中位可信——声部、音域、音程、乐句都不写进 Style
  const wide = prompt.write(withMelody(a, 67, { lo: 50, hi: 85, span: 35 }), { vocal: 'female' });
  assert.ok(!/(mezzo|alto|soprano) range|stepwise|phrasing|phrases|motif|pentatonic|vibrato/.test(wide.prompts.suno.full), wide.prompts.suno.full);
  assert.match(wide.prompts.brief.en, /more than two octaves/);
  // 没选人声、选了纯音乐：只说主旋律在哪个音区，不提人声；音区按中位：54 低、55 中低、62 中、69 中高、76 高
  for (const [med, reg] of [[54, 'low'], [55, 'low-mid'], [62, 'mid'], [69, 'upper-mid'], [76, 'high']]) {
    for (const vocal of [undefined, 'instrumental']) {
      const w = prompt.write(withMelody(a, med), { vocal });
      assert.ok(w.prompts.suno.full.includes(`lead melody in the ${reg} register (${n(med - 8)}–${n(med + 12)})`), `${med} ${vocal}: ${w.prompts.suno.full}`);
      for (const t of [w.prompts.suno.full, w.prompts.suno.short, w.prompts.udio.en, w.prompts.musicful.en, w.prompts.brief.en]) assert.ok(!VOICE_WORDS.test(t.replace(/No vocals|no vocals|Melody & vocal:/g, '')), `${med} ${vocal}: ${t.match(/.{0,30}(vocals?|singer|soprano|mezzo|alto|tenor|baritone|bass range).{0,30}/i)}`);
    }
  }
  // 没有主旋律：选了人声也不写声部、音域、唱法
  for (const vocal of VOCALS) {
    const w = prompt.write(variant(a, r => { r.d.melody = Object.assign({}, r.d.melody, { present: false }); }), { vocal });
    assert.ok(!/(alto|mezzo|soprano|baritone|tenor) range|melody range|lead melody|vibrato|slides/.test(w.prompts.suno.full), `${vocal}: ${w.prompts.suno.full}`);
    assert.equal(block(w, 'melody').range, null);
  }
});

test('长度：Udio ≤ 1100、Musicful ≤ 350、升华版 ≤ 1000；三首示例的 Style 差别很大', async () => {
  await eachOutput((w, name) => {
    assert.ok(w.prompts.udio.en.length <= 1100, `${name}: udio ${w.prompts.udio.en.length}`);
    assert.ok(w.prompts.musicful.en.length <= 350, `${name}: musicful ${w.prompts.musicful.en.length}`);
    if (w.prompts.elevate) assert.ok(w.prompts.elevate.en.length <= 1000, name);
    w.structure.list.forEach(s => assert.ok(s.desc.length <= 90, `${name}: ${s.desc}`));
  });
  const sets = [];
  for (let i = 0; i < demo.DEMOS.length; i++) sets.push(new Set(prompt.write(await heard(i)).tags.map(t => t.en)));
  for (let i = 0; i < sets.length; i++) for (let j = i + 1; j < sets.length; j++) {
    const inter = [...sets[i]].filter(x => sets[j].has(x)).length, union = new Set([...sets[i], ...sets[j]]).size;
    assert.ok(inter / union < 0.5, `示例 ${i} 和 ${j} 的描述词重合了 ${Math.round(100 * inter / union)}%`);
  }
});

test('歌词框：写出乐器家族的进出和主旋律的音区变化，不提没听出的乐器', async () => {
  const a = await heard(0), w = prompt.write(a);
  const L = w.structure.list;
  // 示例 A：主歌 1 合成器主音进来，Drop 旋律升上去，桥段降下来
  assert.match(L[1].desc, /synth lead enters/);
  assert.match(L[2].desc, /melody climbs to [A-G]#?\d/);
  assert.match(L[5].desc, /melody drops to [A-G]#?\d/);
  // 钢琴没报出来：歌词框里没有钢琴
  assert.ok(!/piano|guitar/.test(w.prompts.lyrics.rich), w.prompts.lyrics.rich);
  // 合成器主音降到 0.3：歌词框里也没有它
  const off = prompt.write(withLayer(a, 'synth_lead', 0.3));
  assert.ok(!/synth lead|steady lead/.test(off.prompts.lyrics.rich), off.prompts.lyrics.rich);
});

test('矛盾检查：新的描述词互相打架也找得出来', () => {
  const { conflicts } = prompt;
  const pairs = [
    ['long fade-out ending', 'abrupt cold ending'], ['final notes ring out', 'abrupt cold ending'], ['fade-out ending', 'ends on a full chorus'],
    ['mostly stepwise melody', 'leaping melody with wide intervals'], ['syncopated phrasing', 'on-the-beat phrasing'],
    ['expressive vibrato', 'straight-toned delivery'], ['mezzo range G3–D5', 'alto range G3–D5'], ['solo piano', 'four-on-the-floor kick'],
    ['solo piano', 'sustained pads'], ['hypnotic single-loop arrangement', 'risers into the drop'], ['hypnotic single-loop arrangement', 'chorus melody soars to D5'],
    ['lo-fi, band-limited top end', 'bright, airy top end'], ['starts straight in, no intro', 'beatless intro'], ['dry, upfront mix', 'long hall reverb'],
    ['rising build into the chorus', 'rising swells into the chorus'], ['long flowing phrases', 'short, punchy phrases']
  ];
  for (const [a, b] of pairs) {
    const c = conflicts(['pop', a, '100 BPM', b]);
    assert.equal(c.length, 1, `${a} / ${b}`);
    assert.ok(c[0].why, `${a} / ${b}`);
  }
  // 不打架的：满编副歌上结束 + 余音；拱形旋律 + 级进
  assert.deepEqual(conflicts(['ends on a full chorus', 'final notes ring out', 'mostly stepwise melody', 'syncopated phrasing']), []);
  // 和测量对不上：没有主旋律却写了旋律和声部；没有鼓却写了拍手和镲
  assert.equal(conflicts(['mezzo range G3–D5', 'mostly stepwise melody'], { melody: false }).length, 2);
  assert.equal(conflicts(['handclaps on the backbeat', 'crash cymbals mark new sections'], { drums: false, sections: [] }).length, 2);
});

test('新曲风有证据门槛：失真吉他 + 鼓才是金属，钢琴独奏要听出钢琴、没有鼓', async () => {
  const outs = [];
  await eachOutput((w, name, res) => outs.push([w, name, res]));
  const a = await heard(0), b = await heard(1);
  for (const r of [drumless(a), drumless(b), withLayer(drumless(a), 'piano', 0.5), withLayer(a, 'piano', 0.9)]) outs.push([prompt.write(r), 'variant', r]);
  for (const [w, name, res] of outs) {
    const ids = (res.d.instruments.layers || []).filter(L => L.conf >= 0.65).map(L => L.id);
    const g = w.genre.primary.id;
    if (g === 'metal') assert.ok(ids.includes('distorted_guitar'), name);
    if (g === 'piano') assert.ok(ids.includes('piano') && !/\b(drums?|kick|snare|hi-hats?)\b/.test(w.prompts.suno.full), name);
    if (g === 'folk') assert.ok(!ids.includes('pad') && !ids.includes('distorted_guitar'), name);
  }
  // 示例 A 去掉鼓、只剩一个很确定的钢琴（独奏钢琴的录音：几乎没有超低频、峰值比响度高 15 dB）：钢琴独奏
  const solo = prompt.write(variant(drumless(a), r => { r.f.plr = 15; r.d.low.subShare = 0.02; r.d.instruments.layers = [{ id: 'piano', en: 'piano', zh: '钢琴', enSoft: 'struck keys', zhSoft: '击弦键盘音色', role: 'chords', conf: 0.85, share: 0.9, why: '测试 0.85', evidence: {} }]; r.d.instruments.bass = { kind: 'none', conf: 0 }; }));
  assert.equal(solo.genre.primary.id, 'piano', solo.genre.ranked.slice(0, 3).map(g => g.id + ' ' + g.score.toFixed(2)).join(' | '));
  // 同样的钢琴加上鼓：不是钢琴独奏
  const band = prompt.write(variant(a, r => { r.d.instruments.layers = [{ id: 'piano', en: 'piano', zh: '钢琴', enSoft: 'struck keys', zhSoft: '击弦键盘音色', role: 'chords', conf: 0.85, share: 0.9, why: '测试 0.85', evidence: {} }]; }));
  assert.notEqual(band.genre.primary.id, 'piano');
  // 失真吉他 0.85 + 鼓：金属在前三；拿掉失真吉他就不会是金属
  const metal = prompt.write(withLayer(a, 'distorted_guitar', 0.9));
  assert.ok(metal.genre.ranked.find(g => g.id === 'metal').score > 0, 'metal gate');
  assert.equal(prompt.write(a).genre.ranked.find(g => g.id === 'metal').score, 0);
});

// ---------- 第二轮复核修正 ----------

test('混响读数只是下限（lowerBound）：不说“短的房间混响”，只说至少有多长；下限已经是大厅级时照常写', async () => {
  const a = await heard(0);
  const rev = (cls, rt, lb) => variant(a, r => { r.d.space.reverb = { rt, class: cls, wet: 0.2, tailDb: -6, diffuse: 0.1, lowerBound: lb, conf: 0.6, why: '测试用的混响依据 ' + rt + ' 秒' + (lb ? '（真实混响可能更长）' : '') }; });
  for (const cls of ['room', 'plate']) {
    const w = prompt.write(rev(cls, cls === 'room' ? 0.44 : 1.1, true));
    const en = [w.prompts.suno.full, w.prompts.udio.en, w.prompts.brief.en, w.prompts.elevate ? w.prompts.elevate.en : ''].join(' | ');
    assert.ok(!/short room reverb|medium-length reverb|\bshort\b[^,.;]*reverb/.test(en), en.match(/.{0,40}reverb.{0,40}/g));
    assert.ok(!w.tags.some(t => t.group === 'space' && /reverb/.test(t.en)), `${cls}: 下限读数不进描述词`);
    assert.match(w.prompts.brief.en, /lower bound — at least a (room|plate)-length reverb, possibly longer/);
    assert.match(w.prompts.brief.zh, /这只是下限——至少有(房间|板式)混响那么长/);
    const sp = block(w, 'space');
    assert.ok(!/短的房间混响/.test(sp.lead + sp.stats.join()), sp.lead);
    assert.match(sp.lead, /至少是/);
    assert.ok(block(w, 'limits').body.join('').includes('只读到下限'));
  }
  // 读数完整（不是下限）：照常写“短的房间混响”
  assert.ok(prompt.write(rev('room', 0.44, false)).prompts.suno.full.includes('short room reverb'));
  // 下限已经是大厅级：长混响照样成立
  assert.ok(prompt.write(rev('hall', 2.4, true)).prompts.suno.full.includes('long hall reverb'));
});

test('升华版：“副歌更有爆发力”只给有真副歌、靠副歌推的曲风；“最后一遍升一个全音”只给流行、流行抒情、摇滚', async () => {
  const outs = [];
  await eachOutput((w, name) => outs.push([w, name]));
  const a = await heard(0);
  const flat = r => r.d.sections.forEach(s => { if (s.role === 'chorus') s.loud -= 6; });
  // 副歌和重复的 hook 不重合：“副歌”只是轮换里的标签，不建议炸开
  const noHook = prompt.write(variant(a, r => { flat(r); r.d.sections.forEach(s => { if (s.role === 'chorus') s.hook = 0; }); }));
  assert.ok(!(noHook.prompts.elevate && noHook.prompts.elevate.changes.some(c => /explosive/.test(c.en))), JSON.stringify(noHook.prompts.elevate));
  // 独奏钢琴（去掉鼓、只剩很确定的钢琴）：副歌再平也不建议“炸开”
  const solo = prompt.write(variant(drumless(a), r => {
    flat(r); r.f.plr = 15; r.d.low.subShare = 0.02;
    r.d.instruments.layers = [{ id: 'piano', en: 'piano', zh: '钢琴', enSoft: 'struck keys', zhSoft: '击弦键盘音色', role: 'chords', conf: 0.85, share: 0.9, why: '测试 0.85', evidence: {} }];
    r.d.instruments.bass = { kind: 'none', conf: 0 };
  }));
  assert.equal(solo.genre.primary.id, 'piano');
  outs.push([solo, 'solo piano'], [noHook, 'no hook'], [prompt.write(variant(a, flat)), 'flat drop']);
  for (const [w, name] of outs) {
    const ch = (w.prompts.elevate || { changes: [] }).changes, g = w.genre.primary;
    if (ch.some(c => /^explosive/.test(c.en))) assert.ok(!['score', 'chill', 'jazz'].includes(g.family) && g.id !== 'folk', `${name}: ${g.id}`);
    if (ch.some(c => /whole step/.test(c.en))) assert.ok(['pop', 'ballad', 'rock'].includes(g.id), `${name}: ${g.id}`);
  }
  // 真副歌、Drop 只比主歌响 1 dB 的舞曲：照样建议，理由里带出现次数和 hook 重合度
  const ex = prompt.write(variant(a, flat)).prompts.elevate.changes.find(c => c.en === 'explosive drop lift');
  assert.match(ex.why, /只比主歌响 1\.0 dB（Drop 出现 3 次，和重复的 hook 重合 \d+%）/);
});

test('情绪：失真吉他墙、一个和弦的 riff、调不够清晰时不按大小调写明暗，只按能量和音色说', async () => {
  const a = await heard(0), b = await heard(1);
  const VALENCE = /^(uplifting|hopeful|euphoric|energetic|tender|warm|melancholic|introspective|dark|moody|nocturnal|feel-good|chill|mellow)$/;
  // 这些词现在只在内部算（见 moodOf），不进任何输出；规则本身照旧
  const moods = r => moodOf(r).map(t => t.en);
  // 失真吉他很确定（金属 / 硬摇滚的门槛）：厚重、凶猛这类词，依据里说 power chord 读不出大小调
  for (const base of [a, b]) {
    const r = withLayer(base, 'distorted_guitar', 0.9);
    const m = moods(r);
    assert.ok(!m.some(x => VALENCE.test(x)), m.join(', '));
    assert.ok(m.includes('heavy') || m.includes('brooding'), m.join(', '));
    assert.ok(moodOf(r).some(t => /power chord/.test(t.why)));
  }
  // 和声几乎不动（一个和弦的 techno）：说“催眠”，不说欢腾
  const still = variant(a, r => { r.d.chords.changesPerBar = 0.08; r.d.key.tonicShare = 0.95; });
  assert.ok(moods(still).includes('hypnotic') && !moods(still).some(x => VALENCE.test(x)), moods(still).join(', '));
  assert.match(moodOf(still).find(t => t.en === 'hypnotic').why, /每小节只换 0\.08 次/);
  // 调性清晰度 0.55：大小调靠不住
  const vague = variant(b, r => { r.d.key.clarity = 0.55; });
  assert.ok(!moods(vague).some(x => VALENCE.test(x)), moods(vague).join(', '));
  // 调清楚、和声在动、没有失真吉他：照常按大小调写（示例 B 是 D 大调的慢歌）
  assert.ok(moods(b).some(x => VALENCE.test(x)), moods(b).join(', '));
});

test('情绪词不进任何输出：按大小调和能量推出来的 dark / uplifting / tender 这类词放在哪首歌上都成立，Style、Udio、Musicful、制作人描述、完整描述里都不写', async () => {
  let seen = 0;
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const res = await heard(i), words = moodOf(res);
    assert.ok(words.length, `${demo.DEMOS[i].name}: 内部应该还是算得出情绪词`);
    for (const vocal of VOCALS) {
      const w = prompt.write(res, { vocal }), P = w.prompts, name = `${demo.DEMOS[i].name} / ${vocal || '不写人声'}`;
      assert.ok(!w.tags.some(t => t.group === 'mood'), `${name}: 依据表里不该有情绪词`);
      assert.ok(!w.findings.some(r => words.some(m => r.tag === m.en)), `${name}: 结论表里不该有情绪词`);
      const style = P.suno.full.split(', ').concat(P.suno.short.split(', '), P.elevate ? P.elevate.en.split(', ') : []);
      for (const m of words) {
        seen++;
        assert.ok(!style.includes(m.en), `${name}: Style 里有 ${m.en}`);
        // 以前的写法：制作人描述 “The feel is dark and driving.”、Udio “A dark, driving … track”、Musicful “Dark pop”、完整描述 “Mood: dark”
        const head = new RegExp('^(An? )?' + m.en + '\\b', 'i');
        assert.ok(!head.test(P.udio.en) && !head.test(P.musicful.en), `${name}: ${P.udio.en.slice(0, 60)} | ${P.musicful.en.slice(0, 40)}`);
        assert.ok(!P.musicful.zh.startsWith(m.zh) && !P.udio.zh.startsWith('一首' + m.zh), `${name}: ${P.musicful.zh.slice(0, 30)}`);
      }
      assert.doesNotMatch(P.producer.en, /The feel is/, name);
      assert.doesNotMatch(P.brief.en, /\bMood: /, name);
      assert.doesNotMatch(P.brief.zh, /情绪：/, name);
    }
  }
  assert.ok(seen > 0);
});

test('男女对唱：这条线当成两个人共用的人声线，完整描述不再说“没有当成你选的人声”，和 Style 一致', async () => {
  const b = await heard(1);
  const w = prompt.write(withMelody(b, 67), { vocal: 'duet' });
  assert.ok(w.prompts.suno.full.includes('male and female duet vocals, melody range B3–G5'), w.prompts.suno.full);
  for (const t of [w.prompts.brief.en, w.prompts.brief.zh, blockText(w, 'melody')]) assert.ok(!/not treated as your singer|没有当成你选的人声|对不上/.test(t), t);
  assert.match(w.prompts.brief.en, /both voices share this one line, so only the combined range is given/);
  assert.match(w.prompts.brief.zh, /两个声部混在一条线里，只报整体音域/);
  assert.match(w.prompts.brief.en, /The sung line spans B3–G5/);
  // 对唱但这条线像乐器：和单人一样当器乐领奏写，完整描述说清楚
  const inst = prompt.write(withMelody(b, 67, { vocalLike: 0.1 }), { vocal: 'duet' });
  assert.ok(!/melody range/.test(inst.prompts.suno.full), inst.prompts.suno.full);
  assert.match(inst.prompts.brief.en, /not treated as your singer: it behaves like an instrument/);
});

test('选了人声、主旋律是远高于人声音域的合成器：Style 里的“冲到某音”都带乐器名，不挨着人声，歌词框也不写成人声的旋律', async () => {
  const a = await heard(0);
  for (const vocal of ['female', 'male', 'duet']) {
    const w = prompt.write(a, { vocal }), full = w.prompts.suno.full, items = full.split(', ');
    const vi = items.indexOf(prompt.VOCALS[vocal].en);
    // 人声后面紧跟的那条不能是旋律的音域或“冲到”
    assert.ok(!/register|soars to|jumps up|range [A-G]/.test(items[vi + 1] || ''), `${vocal}: ${items[vi + 1]}`);
    // 这条线最高到 A7，远高于人声能唱到的 E6：每一条“冲到 / 抬高”都得带乐器名
    for (const ph of items.filter(x => /soars to|jumps up an octave|climbs higher/.test(x))) assert.ok(/\b(synth lead|lead line|instrumental|piano melody)\b/.test(ph), `${vocal}: ${ph}`);
    assert.ok(/synth lead soars to A7 in the drop/.test(full), full);
    assert.ok(!/melody climbs to A7/.test(w.prompts.lyrics.rich) && /lead line climbs to A7/.test(w.prompts.lyrics.rich), w.prompts.lyrics.rich);
    // 合成器主音的名字并进了带音域的那一条，不再单写一遍
    assert.ok(!items.includes('synth lead'), full);
    assert.ok(w.prompts.musicful.en.includes('synth lead'), w.prompts.musicful.en);
  }
  // 没选人声：照旧说“主旋律”，歌词框说 melody
  const none = prompt.write(a);
  assert.ok(/lead melody in the high register \(A5–A7\)/.test(none.prompts.suno.full) && /drop melody soars to A7/.test(none.prompts.suno.full), none.prompts.suno.full);
  assert.match(none.prompts.lyrics.rich, /melody climbs to A7/);
});

// ---------- 复核（第二轮）：措辞跟着测量走、几处说法统一 ----------

test('没有鼓组时，分声部声场里不叫“鼓的高频”，叫“起音瞬态”', async () => {
  const a = await heard(1);
  const withW = r => { r.d.space.width = { harm: 0.3, perc: 0.4, lead: null }; };
  const dl = prompt.write(variant(drumless(a), withW));
  assert.ok(!/drum highs/.test(dl.prompts.brief.en), dl.prompts.brief.en);
  assert.match(dl.prompts.brief.en, /attack transients above 4 kHz 40% side/);
  assert.match(dl.prompts.brief.zh, /起音瞬态为主的瞬间 4 kHz 以上侧声道占 40%/);
  assert.ok(!/打击乐为主的瞬间/.test(blockText(dl, 'space')), blockText(dl, 'space'));
  // 有鼓组：照旧
  const dr = prompt.write(variant(a, withW));
  assert.match(dr.prompts.brief.en, /drum highs 40% side/);
});

test('舞曲的 Style 里副歌一律叫 drop，别的曲风一律叫 chorus，两种叫法不混在一份提示词里', async () => {
  const outs = [];
  await eachOutput((w, name) => outs.push([w, name]));
  const a = await heard(0);
  // 同一份测量换成非舞曲（流行）：抬升照样写，只是叫 chorus
  const pop = prompt.write(variant(a, r => { r.d.pattern.fourOnFloor = false; r.d.songPattern && (r.d.songPattern.fourOnFloor = false); r.d.sections.forEach(s => { if (s.pattern) s.pattern.fourOnFloor = false; }); }));
  outs.push([pop, 'A 去掉四踩']);
  let edm = 0, other = 0;
  for (const [w, name] of outs) {
    const P = w.prompts, isEdm = w.genre.primary.family === 'edm';
    const all = [P.suno.full, P.suno.short, P.elevate ? P.elevate.en : ''].join(', ');
    if (isEdm) { edm++; assert.ok(!/\bchorus/i.test(all), `${name}: ${all}`); }
    else { other++; assert.ok(!/\bdrops?\b/i.test(all), `${name}: ${all}`); }
  }
  assert.ok(edm && other, edm + ' / ' + other);
  const A = outs[0][0];
  assert.ok(A.prompts.suno.full.includes('hard-hitting drop'), A.prompts.suno.full);
  assert.match(A.tags.find(t => t.en === 'hard-hitting drop').why, /^Drop 比主歌响 \d/);
});

test('鼓很晚才进来：Style、歌词框、编曲块用同一个“有没有鼓”的门槛；低频同时进来就一起说', async () => {
  const a = await heard(0);
  // 主歌的鼓活跃度 0.3（读得出鼓型，但不到 0.35）：歌词框写“no drums”，Style 也得写鼓从第一段 Drop 才进来
  const late = (lo) => variant(a, r => r.d.sections.forEach(s => { if (s.role === 'verse') { s.drums = 0.3; if (lo != null) s.bands.lo = lo; } }));
  const w = prompt.write(late());
  assert.ok(w.prompts.suno.full.includes('drums enter at the first drop'), w.prompts.suno.full);
  assert.match(w.prompts.lyrics.rich, /\[Verse 1: no drums/);
  assert.match(block(w, 'arrangement').lead, /鼓在 0:19 进来/);
  assert.match(w.tags.find(t => /^drums enter/.test(t.en)).why, /之前的 2 段都没有鼓（鼓活跃度最高 0\.30，不到 0\.35）/);
  // 主歌也没有低频：鼓和低频一起进来
  const wb = prompt.write(late(-20));
  const t = wb.tags.find(x => /^drums and bass enter at the first drop$/.test(x.en));
  assert.ok(t, wb.prompts.suno.full);
  assert.equal(t.zh, '鼓和低频从第一段 Drop 才进来');
  assert.match(t.why, /35–150 Hz 也都比全曲中位低 20 dB 以上；这一段回到 \+1\.0 dB/);
  assert.deepEqual(prompt.conflicts(wb.prompts.suno.full.split(', '), { drums: true, sections: wb.structure.list.map(() => ({})) }).filter(c => /drums and bass/.test(c.a + c.b)), []);
  // 鼓第一段就进来（或只有前奏没鼓）：不写
  assert.ok(!/drums (and bass )?enter at the first/.test(prompt.write(a).prompts.suno.full));
});

test('持续音为主：“饱满的铺底”“以持续音为主”这类泛化的质感词不再写，量到的 Pad 直接叫出名字；钢琴独奏说延音踏板的余响', async () => {
  const b = await heard(1);
  const soft = r => { r.d.texture.perc = 0.15; };
  const GENERIC_TEXTURE = /lush sustained textures|mostly sustained tones/;
  // 示例本来就有 Pad：Style 里写的是量到的那件乐器，不是“饱满的铺底”；打击成分的占比在完整描述里有数
  const pad = prompt.write(variant(b, soft));
  assert.ok(!GENERIC_TEXTURE.test(texts(pad).join('\n')), pad.prompts.suno.full);
  assert.ok(pad.prompts.suno.full.includes('sustained pads'), pad.prompts.suno.full);
  assert.match(pad.prompts.brief.en, /Texture: 15% of the energy is percussive/);
  // 钢琴独奏：没有 Pad，不说铺底
  const solo = prompt.write(variant(drumless(b), r => {
    soft(r); r.d.low.subShare = 0.02;
    r.d.instruments.layers = [{ id: 'piano', en: 'piano', zh: '钢琴', enSoft: 'struck keys', zhSoft: '击弦键盘音色', role: 'chords', conf: 0.8, share: 0.9, why: '测试 0.8', evidence: {} }];
    r.d.instruments.bass = { kind: 'none', conf: 0 };
  }));
  assert.ok(!GENERIC_TEXTURE.test(solo.prompts.suno.full) && solo.prompts.suno.full.includes('sustain-pedal resonance'), solo.prompts.suno.full);
  assert.ok(!/铺底/.test(blockText(solo, 'sound')), blockText(solo, 'sound'));
  // 什么家族都没报出来：不编乐器，也不拿泛化的质感词凑数
  const bare = prompt.write(variant(b, r => { soft(r); r.d.instruments.layers = []; }));
  assert.ok(!/sustain-pedal|sustained pads/.test(bare.prompts.suno.full) && !GENERIC_TEXTURE.test(texts(bare).join('\n')), bare.prompts.suno.full);
  assert.equal(prompt.conflicts(['sustain-pedal resonance', 'punchy percussive mix']).length, 1);
  assert.equal(prompt.conflicts(['sustain-pedal resonance'], { layers: [] }).length, 1);
});

test('乐句长短按小节算：2.8 秒在慢歌里还不到一小节，不叫长线条', async () => {
  const b = await heard(1);
  const ph = (phrase, phraseBars) => prompt.write(withMelody(b, 67, { phrase, phraseBars }), { vocal: 'female' }).prompts.suno.full;
  assert.ok(!/long flowing phrases|short, punchy phrases/.test(ph(2.8, 0.7)), ph(2.8, 0.7));
  assert.ok(ph(4.2, 1.6).includes('long flowing phrases'), ph(4.2, 1.6));
  assert.ok(!ph(2.2, 1.6).includes('long flowing phrases'), '1.6 小节但只有 2.2 秒：不算长');
  assert.ok(ph(0.8, 0.3).includes('short, punchy phrases'), ph(0.8, 0.3));
  assert.ok(!/short, punchy phrases/.test(ph(1.3, 0.5)), '0.5 小节但 1.3 秒：不算短促');
  const w = prompt.write(withMelody(b, 67, { phrase: 4.2, phraseBars: 1.6 }), { vocal: 'female' });
  // 依据还是那句带数字的话，后面跟着证据的范围和置信度
  assert.equal(w.tags.find(t => t.en === 'long flowing phrases').why, '乐句中位 4.2 秒（约 1.6 小节）；证据：全曲；置信度中（0.55，整曲）');
});

test('和弦节奏：四分之三以上的小节有两个和弦才说“一小节两个和弦”，一半到四分之三说“一到两个”', async () => {
  const a = await heard(0);
  const hr = bars => prompt.write(variant(a, r => r.d.sections.forEach(s => { if (s.role === 'chorus') { s.chords = bars.map(b => b.slice()); s.chordRepeats = 2; s.chordCover = 1; } })));
  const half = hr([['Am', 'F'], ['C'], ['Am', 'F'], ['C']]);
  assert.ok(half.prompts.suno.full.includes('one or two chords per bar') && !/\btwo chords per bar/.test(half.prompts.suno.full.replace('one or two chords per bar', '')), half.prompts.suno.full);
  assert.match(half.tags.find(t => t.en === 'one or two chords per bar').why, /50% 的小节有两个和弦（Am F \| C \| Am F \| C）/);
  const most = hr([['Am', 'F'], ['C', 'G'], ['Am', 'F'], ['C']]);
  assert.ok(most.prompts.suno.full.includes('two chords per bar') && !most.prompts.suno.full.includes('one or two'), most.prompts.suno.full);
  assert.equal(prompt.conflicts(['static one-chord harmony', 'one or two chords per bar']).length, 1);
});

test('收尾只有一种说法：歌词框最后一段和 Style 的收尾词来自同一个分类（淡出 / 余音 / 硬切）', async () => {
  const b = await heard(1);
  const end = (kind, slope) => prompt.write(variant(b, r => {
    r.d.space.ending = { kind, sec: kind === 'fade' ? 9 : 2.5, why: '测试用的收尾依据 2.5 秒' };
    const L = r.d.sections[r.d.sections.length - 1]; L.slope = slope;
  }));
  const lastTag = w => { const l = w.prompts.lyrics.rich.split('\n'); return l[l.length - 2]; };
  const ring = end('ringout', -12);
  assert.ok(ring.prompts.suno.full.includes('final notes ring out'), ring.prompts.suno.full);
  assert.match(lastTag(ring), /dies down, last notes ring out\]$/);
  assert.ok(!/fades/.test(ring.prompts.lyrics.rich), ring.prompts.lyrics.rich);
  assert.equal(ring.tags.find(t => t.en === 'final notes ring out').zh, '尾音自然收掉');
  assert.match(ring.structure.list[ring.structure.list.length - 1].descZh, /渐弱，尾音自然收掉$/);
  const fade = end('fade', -12);
  assert.ok(fade.prompts.suno.full.includes('long fade-out ending'), fade.prompts.suno.full);
  assert.match(lastTag(fade), /fades out\]$/);
  const cold = end('cold', 0);
  assert.ok(cold.prompts.suno.full.includes('abrupt cold ending'), cold.prompts.suno.full);
  assert.match(lastTag(cold), /stops cold\]$/);
  // 没量到收尾：段内往下掉 10 dB 以上才说渐弱，Style 用同一条规则
  const none = prompt.write(variant(b, r => { r.d.space.ending = null; r.d.sections[r.d.sections.length - 1].slope = -12; }));
  assert.match(lastTag(none), /fades away\]$/);
  assert.ok(none.prompts.suno.full.includes('ending that fades away'), none.prompts.suno.full);
});

test('鼓在、但鼓型读不清：鼓型图的读屏说明（summary）和正文一字不差', async () => {
  const a = await heard(0);
  const loose = r => {
    r.d.texture.perc = 0.5;
    for (const p of [r.d.pattern, r.d.songPattern].filter(Boolean)) Object.assign(p, { fourOnFloor: false, backbeat: false, halfTime: false, dembow: false });
  };
  const w = prompt.write(variant(a, loose)), d = block(w, 'drums');
  assert.equal(d.lead, '鼓在，但图形读不清');
  assert.ok(d.grid, '鼓在就给参考用的鼓型图');
  assert.equal(d.summary, '底鼓、军鼓、踩镲都没有落在一个固定的图形上');
  assert.ok(d.body.some(t => t.includes(d.summary)), d.body.join(''));
  assert.ok(w.prompts.suno.full.includes('dense, pounding drums'), w.prompts.suno.full);
});

test('段落名只有一套：other 也叫“间奏”，英文句子里不印内部的 pre / other，几处别扭的中文改掉', async () => {
  assert.equal(prompt.ROLE_ZH.other, '间奏');
  const a = await heard(0), b = await heard(1);
  // 把示例 B 的间奏改成认不出的段落（other）、示例 A 的第二段主歌改成预副歌
  const other = prompt.write(variant(b, r => r.d.sections.forEach(s => { if (s.role === 'interlude') s.role = 'other'; })));
  const pre = prompt.write(variant(a, r => { r.d.sections.filter(s => s.role === 'verse')[1].role = 'pre'; }), { vocal: 'female' });
  const outs = [[other, 'other'], [pre, 'pre']];
  await eachOutput((w, name) => outs.push([w, name]));
  for (const [w, name] of outs) {
    const all = texts(w).join('\n');
    assert.ok(!/过渡段|导歌|常滑上去|抽掉鼓的抽空段|最后一个音让它自然消失|高位男高音/.test(all), `${name}: ${all.match(/.{0,20}(过渡段|导歌|常滑上去|抽掉鼓的抽空段|最后一个音让它自然消失|高位男高音).{0,20}/)}`);
    for (const t of [w.prompts.brief.en, w.prompts.udio.en]) {
      assert.ok(!/\d:\d\d (pre|other)\b|\((pre|other)[,)]|into the (pre|other)\)/.test(t), `${name}: ${t.match(/.{0,30}\b(pre|other)\b.{0,10}/)}`);
      assert.ok(!/ and more\b/.test(t), `${name}: 要说清还有几段`);
      assert.ok(!/\b1 bars\b/.test(t), name);
    }
  }
  // 表单块、编曲块、歌词框说的是同一个名字
  assert.match(blockText(other, 'form'), /间奏/);
  assert.ok(other.structure.list.some(x => x.tag === 'Interlude' && x.zh === '间奏'));
  // 舞曲：完整描述里的 pre 叫 build
  assert.ok(!/pre-chorus/.test(pre.prompts.brief.en) || pre.genre.primary.family !== 'edm', pre.prompts.brief.en);
});

test('音名按调号统一拼法：升号调只用 ♯、降号调只用 ♭；Suno 那几段只用 # / b，中文和完整描述只用 ♯ / ♭', async () => {
  const N = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
  // 把示例 B（D 大调）整体移调：listen 的和弦名、调名都是中性拼法（C♯、E♭、A♭ 混着用）
  const transpose = (res, k) => variant(res, r => {
    const t = (r.d.key.tonic + k + 12) % 12, mode = r.d.key.mode;
    r.d.key = Object.assign({}, r.d.key, { tonic: t, name: N[t] + (mode === 'major' ? ' 大调' : ' 小调'), en: N[t].replace('♯', '#').replace('♭', 'b') + ' ' + mode });
    const sh = c => { const m = /^([A-G][♯♭]?)(m?)$/.exec(c); return m ? N[(N.indexOf(m[1]) + k + 12) % 12] + m[2] : c; };
    r.d.sections.forEach(s => {
      s.chords = (s.chords || []).map(b => b.map(sh));
      const L = s.arr && s.arr.lead; if (L) ['lo', 'hi', 'median'].forEach(x => { if (Number.isFinite(L[x])) L[x] += k; });
    });
    const m = r.d.melody; ['lo', 'hi', 'median', 'min', 'max'].forEach(x => { if (Number.isFinite(m[x])) m[x] += k; });
    if (m.peak) m.peak.midi += k;
  });
  const base = await heard(1);
  for (const [k, flat] of [[-1, false], [1, true]]) {
    for (const vocal of [undefined, 'female']) {
      const res = transpose(base, k), w = prompt.write(res, { vocal }), P = w.prompts, key = res.d.key.name;
      const suno = [P.suno.full, P.suno.short, P.udio.en, P.musicful.en, P.lyrics.bare, P.lyrics.rich].concat(P.elevate ? [P.elevate.en] : [], w.tags.map(t => t.en));
      const uni = [P.suno.zh, P.suno.shortZh, P.udio.zh, P.musicful.zh, w.quick, P.brief.en, P.brief.zh].concat(P.elevate ? [P.elevate.zh] : [], w.vocalHint ? [w.vocalHint] : [],
        w.tags.flatMap(t => [t.zh, t.why]), w.structure.list.map(s => s.descZh || ''), w.blocks.flatMap(b => [b.lead, ...b.body, ...b.stats.flat(), b.summary || '']));
      const tag = `${key} / ${vocal || '不写人声'}`;
      // Suno 那几段：没有 ♯ / ♭（罗马数字也写成 bVII），音名、和弦名、调名全是 # / b
      suno.forEach(s => assert.ok(!/[♯♭]/.test(s), `${tag}: ${s}`));
      // 中文、完整描述：没有 C# / Ab 这种写法
      uni.forEach(s => assert.ok(!/\b[A-G](#|b(\d|m?(?![A-Za-z])))/.test(s), `${tag}: ${s}`));
      // 一首歌里只有一种变化音：升号调里没有降号音名，降号调里没有升号音名
      const wrong = flat ? /[A-G](♯|#)/ : /[A-G]♭|\b[A-G]b(\d|m?(?![A-Za-z]))/;
      suno.concat(uni).forEach(s => assert.ok(!wrong.test(s), `${tag}: ${s}`));
      const right = flat ? /\b[A-G]b\d/ : /\b[A-G]#\d/;
      assert.ok(right.test(P.suno.full), `${tag}: ${P.suno.full}`);
      assert.ok((flat ? /[A-G]♭\d/ : /[A-G]♯\d/).test(blockText(w, 'melody')), tag);
      // 音域图的刻度和文字用同一套拼法
      assert.deepEqual(block(w, 'melody').range.notes, flat ? ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'] : ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'], tag);
      assert.equal(block(w, 'melody').range.flat, flat, tag);
      // 和弦名也跟着调走：C♯ 大调里 listen 给的 A♭ 写成 G♯，E♭ 大调里的 C♯ 写成 D♭
      const hb = blockText(w, 'harmony');
      if (flat) assert.ok(/A♭|B♭|E♭/.test(hb) && !/C♯|G♯/.test(hb), hb); else assert.ok(/G♯|A♯|D♯/.test(hb) && !/A♭|B♭|E♭/.test(hb), hb);
    }
  }
  // 白键调：G 大调用升号，F 大调、C 大调、A 小调、D 小调用降号，E 小调用升号
  const spellOf = (tonic, mode) => prompt._internals.noteName(61, 1, { tonic, mode });
  assert.deepEqual([[7, 'major'], [5, 'major'], [0, 'major'], [9, 'minor'], [2, 'minor'], [4, 'minor'], [1, 'major'], [3, 'minor']].map(([t, m]) => spellOf(t, m)),
    ['C♯4', 'D♭4', 'D♭4', 'D♭4', 'D♭4', 'C♯4', 'C♯4', 'D♭4']);
  // 写完还原：write 之外的 noteName 仍是 listen 的中性拼法
  assert.equal(prompt._internals.noteName(68, 1), 'A♭4');
});

// ---------- 终审修正：跨度不合理时不报合成器主音、人声提示和描述词同一套门槛 ----------

test('主旋律跨度超过两个八度：合成器主音（从这条线的音高稳定度、颤音认的）也不报，人声提示不说颤音、滑音、音高很稳', async () => {
  const b = await heard(1);
  const lead = /synth lead|steady-pitched/i, leadZh = /合成器主音|音高很平/;
  const flat = { vibrato: { share: 0.05, rate: null, extent: null }, glide: 0.05, steady: 0.9 };
  // 对照：跨度合理（20 个半音）时示例 B 照常报合成器主音
  const ok = prompt.write(withMelody(b, 67, Object.assign({ vocalLike: 0.2 }, flat)), { vocal: 'female' });
  assert.ok(lead.test(ok.prompts.suno.full), ok.prompts.suno.full);
  assert.match(ok.vocalHint, /音高很稳/);
  for (const vocal of VOCALS) {
    const w = prompt.write(withMelody(b, 67, Object.assign({ lo: 50, hi: 77, span: 27, vocalLike: 0.2 }, flat)), { vocal });
    const P = w.prompts, name = vocal || '不写人声';
    for (const t of [P.suno.full, P.suno.short, P.udio.en, P.musicful.en, P.lyrics.rich, P.brief.en].concat(P.elevate ? [P.elevate.en] : [], w.tags.map(t => t.en))) assert.ok(!lead.test(t), `${name}: ${t.match(/.{0,40}(synth lead|steady-pitched).{0,40}/i)}`);
    for (const t of [P.suno.zh, P.udio.zh, P.musicful.zh, P.brief.zh, w.vocalHint]) assert.ok(!leadZh.test(t), `${name}: ${t}`);
    assert.ok(!block(w, 'arrangement').grid.rows.some(r => r.id === 'synth_lead'), name);
    // 配器块交代为什么不报
    assert.match(blockText(w, 'instruments'), /合成器主音（置信度 0\.73）是按主旋律的音高稳定度和颤音认的，但量到的主旋律跨 27 个半音/);
    // 人声提示：只给中位，不说颤音、滑音、音高很稳
    assert.match(w.vocalHint, /^主旋律中位 [A-G][♯♭]?4（音域读数混进了别的声部）：/);
    assert.ok(!/颤音|滑音|音高很稳/.test(w.vocalHint), w.vocalHint);
  }
});

test('人声提示和描述词用同一个判断（lineRole）：像人声 ≥ 0.5 才说“像人声”，跨度不合理就是“说不准”', async () => {
  const b = await heard(1);
  const hintOf = over => prompt.write(withMelody(b, 67, over)).vocalHint;
  // 0.52：描述词把它当人声写（女中音音域），提示也说像人声，不说“可能是乐器”
  const w = prompt.write(withMelody(b, 67, { vocalLike: 0.52 }), { vocal: 'female' });
  assert.ok(/female vocals, mezzo range/.test(w.prompts.suno.full), w.prompts.suno.full);
  assert.match(hintOf({ vocalLike: 0.52 }), /：像人声（男女我分不出，你来选）$/);
  assert.match(hintOf({ vocalLike: 0.45 }), /：可能是人声，也可能是乐器（你来选）$/);
  assert.match(hintOf({ vocalLike: 0.3 }), /：更像乐器在走旋律/);
  // 高低两头超出人声能唱到的 C2–E6：描述词当乐器写，提示也说像乐器
  assert.match(hintOf({ vocalLike: 0.9, lo: 76, hi: 95, median: 84, span: 19 }), /：更像乐器在走旋律/);
  // 跨度 29 个半音、像人声 0.9：描述词按“说不准”处理，提示也不说“像人声”，也不说颤音、滑音
  const wide = hintOf({ vocalLike: 0.9, lo: 50, hi: 79, span: 29 });
  assert.match(wide, /：可能是人声，也可能是乐器（你来选）$/);
  assert.ok(!/颤音|滑音/.test(wide), wide);
  // 没选人声时旋律块里的结论也是这一套：0.52 说像人声，0.45 说说不准，唱不到的高音区说像乐器
  const melOf = over => blockText(prompt.write(withMelody(b, 67, over)), 'melody');
  assert.match(melOf({ vocalLike: 0.52 }), /像人声的程度 0\.52（[^）]*）：像人声。/);
  assert.match(melOf({ vocalLike: 0.45 }), /像人声的程度 0\.45（[^）]*）：可能是人声，也可能是乐器。/);
  assert.match(melOf({ vocalLike: 0.9, lo: 76, hi: 95, median: 84, span: 19 }), /像人声的程度 0\.90（[^）]*）：更像乐器。/);
});

test('升华版的“副歌旋律抬上去”按 lineRole：乐器线叫它的名字、放进 lead 那一格；说不准是谁的线不建议；主歌、副歌的旋律各要 8 小节以上', async () => {
  const a = await heard(0);
  // 示例 A 的 Drop 旋律压到主歌下面（主歌中位 B5，Drop 改成 B♭5）
  const low = r => r.d.sections.forEach(s => { if (s.role === 'chorus' && s.arr && s.arr.lead) { s.arr.lead.median = 82; s.arr.lead.hi = 84; } });
  const melCh = w => (w.prompts.elevate ? w.prompts.elevate.changes : []).filter(c => /lifted above the verse|wider (melodic )?range/.test(c.en));
  // 没选人声：照常说 Drop 旋律
  const none = prompt.write(variant(a, low));
  assert.deepEqual(melCh(none).map(c => c.en), ['drop melody lifted above the verse']);
  assert.match(melCh(none)[0].why, /主歌 16 小节、Drop 24 小节有旋律/);
  // 选了女声，这条线高到 A7、是合成器：改的是合成器主音，不挨着人声，也不说 drop melody
  for (const vocal of ['female', 'male', 'duet']) {
    const w = prompt.write(variant(a, low), { vocal }), E = w.prompts.elevate;
    assert.deepEqual(melCh(w).map(c => c.en), ['synth lead lifted above the verse in the drop'], vocal);
    const items = E.en.split(', '), vi = items.indexOf(prompt.VOCALS[vocal].en);
    assert.ok(!/melody|lifted/.test(items[vi + 1]), `${vocal}: ${items[vi + 1]}`);
    assert.ok(items.indexOf('synth lead lifted above the verse in the drop') > items.indexOf('four-on-the-floor kick'), E.en);
    assert.ok(!/drop melody lifted/.test(E.en), E.en);
  }
  // 像人声 0.45（说不准是人声还是乐器）：不建议抬旋律
  const unsure = prompt.write(variant(withMelody(a, 67, { vocalLike: 0.45 }), low), { vocal: 'female' });
  assert.equal(melCh(unsure).length, 0, JSON.stringify(unsure.prompts.elevate));
  // 主歌里有旋律的只剩 4 小节：中位说明不了什么，不建议
  const short = prompt.write(variant(a, r => { low(r); const vs = r.d.sections.filter(s => s.role === 'verse'); vs[0].bars = 4; vs[1].arr.lead.voiced = 0.05; }));
  assert.equal(melCh(short).length, 0, JSON.stringify(short.prompts.elevate));
});

test('“副歌抬高一个八度”只给能算到人声头上的线：像人声说不准（0.4–0.5）时不写，男女音域对不上但像人声时照写', async () => {
  const b = await heard(1);
  const full = (vl, vocal) => prompt.write(withMelody(b, 67, { vocalLike: vl }), { vocal }).prompts.suno.full;
  assert.ok(full(0.85, 'female').includes('female vocals, mezzo range') && full(0.85, 'female').includes('chorus melody jumps up an octave'), full(0.85, 'female'));
  for (const vocal of ['female', 'male', 'duet']) {
    const w = prompt.write(withMelody(b, 67, { vocalLike: 0.45 }), { vocal });
    for (const t of [w.prompts.suno.full, w.prompts.suno.short, w.prompts.udio.en, w.prompts.musicful.en]) assert.ok(!/jumps up an octave|low verses|climbs higher|soars to/.test(t), `${vocal}: ${t}`);
  }
  // 男声、中位 G4 对不上男声音域，但这条线像人声（0.85）：相对的高低照写
  assert.ok(full(0.85, 'male').includes('chorus melody jumps up an octave'), full(0.85, 'male'));
});

test('Style 里写了“冲到”某音，前面印的音域就写到那个音；长的器乐领奏线名字只写一次', async () => {
  const toMidi = s => { const m = /^([A-G])([#b]?)(-?\d)$/.exec(s); return { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1]] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0) + 12 * (+m[3] + 1); };
  const check = (w, name) => {
    const full = w.prompts.suno.full, s = /soars to ([A-G][#b]?-?\d)/.exec(full);
    if (!s) return 0;
    const r = /(?:\(|range )([A-G][#b]?-?\d)–([A-G][#b]?-?\d)\)?/.exec(full);
    assert.ok(r, `${name}: ${full}`);
    assert.ok(toMidi(r[2]) >= toMidi(s[1]), `${name}: 音域 ${r[1]}–${r[2]}，却冲到 ${s[1]}`);
    return 1;
  };
  let n = 0;
  await eachOutput((w, name) => { n += check(w, name); });
  assert.ok(n >= 4, n);
  // 示例 B：95% 分位是 C♯7，Drop 里最高的长音是 D7：音域写到 D7，依据里说清楚
  const b = prompt.write(await heard(1));
  assert.ok(b.prompts.suno.full.includes('lead melody in the high register (B4–D7)') && b.prompts.suno.full.includes('chorus melody soars to D7'), b.prompts.suno.full);
  assert.match(b.tags.find(t => /^lead melody in the/.test(t.en)).why, /上沿写到副歌里最高的长音 D7（比 95% 分位高 1 个半音）/);
  // 没有合成器主音的器乐领奏线：全名只出现一次，后面说 the lead line
  const a = await heard(0);
  const plain = prompt.write(variant(a, r => { r.d.instruments.layers = r.d.instruments.layers.filter(L => L.id !== 'synth_lead'); }), { vocal: 'female' });
  const full = plain.prompts.suno.full;
  assert.equal(full.split('instrumental lead line').length - 1, 1, full);
  assert.ok(full.includes('the lead line soars to A7 in the drop'), full);
  assert.ok(plain.prompts.suno.zh.includes('这条领奏线在 Drop 冲到 A7'), plain.prompts.suno.zh);
});

test('一半以上的和弦不在调里：歌词框、一句话结论、和声块的标题都不写这组和弦的级数，和声块照实报并说明只当参考', async () => {
  const a = await heard(0);
  // 示例 A 在 A 小调：主歌换成 C♯–F♯（两个大三和弦都不在 A 小调里）
  const out = [['C#'], ['F#'], ['C#'], ['F#']];
  const verseOut = prompt.write(variant(a, r => r.d.sections.forEach(s => { if (s.role === 'verse') s.chords = out; })));
  for (const line of verseOut.prompts.lyrics.rich.split('\n').filter(l => /^\[Verse/.test(l))) assert.ok(!/C#|F#|Db|Gb/.test(line), line);
  assert.ok(!/verse progression|C#–F#|Db–Gb/.test(verseOut.prompts.suno.full), verseOut.prompts.suno.full);
  const hb = blockText(verseOut, 'harmony');
  assert.match(hb, /主歌：(C♯ – F♯|D♭ – G♭)（[^）]*）。这一段里原样循环了 \d+ 次。但这几个和弦大多不在 A 小调里（在调里的只占 0%），调和和弦总有一头读偏了：上面的级数只当参考/);
  assert.match(blockText(verseOut, 'arrangement'), /和弦 (C♯–F♯|D♭–G♭)（大多不在调里，只当参考）/);
  // 副歌还在调里：一句话结论和和声块标题说的是副歌那组
  assert.match(verseOut.quick, /Drop 主段和弦 [^。]*。$|副歌和弦 [^。]*。$/);
  assert.ok(!/主歌和弦/.test(verseOut.quick), verseOut.quick);
  // 每一段都不在调里：标题只写调，一句话结论不说和弦
  const allOut = prompt.write(variant(a, r => r.d.sections.forEach(s => { s.chords = out; })));
  assert.equal(block(allOut, 'harmony').lead, 'A 小调');
  assert.ok(!/和弦/.test(allOut.quick), allOut.quick);
  assert.ok(!/C#–F#|Db–Gb/.test(allOut.prompts.lyrics.rich), allOut.prompts.lyrics.rich);
});

test('最高的长音落在段落结尾、和下一段开头印成同一个整秒时，写成“主歌 2 末尾（精确到 0.1 秒）”；分段上沿高过全曲音域时照实说', async () => {
  const b = await heard(1);
  const s3 = b.d.sections[3];
  assert.equal(s3.role, 'verse');
  // 最高的长音在第二段主歌结束前 0.3 秒；副歌的上沿比全曲的 95% 分位高 5 个半音
  const r = variant(withMelody(b, 67, { peak: { midi: 79, t: s3.end - 0.3, section: 3 } }), x => { x.d.sections.forEach(s => { if (s.arr && s.arr.lead && s.arr.lead.hi > 79) s.arr.lead.hi = 79; }); const L = x.d.sections[4].arr.lead; L.hi = 84; L.median = 70; });
  const tenth = t => { const v = Math.round(t * 10) / 10, m = Math.floor(v / 60), s = v - m * 60; return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1); };
  for (const vocal of [undefined, 'female']) {
    const w = prompt.write(r, { vocal }), mel = w.prompts.brief.parts.find(p => p.id === 'melody');
    assert.ok(mel.en.includes(`Highest held note: G5 at the end of verse 2 (${tenth(s3.end - 0.3)}, right before the chorus at ${tenth(b.d.sections[4].start)})`), mel.en);
    assert.ok(mel.zh.includes(`最高的长音是主歌 2 末尾（${tenth(s3.end - 0.3)}，紧接着 ${tenth(b.d.sections[4].start)} 进副歌）的 G5`), mel.zh);
    assert.ok(blockText(w, 'melody').includes('最高的长音是主歌 2 末尾'), blockText(w, 'melody'));
    // 副歌的上沿 C6 高过全曲的 G5：说清楚分段上沿是各段自己的 95% 分位
    assert.match(mel.en, /Section edges are each section’s own 95th percentile: the chorus’s C6 lies above the whole-song 95th percentile \(G5\)/);
    assert.match(mel.zh, /副歌的 C6 高过全曲的 95% 分位 G5，这些高音放到整首里占不到 5% 的旋律时值/);
    if (vocal) assert.match(mel.en, /the voice type is read from the whole-song range/);
  }
  // 离段尾远的最高音：照旧写整秒时间和段落名
  const mid = prompt.write(withMelody(b, 67, { peak: { midi: 79, t: s3.start + 3, section: 3 } }));
  assert.ok(mid.prompts.brief.en.includes('Highest held note: G5 at ' + Math.floor((s3.start + 3) / 60) + ':'), mid.prompts.brief.en);
  assert.match(mid.prompts.brief.en, /Highest held note: G5 at \d:\d\d \(verse 2\)\./);
});

test('舞曲的歌通篇把副歌叫 Drop：一句话结论、段落、鼓型、编曲、和声、能量图、曲风依据、空间块都不混着叫副歌', async () => {
  const a = await heard(0);
  // 加一处接 Drop 的上扬音效：空间块里的“接 …”也要跟着叫
  const w = prompt.write(variant(a, r => {
    const k = r.d.sections.findIndex(s => s.role === 'chorus'), c = r.d.sections[k];
    r.d.space = Object.assign({}, r.d.space, { risers: [{ t0: c.start - 3.8, t1: c.start, section: k, rise: 12, bodyRise: 3, bars: 2, noise: 0.3 }] });
  }));
  assert.equal(w.genre.ranked[0].family, 'edm');
  assert.match(w.quick, /Drop 比主歌响/);
  assert.ok(!/副歌/.test(w.quick), w.quick);
  for (const id of ['form', 'drums', 'arrangement', 'harmony', 'genre', 'space']) assert.ok(!/副歌/.test(blockText(w, id)), id + '：' + blockText(w, id));
  assert.match(blockText(w, 'space'), /接 Drop/);
  assert.ok(block(w, 'form').stats.some(s => /^Drop ?抬升$/.test(s[0])), JSON.stringify(block(w, 'form').stats));
  assert.ok(block(w, 'arrangement').grid.sections.some(s => s.label === 'Drop 主段 1'), JSON.stringify(block(w, 'arrangement').grid.sections.map(s => s.label)));
  assert.ok(!/副歌/.test(w.tags.find(t => t.group === 'genre').why), w.tags.find(t => t.group === 'genre').why);
  // 不是舞曲：照旧叫副歌
  const b = prompt.write(await heard(1));
  assert.notEqual(b.genre.ranked[0].family, 'edm');
  assert.match(b.quick, /副歌比主歌响/);
  assert.match(blockText(b, 'form'), /副歌/);
  assert.ok(!/Drop/.test(blockText(b, 'form') + blockText(b, 'drums')), blockText(b, 'drums'));
});

test('鼓型块拿来比的那两段和全曲平均的抬升差得多时，说清楚比的是哪两段、平均是多少，不和“段落与能量”打架', async () => {
  const a = await heard(0);
  // 主歌换成副歌的鼓型，第一段主歌和第一段副歌一样响，第二段主歌轻 10 dB：平均抬升约 5 dB，这一对只差 0.3 dB
  const make = quiet => variant(a, r => {
    const S = r.d.sections, c = S.find(s => s.role === 'chorus');
    S.forEach((s, i) => { if (s.role === 'verse') { s.pattern = structuredClone(c.pattern); s.drums = c.drums; s.loud = c.loud - 0.3 - (quiet && i > 2 ? 10 : 0); } });
  });
  const w = prompt.write(make(true));
  const lift = Number((block(w, 'form').lead.match(/比主歌响 ([\d.]+) dB/) || [])[1]);
  assert.ok(lift >= 4, block(w, 'form').lead);
  const dr = blockText(w, 'drums');
  assert.match(dr, /主歌（0:04 起）和 ?Drop（0:19 起）用的是同一套鼓型，这两段的响度也差不多（相差 0\.3 dB）/);
  const avg = Number((dr.match(/按所有主歌和 ?Drop 平均，Drop 比主歌响 ([\d.]+) dB/) || [])[1]);
  assert.equal(avg, lift, dr);
  assert.match(dr, /差在别的几段主歌更轻/);
  // 两段的差和平均一致：不多说
  const same = prompt.write(make(false));
  assert.ok(!/平均/.test(blockText(same, 'drums')), blockText(same, 'drums'));
  assert.match(blockText(same, 'drums'), /用的是同一套鼓型，这两段的响度也差不多/);
});

test('Musicful 的中文开头：曲风前面的修饰词和曲风之间加“的”（爵士味的流行，不是“爵士味流行”）；没有修饰词就直接以曲风开头', async () => {
  // 情绪词不再写了，曲风前面剩下的修饰词只有量出来的“爵士味”
  let plain = 0;
  await eachOutput(w => {
    const zh = w.prompts.musicful.zh, g = w.genre.primary.zh.replace(/（.*$/, '');
    if (w.tags.some(t => t.en === 'jazzy')) return;
    assert.ok(zh.startsWith(g), zh);
    assert.ok(w.prompts.musicful.en.toLowerCase().startsWith(w.genre.primary.en.toLowerCase()), w.prompts.musicful.en);
    plain++;
  });
  assert.ok(plain > 0);
  const jazzy = prompt.write(variant(await heard(1), r => { r.d.chords.seventh = 0.6; }));
  const g = jazzy.genre.primary.zh.replace(/（.*$/, ''), zh = jazzy.prompts.musicful.zh;
  assert.ok(zh.startsWith('爵士味的' + g) || zh.startsWith('爵士味的 ' + g), zh);
  assert.match(jazzy.prompts.musicful.en, /^Jazzy /);
  assert.match(jazzy.prompts.udio.zh, /^一首爵士味的/);
});

test('“爵士味”只给爵士 / 酒廊、R&B 一路的歌或一半以上带七音的歌，而且不和“七和弦色彩”一起写', async () => {
  const b = await heard(1);
  const style = w => [w.prompts.suno.full, w.prompts.udio.en, w.prompts.musicful.en].join(' || ');
  // 流行歌，四成和弦带七音：只说七和弦色彩
  const some = prompt.write(variant(b, r => { r.d.chords.seventh = 0.4; }));
  assert.equal(some.genre.primary.family, 'pop');
  assert.ok(!/jazzy/.test(style(some)), style(some));
  assert.match(some.prompts.suno.full, /seventh-chord colour/);
  // 一半以上带七音：说爵士味，不再重复七和弦色彩
  const most = prompt.write(variant(b, r => { r.d.chords.seventh = 0.6; }));
  assert.match(most.prompts.suno.full, /jazzy/);
  assert.ok(!/seventh-chord colour/.test(style(most)), style(most));
  assert.match(most.tags.find(t => t.en === 'jazzy').why, /60% 的和弦带七音（一半以上）/);
  assert.ok(prompt.conflicts(['jazzy', 'seventh-chord colour']).length > 0);
  // 它是量出来的和声色彩，不是情绪词：归在和声里，结论那一句带着数字，制作人描述和 Style 说的是同一件事
  assert.equal(most.tags.find(t => t.en === 'jazzy').group, 'harmony');
  const row = most.findings.find(r => r.tag === 'jazzy');
  assert.equal(row.area, 'harmony');
  assert.match(row.claimEn, /60% of the chords carry a seventh/);
  assert.ok(most.prompts.producer.en.includes(row.claimEn), most.prompts.producer.en);
});

test('不认识的人声选项（空串、none、拼错的值）当作不写人声，不会报错', async () => {
  for (let i = 0; i < demo.DEMOS.length; i++) {
    const res = await heard(i);
    const plain = prompt.write(res, {});
    for (const vocal of ['', 'none', 'Female', 'alto']) {
      const w = prompt.write(res, { vocal });
      assert.equal(w.prompts.suno.full, plain.prompts.suno.full, `${demo.DEMOS[i].name} / ${JSON.stringify(vocal)}`);
      assert.equal(w.prompts.brief.en, plain.prompts.brief.en);
    }
  }
});

// 用另一种速度、调和段长做交叉验证。输入只有测量，不传音频文件名、歌词或作者。
async function bandMix() {
  const r = structuredClone(await heard(1)), { d, f } = r;
  const [intro, verse, pre, , chorus, outro] = d.sections;
  d.tempo.bpm = 152;
  f.lufs = -10; f.lra = 3.8; f.onsetRate = 3.9;
  d.pattern = d.songPattern = verse.pattern;
  d.low.subShare = 0.13; d.texture.perc = 0.39;
  d.chords.loop = {
    chords: ['D', 'A/C♯', 'Bm', 'G'], lengths: [2, 2, 2, 2], bass: ['D', 'C♯', 'B', 'G'],
    bars: 8, repeats: 4, cover: 0.91, confidence: 0.85, descending: true
  };
  pre.role = 'pre';
  chorus.pattern = structuredClone(verse.pattern);
  const last = structuredClone(chorus);
  last.pattern.kickHits.push(8);
  last.pattern.grid.kick[8] = 0.94;
  d.sections = [intro, verse, pre, chorus, last, outro];
  let b = 0;
  const art = [];
  for (const s of d.sections) {
    s.b0 = b; b += s.bars; s.b1 = b;
    s.start = s.b0 * 240 / 152; s.end = s.b1 * 240 / 152;
    s.arr.width = s.role === 'chorus' ? 0.25 : 0.06;
    s.arr.act = { distorted_guitar: 1 };
    art.push(...Array(s.bars).fill(s === intro ? 'muted' : s.role === 'chorus' ? 'open' : null));
  }
  f.duration = outro.end;
  d.instruments.layers = [{
    id: 'distorted_guitar', en: 'distorted electric guitars', zh: '失真电吉他',
    conf: 0.73, why: '前奏有 8 小节短闷音', share: 0.8, role: 'riff',
    evidence: { mutedRiff: true, articulation: art, mutedBars: 8, openBars: 12 }
  }];
  d.instruments.bass = { kind: 'none' };
  d.melody = { present: false, voiced: 0.37, phrasing: {
    verse: { high: 59, short: 0.8, side: 0.16 }, chorus: { high: 64, short: 0.6, side: 0.72 },
    rhythmic: true, lift: true, layered: true, preTail: { first: 0.12, last: 0.55, section: 2 }
  } };
  d.space.ending = { kind: 'ringout', fastStop: true, sec: 1.8, why: '末击后 0.25 秒电平掉了 20 dB' };
  return r;
}

test('制作人描述按照实测写出转位、奏法、分段叠层以及末轮鼓型，所有卡片用同一组证据', async () => {
  const r = await bandMix();
  const out = prompt.write(r), p = out.prompts, en = p.producer.en;
  for (const part of [/pop rock/i, /pop-punk/, /152 BPM/, /4\/4/, /D major/, /8-bar D–A\/C#–Bm–G/, /descending/,
    /palm-muted/, /power chords/, /pre-chorus/, /higher chorus hook/, /extra kick on beat 3/, /sharp stop/i]) assert.match(en, part);
  assert.doesNotMatch(en, /duet|vocals|Mandarin|rapper|singing|hard rock|aggressive|beatless|undefined|NaN/i);
  // 描述按组分行：标题行、和声、旋律、编曲、鼓、段落；没选人声、也没有分轨，旋律那一行不挂在“人声”名下
  assert.deepEqual(en.split('\n').slice(1).map(l => l.split(' — ')[0]), ['Harmony', 'Melody', 'Arrangement', 'Drums', 'Form']);
  // 主歌的鼓型是完整的（鼓活跃度 0.95），只是副歌更密：不说“鼓到副歌才满起来”
  assert.doesNotMatch(en + p.suno.full, /full strength|full drums hold back/);
  // 描述里的每一句都对得上结论表里的一条（中、高置信度）
  const claims = out.findings.filter(r => r.inPrompts).map(r => r.claimEn);
  for (const c of ['The chorus is 7.5 dB louder than the verses.', 'The 8-bar intro (0:00–0:13) has no drums and no low end; the drums enter at 0:13 (verse).']) {
    assert.ok(en.includes(c) && claims.includes(c), c + '\n' + en);
  }
  assert.match(p.producer.zh, /D–A\/C♯–Bm–G/);
  assert.equal(out.structure.list.filter(s => s.tag === 'Chorus').length, 2);
  assert.match(p.lyrics.rich, /Chorus 2: .*extra kick on 3/);
  assert.match(p.suno.full, /D–A\/C#–Bm–G/);
  assert.doesNotMatch(p.brief.en, /No steady loop|No steady lead line/);
  assert.deepEqual(block(out, 'harmony').progressions[0].roman, ['I', 'V⁶', 'vi', 'IV']);
  assert.ok(out.tags.every(t => !t.zh.includes('，')));
  assert.deepEqual(prompt.write(r), out);
});

test('弱证据不外推，调性不稳、自由速度及转调时不套用跨段和声', async () => {
  const original = await bandMix();
  for (const change of [r => r.d.key.clarity = 0.2, r => r.d.tempo.free = true,
    r => r.d.sections[3].key = { tonic: 10, mode: 'major', name: 'B♭ 大调', clarity: 0.9 },
    r => r.d.chords.loop.confidence = 0.2, r => r.d.chords.loop.repeats = 1]) {
    const p = prompt.write(variant(original, change)).prompts;
    for (const t of [p.producer.en, p.suno.full, p.udio.en]) assert.doesNotMatch(t, /A\/C#/);
  }
  const p = prompt.write(variant(original, r => {
    r.d.melody.phrasing = null; r.d.instruments.layers = [];
    r.d.sections[4].pattern = r.d.sections[3].pattern;
    r.d.sections.forEach(s => s.arr.width = null);
  })).prompts;
  assert.doesNotMatch(p.producer.en, /pop-punk|muted|overdriven|layers|higher hook|extra kick|wider/);
});

test('制作人描述与 Suno 都区分选择与测量，未选、纯音乐、未知选项不会夹带人声细节', async () => {
  const res = await bandMix();
  const voiceDetails = { language: 'mandarin', tone: 'grainy', delivery: 'melodicRap', layers: 'doubled', adlibs: 'english' };
  const out = prompt.write(res, { vocal: 'male', voiceDetails });
  const p = out.prompts;
  for (const t of [p.producer.en, p.suno.full, p.udio.en, p.brief.en]) {
    for (const part of [/Mandarin/, /male vocals/i, /melodic rap/i, /grainy/, /doubled/, /English ad-libs/]) assert.match(t, part);
    assert.doesNotMatch(t, /duet|female/i);
  }
  assert.equal(out.tags.filter(t => t.user).length, 6);
  assert.ok(p.suno.full.length <= 1000 && p.suno.short.length <= 200 && p.udio.en.length <= 1100);
  assert.ok(out.tags.filter(t => t.user).every(t => t.why.includes('你选')));
  for (const vocal of [undefined, 'instrumental', 'unknown', 'constructor']) {
    assert.deepEqual(prompt.write(res, { vocal, voiceDetails }), prompt.write(res, { vocal }));
  }
  assert.deepEqual(prompt.write(res, { vocal: 'male', voiceDetails: { tone: 'unknown', language: '<input>' } }),
    prompt.write(res, { vocal: 'male' }));
});

// 改速度、调、段长与动机位置。仅向文案层提供分析字段，音频检测另有波形用例。
async function electronicMix() {
  const r = structuredClone(await heard(1)), { d, f } = r;
  const [intro, verse, pre, , hook, outro] = d.sections;
  Object.assign(d.tempo, { bpm: 139, reliable: true, drift: 0.0002 });
  Object.assign(f, { lra: 4, plr: 10, lufs: -9, pulse: 0.75 });
  d.low.subShare = 0.32; d.texture.perc = 0.28;
  d.chords.loop = { chords: ['Bm', 'G', 'D', 'A'], bass: ['B', 'G', 'D', 'A'], lengths: [1, 1, 1, 1],
    bars: 4, repeats: 8, confidence: 0.84, cover: 0.91 };
  const beat = structuredClone(verse.pattern);
  Object.assign(beat, { fourOnFloor: true, backbeat: true, halfTime: false, dembow: false, hatDiv: 8,
    kickHits: [0, 4, 8, 12], snareHits: [4, 12], offbeatHats: false });
  beat.grid.kick = Array.from({length: 16}, (_, i) => i % 4 ? 0 : 1);
  d.pattern = d.songPattern = beat;
  d.sections = [];
  let bar = 0;
  function part(src, role, bars, drums) {
    const s = structuredClone(src);
    Object.assign(s, { role, bars, b0: bar, b1: bar + bars, start: bar * 240 / 139, end: (bar + bars) * 240 / 139,
      drums: drums ? 0.95 : 0.09, pattern: drums ? beat : null, key: null });
    s.arr.act = {}; s.arr.lead = { median: 63, voiced: 0.8 };
    s.bands = { lo: role === 'outro' ? -19 : 0, md: 0, hi: 0 };
    d.sections.push(s); bar += bars;
    return s;
  }
  part(intro, 'intro', 4, false);
  const matches = [];
  for (let i = 0; i < 2; i++) {
    part(verse, 'verse', 12, true);
    part(pre, 'breakdown', 4, false);
    const drop = part(hook, 'chorus', 8, true);
    matches.push({ a: 0, b: drop.b0, score: 0.72 });
  }
  f.duration = part(outro, 'outro', 2, false).end;
  const perBar = Array.from({length: bar}, (_, b) => b < 4 || matches.some(m => b >= m.b && b < m.b + 6) ? 1 : 0);
  d.instruments.layers = [];
  d.instruments.chip = { conf: 0.81, why: '短音奇次谐波高 13 dB', perBar, matches };
  d.melody.context = { mixed: true, fast: { time: 55, duration: 0.14, concentration: 0.79 },
    singalong: { time: 80, side: 0.71, bars: 4, repeats: 3 } };
  d.space.ending = { kind: 'ringout', shortTail: true, sec: 1.1, tailSec: 0.4, why: '末音衰减 0.4 秒' };
  return r;
}

test('电子流行：速度带以外也用主鼓重入、动机回归和循环和声判断，跨格式不再互相否定', async () => {
  const r = await electronicMix();
  const w = prompt.write(r, { vocal: 'male' }), p = w.prompts;
  assert.equal(w.genre.primary.id, 'dancepop');
  for (const text of [p.producer.en, p.suno.full, p.udio.en, p.brief.en]) {
    for (const word of [/2010s-style dance-pop/i, /139 BPM/, /four-on-the-floor/, /8-bit/, /Bm–G–D–A/]) assert.match(text, word);
    assert.doesNotMatch(text, /cinematic|beatless|no drum pattern|no instrument family|instrumental lead line|alto range|tenor range|cold ending|undefined|NaN/i);
  }
  assert.match(p.producer.en, /Opening synth hook reprised in the drops\./);
  assert.match(p.producer.en, /Short decay on the final note\./);
  assert.match(p.producer.zh, /合成器动机/);
  // 动机在哪两处回来，写在这条结论的证据里（两次 Drop 的开头）
  const hook = w.findings.find(r => r.tag === 'opening synth hook reprised in the drops');
  assert.deepEqual(hook.evidence.map(e => Math.round(e.t0)), w.structure.list.filter(x => x.tag === 'Drop').map(x => Math.round(x.start)));
  assert.match(p.lyrics.rich, /opening synth hook returns/);
  assert.match(blockText(w, 'instruments'), /13 dB/);
  assert.doesNotMatch(blockText(w, 'tempo'), /量化过|跟着节拍器|程序化鼓/);
  assert.doesNotMatch(p.brief.en, /locked to the grid|1[.]00 chord changes/);
  assert.ok(w.tags.every(t => t.why && !t.zh.includes('，')));
  // 绝对响度只在完整描述里按读数写（“loud modern master”这类泛化的母带形容词不再写）；整体调低 10 dB，曲风、乐句和编曲完全一致
  const quiet = prompt.write(variant(r, t => t.f.lufs -= 10), { vocal: 'male' });
  for (const t of [p.producer.en, p.suno.full, quiet.prompts.producer.en, quiet.prompts.suno.full]) assert.doesNotMatch(t, /loud modern master/i);
  assert.equal(quiet.prompts.producer.en, p.producer.en);
  assert.match(p.brief.en, /−9\.0 LUFS integrated/);
  assert.match(quiet.prompts.brief.en, /−19\.0 LUFS integrated/);
});

test('方波音色、旋律重现、风格类比各有门槛；混合主线不替歌手定音域', async () => {
  const r = await electronicMix();
  const plain = prompt.write(r);
  assert.doesNotMatch(plain.prompts.producer.en, /vocals|Mandarin|rap verses|singing/i);
  const v = prompt.write(r, { vocal: 'male', voiceDetails: { language: 'mandarinEnglish', delivery: 'singAndRap', layers: 'unison' } });
  assert.match(v.prompts.producer.en, /Mandarin and English.*rhythmic rap.*unison/);
  assert.equal(v.tags.filter(t => t.user).length, 4);
  const inst = prompt.write(r, { vocal: 'instrumental' });
  assert.doesNotMatch(inst.prompts.producer.en, /vocal|speech|chant|singing/i);
  assert.match(inst.prompts.producer.en, /^Instrumental throughout \(your choice\)\.$/m);
  assert.match(inst.prompts.producer.zh, /^全曲为纯音乐（你选的）。$/m);
  assert.doesNotMatch(blockText(inst, 'melody'), /近口语|齐唱|说唱|人数/);
  assert.match(blockText(inst, 'melody'), /短促的重复音/);
  for (const change of [
    x => x.d.instruments.chip.conf = 0.41, x => x.d.instruments.chip.matches = [],
    x => x.d.instruments.chip.matches.forEach(m => m.score = 0.31),
    x => x.d.instruments.chip.perBar.fill(0), x => x.d.tempo.free = true
  ]) {
    const w = prompt.write(variant(r, change));
    assert.doesNotMatch(w.prompts.producer.en, /2010s|opening synth hook returns/i);
    assert.doesNotMatch(w.prompts.suno.full, /opening synth hook reprised/);
  }
  const weak = prompt.write(variant(r, x => x.d.instruments.chip.conf = 0.29));
  assert.doesNotMatch(weak.prompts.producer.en, /8-bit|square-wave/);
  const noBreak = prompt.write(variant(r, x => x.d.sections.forEach(s => s.drums = 1)));
  assert.doesNotMatch(noBreak.prompts.producer.en, /2010s|kick drops out/);
});

test('稳定脉冲与无鼓分开：最响段未分类时先看全曲，两者都不清楚时保留不确定性', async () => {
  const r = await electronicMix();
  const p = { ...r.d.pattern, fourOnFloor: false, backbeat: false };
  r.d.pattern = p;
  assert.match(prompt.write(r).prompts.producer.en, /four-on-the-floor/);
  r.d.songPattern = p;
  const w = prompt.write(r);
  assert.notEqual(w.genre.primary.id, 'cinematic');
  assert.match(w.prompts.producer.en, /^Drums — The pulse is steady, though the exact drum pattern is unclear\.$/m);
  // 这句是一条中等置信度的结论：证据是全曲，测量值里有拍点稳定度
  const pulse = w.findings.find(x => x.id === 'rhythm.groove');
  assert.equal(pulse.level, 'medium');
  assert.ok(pulse.measureList.some(m => m.label === '拍点稳定度'), JSON.stringify(pulse.measureList));
  assert.doesNotMatch(w.prompts.suno.full, /beatless|four-on-the-floor/);
  assert.doesNotMatch(w.quick, /没有固定的鼓型|推进靠持续的和声/);
});

test('慢歌的情绪：67 BPM、起音稀的抒情歌，母带压到 −8 LUFS、副歌进了鼓也不说成昂扬或欢腾；真在动的歌照旧按能量走', async () => {
  const b = await heard(1);
  // 情绪词现在只在内部算（见 moodOf），不进任何输出；能量档位的规则照旧
  const moods = r => moodOf(r);
  const at = (bpm, on, lufs) => variant(b, r => {
    Object.assign(r.d.tempo, { bpm, oneBpm: bpm, gridBpm: bpm, range: [bpm - 0.1, bpm + 0.1] });
    r.f.bpm = bpm; r.f.onsetRate = on; r.f.lufs = lufs;
  });
  const LIFTED = /^(uplifting|hopeful|euphoric|energetic|feel-good|groovy|driving|anthemic)$/, CALM = /^(tender|warm|chill|mellow)$/;
  const names = w => moods(w).map(t => t.en);
  const ballad = moods(at(67, 2.1, -8));
  assert.ok(ballad.length && ballad.every(t => !LIFTED.test(t.en)) && CALM.test(ballad[0].en), ballad.map(t => t.en).join(', '));
  assert.match(ballad[0].why, /67 BPM 的慢歌，每秒 2\.1 个起音；鼓组和 −8\.0 LUFS 的母带让声音更满，不让它更快/);
  // 慢，但起音很密（每秒 3.5 个）：不封顶，照常按能量算
  assert.ok(names(at(67, 3.5, -8)).some(x => LIFTED.test(x)), names(at(67, 3.5, -8)).join(', '));
  // 同样的母带和起音，速度是 120：中高能量，不说温柔
  assert.ok(names(at(120, 2.1, -8)).some(x => LIFTED.test(x)), names(at(120, 2.1, -8)).join(', '));
});

test('制作人描述里鼓什么时候进来，按每段量到的鼓说：主歌没鼓就不说“前奏之后鼓进来”', async () => {
  const b = await heard(1);
  const producer = w => w.prompts.producer;
  // 示例 B：只有前奏没鼓。那一句带着前奏的起止时间、小节数和鼓进来的时间
  const plain = prompt.write(b);
  assert.ok(producer(plain).en.includes('The 8-bar intro (0:00–0:21) has no drums and no low end; the drums enter at 0:21 (verse 1).'), producer(plain).en);
  assert.ok(producer(plain).zh.includes('前奏（0:00–0:21，8 小节）没有鼓，也没有低频；鼓在 0:21（主歌 1）进来。'), producer(plain).zh);
  // 主歌的鼓型是完整的，副歌只是更密：不另说“鼓到副歌才满起来”
  assert.doesNotMatch(producer(plain).en + plain.prompts.suno.full, /full strength|full drums (with [^,]+ )?hold back/);
  // 两段主歌和间奏的鼓活跃度都不到 0.35：鼓到副歌才进来，前面 8 + 12 + 4 + 8 小节都没有鼓
  const w = prompt.write(variant(b, r => r.d.sections.forEach(s => { if (s.role !== 'chorus') s.drums = Math.min(s.drums, 0.2); })));
  const p = producer(w);
  assert.ok(!/the drums enter at 0:21|after an? \d+-bar intro/.test(p.en), p.en);
  assert.ok(p.en.includes('The 8-bar intro (0:00–0:21) has no drums and no low end.'), p.en);
  assert.ok(p.en.includes('The drums hold back until the chorus at 1:23, 32 bars in.'), p.en);
  assert.ok(p.zh.includes('鼓一直等到 1:23 的副歌才进来（前面 32 小节没有鼓）。'), p.zh);
  // 示例 A：主歌只有一层轻的鼓（鼓活跃度 0.38），Drop 才满起来（0.99）——两个时间都照实写，不把 0:04 说成“鼓进来”
  const a = prompt.write(await heard(0)), pa = producer(a);
  assert.ok(pa.en.includes('a lighter drum part comes in at 0:04 (verse 1)'), pa.en);
  assert.match(pa.en, /The drums reach full strength at 0:19 \(drop 1, drum activity 0\.99\); in every earlier section the drum activity stays at or below 0\.38/);
  const entry = a.findings.find(x => x.id === 'rhythm.entry');
  assert.deepEqual(entry.evidence.map(e => Math.round(e.t0)), [19, 4]);
  // 十六分踩镲也是 0:19 才进来的（主歌没有这一层）：和“鼓满起来”是同一个时间点，并成一个词，时间线上也只留一项
  assert.ok(a.prompts.suno.full.includes('full drums with 16th-note hi-hats hold back until 0:19'), a.prompts.suno.full);
  assert.ok(!/full drums hold back until/.test(a.prompts.suno.full), a.prompts.suno.full);
  const hats = a.findings.find(x => x.id === 'rhythm.hats');
  assert.match(hats.claimEn, /^The 16th-note hi-hats come in late: no steady hat layer until 0:19 \(bar 11\), although the drums start at 0:04;/);
  assert.equal(pa.en.split('full drums with 16th-note hi-hats 0:19').length, 2, pa.en);
});
