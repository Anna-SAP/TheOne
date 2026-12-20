'use strict';
// 人声画像（js/vocalprofile.js）：类目和控件类型、你的选择怎么校验、自动测量和你的选择怎么合成一份、
// 矛盾只提示不拦、短语从词表来、按预算取舍、预设只存特质。和整条流程接起来的用例在 evidence.test.js 里。

const test = require('node:test');
const assert = require('node:assert/strict');
const vp = require('../js/vocalprofile.js');

const CJK = /[一-龥]/;
const field = id => vp.BY_ID[id];
// 一条自动测量的值（auto() 的输出形状）
const auto = (value, confidence, more) => Object.assign({ value, confidence, level: vp.levelOf(confidence), text: '读数', source: 'vocal-stem', evidence: [{ t0: 1, t1: 2, zh: '证据' }], measures: { share: 0.3 }, from: ['vocal.x'] }, more);

test('十二个类目按顺序排，控件按性质分：多选标签、滑杆、三档、音高，不是一排单选下拉', () => {
  assert.deepEqual(vp.SCHEMA.map(c => c.label), ['声部与音区', '发声与共鸣', '音色质地', '气息与咬字', '唱法与技巧', '力度与动态', '情绪与人格', '叠唱与和声', '即兴与插句', '制作与空间', '段落差异', '说唱专项']);
  const ids = vp.FIELDS.map(f => f.id);
  assert.equal(new Set(ids).size, ids.length, '项目 id 唯一');
  for (const f of vp.FIELDS) {
    assert.ok(['single', 'multi', 'level', 'note'].includes(f.type), f.id);
    if (f.type === 'note') continue;
    assert.equal(new Set(f.choices.map(c => c.id)).size, f.choices.length, f.id);
    for (const c of f.choices) assert.ok(c.zh && c.en && !CJK.test(c.en) && CJK.test(c.zhTag), `${f.id}/${c.id}`);
  }
  // 质地、唱法、情绪、叠法、插句、共鸣、技巧、特殊处理、flow：多选
  for (const id of ['texture', 'delivery', 'emotion', 'stack', 'adlibs', 'resonance', 'ornaments', 'fx', 'flow', 'harmonySections']) assert.equal(field(id).type, 'multi', id);
  // 连续量：滑杆（四档）或三档
  for (const id of ['breathiness', 'vibrato', 'reverb']) { assert.equal(field(id).type, 'level', id); assert.equal(field(id).control, 'slider', id); assert.equal(field(id).choices.length, 4, id); }
  for (const id of ['power', 'diction', 'sibilance', 'mic', 'tuning', 'compression', 'width', 'age', 'rhyme']) { assert.equal(field(id).type, 'level', id); assert.equal(field(id).choices.length, 3, id); }
  for (const id of vp.NOTE_FIELDS) assert.equal(field(id).type, 'note', id);
  // 要求里点名的选项都在
  assert.deepEqual(field('voiceType').choices.map(c => c.zh), ['女高音', '女中音', '女低音', '男高音', '男中音', '男低音', '童声', '合唱']);
  assert.deepEqual(field('texture').choices.map(c => c.zh), ['明亮', '温暖', '清澈', '砂感', '沙哑', '颗粒感', '丝滑', '金属感', '木质感', '空灵', '厚重', '纤细']);
  assert.deepEqual(field('breathiness').choices.map(c => c.zh), ['无', '轻', '中', '重']);
  assert.deepEqual(field('vibrato').choices.map(c => c.zh), ['无', '轻', '明显', '宽幅']);
  assert.deepEqual(field('reverb').choices.map(c => c.zh), ['干', '小房间', '大厅', '长尾']);
  // 段落差异：主歌、副歌各有唱法 / 力度 / 叠唱，选项和全曲的同一张表
  for (const part of ['verse', 'chorus']) for (const k of ['delivery', 'power', 'stack']) {
    const f = field(part + '.' + k);
    assert.equal(f.base, k);
    assert.deepEqual(f.choices.map(c => c.id), field(k).choices.map(c => c.id));
  }
  // 说唱专项单独标着：检测到说唱才出现
  assert.deepEqual(vp.SCHEMA.filter(c => c.rapOnly).map(c => c.id), ['rap']);
  // 测不准的（情绪、人格、口音、麦克风距离、音高修正…）不标“量得到”：自动测量不会去填
  for (const id of ['emotion', 'age', 'accent', 'language', 'mic', 'tuning', 'compression', 'delay', 'diction', 'phrasing', 'power', 'resonance', 'flow']) assert.ok(!field(id).measurable, id);
  for (const id of ['lowNote', 'highNote', 'vibrato', 'breathiness', 'width', 'reverb']) assert.ok(field(id).measurable, id);
});

test('你的选择：只认词表里的项目和取值；空串 / 空数组是“这一项不写”，没有这个键是“按自动测量”', () => {
  assert.deepEqual(vp.clean(null), {});
  assert.deepEqual(vp.clean('x'), {});
  assert.deepEqual(vp.clean([1]), {});
  assert.deepEqual(vp.clean({ texture: ['warm', 'nope', 'bright', 'warm'], vibrato: 'light', breathiness: '', stack: [], voiceType: 'robot', emotion: 'intimate', highNote: 72.4, lowNote: 500, coreLow: '', junk: 1, constructor: 'x' }),
    { coreLow: '', highNote: 72, texture: ['bright', 'warm'], breathiness: '', vibrato: 'light', stack: [] }, '多选按词表的先后排、去重；不认得的丢掉');
  assert.ok(vp.isEmpty(vp.clean({ nope: 1 })) && !vp.isEmpty({ vibrato: '' }));
  // 原型上的键不算
  assert.deepEqual(vp.clean(Object.create({ vibrato: 'light' })), {});
});

test('旧版的五个单选换算成画像：语言照搬，音色拆成质地 / 气声 / 共鸣，唱法和叠唱变多选', () => {
  assert.deepEqual(vp.migrate({ language: 'mandarin', delivery: 'singAndRap', tone: 'nasal', layers: 'harmony', adlibs: 'sung' }),
    { resonance: ['nasal'], texture: ['bright'], language: 'mandarin', delivery: ['sung', 'rap'], stack: ['multi'], adlibs: ['sung'] });
  assert.deepEqual(vp.migrate({ tone: 'breathy', delivery: 'melodicRap', layers: 'doubled', adlibs: 'english' }), { breathiness: 'medium', delivery: ['melodicRap'], stack: ['doubled'], adlibs: ['english'] });
  assert.deepEqual(vp.migrate({ tone: 'grainy' }), { texture: ['bright', 'grainy'] });
  assert.deepEqual(vp.migrate({ tone: 'unknown', language: '<input>', nope: 'x', delivery: 5 }), {});
  assert.deepEqual(vp.migrate(null), {});
});

test('自动测量和你的选择合成一份：你选的为准；读数在常见范围里或置信度低的照实预填，但不写进提示词', () => {
  const A = {
    vibrato: auto('light', 0.7), breathiness: auto('light', 0.65, { plain: true }), register: auto('flip', 0.45), reverb: auto('hall', 0.8),
    texture: { parts: [auto('bright', 0.7), auto('clear', 0.4)] }, width: auto('centered', 0.85)
  };
  let R = vp.resolve(A, {}, {});
  const F = R.fields;
  assert.deepEqual([F.vibrato.origin, F.vibrato.value, F.vibrato.written], ['auto', 'light', true]);
  assert.deepEqual([F.breathiness.origin, F.breathiness.value, F.breathiness.written], ['auto', 'light', false], '常见范围：预填但不写');
  assert.deepEqual([F.register.origin, F.register.value, F.register.written], ['auto', 'flip', false], '低置信度：预填但不写');
  assert.deepEqual(F.texture.value, ['bright', 'clear']);
  assert.deepEqual(F.texture.parts.map(p => p.written), [true, false], '多选里一个值一个值地看');
  // 测不准的那些：没有测量就是空的，不猜
  for (const id of ['emotion', 'age', 'accent', 'mic', 'tuning', 'language']) assert.equal(R.fields[id].origin, 'none', id);
  const by = id => R.entries.find(e => e.id === id);
  assert.equal(by('vibrato').phrase.en, 'light vibrato on held notes');
  assert.equal(by('vibrato').source, 'vocal-stem');
  assert.deepEqual(by('vibrato').measures, { share: 0.3 }, '自动测量的条目带着数值');
  assert.equal(by('breathiness').phrase, null);
  assert.equal(by('breathiness').plain, true);
  assert.equal(by('register').phrase, null);
  assert.equal(by('texture').phrase.en, 'bright vocal tone', '低置信度的那个值不进短语');
  assert.equal(by('texture').confidence, 0.7);

  // 你改了：以你选的为准，来源是你；被改掉的测量标出来（overrides）
  R = vp.resolve(A, { vibrato: 'wide', breathiness: 'light', register: 'flip', reverb: '', texture: ['bright', 'warm'], emotion: ['intimate'] }, {});
  const G = R.fields, by2 = id => R.entries.find(e => e.id === id);
  assert.deepEqual([G.vibrato.origin, G.vibrato.overrides, by2('vibrato').phrase.en, by2('vibrato').source, by2('vibrato').confidence], ['user', true, 'wide, dramatic vibrato', 'user', 1]);
  assert.deepEqual([G.breathiness.origin, G.breathiness.written, G.breathiness.overrides], ['confirmed', true, false], '你确认了常见范围里的读数：写');
  assert.equal(by2('breathiness').phrase.en, 'a slightly breathy tone');
  assert.deepEqual(by2('breathiness').measures, { share: 0.3 }, '确认的条目还带着测量值');
  assert.deepEqual([G.register.origin, by2('register').phrase.en], ['confirmed', 'clear flips between chest voice and falsetto']);
  assert.deepEqual([G.reverb.origin, G.reverb.value, G.reverb.overrides], ['cleared', null, true], '清空：这一项不写');
  assert.equal(by2('reverb'), undefined);
  assert.deepEqual([G.texture.origin, G.texture.overrides], ['user', true], '把量到的“清澈”拿掉了');
  assert.deepEqual(G.texture.parts.map(p => p.origin), ['confirmed', 'user']);
  assert.equal(by2('texture').phrase.en, 'bright, warm vocal tone');
  assert.equal(by2('emotion').phrase.en, 'intimate vocal character');
  assert.deepEqual([by2('emotion').source, by2('emotion').evidence.length], ['user', 0]);
  // 每一条的出处说明都写着是测的还是选的
  assert.match(by2('vibrato').detail, /^你选的；自动测量是「轻」/);
  assert.match(vp.resolve(A, {}, {}).entries.find(e => e.id === 'vibrato').detail, /^自动测量：/);
});

test('短语从词表来：多选拼成一句，音域四个音并成一条，主歌 / 副歌只写和全曲不同的部分', () => {
  assert.deepEqual(vp.phraseOf(field('texture'), ['warm', 'clear']), { en: 'warm, clear vocal tone', zh: '温暖、清澈的嗓音' });
  assert.deepEqual(vp.phraseOf(field('resonance'), ['nasal', 'mask']), { en: 'nasal and forward mask resonance', zh: '鼻腔、面罩共鸣' });
  assert.deepEqual(vp.phraseOf(field('emotion'), ['cool', 'narrative']), { en: 'cool, restrained, storytelling vocal character', zh: '克制冷静、叙事感的演唱气质' });
  assert.deepEqual(vp.phraseOf(field('harmonySections'), ['pre', 'chorus']), { en: 'layered vocals in the pre-chorus and chorus', zh: '预副歌、副歌有叠唱或和声' });
  assert.equal(vp.phraseOf(field('tuning'), 'hard').en, 'heavy Auto-Tune effect');
  assert.equal(vp.phraseOf(field('tuning'), 'nope'), null);
  const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'], note = m => names[m % 12] + (Math.floor(m / 12) - 1);
  const R = vp.resolve({}, { lowNote: 57, highNote: 79, coreLow: 60, coreHigh: 72, delivery: ['sung'], power: 'soft', 'verse.delivery': ['sung'], 'verse.power': 'soft', 'chorus.delivery': ['belt'], 'chorus.power': 'strong', 'chorus.stack': ['thirds'] }, { note, noteZh: note });
  const by = id => R.entries.find(e => e.id === id);
  assert.equal(by('range').phrase.en, 'vocal range A3-G5, mostly C4-C5');
  assert.equal(by('verse'), undefined, '主歌和全曲一样：不重复写');
  assert.equal(by('chorus').phrase.en, 'chorus vocals: powerful belting, forceful, powerful delivery, parallel third and sixth harmonies');
  // 说唱专项：没有说唱时选了也不写；全曲或某一段的唱法里有说唱才生效
  let Q = vp.resolve({}, { flow: ['triplet'], rhyme: 'dense' }, {});
  assert.equal(Q.rap, false);
  assert.ok(!Q.entries.some(e => e.id === 'flow' || e.id === 'rhyme'));
  for (const u of [{ delivery: ['rap'] }, { delivery: ['melodicRap'] }, { 'verse.delivery': ['rap'] }]) {
    Q = vp.resolve({}, Object.assign({ flow: ['triplet', 'laidback'], rhyme: 'dense' }, u), {});
    assert.equal(Q.rap, true);
    assert.equal(Q.entries.find(e => e.id === 'flow').phrase.en, 'triplet flow, laid-back, behind-the-beat flow');
  }
  assert.equal(vp.resolve({ delivery: { parts: [auto('rap', 0.6, { source: 'model' })] } }, {}, {}).rap, true, '自动检测到说唱');
  assert.ok(!vp.view(vp.resolve({}, {}, {})).categories.some(c => c.id === 'rap'));
  assert.ok(vp.view(vp.resolve({}, { delivery: ['rap'] }, {})).categories.some(c => c.id === 'rap'));
});

test('矛盾的组合只提示、不拦：同一段里耳语加强声要提示，主歌耳语副歌强声不算；两样照样写进短语', () => {
  const warn = (u, more) => vp.resolve((more && more.auto) || {}, u, more || {}).warnings.map(w => w.zh);
  let R = vp.resolve({}, { delivery: ['whisper', 'belt'] }, {});
  assert.equal(R.warnings.length, 1);
  assert.match(R.warnings[0].zh, /全曲的唱法里同时选了耳语和强声 belting/);
  assert.deepEqual(R.warnings[0].fields, ['delivery']);
  assert.equal(R.entries.find(e => e.id === 'delivery').phrase.en, 'powerful belting, whispered vocals', '不拦：两样都写');
  assert.deepEqual(warn({ 'verse.delivery': ['whisper'], 'chorus.delivery': ['belt'] }), [], '分在两段里不矛盾');
  assert.match(warn({ 'chorus.delivery': ['whisper', 'belt'] })[0], /^副歌的唱法里/);
  assert.match(warn({ power: 'soft', delivery: ['scream'] })[0], /力度选了轻柔，唱法里却有嘶吼/);
  assert.match(warn({ texture: ['thick', 'thin'] })[0], /厚重和纤细/);
  assert.match(warn({ breathiness: 'none', delivery: ['whisper'] })[0], /气声程度是“无”，却选了耳语/);
  assert.match(warn({ tuning: 'hard', vibrato: 'wide' })[0], /Auto-Tune 会把颤音拉平/);
  assert.match(warn({ reverb: 'dry', mic: 'far' })[0], /麦克风距离选了远，混响却是干/);
  assert.match(warn({ dynRange: 'restrained', contrast: 'lift' })[0], /克制/);
  assert.match(warn({ width: 'centered', stack: ['doubled'] })[0], /居中单轨，却选了叠法/);
  assert.match(warn({ emotion: ['cool', 'passionate'] })[0], /克制冷静和热情奔放/);
  // 声部和男女、声部和音域对不上
  assert.deepEqual(warn({ voiceType: 'tenor' }, { vocal: 'female' }), [], '和男声 / 女声对不上的声部不生效，也就没有矛盾可提');
  assert.deepEqual(warn({ voiceType: 'tenor' }, { gender: 'female' }), []);
  assert.match(warn({ voiceType: 'bass', lowNote: 60, highNote: 84 }, { noteZh: String })[0], /超出了男低音通常的/);
  assert.match(warn({ lowNote: 72, highNote: 60 })[0], /最低音不低于最高音/);
  // 你改掉了一条置信度高的测量：说一声（照你选的写）
  const A = { width: auto('centered', 0.85), vibrato: auto('light', 0.7) };
  assert.match(vp.resolve(A, { width: 'wide' }, {}).warnings[0].zh, /叠唱宽度：自动测量是「居中单轨」（置信度高），你改成了「铺开」。按你选的写/);
  assert.deepEqual(vp.resolve(A, { vibrato: 'wide' }, {}).warnings, [], '中等置信度的改了不用提示');
  assert.deepEqual(warn({ texture: ['warm', 'clear'], delivery: ['sung'], vibrato: 'light', reverb: 'room', mic: 'normal' }), [], '说得通的组合没有提示');
});

test('按字符预算取舍：核心特质先留，然后是你选的，再按优先级；整条取、不截断，留下的保持原来的先后', () => {
  const items = [
    { en: 'a'.repeat(30), pri: 50 }, { en: 'b'.repeat(30), pri: 90, core: true }, { en: 'c'.repeat(30), pri: 60, user: true },
    { en: 'd'.repeat(30), pri: 99 }, { en: 'e'.repeat(10), pri: 10 }
  ];
  const keep = limit => vp.pick(items, limit).map(x => x.en[0]).join('');
  assert.equal(keep(1000), 'abcde');
  assert.equal(keep(32), 'b', '只够一条：留核心的');
  assert.equal(keep(64), 'bc', '核心之后是你选的，哪怕优先级不如自动测量的高');
  assert.equal(keep(76), 'bce', '长的装不下就跳过，后面短的照样能进');
  assert.equal(keep(96), 'bcd');
  assert.equal(keep(5), '');
  for (const limit of [0, 40, 77, 120, 500]) assert.ok(vp.pick(items, limit).reduce((a, x) => a + x.en.length + 2, 0) <= limit);
  // 各平台的预算：制作人描述不限，Suno 完整版最多，精简版最少
  assert.ok(vp.BUDGET.sunoFull <= 500 && vp.BUDGET.sunoShort < vp.BUDGET.musicful && vp.BUDGET.musicful < vp.BUDGET.udio && vp.BUDGET.udio <= vp.BUDGET.sunoFull);
  // 核心特质的先后：语言 → 声部 → 唱法 → 质地 → 气声 → 发声 → 情绪，合起来不超过 CORE_CHARS
  const core = vp.FIELDS.filter(f => f.core != null).sort((a, b) => a.core - b.core).map(f => f.id);
  assert.deepEqual(core, ['language', 'voiceType', 'delivery', 'texture', 'breathiness', 'register', 'emotion']);
  const R = vp.resolve({}, { language: 'mandarinEnglish', voiceType: 'mezzo', delivery: ['sung', 'rap', 'belt'], texture: ['bright', 'warm', 'clear', 'silky'], breathiness: 'heavy', register: 'flip', emotion: ['intimate', 'melancholy'] }, {});
  const flagged = R.entries.filter(e => e.isCore);
  assert.ok(flagged.length >= 3 && flagged.length < 7, '装不下的排在后面的核心项让出去');
  assert.ok(flagged.reduce((a, e) => a + e.phrase.en.length + 2, 0) <= vp.CORE_CHARS);
  assert.deepEqual(flagged.map(e => e.id).sort(), ['delivery', 'language', 'voiceType'].sort());
});

test('预设只存通用的特质：名字、男声 / 女声、类目取值。没有音高、测量值、证据，任何多出来的键都丢掉', () => {
  const A = {
    lowNote: auto(57, 0.85), highNote: auto(79, 0.85), vibrato: auto('light', 0.7), register: auto('flip', 0.45),
    texture: { parts: [auto('bright', 0.7), auto('clear', 0.4)] }, breathiness: auto('light', 0.65, { plain: true })
  };
  const R = vp.resolve(A, { voiceType: 'tenor', texture: ['bright', 'warm'], coreLow: 60, emotion: ['healing'], reverb: '' }, { vocal: 'male' });
  assert.equal(vp.suggestName(R), '明亮温暖男高音');
  const p = vp.toPreset(' 温暖  清澈男高音 ', R);
  assert.deepEqual(p, { name: '温暖 清澈男高音', vocal: 'male', traits: { voiceType: 'tenor', texture: ['bright', 'warm'], breathiness: 'light', vibrato: 'light', emotion: ['healing'] } },
    '你选的和置信度到中等的自动测量都存；低置信度的线索（真假声翻转）、清空的项、四个音高不存');
  // 整份预设里没有一个数：不是声纹，也还原不出这把声音的任何测量
  const walk = x => typeof x === 'number' ? assert.fail('预设里出现了数值') : x && typeof x === 'object' ? Object.values(x).forEach(walk) : null;
  walk(p);
  assert.ok(!/evidence|measures|confidence|midi|hz|f0|embedding/i.test(JSON.stringify(p)));
  // 手改过的、别处来的预设：只认这三样
  assert.deepEqual(vp.cleanPreset({ name: 'x', vocal: 'robot', traits: { highNote: 72, lowNote: 50, vibrato: 'wide', texture: [], mic: '', nope: 1 }, voiceprint: [0.1, 0.2], f0: [220], embedding: 'abc', audio: 'data:…' }),
    { name: 'x', vocal: '', traits: { vibrato: 'wide' } });
  assert.equal(vp.cleanPreset({ name: '', traits: { vibrato: 'wide' } }), null, '没有名字');
  assert.equal(vp.cleanPreset({ name: 'x', traits: { highNote: 72 } }), null, '没有可存的特质');
  assert.equal(vp.cleanPreset({ name: 'x'.repeat(80), traits: { vibrato: 'wide' } }).name.length, 30);
  assert.equal(vp.cleanPreset(null), null);
  // 套用：预设里的项目成为你的选择；别的项目（包括音域）回到那首歌自己的测量
  assert.deepEqual(vp.applyPreset(p), p.traits);
  const B = vp.resolve({ lowNote: auto(45, 0.85), highNote: auto(64, 0.85), vibrato: auto('wide', 0.7), reverb: auto('long', 0.6) }, vp.applyPreset(p), { vocal: 'male' });
  assert.deepEqual([B.fields.lowNote.value, B.fields.lowNote.origin, B.fields.vibrato.value, B.fields.vibrato.origin, B.fields.reverb.origin], [45, 'auto', 'light', 'user', 'auto']);
  assert.match(vp.presetSummary(p), /男高音 · 明亮、温暖 · 气声程度 轻 · 颤音 轻 · 治愈/);
  // 列表：同名的换掉，新的排最前，有上限
  let L = vp.addPreset([], p, 3);
  assert.deepEqual([L.saved, L.replaced, L.list.length], [true, false, 1]);
  L = vp.addPreset(L.list, { name: 'B', traits: { vibrato: 'none' } }, 3);
  L = vp.addPreset(L.list, { name: p.name, traits: { vibrato: 'wide' } }, 3);
  assert.deepEqual([L.replaced, L.list.map(x => x.name), L.list[0].traits], [true, [p.name, 'B'], { vibrato: 'wide' }]);
  for (const n of ['C', 'D', 'E']) L = vp.addPreset(L.list, { name: n, traits: { vibrato: 'none' } }, 3);
  assert.deepEqual(L.list.map(x => x.name), ['E', 'D', 'C']);
  assert.deepEqual(vp.addPreset([{ junk: 1 }, 'x'], { name: '' }, 3), { list: [], replaced: false, saved: false });
});

test('界面的数据：每一项带控件类型、取值、来源和一行说明（来源 · 置信度 · 数值）；汇总数对得上', () => {
  const A = { vibrato: auto('light', 0.7, { text: '64 秒长音里 30% 带颤音' }), breathiness: auto('none', 0.65, { plain: true, text: '谐波比噪声高 35 dB' }), highNote: auto(81, 0.85), lowNote: auto(69, 0.85) };
  const V = vp.view(vp.resolve(A, { texture: ['warm'], vibrato: 'wide', reverb: 'dry' }, { vocal: 'female', measured: true }), m => 'N' + m);
  const f = id => V.categories.flatMap(c => c.fields).find(x => x.id === id);
  assert.deepEqual(V.counts, { auto: 3, user: 3 });
  assert.deepEqual([f('breathiness').control, f('power').control, f('texture').control, f('highNote').control, f('voiceType').control], ['slider', 'steps', 'chips', 'note', 'chips']);
  assert.equal(f('breathiness').status, '自动测量 · 置信度中 0.65 · 谐波比噪声高 35 dB · 不写进提示词，点「确认」才写');
  assert.equal(f('vibrato').status, '你选的（自动测量是「轻」，置信度中 0.70）');
  assert.deepEqual(f('vibrato').auto, { value: 'light', zh: '轻', confidence: 0.7, level: 'medium', levelZh: '中', plain: false, text: '64 秒长音里 30% 带颤音', sourceZh: '人声轨' });
  assert.equal(f('highNote').status, '自动测量 · 置信度高 0.85 · 读数');
  assert.equal(f('highNote').auto.zh, 'N81');
  assert.equal(f('emotion').status, '未指定');
  assert.equal(f('sibilance').status, '未指定（这首歌上没有量到明显的特征）');
  assert.equal(f('texture').status, '你选的');
  assert.equal(f('vibrato').summary, '颤音 宽幅');
  assert.equal(V.notes[0].midi, vp.NOTE_MIN);
  assert.equal(V.notes[V.notes.length - 1].midi, vp.NOTE_MAX);
  assert.equal(V.suggestedName, '温暖女声');
  // 没有人声轨时，量得到的项目写明是量不了，不是“没量到”
  const M = vp.view(vp.resolve({}, {}, { vocal: 'male' }));
  assert.equal(M.categories.flatMap(c => c.fields).find(x => x.id === 'vibrato').status, '未指定（没有分出人声轨，这一项量不了）');
  // 每条写进提示词的短语一行：来源、是不是核心特质
  const row = id => V.rows.find(r => r.id === id);
  assert.deepEqual([row('vibrato').origin, row('vibrato').en, row('vibrato').written], ['user', 'wide, dramatic vibrato', true]);
  assert.deepEqual([row('range').origin, row('range').en], ['auto', 'vocal range 69-81']);
  assert.deepEqual([row('breathiness').written, row('breathiness').plain, row('breathiness').en], [false, true, '']);
  assert.equal(row('texture').core, true);
});

// 旧版“补充人声细节”的词表（原样抄在这里）：升级以后一项都不能丢
const OLD_VOICE_DETAILS = {
  language: ['mandarin', 'mandarinEnglish', 'cantonese', 'english', 'japanese', 'korean', 'spanish'],
  delivery: ['sung', 'rap', 'melodicRap', 'belt', 'soft', 'singAndRap'],
  tone: ['bright', 'grainy', 'warm', 'breathy', 'nasal', 'husky'],
  layers: ['doubled', 'harmony', 'response', 'unison'],
  adlibs: ['spoken', 'english', 'sung']
};

test('旧版五项一项不丢：每个旧选项都换算成画像里的取值并写得出短语；语言保留，带两种语言交替的选项；认不得的旧取值丢掉', () => {
  for (const [field, ids] of Object.entries(OLD_VOICE_DETAILS)) {
    for (const id of ids) {
      const u = vp.migrate({ [field]: id });
      assert.ok(Object.keys(u).length >= 1, `${field}/${id} 换算后是空的`);
      const R = vp.resolve({}, u, { vocal: 'female' });
      assert.ok(R.entries.some(e => e.user && e.written && e.phrase && e.phrase.en), `${field}/${id} 没有写出短语`);
    }
  }
  // 语言：旧的七个选项原样在，另有交替 / 混合的选项
  const lang = vp.BY_ID.language;
  for (const id of OLD_VOICE_DETAILS.language) assert.ok(lang.choices.some(c => c.id === id), id);
  const mixed = lang.choices.filter(c => / and /.test(c.en));
  assert.ok(mixed.length >= 3 && mixed.some(c => c.id === 'mandarinEnglish'), JSON.stringify(mixed.map(c => c.id)));
  assert.equal(vp.resolve({}, { language: 'cantoneseEnglish' }, { vocal: 'male' }).entries.find(e => e.id === 'language').phrase.en, 'Cantonese and English lyrics');
  assert.equal(lang.core, 0, '语言是核心特质里的第一项');
  // 旧版的“旋律演唱穿插说唱”：变成旋律演唱 + 节奏说唱两个标签，短语并成一句
  assert.deepEqual(vp.migrate({ delivery: 'singAndRap' }), { delivery: ['sung', 'rap'] });
  assert.equal(vp.phraseOf(vp.BY_ID.delivery, ['sung', 'rap', 'belt']).en, 'singing interspersed with rhythmic rap verses, powerful belting');
  assert.deepEqual(vp.migrate({ adlibs: 'sung' }), { adlibs: ['sung'] });
  // 旧记录里的值都是字符串；认不得的项目、认不得的取值、不是字符串的值都丢掉，别的照常换算
  assert.deepEqual(vp.migrate({ language: 'klingon', delivery: 'rap', tone: 42, layers: ['doubled'], mood: 'happy', adlibs: '' }), { delivery: ['rap'] });
  assert.deepEqual(vp.migrate('english'), {});
  assert.deepEqual(vp.migrate(null), {});
});

test('声部跟着男声 / 女声走：单人主唱只给同一性别的声部，对不上的选择当作没选、不写进提示词；对唱两边都可选，和声声部可以单独设', () => {
  const types = vocal => vp.view(vp.resolve({}, {}, { vocal })).categories[0].fields[0].choices.map(c => c.id);
  assert.deepEqual(types('female'), ['soprano', 'mezzo', 'alto', 'child', 'choir']);
  assert.deepEqual(types('male'), ['tenor', 'baritone', 'bass', 'child', 'choir']);
  assert.equal(types('duet').length, 8);
  // 没选男女、自动判断是女声：同样只给女声的声部
  assert.deepEqual(vp.view(vp.resolve({}, {}, { vocal: '', gender: 'female' })).categories[0].fields[0].choices.map(c => c.id), ['soprano', 'mezzo', 'alto', 'child', 'choir']);
  // 先选了男高音，再把主唱改成女声：这个选择不生效，也不出“声部和性别对不上”的矛盾
  let R = vp.resolve({}, { voiceType: 'tenor' }, { vocal: 'female' });
  assert.equal(R.fields.voiceType.value, null);
  assert.ok(!R.entries.some(e => e.id === 'voiceType'));
  assert.ok(!R.warnings.some(w => w.fields.includes('voiceType')));
  // 改回男声：选择还在
  R = vp.resolve({}, { voiceType: 'tenor' }, { vocal: 'male' });
  assert.equal(R.entries.find(e => e.id === 'voiceType').phrase.en, 'tenor voice');
  assert.ok(!/\b(fe)?male\b/.test(R.entries.find(e => e.id === 'voiceType').phrase.en), '声部的短语里不重复男声 / 女声');
  // 对唱：声部和和声声部各设各的
  R = vp.resolve({}, { voiceType: 'tenor', harmonyGender: 'female' }, { vocal: 'duet' });
  assert.equal(R.entries.find(e => e.id === 'voiceType').phrase.en, 'tenor voice');
  assert.equal(R.entries.find(e => e.id === 'harmonyGender').phrase.en, 'female backing vocals');
});

test('歌词框的段落标签：只写分得出段落的选择——主歌 / 副歌和全曲不同的唱法、力度、叠唱，以及和声出现的段落；每段不超过 40 个字符', () => {
  assert.deepEqual(vp.lyricHints(vp.resolve({}, { delivery: ['sung'], texture: ['warm'], emotion: ['intimate'] }, { vocal: 'female' })), {});
  let H = vp.lyricHints(vp.resolve({}, { delivery: ['sung'], 'verse.delivery': ['whisper'], 'verse.power': 'soft', 'chorus.delivery': ['belt'], 'chorus.stack': ['multi'], harmonySections: ['chorus', 'bridge'] }, { vocal: 'female' }));
  assert.deepEqual(H.verse, { en: 'whispered, gentle', zh: '耳语、轻柔' });
  assert.deepEqual(H.chorus, { en: 'belted, stacked harmonies', zh: '强声、多声部和声' }, '副歌已经单独设了叠唱，不再重复写“layered vocals”');
  assert.deepEqual(H.bridge, { en: 'layered vocals', zh: '叠唱 / 和声' });
  // 和全曲一样的不写
  assert.deepEqual(vp.lyricHints(vp.resolve({}, { delivery: ['whisper'], 'verse.delivery': ['whisper'] }, { vocal: 'female' })), {});
  // 装不下的整项不要
  H = vp.lyricHints(vp.resolve({}, { 'chorus.delivery': ['sung', 'rap', 'melodicRap', 'belt', 'soft', 'whisper', 'scream', 'cry'] }, { vocal: 'male' }));
  assert.ok(H.chorus.en.length <= 40 && !/,\s*$/.test(H.chorus.en), H.chorus.en);
  // 自动量到“副歌更宽”（置信度够）：副歌写 layered vocals；置信度低的不写
  const auto = level => ({ harmonySections: { parts: [{ value: 'chorus', confidence: level === 'low' ? 0.4 : 0.6, level, text: 'x', source: 'vocal-stem', evidence: [], measures: {}, from: [] }] } });
  assert.deepEqual(vp.lyricHints(vp.resolve(auto('medium'), {}, { vocal: 'female', measured: true })), { chorus: { en: 'layered vocals', zh: '叠唱 / 和声' } });
  assert.deepEqual(vp.lyricHints(vp.resolve(auto('low'), {}, { vocal: 'female', measured: true })), {});
});

test('界面的数据标出核心特质：语言、声部、唱法、质地、气声、发声、情绪按这个先后，其余项目没有这个标记', () => {
  const V = vp.view(vp.resolve({}, {}, { vocal: 'female' }));
  const core = V.categories.flatMap(c => c.fields).filter(f => f.core != null).sort((a, b) => a.core - b.core).map(f => f.id);
  assert.deepEqual(core, ['language', 'voiceType', 'delivery', 'texture', 'breathiness', 'register', 'emotion']);
});
