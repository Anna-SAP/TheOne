'use strict';
// 结构化的证据数据：每条结论都带时间证据、测量值、置信度；提示词和描述只从这份数据生成。
// 素材是合成的：示例曲当伴奏，加一条答案已知的“歌声”，分离结果直接给“完美”的（人声轨就是那条歌声）。
// 这里验证的是数据和提示词之间的规矩（低置信度不进提示词、分得差时降级、没有分轨时写明），不是真歌上的准确度。
const test = require('node:test');
const assert = require('node:assert/strict');
const demo = require('../js/demo.js');
const listen = require('../js/listen.js');
const prompt = require('../js/prompt.js');
const stems = require('../js/stems.js');
const evidence = require('../js/evidence.js');

const SR = 22050;
const CJK = /[一-龥]/;
const clock = sec => { sec = Math.max(0, Math.round(sec)); return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'); };

/** notes: [{t0, t1, midi, vib?}] → 带 8 个泛音的单声道“歌声” */
function sing(notes, n) {
  const x = new Float32Array(n);
  let ph = 0;
  for (const nt of notes) {
    const a = Math.round(nt.t0 * SR), b = Math.min(n, Math.round(nt.t1 * SR)), len = (b - a) / SR;
    for (let i = a; i < b; i++) {
      const t = (i - a) / SR;
      const vib = nt.vib && t > 0.25 ? nt.vib * Math.sin(2 * Math.PI * 5.5 * t) : 0;
      ph += 2 * Math.PI * 440 * Math.pow(2, (nt.midi + vib - 69) / 12) / SR;
      let s = 0;
      for (let h = 1; h <= 8; h++) s += Math.sin(h * ph) / h;
      x[i] += 0.22 * Math.min(1, t / 0.03) * Math.min(1, (len - t) / 0.05) * s;
    }
  }
  return x;
}

let base = null;
/**
 * 示例 A（A 小调，124 BPM：前奏 / 主歌 / 副歌 / 主歌 / 副歌 / 桥段 / 副歌）+ 一条歌声：
 * 主歌、副歌里每两小节一句，三个音（A 小三和弦的音），副歌高一个三度到四度、长音带颤音；前奏和桥段不唱。
 */
async function fixture() {
  if (base) return base;
  const spec = demo.DEMOS[0], song = demo.renderSong(spec), n = song.channels[0].length, bar = 4 * 60 / spec.bpm;
  const notes = [];
  for (const sec of song.map) {
    if (sec.kind !== 'verse' && sec.kind !== 'chorus') continue;
    const ch = sec.kind === 'chorus';
    for (let t = sec.start; t + 2 * bar <= sec.end + 0.01; t += 2 * bar) {
      notes.push({ t0: t + 0.1, t1: t + 0.9, midi: ch ? 72 : 69 }, { t0: t + 1.0, t1: t + 1.8, midi: ch ? 76 : 72 }, { t0: t + 1.9, t1: t + 3.5, midi: ch ? 81 : 76, vib: ch ? 0.4 : 0 });
    }
  }
  const v = sing(notes, n);
  const mix = [Float32Array.from(song.channels[0], (s, i) => s * 0.75 + v[i]), Float32Array.from(song.channels[1], (s, i) => s * 0.75 + v[i])];
  const resMix = await listen.deepListen({ channels: mix, sampleRate: SR });
  const res = structuredClone(resMix);
  // 分离质量按 2.94 − 7.62·log10(拿不准的 ÷ 判给人声的) 估：30 比 2 → 11.9 dB（好）
  await listen.withStems(res, mix, { vocals: [v, v], frames: { mix: [100], voc: [30], amb: [2] }, tags: null });
  base = { res, resMix, mix, v, duration: res.f.duration, map: song.map };
  return base;
}
async function stemRes(change) {
  const res = structuredClone((await fixture()).res);
  if (change) change(res.stems, res);
  return res;
}
const byId = (w, id) => w.findings.find(f => f.id === id);
const allPrompts = w => [w.prompts.suno.full, w.prompts.suno.short, w.prompts.udio.en, w.prompts.musicful.en, w.prompts.producer.en, w.prompts.brief.en].join('\n');

// ---- 假的乐器时间线：两维以上的“探针”，类 c 的分数 = embed[c]；线：弱 1、明确 2、很明确 3、非常明确 4 ----
const LABELS = ['Guitar', 'Harp', 'Flute', 'Piano', 'Electric piano', 'Keyboard (musical)', 'Acoustic guitar', 'Electric guitar', 'Singing', 'Choir'];
const logit = p => Math.log(p / (1 - p));
function fakeProbe(classes, auc, head) {
  return {
    labels: LABELS,
    probe: {
      classes, auc: classes.map(id => (auc && auc[id]) || 0.95), recall: classes.map(() => [0.5, 0.6, 0.7, 0.8]),
      very: classes.map(() => 4), strong: classes.map(() => 3), clear: classes.map(() => 2), weak: classes.map(() => 1),
      b: classes.map(() => 0), W: classes.map((_, c) => classes.map((__, k) => (k === c ? 1 : 0))), head
    }
  };
}
/** timeline: {类: {窗号: 分数}}；probs: {窗号: {类别名: 概率}}。每 5 秒一个 10 秒的窗 */
function instruments(classes, timeline, probs, duration, sections, opts) {
  const nWin = Math.floor((duration - 10) / 5) + 1;
  const accomp = Array.from({ length: nWin }, (_, k) => {
    const logits = new Float32Array(LABELS.length).fill(-12);
    Object.entries((probs && probs[k]) || {}).forEach(([name, p]) => { logits[LABELS.indexOf(name)] = logit(p); });
    return { t: k * 5, embed: Float32Array.from(classes.map(id => (timeline[id] && timeline[id][k]) || 0)), logits };
  });
  const T = globalThis.TheOne, real = T.tagdata;
  T.tagdata = fakeProbe(classes, opts && opts.auc, opts && opts.head);
  try { return stems._internals.instrumentsOf({ window: 10, accomp }, duration, sections); } finally { T.tagdata = real; }
}
/** 吉他：10–60 秒，8 个窗里 4 个非常明确；键盘：开头两个窗非常明确；长笛：只有一个窗刚过线；大提琴 + 小提琴：三个窗 */
async function withBand(extra) {
  const { duration } = await fixture();
  return stemRes((S, res) => {
    const classes = ['guitar', 'piano', 'flute', 'cello', 'violin'];
    const head = { family: [[0, 6, 7], [3, 4, 5], [2], [1], [1]], p05: [0.05, 0.06, 0, 0, 0], p10: [0.11, 0.11, 0.01, 0.01, 0.01] };
    const timeline = {
      guitar: { 2: 4.5, 3: 4.5, 4: 3.5, 5: 2.5, 6: 4.5, 7: 4.5, 8: 3.5, 9: 2.5 }, piano: { 0: 4.5, 1: 4.5 }, flute: { 12: 2.5 },
      cello: { 13: 3.5, 14: 2.5, 15: 2.5 }, violin: { 14: 2.5, 15: 2.5 }
    };
    const probs = {};
    for (let k = 2; k <= 9; k++) probs[k] = { Guitar: 0.3, 'Electric guitar': 0.2, 'Acoustic guitar': 0.02 };
    probs[0] = probs[1] = { Piano: 0.2, 'Electric piano': 0.25 };
    S.instruments = instruments(classes, timeline, probs, duration, res.d.sections, { head, auc: { flute: 0.82 } });
    if (extra) extra(S, res);
  });
}

test('每条结论都带：中英文的结论、时间证据、测量值、置信度和来源；等级和置信度对得上', async () => {
  const { resMix, duration } = await fixture();
  const cases = [];
  for (const vocal of [undefined, 'female', 'instrumental']) {
    cases.push([`分轨 / ${vocal || '不选人声'}`, prompt.write(await stemRes(), { vocal })]);
    cases.push([`整曲 / ${vocal || '不选人声'}`, prompt.write(structuredClone(resMix), { vocal })]);
  }
  cases.push(['分轨 + 乐器时间线', prompt.write(await withBand(), { vocal: 'female' })]);
  for (const [name, w] of cases) {
    assert.ok(w.findings.length >= 15, `${name}: 只有 ${w.findings.length} 条`);
    const ids = w.findings.map(f => f.id);
    assert.equal(new Set(ids).size, ids.length, `${name}: 结论的 id 重复`);
    for (const f of w.findings) {
      const at = `${name} / ${f.id}`;
      assert.ok(typeof f.claim === 'string' && f.claim.length >= 3, `${at}: 缺中文结论`);   // “124 BPM。”这类只有数字和单位，也算
      assert.ok(f.claimEn && !CJK.test(f.claimEn), `${at}: 英文结论不对：${f.claimEn}`);
      assert.ok(typeof f.confidence === 'number' && f.confidence >= 0 && f.confidence <= 1, `${at}: 置信度 ${f.confidence}`);
      assert.equal(f.level, evidence.levelOf(f.confidence), `${at}: 等级和置信度不一致`);
      assert.equal(f.levelZh, evidence.LEVEL_ZH[f.level]);
      assert.ok(evidence.SOURCE_ZH[f.source], `${at}: 来源 ${f.source}`);
      assert.equal(f.sourceZh, evidence.SOURCE_ZH[f.source]);
      assert.ok(evidence.AREA_ORDER.includes(f.area), `${at}: 分区 ${f.area}`);
      assert.ok(f.topic && typeof f.topic === 'string', `${at}: 缺小标题`);
      assert.ok(Array.isArray(f.caveats) && f.caveats.every(c => typeof c === 'string' && c), `${at}: caveats`);
      // 证据：你手动选的那一条没有时间；其余至少一处，时间在曲子里面
      if (f.user) assert.equal(f.source, 'user');
      else assert.ok(f.evidence.length >= 1, `${at}: 没有时间证据`);
      for (const e of f.evidence) {
        assert.ok(e.t0 >= 0 && e.t1 > e.t0 && e.t0 <= duration && e.t1 <= duration + 3, `${at}: 证据时间 ${e.t0}–${e.t1}`);
        assert.ok(e.zh && typeof e.zh === 'string', `${at}: 证据缺说明`);
      }
      // 测量值：每一项都有中文名（不把内部的键名露给用户）
      assert.ok(f.measures && typeof f.measures === 'object');
      for (const m of f.measureList) {
        assert.ok(evidence.MEASURES[m.key], `${at}: 测量值 ${m.key} 没有中文名`);
        assert.ok(m.label && CJK.test(m.label) && typeof m.text === 'string' && m.text !== '' && !/NaN|undefined|null/.test(m.text), `${at}: ${m.key} → ${m.text}`);
      }
      assert.equal(f.inPrompts, !!f.tag && f.level !== 'low' && !f.muted, `${at}: inPrompts`);
      if (f.tag) assert.ok(!CJK.test(f.tag) && f.tagZh, `${at}: 标签 ${f.tag}`);
      assert.ok(!/NaN|undefined|Infinity/.test(f.claim + f.claimEn), `${at}: ${f.claimEn}`);
    }
    // 依据表按分区排好：人声 → 主旋律 → 编曲 → 背景音 → 和声 → 鼓 → 段落 → 空间 → 混音 → 整体
    const order = w.findings.map(f => evidence.AREA_ORDER.indexOf(f.area));
    for (let i = 1; i < order.length; i++) assert.ok(order[i] >= order[i - 1], `${name}: 依据表没有按分区排`);
  }
});

test('分轨之后：人声的结论落在这条歌声自己的数上（何时进、唱了多少、音域、副歌比主歌高、颤音），来源是人声轨', async () => {
  const { map, duration } = await fixture();
  const w = prompt.write(await stemRes());
  assert.equal(w.evidence.mode, 'stems');
  const p = byId(w, 'vocal.presence'), firstVerse = map.find(s => s.kind === 'verse');
  assert.ok(Math.abs(p.measures.firstSec - (firstVerse.start + 0.1)) < 0.2, `人声进入 ${p.measures.firstSec}`);
  assert.ok(p.claimEn.includes('enters at ' + clock(p.measures.firstSec)));
  assert.match(p.claimEn, /no singing in the bridge/, '桥段没有人声，要写出来');
  // “唱了 N 秒（占全曲 X%）”：两个数是同一个量，X 就是 N 除以全曲时长；有音高的帧的占比是另一个量，单独列在测量值里
  const sungPct = Math.round(100 * p.measures.sungSec / duration);
  assert.ok(Math.abs(100 * p.measures.sungShare - sungPct) <= 1, `唱了 ${p.measures.sungSec} 秒，占比 ${p.measures.sungShare}`);
  assert.ok(p.claimEn.includes('sings for ' + Math.round(p.measures.sungSec) + ' s (' + Math.round(100 * p.measures.sungShare) + '% of the track)'), p.claimEn);
  assert.ok(p.measures.voicedShare <= p.measures.sungShare + 0.01, '有音高的时间不会比乐句的总长多');
  assert.deepEqual(p.measureList.filter(m => /Share$/.test(m.key)).map(m => m.label), ['占全曲', '其中有音高的时间占全曲']);
  assert.equal(p.source, 'vocal-stem');
  assert.equal(p.level, 'high');
  const r = byId(w, 'vocal.range');
  // 音域的短语由人声画像出（词表映射），量到的数和证据留在这条结论上
  assert.equal(r.tag, '');
  assert.equal(byId(w, 'profile.range').tag, 'vocal range A4-A5');
  assert.deepEqual([Math.round(r.measures.lowMidi), Math.round(r.measures.highMidi)], [69, 81]);
  assert.equal(r.evidence.length, 2, '最高音和最低音各一处');
  const reg = byId(w, 'vocal.register');
  assert.match(reg.claimEn, /^The chorus sits 4 semitones higher than the verses \(centred on E5 vs C5\)\.$/);
  const vb = byId(w, 'vocal.vibrato');
  assert.ok(Math.abs(vb.measures.rateHz - 5.5) < 0.4 && Math.abs(vb.measures.extentCents - 40) < 8, JSON.stringify(vb.measures));
  assert.ok(vb.evidence.every(e => e.t1 - e.t0 < 3), '颤音的证据是具体的长音，不是“全曲”');
  // 这几条都来自人声轨；进了提示词的都能在 Suno 的 Style 里找到
  for (const id of ['vocal.range', 'vocal.register', 'vocal.tone', 'vocal.vibrato', 'vocal.layers']) {
    const f = byId(w, id);
    assert.equal(f.source, 'vocal-stem', id);
    if (f.inPrompts) assert.ok(w.prompts.suno.full.includes(f.tag), `${id}: ${f.tag}`);
  }
  // 整曲旋律线上读出来的音域 / 颤音 / 滑音不再出现（同一件事不出现两个数）
  assert.ok(!w.findings.some(f => f.source === 'mix' && /range|vibrato|slides between/.test(f.tag)), '整曲上的音域读数应当让位给人声轨');
  // 和弦在伴奏轨上认，并和整曲上认的逐小节对照
  const h = byId(w, 'harmony.progression');
  assert.equal(h.source, 'accomp-stem');
  assert.match(h.claimEn, /Am \(\d+%\)/);
  assert.ok(h.caveats.some(c => /逐小节对照/.test(c)));
  // 鼓的质感来自伴奏轨
  assert.equal(byId(w, 'rhythm.sound').source, 'accomp-stem');
});

test('低置信度的结论留在依据表里，不进任何提示词，也不进制作人描述', async () => {
  const w = prompt.write(await withBand(), { vocal: 'female' });
  const low = w.findings.filter(f => f.level === 'low');
  assert.ok(low.length >= 2, '素材里应当有低置信度的结论');
  const flute = byId(w, 'inst.flute');
  assert.equal(flute.level, 'low');
  assert.equal(flute.tag, 'flute');
  assert.ok(flute.caveats.some(c => /零星的时间窗/.test(c)), flute.caveats.join(' / '));
  assert.ok(flute.caveats.some(c => /AUC 0\.82/.test(c)), '这一类模型本身认得不准，要写明');
  const text = allPrompts(w).toLowerCase();
  assert.ok(!text.includes('flute'), '只在一个窗里刚过线的长笛不该出现在任何输出里');
  for (const f of low) {
    assert.equal(f.inPrompts, false);
    assert.ok(!w.tags.some(t => t.fid === f.id), `${f.id} 是低置信度，却进了 Style`);
    assert.ok(!w.evidence.inStyle.includes(f.id));
    assert.ok(!w.prompts.producer.en.includes(f.claimEn), `${f.id} 是低置信度，却写进了描述`);
  }
  // 解读块里照实列出，并标明不进提示词
  const block = w.blocks.find(b => b.id === 'instruments');
  assert.ok(block.body.some(t => /长笛/.test(t) && /不进提示词/.test(t)), block.body.join('\n'));
});

test('Style 里的每个词都对应一条中高置信度的结论；同一件事在 Suno 和制作人描述里说法一致', async () => {
  for (const vocal of [undefined, 'female']) {
    const w = prompt.write(await withBand(), { vocal });
    const ids = new Map(w.findings.map(f => [f.id, f]));
    for (const t of w.tags) {
      if (t.group === 'elevate') continue;
      assert.ok(t.fid && ids.has(t.fid), `${t.en}: 没有对应的结论`);
      const f = ids.get(t.fid);
      assert.equal(f.tag, t.en);
      assert.ok(f.inPrompts, `${t.en}: 对应的结论不该进提示词（${f.level}）`);
      assert.ok(t.why.includes('置信度') || f.user, `${t.en}: 依据里要写置信度`);
    }
    assert.deepEqual(w.evidence.inStyle.slice().sort(), w.tags.filter(t => t.fid).map(t => t.fid).sort());
    // 进了 Suno 的每一件事，制作人描述里也有（原话或者那条结论的整句）
    const desc = w.prompts.producer.en.toLowerCase();
    for (const id of w.evidence.inStyle) {
      const f = ids.get(id);
      assert.ok(w.prompts.suno.full.includes(f.tag), `${id}: Style 里没有 ${f.tag}`);
      assert.ok(desc.includes(f.claimEn.toLowerCase()) || desc.includes(f.tag.toLowerCase()), `${id}（${f.tag}）进了 Suno，制作人描述里却没有`);
    }
    // 速度、调、音域：两边是同一个数
    const bpm = /(\d+) BPM/.exec(w.prompts.suno.full)[1];
    assert.ok(w.prompts.producer.en.includes(bpm + ' BPM'));
    assert.ok(w.prompts.suno.full.includes('A minor') && w.prompts.producer.en.includes('A minor'));
    assert.ok(w.prompts.suno.full.includes('vocal range A4-A5') && w.prompts.producer.en.includes('The voice spans A4–A5'));
    assert.ok(w.prompts.suno.full.includes('electric guitar') && /Electric guitar heard clearly at 0:1\d/.test(w.prompts.producer.en), w.prompts.producer.en);
  }
});

test('制作人描述里的每一句都能追溯：整句的结论、Style 里的词、固定的小标题，除此之外什么都不剩', async () => {
  for (const [name, res, vocal] of [['分轨', await withBand(), 'female'], ['分轨 / 不选人声', await stemRes(), undefined], ['整曲', structuredClone((await fixture()).resMix), 'female']]) {
    const w = prompt.write(res, { vocal });
    let rest = w.prompts.producer.en;
    const ok = w.findings.filter(f => f.level !== 'low' && !f.muted);
    // “进来的先后”那一句由各条结论的进入时间拼成：每个时间都要是某条结论的证据起点
    const order = /Order of entry: ([^\n]*?)\.(?= |\n|$)/.exec(rest);
    if (order) {
      const starts = new Set(ok.flatMap(f => f.evidence.map(e => clock(e.t0))).concat(ok.filter(f => f.measures.firstSec != null).map(f => clock(f.measures.firstSec))));
      starts.add('0:00');
      for (const m of order[1].matchAll(/(\d+:\d\d)/g)) assert.ok(starts.has(m[1]), `${name}: 进入顺序里的 ${m[1]} 找不到出处`);
      rest = rest.replace(order[0], '');
    }
    for (const s of ok.map(f => f.claimEn).sort((a, b) => b.length - a.length)) rest = rest.split(s).join('');
    for (const s of w.tags.map(t => t.en).sort((a, b) => b.length - a.length)) { rest = rest.split(s).join(''); rest = rest.split(s.charAt(0).toUpperCase() + s.slice(1)).join(''); }
    for (const s of ['Harmony — ', 'Vocals — ', 'Melody — ', 'Arrangement — ', 'Drums — ', 'Form — ', 'Space and mix — ', 'Details: ', 'Also measured on the full mix: ', 'Instruments: ',
      'Melodic line (from the full mix): ', 'Lead line: ', '(confirmed by you)', 'Instrumental throughout (your choice).', 'Vocal profile, measured: ', 'Vocal profile, your choices: ']) rest = rest.split(s).join('');
    assert.equal(rest.replace(/[\s,.;]/g, ''), '', `${name}: 描述里有追溯不到的内容：${rest}`);
    // 中文那一份段数相同
    assert.equal(w.prompts.producer.zh.split('\n').length, w.prompts.producer.en.split('\n').length, name);
    assert.ok(!CJK.test(w.prompts.producer.en), name);
  }
});

test('不写放在哪首歌上都成立的形容词：情绪词和泛化的混音形容词不进数据', async () => {
  const { resMix } = await fixture();
  for (const res of [await stemRes(), structuredClone(resMix), await listen.deepListen(demo.renderSong(demo.DEMOS[1])), await listen.deepListen(demo.renderSong(demo.DEMOS[2]))]) {
    for (const vocal of [undefined, 'female']) {
      const w = prompt.write(res, { vocal });
      for (const t of w.tags) {
        assert.ok(t.group !== 'mood', `情绪词进了 Style：${t.en}`);
        assert.ok(!evidence.GENERIC.test(t.en), `泛化的混音形容词进了 Style：${t.en}`);
      }
      const text = [w.prompts.suno.full, w.prompts.suno.short, w.prompts.producer.en].join(', ');
      assert.ok(!/\b(dark|warm|wide stereo image|moody|uplifting|melancholic|emotional|atmospheric|dreamy|energetic)\b/i.test(text), text);
    }
  }
  for (const s of ['warm, rolled-off highs', 'wide stereo image', 'big dynamic contrast', 'bright, airy top end', 'narrow, mono-focused mix']) assert.ok(evidence.GENERIC.test(s), s);
  assert.ok(!evidence.GENERIC.test('four-on-the-floor kick'));
});

test('分得不干净时：人声的结论整体降级，音域这类掉到低置信度、退出提示词，并写明原因', async () => {
  const good = prompt.write(await stemRes(), { vocal: 'female' });
  const poorQ = S => { S.quality = { vocShare: 0.3, ambShare: 0.21, sdr: 4.1, tier: 'poor' }; };
  const poor = prompt.write(await stemRes(poorQ), { vocal: 'female' });
  const fair = prompt.write(await stemRes(S => { S.quality = { vocShare: 0.3, ambShare: 0.1, sdr: 6.6, tier: 'fair' }; }), { vocal: 'female' });
  let lowered = 0;
  for (const g of good.findings.filter(f => f.source === 'vocal-stem')) {
    const p = byId(poor, g.id), f = byId(fair, g.id);
    assert.ok(p && f, g.id);
    assert.ok(p.confidence <= f.confidence + 1e-9 && f.confidence <= g.confidence + 1e-9, `${g.id}: 好 ${g.confidence} / 一般 ${f.confidence} / 差 ${p.confidence}`);
    if (p.confidence < g.confidence) lowered++;
    if (g.id !== 'vocal.harmony') assert.ok(p.caveats.some(c => /分得不干净.*4\.1 dB/.test(c)), `${g.id}: 没写明是因为分得不干净`);
  }
  assert.ok(lowered >= 6, `只有 ${lowered} 条降了`);
  // 音域：好 0.85 → 一般 0.65 → 差 0.4（低），词不再进 Style
  assert.deepEqual([byId(good, 'vocal.range').confidence, byId(fair, 'vocal.range').confidence, byId(poor, 'vocal.range').confidence], [0.85, 0.65, 0.4]);
  assert.ok(good.prompts.suno.full.includes('vocal range A4-A5'));
  assert.ok(!allPrompts(poor).includes('vocal range'), '分得差时音域不该进提示词');
  assert.ok(!poor.prompts.producer.en.includes('The voice spans'));
  assert.equal(byId(poor, 'vocal.range').inPrompts, false);
  // 人声什么时候进、唱了多少：分得差也还可靠（标定里吻合度 0.97）
  assert.equal(byId(poor, 'vocal.presence').level, 'high');
  // 顶部的说明和解读块里都照实写
  assert.ok(poor.evidence.notes.some(t => /估计分离质量 4\.1 dB（差）/.test(t)));
  assert.ok(poor.evidence.notes.some(t => /分得不干净/.test(t) && /低置信度/.test(t)));
  assert.ok(poor.evidence.notesEn.some(t => /separated poorly/.test(t)));
  assert.equal(poor.evidence.notes.length, poor.evidence.notesEn.length);
  assert.match(poor.blocks.find(b => b.id === 'evidence').lead, /分得不干净/);
  assert.equal(poor.blocks.find(b => b.id === 'melody').range, null, '分得不干净时不画音域图');
  assert.ok(good.blocks.find(b => b.id === 'melody').range, '分得好时画音域图');
  // 伴奏的声像宽度也跟着降一档
  assert.ok(byId(poor, 'space.width').confidence < byId(good, 'space.width').confidence);
});

test('串音计入置信度：伴奏漏进人声轨只会把读数往“更亮 / 更宽 / 噪声更多”推，这个方向上的结论再打一次折', async () => {
  // 素材的歌声中高频靠前（“亮”的方向）、收在正中（“窄”的方向）
  const q = tier => S => { S.quality = { vocShare: 0.3, ambShare: tier === 'fair' ? 0.1 : 0.21, sdr: tier === 'fair' ? 6.6 : 4.1, tier }; };
  const fair = prompt.write(await stemRes(q('fair'))), poor = prompt.write(await stemRes(q('poor')));
  const tone = byId(fair, 'vocal.tone');
  assert.match(byId(fair, 'profile.texture').tag, /bright/);
  assert.ok(byId(fair, 'profile.texture').caveats.some(c => /只会把这个读数往这一边推/.test(c)), '画像里这一项带着它依据的那条结论的保留');
  assert.ok(tone.caveats.some(c => /只会把这个读数往这一边推/.test(c)), tone.caveats.join(' / '));
  // 一般：0.6 × 0.9；差：0.4 × 0.7
  assert.ok(Math.abs(tone.confidence - 0.54) < 0.011, `一般 ${tone.confidence}`);
  assert.ok(Math.abs(byId(poor, 'vocal.tone').confidence - 0.28) < 0.011, `差 ${byId(poor, 'vocal.tone').confidence}`);
  // 反方向的（收在正中）不受这一条影响：只按分离质量那一档算
  const layers = byId(fair, 'vocal.layers');
  assert.match(byId(fair, 'profile.width').tag, /single centred/);
  assert.ok(!layers.caveats.some(c => /只会把这个读数往这一边推/.test(c)));
  assert.equal(layers.confidence, 0.8);
  // 伴奏轨里还听得出人声：乐器的结论打九折并写明；顶部的说明里列出漏了多少窗
  const leaky = prompt.write(await withBand(S => { S.crosstalk.voiceInAccomp = { windows: 17, clear: 12, share: 0.71, spans: [] }; }), { vocal: 'female' });
  const clean = prompt.write(await withBand(), { vocal: 'female' });
  assert.ok(Math.abs(byId(leaky, 'inst.guitar').confidence - 0.9 * byId(clean, 'inst.guitar').confidence) < 0.011);
  assert.ok(byId(leaky, 'inst.guitar').caveats.some(c => /伴奏轨里还漏着人声/.test(c)));
  assert.ok(leaky.evidence.notes.some(t => /伴奏轨里还听得出人声的时间窗：12 \/ 17/.test(t)));
  // 人声轨在没人唱的地方还剩多少，也写在说明里
  const floor = prompt.write(await stemRes(S => { S.crosstalk.vocalFloor = { db: -18, seconds: 12 }; }));
  assert.ok(floor.evidence.notes.some(t => /没人唱的地方还剩 −?-?18 dB/.test(t)), floor.evidence.notes.join('\n'));
});

test('乐器的置信度：看过线的窗够不够多、有没有非常明确的；少见的乐器门槛更高；模型认不准的类封顶', () => {
  const c = evidence._internals.instrumentConfidence;
  const x = (very, strong, clear, more) => Object.assign({ very, strong, clear, windows: 40, auc: 0.95 }, more);
  // 常见乐器（吉他、钢琴、合成器、鼓、镲、贝斯）
  assert.equal(c(x(2, 3, 4), false, 'guitar'), 0.85, '2 个窗非常明确、共 4 个窗：高');
  assert.equal(c(x(1, 3, 6), false, 'guitar'), 0.65, '只有 1 个窗非常明确：到不了高');
  assert.equal(c(x(2, 2, 3), false, 'guitar'), 0.65, '窗数不够 4 个：到不了高');
  assert.equal(c(x(0, 1, 3), false, 'piano'), 0.65);
  assert.equal(c(x(0, 0, 5), false, 'piano'), 0.65);
  assert.equal(c(x(0, 2, 2), false, 'piano'), 0.65);
  assert.equal(c(x(0, 1, 2), false, 'piano'), 0.4, '零星两个窗：低');
  assert.equal(c(x(0, 0, 4), false, 'synthesizer'), 0.4);
  // 少见的乐器
  assert.equal(c(x(2, 2, 5), false, 'saxophone'), 0.8);
  assert.equal(c(x(2, 2, 4), false, 'saxophone'), 0.6, '窗数不到 5 个');
  assert.equal(c(x(0, 1, 3), false, 'cello'), 0.6);
  assert.equal(c(x(0, 0, 6), false, 'cello'), 0.35, '没有一个窗很明确：低');
  assert.equal(c(x(0, 1, 2), false, 'flute'), 0.35);
  // 这一类模型本身认得准不准（测试集 AUC）封顶：≥ 0.92 → 0.85，≥ 0.85 → 0.7，再低 → 0.55
  assert.equal(c(x(2, 2, 5, { auc: 0.9 }), false, 'saxophone'), 0.7);
  assert.equal(c(x(2, 2, 5, { auc: 0.82 }), false, 'clarinet'), 0.55);
  assert.equal(c(x(3, 4, 6, { auc: 0.88 }), false, 'guitar'), 0.7);
  // 模型自带的同类概率偏低（低于真样本的 5 分位）：九折；伴奏轨里漏着人声：再九折
  const faint = x(2, 3, 4, { head: { mean: 0.03, p05: 0.05, p10: 0.1, vetoed: 0 } });
  assert.ok(Math.abs(c(faint, false, 'guitar') - 0.765) < 1e-9);
  assert.ok(Math.abs(c(faint, true, 'guitar') - 0.6885) < 1e-9);
  assert.equal(c(x(2, 3, 4, { head: { mean: 0.2, p05: 0.05, p10: 0.1, vetoed: 3 } }), false, 'guitar'), 0.85, '同类概率够高：不打折');
  assert.ok(Math.abs(c(x(2, 3, 4), true, 'guitar') - 0.765) < 1e-9);
  assert.equal(evidence.levelOf(0.765), 'high');
  assert.equal(evidence.levelOf(0.6885), 'medium');
});

test('乐器的结论：时间线、叫法、打折的原因都写在数据里；叫不准时用含糊的叫法', async () => {
  const w = prompt.write(await withBand(), { vocal: 'female' });
  const g = byId(w, 'inst.guitar');
  assert.equal(g.level, 'high');
  assert.equal(g.tag, 'electric guitar', '模型自带的电吉他概率是木吉他的 3 倍以上才叫电吉他');
  assert.deepEqual([g.measures.windowsVery, g.measures.windowsStrong, g.measures.windowsClear], [4, 6, 8]);
  assert.equal(g.source, 'model');
  assert.ok(g.evidence.length >= 1 && g.evidence[0].t0 >= 10 && g.evidence[0].t1 <= 62, JSON.stringify(g.evidence));
  assert.match(g.claimEn, /^Electric guitar heard clearly at 0:1\d–\d:\d\d \(first in /);
  assert.ok(Math.abs(g.measures.headProb - 0.3) < 0.01);
  // 钢琴和电钢琴的概率接近：只说“键盘”，并写明为什么
  const k = byId(w, 'inst.piano');
  assert.equal(k.tag, 'keys');
  assert.match(k.claim, /^键盘/);
  assert.ok(k.caveats.some(c => /是钢琴还是电钢琴分不清/.test(c)));
  assert.equal(k.level, 'medium', '只有两个窗，但都非常明确：中');
  // 大提琴和小提琴都听出来：并成“弓弦乐”一条
  const s = byId(w, 'inst.strings');
  assert.equal(s.tag, 'bowed strings');
  assert.equal(s.level, 'medium');
  assert.ok(!byId(w, 'inst.cello') && !byId(w, 'inst.violin'));
  assert.deepEqual([s.measures.celloWindows, s.measures.violinWindows], [3, 2]);
  // 两件乐器有两个窗是重叠的：并起来是 3 个窗、一段时间，不把同一段时间算两遍
  assert.equal(s.measures.windowsClear, 3);
  assert.equal(s.evidence.length, 1);
  assert.match(s.claim, /里 3 个听出/);
  // 进来的先后按时间排：键盘（开头）→ 人声 → 吉他 → … → 弓弦
  const order = /Order of entry: ([^\n]*?)\. /.exec(w.prompts.producer.en)[1].split(' → ').map(x => x.replace(/ \d+:\d\d.*$/, ''));
  assert.deepEqual(order.filter(x => ['keys', 'vocal', 'electric guitar', 'bowed strings'].includes(x)), ['keys', 'vocal', 'electric guitar', 'bowed strings']);

  // 电钢琴概率是钢琴的 1.5 倍以上：叫电钢琴；反过来叫钢琴
  const named = async (probs) => {
    const { duration } = await fixture();
    const res = await stemRes((S, r) => { S.instruments = instruments(['piano', 'guitar'], { piano: { 0: 4.5, 1: 4.5, 2: 3.5 }, guitar: { 6: 4.5, 7: 4.5, 8: 4.5, 9: 4.5 } }, probs, duration, r.d.sections); });
    return prompt.write(res);
  };
  const ep = await named({ 0: { 'Electric piano': 0.3, Piano: 0.1 }, 1: { 'Electric piano': 0.3, Piano: 0.1 }, 2: { 'Electric piano': 0.3, Piano: 0.1 } });
  assert.equal(byId(ep, 'inst.piano').tag, 'electric piano');
  const pn = await named({ 0: { Piano: 0.4, 'Electric piano': 0.05 }, 1: { Piano: 0.4 }, 2: { Piano: 0.4 } });
  assert.equal(byId(pn, 'inst.piano').tag, 'piano');
  // 木吉他 / 电吉他差不到 3 倍：只说吉他
  const gt = await named({ 6: { 'Acoustic guitar': 0.2, 'Electric guitar': 0.1 }, 7: { 'Acoustic guitar': 0.2, 'Electric guitar': 0.1 }, 8: { 'Acoustic guitar': 0.2, 'Electric guitar': 0.1 }, 9: { 'Acoustic guitar': 0.2, 'Electric guitar': 0.1 } });
  assert.equal(byId(gt, 'inst.guitar').tag, 'guitar');
  const ag = await named({ 6: { 'Acoustic guitar': 0.3, 'Electric guitar': 0.05 }, 7: { 'Acoustic guitar': 0.3 }, 8: { 'Acoustic guitar': 0.3 }, 9: { 'Acoustic guitar': 0.3 } });
  assert.equal(byId(ag, 'inst.guitar').tag, 'acoustic guitar');
});

test('没有分轨（降级）：照样出结果；人声和配器的结论只来自整曲、置信度下调，并逐条写明哪些结论因此变弱', async () => {
  const { resMix } = await fixture();
  const stem = prompt.write(await stemRes(), { vocal: 'female' });
  const failed = structuredClone(resMix);
  failed.separation = { ok: false, reason: 'download', message: '分离模型没有下载下来' };
  const w = prompt.write(failed, { vocal: 'female' });
  assert.equal(w.evidence.mode, 'mix');
  assert.equal(w.evidence.quality, null);
  // 还是一份完整的输出
  assert.ok(w.prompts.suno.full.length > 100 && w.prompts.suno.short.length > 40 && w.prompts.producer.en.length > 300);
  assert.ok(w.prompts.suno.full.includes('124 BPM') && w.prompts.suno.full.includes('A minor'));
  // 没有任何一条结论自称来自人声轨 / 伴奏轨 / 模型
  assert.ok(w.findings.every(f => f.source === 'mix' || f.source === 'user'), w.findings.map(f => f.source).join(','));
  assert.ok(!w.findings.some(f => /^(vocal|inst|bg)\./.test(f.id)));
  // 说明：先写为什么没有分轨，再逐条写哪些结论变弱；中英文各一份、条数相同
  assert.match(w.evidence.notes[0], /^分离模型没有下载下来。这里的结论全部来自整曲，没有分轨：$/);
  assert.match(w.evidence.notesEn[0], /^The separation model could not be downloaded\. Every conclusion here comes from the full mix:$/);
  assert.equal(w.evidence.notes.length, w.evidence.notesEn.length);
  const notes = w.evidence.notes.join('\n');
  for (const k of ['音域、颤音、滑音', '音色、气声、咬字、叠唱、混响', '乐器构成和各段的进出', '鼓的质感', '和弦进行', '置信度下调', '速度、调、鼓型、段落和响度不受影响']) assert.ok(notes.includes(k), `说明里没有提到：${k}`);
  // 解读块的第一块就是这件事
  assert.equal(w.blocks[0].id, 'evidence');
  assert.equal(w.blocks[0].title, '这次没有分轨');
  // 同一条结论，降级之后置信度更低，并带原因
  const pair = (pred) => [stem.findings.find(pred), w.findings.find(pred)];
  for (const tag of ['long flowing phrases', 'sustained pads']) {
    const [a, b] = pair(f => f.tag === tag);
    assert.ok(a && b, tag);
    assert.ok(b.confidence < a.confidence, `${tag}: 分轨 ${a.confidence} / 整曲 ${b.confidence}`);
    assert.ok(b.caveats.some(c => /^没有分轨/.test(c)), `${tag}: ${b.caveats.join(' / ')}`);
    assert.ok(b.level !== 'low', '下调不会让原本写得出来的词掉出提示词');
  }
  const [ha, hb] = pair(f => f.id === 'harmony.progression');
  assert.ok(hb.confidence < ha.confidence);
  assert.equal(hb.source, 'mix');
  assert.ok(hb.caveats.some(c => /没有分轨/.test(c)));
  // 速度、调、鼓型不受影响
  for (const tag of ['124 BPM', 'A minor', 'four-on-the-floor kick']) {
    const [a, b] = pair(f => f.tag === tag);
    assert.equal(a.confidence, b.confidence, tag);
  }
  // 人声轨上才量得到的东西（音色、气声、咬字、叠唱、混响）一概不写
  const text = [w.prompts.suno.full, w.prompts.suno.short, w.prompts.udio.en, w.prompts.musicful.en, w.prompts.producer.en].join('\n');
  assert.ok(!/vocal range|reverb tail|breath|centred lead vocal|upper-mid edge|legato delivery|vocal tone/.test(text), text);
  assert.ok(!w.prompts.producer.en.includes('The vocal enters at'));
  // 每一种没有分轨的原因都有中英文两句话
  const separate = require('../js/separate.js');
  for (const r of Object.keys(separate.REASONS)) assert.ok(evidence.REASON_EN[r], `原因 ${r} 没有英文说明`);
  for (const r of ['skipped', 'cancelled', 'memory', 'crash', 'slow']) {
    const res = structuredClone(resMix);
    res.separation = { ok: false, reason: r, message: separate.REASONS[r] };
    const out = prompt.write(res);
    assert.ok(out.evidence.notes[0].startsWith(separate.REASONS[r].replace(/[。.]?$/, '。')), r);
    assert.ok(out.evidence.notesEn[0].startsWith(evidence.REASON_EN[r]), r);
  }
});

test('你选了纯音乐、原曲却有人声：人声的结论照实留在表里，但不进提示词和描述', async () => {
  const w = prompt.write(await stemRes(), { vocal: 'instrumental' });
  const vocal = w.findings.filter(f => /^vocal\./.test(f.id));
  assert.ok(vocal.length >= 8);
  for (const f of vocal) { assert.equal(f.muted, true, f.id); assert.equal(f.inPrompts, false, f.id); }
  assert.ok(w.prompts.suno.full.includes('instrumental'));
  assert.ok(!/vocal range|vibrato|female/.test(w.prompts.suno.full), w.prompts.suno.full);
  assert.match(w.prompts.producer.en, /The original does have a vocal \(from 0:04, sung for 7\d% of the track\); it is left out here because you chose instrumental\./);
  assert.ok(!w.prompts.producer.en.includes('The voice spans'));
  assert.match(w.prompts.producer.en, /Instrumental throughout \(your choice\)\./);
  // “进来的先后”里也不出现人声
  assert.ok(!/Order of entry:[^\n]*vocal/.test(w.prompts.producer.en));
});

test('人声轨是空的（纯音乐）：写一条“没有找到成段的人声”，按纯音乐出词；你选了人声就以你选的为准', async () => {
  const song = demo.renderSong(demo.DEMOS[1]), silent = new Float32Array(song.channels[0].length);
  const res = await listen.deepListen(song);
  await listen.withStems(res, song.channels, { vocals: [silent, silent], frames: { mix: [100], voc: [0.1], amb: [1] }, tags: null });
  assert.equal(res.stems.vocal.present, false);
  const w = prompt.write(structuredClone(res));
  const none = byId(w, 'vocal.none');
  assert.ok(none && none.inPrompts);
  assert.equal(none.tag, 'instrumental');
  assert.equal(none.source, 'vocal-stem');
  assert.ok(w.prompts.suno.full.includes('instrumental'));
  assert.ok(!w.findings.some(f => /^vocal\.(range|tone|vibrato)/.test(f.id)));
  assert.match(w.vocalHint, /没有找到成段的人声/);
  const chosen = prompt.write(structuredClone(res), { vocal: 'female' });
  assert.equal(byId(chosen, 'vocal.none').tag, '', '你选了女声：这条结论留着，但不再出“纯音乐”这个词');
  assert.ok(chosen.prompts.suno.full.includes('female vocals') && !/\binstrumental\b/.test(chosen.prompts.suno.full));
});

test('男声 / 女声：音区和声音类别模型一致才给到高；只有一边给出判断是中；和你选的不一致时以你选的为准', async () => {
  const vt = evidence._internals.vocalType;
  const S = (median, female, male) => ({ voice: { range: { median } }, classes: { vocal: [{ name: 'Female singing', mean: female, peak: female, peakAt: 10, over: 1, windows: 5 }, { name: 'Male singing', mean: male, peak: male, peakAt: 12, over: 1, windows: 5 }] } });
  assert.deepEqual([vt(S(66, 0.3, 0.02)).type, vt(S(66, 0.3, 0.02)).confidence], ['female', 0.8]);
  assert.deepEqual([vt(S(50, 0.01, 0.2)).type, vt(S(50, 0.01, 0.2)).confidence], ['male', 0.8]);
  assert.deepEqual([vt(S(58, 0.3, 0.02)).type, vt(S(58, 0.3, 0.02)).confidence], ['female', 0.65], '音区在中间、只有模型给出判断');
  assert.deepEqual([vt(S(66, 0.1, 0.1)).type, vt(S(66, 0.1, 0.1)).confidence], ['female', 0.5], '模型两边差不多、只有音区给出判断');
  assert.deepEqual([vt(S(50, 0.3, 0.02)).type, vt(S(50, 0.3, 0.02)).confidence], ['female', 0.35], '音区和模型相反：以模型为准，但只有低置信度');
  assert.equal(vt(S(58, 0.05, 0.05)).type, null);
  // 素材里只有音区（没有模型）：女声，中等
  const auto = prompt.write(await stemRes());
  assert.deepEqual([byId(auto, 'vocal.type').tag, byId(auto, 'vocal.type').level], ['female vocals', 'medium']);
  assert.ok(auto.prompts.suno.full.includes('female vocals'));
  assert.match(auto.vocalHint, /自动判断为女声/);
  // 你选了男声：以你选的为准，自动判断的那条降成低置信度并写明
  const man = prompt.write(await stemRes(), { vocal: 'male' });
  const t = byId(man, 'vocal.type');
  assert.equal(t.level, 'low');
  assert.ok(t.caveats.some(c => /和你手动选的不一致/.test(c)));
  assert.ok(man.prompts.suno.full.includes('male vocals') && !man.prompts.suno.full.includes('female vocals'));
});

test('测量值都有中文名：源码里写进结论的每一个测量键，依据表里都有对应的叫法和写法', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../js/evidence.js'), 'utf8');
  const keys = new Set();
  const collect = body => { for (const m of (',' + body).matchAll(/[,{]\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/g)) keys.add(m[1]); };
  for (let i = src.indexOf('measures:'); i >= 0; i = src.indexOf('measures:', i + 9)) {
    const j = src.indexOf('{', i);
    if (j < 0 || j - i > 40) continue;
    let depth = 0, k = j;
    for (; k < src.length; k++) { if (src[k] === '{') depth++; else if (src[k] === '}' && !--depth) break; }
    collect(src.slice(j + 1, k));
  }
  // 乐器那几条另外带进来的测量值
  for (const m of src.matchAll(/\{ (electricPianoProb|electricGuitarProb|celloWindows|headProb)[^}]*\}/g)) collect(m[0].slice(1, -1));
  assert.ok(keys.size >= 90, `只找到 ${keys.size} 个测量键，核对的办法可能失效了`);
  const missing = [...keys].filter(k => !evidence.MEASURES[k]);
  assert.deepEqual(missing, [], '这些测量值在界面上会露出内部的键名');
  for (const [k, def] of Object.entries(evidence.MEASURES)) {
    assert.ok(CJK.test(def[0]) && ['db', 'pct', 'p', 's', 'clock', 'hz', 'n', 'times', 'frames', 'st', 'cents', 'perSec', 'lu', 'note', 'bpm', 'ms', 'pctRaw', 'x'].includes(def[1]), k);
  }
  // 写法
  const list = evidence.measureList({ measures: { firstSec: 17.5, share: 0.58, sideVsMidDb: -11.2, lowMidi: 53, rateHz: 6.1, extentCents: 27, femaleProb: 0.314, byModel: 'female', sibilants: 12, hummingPeak: null } }, m => 'N' + m);
  assert.deepEqual(list.map(x => x.text), ['0:18', '58%', '−11.2 dB', 'N53', '6.1 Hz', '±27 音分', '0.31', '女声', '12 个']);
  // 速度那几项：BPM 带一位小数，离格线的距离是毫秒，逐窗波动本身已经是百分数
  const tempo = evidence.measureList({ measures: { bpm: 160.02, altBpm: 80, gridResidualMs: 5.6, windowCvPct: 0.05, hatEntrySec: 24.01, chorusCentre: 59, chorusHold: 0.54 } }, m => 'N' + m);
  assert.deepEqual(tempo.map(x => x.text), ['160.0 BPM', '80.0 BPM', '6 毫秒', '0.05%', '0:24', 'N59', '54%']);
  assert.deepEqual(tempo.map(x => x.label).slice(0, 4), ['速度', '同一张网格的另一种数法', '起音离格线（中位）', '逐窗速度的波动（变异系数）']);
});

test('单声道文件和清唱：不报伴奏的声像宽度；最低也到不了 E3 的“低音线”不当成贝斯', async () => {
  const base = prompt.write(await stemRes(), { vocal: 'female' });
  assert.ok(byId(base, 'space.width'), '立体声、有伴奏：有这一条');
  assert.notEqual(byId(base, 'bass.line').level, 'low');

  // 单声道（左右完全一样）：没有声像可言
  const mono = prompt.write(await stemRes((S, res) => { res.f.width = 0; }), { vocal: 'female' });
  assert.ok(!byId(mono, 'space.width'));
  assert.ok(!byId(mono, 'vocal.layers'));
  assert.doesNotMatch(allPrompts(mono), /Stereo spread of the accompaniment|side \d+(\.\d)? dB below the centre/);

  // 清唱：伴奏轨几乎是空的，量到的宽度只是分离的残留；32–260 Hz 里跟到的“低音线”是人声的低音区
  const acap = prompt.write(await stemRes(S => { S.quality.vocShare = 0.97; }), { vocal: 'female' });
  assert.ok(!byId(acap, 'space.width'));
  const b = byId(acap, 'bass.line');
  assert.equal(b.level, 'low');
  assert.ok(b.caveats.some(c => /不是贝斯/.test(c)), b.caveats.join(' / '));
  assert.doesNotMatch(acap.prompts.producer.en, /Bass between|low end steps up/);

  // 有伴奏，但这条线最低也在 E3 以上：同样不当贝斯
  const high = prompt.write(await stemRes((S, res) => { const B = res.d.instruments.bass; B.lo = 54; B.hi = 60; }), { vocal: 'female' });
  assert.equal(byId(high, 'bass.line').level, 'low');
  assert.doesNotMatch(high.prompts.producer.en, /Bass between/);
});

test('小工具：全曲的什么位置、和弦名、调内调外、音名的升降号', () => {
  const I = evidence._internals;
  assert.deepEqual([I.whenWord(10, 200)[0], I.whenWord(80, 200)[0], I.whenWord(150, 200)[0], I.whenWord(190, 200)[0]], ['early in the song', 'midway through', 'late in the song', 'at the very end']);
  assert.deepEqual(I.parseChord('Am'), { root: 9, minor: true });
  assert.deepEqual(I.parseChord('E♭'), { root: 3, minor: false });
  assert.deepEqual(I.parseChord('F#m'), { root: 6, minor: true });
  assert.equal(I.parseChord('N'), null);
  const cMinor = { tonic: 0, mode: 'minor' }, cMajor = { tonic: 0, mode: 'major' };
  assert.equal(I.inKey(I.parseChord('G'), cMinor), true, '小调的属和弦用大三和弦不算调外');
  assert.equal(I.inKey(I.parseChord('D'), cMinor), false, 'D 大三和弦的升 F 不在 C 小调里');
  assert.equal(I.inKey(I.parseChord('Am'), cMajor), true);
  assert.equal(I.inKey(I.parseChord('A'), cMajor), false);
  assert.equal(evidence.uniAcc('F#3 to Eb5 in Bb major, Abrupt Bm'), 'F♯3 to E♭5 in B♭ major, Abrupt Bm');
  assert.deepEqual([0.75, 0.74, 0.5, 0.49].map(evidence.levelOf), ['high', 'medium', 'medium', 'low']);
  assert.deepEqual([[-30, 0], [-17, 1], [-11, 2], [-5, 3], [-1, 4]].map(([v, want]) => I.where(v, evidence.REF.width) === want), [true, true, true, true, true]);
});

test('句首大写不动和弦级数：小写的 i 是小三和弦，开头的 b 是降号', () => {
  const make = evidence._internals.make;
  const prog = en => make({ id: 'mix.form.1', area: 'harmony', topic: '和声进行', claim: { en: en + '.', zh: '进行。' }, tag: { en, zh: '进行' }, evidence: [{ t0: 0, t1: 10, zh: '全曲' }], confidence: 0.7, slot: 'harmony', group: 'form', item: { en } });
  for (const en of ['i–VI–III–VII verse progression', 'bVII–I–ii drop progression', 'iv–v bridge']) {
    const d = evidence.describe({ findings: [prog(en)], names: [], notes: [] }, null);
    assert.equal(d.en, 'Harmony — ' + en + '.');
  }
  const d2 = evidence.describe({ findings: [prog('chords change every bar or two')], names: [], notes: [] }, null);
  assert.equal(d2.en, 'Harmony — Chords change every bar or two.');
});

// ---------- 分段人声、交付方式、副歌加宽 ----------

test('分段人声：副歌和主歌各自的中心音、音域分开报；有了这一条，“副歌比主歌高几个半音”不再重复进提示词', async () => {
  const w = prompt.write(await stemRes());
  const f = byId(w, 'vocal.parts');
  assert.match(f.claim, /^分段看：副歌的人声锁在 A5（占这部分音符时间的 50%；绝大多数音在 C5–A5）；主歌更低，锁在 E5（占这部分音符时间的 50%；绝大多数音在 A4–E5）。$/);
  assert.equal(f.tag, 'chorus vocal held on A5, verse vocal held on E5');
  assert.deepEqual([f.measures.chorusCentre, f.measures.verseCentre, f.measures.chorusSections, f.measures.verseSections], [81, 76, 3, 2]);
  assert.ok(f.measures.chorusNoteSec > 30 && f.measures.verseNoteSec > 20, '每一部分量了多少秒的音符也记下来');
  // 证据是一段一条，带时间
  assert.ok(f.evidence.length >= 4 && f.evidence.every(e => e.t1 > e.t0 && /最常停在/.test(e.zh)), JSON.stringify(f.evidence));
  assert.ok(w.prompts.suno.full.includes('chorus vocal held on A5, verse vocal held on E5'), w.prompts.suno.full);
  // 同一件事不说两遍：整句还在依据表里，但不再出描述词
  const reg = byId(w, 'vocal.register');
  assert.match(reg.claim, /^副歌的音区比主歌高 4 个半音/);
  assert.equal(reg.tag, '');
  assert.ok(!/chorus .* semitones? (higher|above)/.test(w.prompts.suno.full), w.prompts.suno.full);
});

test('分段人声：两部分差不到 4 个半音、又都没有锁在一个音上，就只留整句，不出描述词', async () => {
  // 每个音一样长（谁也不占一半）；副歌中间那个音降两个半音，两部分的中位只差 2 个半音
  const res = await stemRes((S, r) => {
    const chorus = t => r.d.sections.some(sc => sc.role === 'chorus' && t >= sc.start && t < sc.end);
    S.voice.notes.forEach(n => { n.t1 = n.t0 + 0.8; if (chorus(n.t0) && Math.round(n.midi) === 76) n.midi = 74; });
  });
  const w = prompt.write(res), f = byId(w, 'vocal.parts');
  assert.ok(f, '整句还在依据表里');
  assert.ok(f.measures.chorusHold < 0.5 && f.measures.verseHold < 0.5, JSON.stringify(f.measures));
  assert.ok(!/锁在/.test(f.claim), f.claim);
  assert.equal(f.tag, '');
  assert.ok(!/chorus vocal (held|around|most often)/.test(w.prompts.suno.full), w.prompts.suno.full);
});

test('人声的交付方式：声音类别模型在人声轨上听到的是说话多过唱歌、音高却大多是稳的，写成“旋律说唱式的半说半唱”；没有这份读数就不写', async () => {
  assert.equal(byId(prompt.write(await stemRes()), 'vocal.delivery'), undefined, '没有类别模型的读数：不猜');
  const cls = (speech, sing, rap) => S => {
    S.classes = Object.assign({ mood: [], genre: [] }, S.classes, { vocal: [
      { name: 'Speech', mean: speech, over: Math.round(11 * Math.min(1, speech * 3)), windows: 11 },
      { name: 'Singing', mean: sing, over: 3, windows: 11 }, { name: 'Rapping', mean: rap, over: rap >= 0.1 ? 6 : 0, windows: 11 }] });
  };
  // 说话为主、音高稳：半说半唱
  let w = prompt.write(await stemRes(cls(0.3, 0.08, 0.02))), f = byId(w, 'vocal.delivery');
  // 短语由人声画像的词表出：唱法 = 旋律说唱
  assert.equal(byId(w, 'profile.delivery').tag, 'melodic rap');
  assert.equal(byId(w, 'profile.delivery').source, 'model');
  assert.ok(w.profile.rap, '检测到说唱：说唱专项出现');
  assert.equal(f.source, 'model');
  assert.ok(f.confidence <= 0.65 && f.level !== 'low', `${f.level} ${f.confidence}`);
  assert.ok(f.measures.speechProb === 0.3 && f.measures.singProb === 0.08 && f.measures.pitchedShare >= 0.4, JSON.stringify(f.measures));
  assert.ok(w.prompts.suno.full.includes('melodic rap'));
  // 唱为主：不写交付方式
  assert.equal(byId(prompt.write(await stemRes(cls(0.05, 0.4, 0))), 'vocal.delivery'), undefined);
  // 说话的概率不到唱的 1.5 倍：还算唱
  assert.equal(byId(prompt.write(await stemRes(cls(0.14, 0.12, 0))), 'vocal.delivery'), undefined);
  // 窗太少（不到 4 个）：不下结论
  assert.equal(byId(prompt.write(await stemRes(S => { cls(0.3, 0.08, 0)(S); S.classes.vocal.forEach(c => { c.windows = 3; c.over = Math.min(c.over, 3); }); })), 'vocal.delivery'), undefined);
  // 模型直接听到说唱、稳住音高的时间又少：说唱
  w = prompt.write(await stemRes(S => { cls(0.2, 0.05, 0.25)(S); S.voice.range.noteSec = 0.2 * S.vocal.sung; }));
  assert.equal(byId(w, 'profile.delivery').tag, 'rhythmic rap');
});

test('副歌人声更宽：每一遍副歌都比任何一段主歌宽、平均宽 2 dB 以上才写，写成量到的对比加“像是叠唱或加宽”；有一段主歌更宽就不写', async () => {
  const roleW = (ch, vs) => (S, res) => {
    let c = 0, v = 0;
    S.voice.width = Object.assign({}, S.voice.width, { overall: -9.5, bySection: res.d.sections.map(s => (s.role === 'chorus' ? ch[c++] : s.role === 'verse' ? vs[v++] : null)) });
  };
  let w = prompt.write(await stemRes(roleW([-7.5, -7.8, -7.6], [-10.2, -10.4]))), f = byId(w, 'vocal.layers');
  assert.match(f.claim, /^人声整体的声像宽度普通（侧声道比中间低 10 dB），但每一遍副歌都比任何一段主歌宽（侧声道比中间低 7\.6 dB，主歌低 10\.3 dB；3 段副歌、2 段主歌）：副歌像是叠了几遍，或者加了加宽的效果。$/);
  assert.equal(byId(w, 'profile.harmonySections').tag, 'layered vocals in the chorus');
  assert.deepEqual([f.measures.chorusSideDb, f.measures.verseSideDb, f.measures.chorusWiderDb, f.measures.chorusSections, f.measures.verseSections], [-7.6, -10.3, 2.7, 3, 2]);
  assert.ok(f.confidence <= 0.7, '量得到的是宽度差，“叠唱”是解读：置信度封顶');
  assert.ok(f.evidence.length >= 3 && f.evidence.every(e => /侧声道比中间低 \d+\.\d dB/.test(e.zh)), JSON.stringify(f.evidence));
  assert.ok(w.prompts.suno.full.includes('layered vocals in the chorus'));
  // 有一段主歌和副歌一样宽：不是“每一遍副歌都更宽”
  w = prompt.write(await stemRes(roleW([-7.5, -7.8, -7.6], [-10.2, -7.4])));
  f = byId(w, 'vocal.layers');
  assert.ok(!/每一遍副歌/.test(f.claim) && !byId(w, 'profile.harmonySections'), f.claim);
  // 只宽 1 dB：在噪声里，不写
  f = byId(prompt.write(await stemRes(roleW([-9.2, -9.3, -9.1], [-10.2, -10.4]))), 'vocal.layers');
  assert.ok(!/每一遍副歌/.test(f.claim), f.claim);
  // 副歌的伴奏本身也宽出 3 dB 以上：可能是伴奏漏进人声轨，再降一档并写明
  const bleed = prompt.write(await stemRes((S, res) => {
    roleW([-7.5, -7.8, -7.6], [-10.2, -10.4])(S, res);
    res.d.sections.forEach((s, i) => { if (S.levels[i]) S.levels[i].accompWidth = s.role === 'chorus' ? -8 : -14; });
  }));
  const fb = byId(bleed, 'vocal.layers');
  assert.ok(fb.confidence < f.confidence || fb.confidence <= 0.5, `${fb.confidence}`);
  assert.ok(fb.caveats.some(c => /伴奏/.test(c)), JSON.stringify(fb.caveats));
});

// ---------- 人声画像：自动预填、用户改写、预算与“核心特质进前 200 字符” ----------

const vprofile = require('../js/vocalprofile.js');
const pfield = (w, id) => { for (const c of w.profile.categories) for (const f of c.fields) if (f.id === id) return f; };
const ptags = (w, text) => w.tags.filter(t => t.profile && text.includes(t.en));

test('人声画像自动预填：量得到的（音区、质地、颤音、叠唱宽度）带置信度和数值；量不了的（情绪、口音、麦克风、音高修正）留空不猜', async () => {
  const w = prompt.write(await stemRes(), {});
  assert.ok(w.profile, '分出人声轨就有画像');
  // 音区：最低 A4、最高 A5，来自人声轨，带数值
  assert.deepEqual(['lowNote', 'highNote', 'coreLow', 'coreHigh'].map(id => pfield(w, id).value), [69, 81, 69, 81]);
  for (const id of ['lowNote', 'highNote', 'vibrato', 'texture', 'width']) {
    const f = pfield(w, id);
    assert.equal(f.origin, 'auto', id);
    assert.match(f.status, /^(.+：)?自动测量 · 置信度(高|中|低) 0\.\d+ · /, `${id}: ${f.status}`);
  }
  assert.equal(pfield(w, 'vibrato').value, 'light');
  assert.match(pfield(w, 'vibrato').status, /64 秒长音里 30% 带颤音（约 5\.5 Hz、±37 音分）/);
  // 测不准的不猜
  for (const id of ['emotion', 'age', 'accent', 'mic', 'tuning', 'compression', 'delay', 'fx', 'language', 'power', 'adlibs']) {
    const f = pfield(w, id);
    assert.equal(f.origin, 'none', id);
    assert.ok(f.value == null || f.value === '' || (Array.isArray(f.value) && !f.value.length), `${id}: ${JSON.stringify(f.value)}`);
  }
  // 证据表：画像行归在“人声画像”，来源是人声轨，带数值
  const rows = w.findings.filter(f => f.area === 'profile');
  assert.ok(rows.length >= 5 && rows.every(f => f.source === 'vocal-stem' && f.origin === 'auto' && f.measures && Object.keys(f.measures).length), JSON.stringify(rows.map(f => [f.id, f.source, f.origin])));
  for (const k of ['rateHz', 'extentCents', 'share']) assert.equal(byId(w, 'profile.vibrato').measures[k], byId(w, 'vocal.vibrato').measures[k], k);
  // 短语只从画像出：量到的那条不再自己带短语
  assert.equal(byId(w, 'vocal.vibrato').tag, '');
  assert.equal(byId(w, 'profile.vibrato').tag, 'light vibrato on held notes');
  // 在常见范围里的读数、置信度低的读数：预填给你看，但不进提示词
  assert.equal(pfield(w, 'breathiness').written, false);
  assert.equal(pfield(w, 'voiceType').written, false);
  assert.ok(!/soprano|no breathiness|restrained/.test(allPrompts(w)), allPrompts(w));
  // 没有选说唱、也没听到说唱：不出现说唱专项
  assert.equal(w.profile.rap, false);
  assert.ok(!w.profile.categories.some(c => c.id === 'rap'));
});

test('人声画像：你的选择盖过自动测量——量到的那条标为不采用，所有输出跟着换；确认一项低置信度的读数才写进去', async () => {
  const res = await stemRes();
  const w = prompt.write(res, { voiceProfile: { vibrato: 'none', voiceType: 'soprano', emotion: ['intimate'], mic: 'close' } });
  const text = allPrompts(w);
  assert.ok(!text.includes('light vibrato'), text);
  for (const out of [w.prompts.suno.full, w.prompts.udio.en, w.prompts.producer.en]) assert.ok(out.includes(byId(w, 'profile.vibrato').tag), out);
  const src = byId(w, 'vocal.vibrato');
  assert.ok(src.muted && src.caveats.some(c => /你/.test(c)), JSON.stringify(src.caveats));
  assert.equal(byId(w, 'profile.vibrato').source, 'user');
  assert.equal(pfield(w, 'vibrato').origin, 'user');
  // 和自动测量一致的选择：算“确认”，写进提示词
  assert.equal(pfield(w, 'voiceType').origin, 'confirmed');
  assert.ok(w.prompts.suno.full.includes('soprano'));
  // 制作人描述分开写：自动测量 / 你选的
  assert.match(w.prompts.producer.en, /Vocal profile, measured: /);
  assert.match(w.prompts.producer.en, /Vocal profile, your choices: [^\n]*intimate/);
  assert.match(w.prompts.producer.zh, /人声画像（你选的）：/);
  // 还原：不带选择再写一遍，回到自动测量
  const back = prompt.write(res, { voiceProfile: {} });
  assert.ok(back.prompts.suno.full.includes('light vibrato on held notes') && !byId(back, 'vocal.vibrato').muted);
  // “这一项不写”：自动量到的也不进提示词
  const off = prompt.write(res, { voiceProfile: { vibrato: '' } });
  assert.equal(pfield(off, 'vibrato').origin, 'cleared');
  assert.ok(!/vibrato/.test(off.prompts.suno.full), off.prompts.suno.full);
});

test('人声画像的输出映射：核心特质落在 Suno 前 200 字符里；每个平台按各自的字符预算取舍，先留核心和你选的', async () => {
  const big = {
    language: 'mandarin', voiceType: 'soprano', register: 'mixed', resonance: ['mask'], texture: ['warm', 'clear', 'silky'], breathiness: 'medium',
    diction: 'crisp', phrasing: 'legato', delivery: ['sung', 'belt'], ornaments: ['melisma', 'slides', 'breaths'], power: 'strong', dynRange: 'explosive',
    contrast: 'lift', emotion: ['narrative', 'melancholy'], age: 'young', stack: ['doubled', 'thirds'], harmonySections: ['chorus'],
    adlibs: ['hum', 'laugh'], mic: 'close', tuning: 'natural', compression: 'medium', reverb: 'hall', delay: 'slap'
  };
  const w = prompt.write(await stemRes(), { voiceProfile: vprofile.clean(big) });
  const full = w.prompts.suno.full, short = w.prompts.suno.short;
  assert.ok(full.length <= 1000 && short.length <= 200 && w.prompts.udio.en.length <= 1100 && w.prompts.musicful.en.length <= 350);
  // 核心特质（语言、声部、唱法、质地、气声、发声、情绪）按这个顺序、整条落在前 200 个字符里
  const core = w.tags.filter(t => t.profile && t.core && full.includes(t.en));
  assert.ok(core.length >= 4, JSON.stringify(core.map(t => t.en)));
  let chars = 0, last = -1;
  for (const t of core) {
    const at = full.indexOf(t.en);
    assert.ok(at > last, `核心特质按顺序排：${t.en}`);
    last = at; chars += t.en.length + 2;
    if (chars <= vprofile.CORE_CHARS) assert.ok(at + t.en.length <= 200, `${t.en} 应当在前 200 字符里：结束于 ${at + t.en.length}\n${full}`);
  }
  assert.ok(full.indexOf('Mandarin') >= 0 && full.indexOf('Mandarin') < 200 && /soprano/.test(full.slice(0, 200)), full.slice(0, 200));
  // 曲风、速度、调性仍然在最前面
  assert.match(full, /^dance-pop, 124 BPM/);
  // 字符预算：各平台里画像短语的总长不超过预算；短版只留核心
  const len = list => list.reduce((n, t) => n + t.en.length + 2, 0);
  assert.ok(len(ptags(w, full)) <= vprofile.BUDGET.sunoFull + 2, `${len(ptags(w, full))}`);
  assert.ok(len(ptags(w, short)) <= vprofile.BUDGET.sunoShort + 2, `${len(ptags(w, short))}: ${short}`);
  assert.ok(len(ptags(w, w.prompts.musicful.en)) <= vprofile.BUDGET.musicful + 2, w.prompts.musicful.en);
  assert.ok(ptags(w, short).length >= 1 && ptags(w, short).every(t => t.core), short);
  assert.ok(ptags(w, full).length > ptags(w, short).length);
  // 制作人描述不受预算限制：选了的每一项都在
  const chosen = w.findings.filter(f => f.area === 'profile' && (f.origin === 'user' || f.origin === 'confirmed'));
  assert.equal(chosen.length, Object.keys(big).length);
  for (const f of chosen) {
    assert.ok(f.source === 'user' && f.tag && !CJK.test(f.tag), `${f.id}: ${f.tag}`);
    assert.ok(w.prompts.producer.en.includes(f.tag), `制作人描述缺 ${f.tag}`);
  }
  assert.ok(chosen.some(f => !full.includes(f.tag)), 'Style 里放不下的画像短语只留在制作人描述里');
  // 取舍时先留你选的：自动量到的非核心项不会挤掉你选的
  const autoIn = w.tags.filter(t => t.profile && !t.user && full.includes(t.en)).length, userOut = chosen.filter(f => !full.includes(f.tag)).length;
  assert.ok(userOut > 0 && autoIn === 0, `${autoIn} 条自动项在、${userOut} 条你选的不在`);
});

test('人声画像只在有人声时生效：整曲模式没选人声、纯音乐都不带画像，传进来的选择一个字也不进输出；选了男声 / 女声才用', async () => {
  const { resMix } = await fixture();
  const vp = { texture: ['warm'], emotion: ['intimate'], delivery: ['whisper'] };
  const plain = prompt.write(structuredClone(resMix), {}), withVp = prompt.write(structuredClone(resMix), { voiceProfile: vp });
  assert.equal(plain.profile, null);
  assert.equal(withVp.profile, null);
  assert.equal(allPrompts(withVp), allPrompts(plain));
  const inst = prompt.write(await stemRes(), { vocal: 'instrumental', voiceProfile: vp });
  assert.equal(inst.profile, null);
  assert.ok(!/warm vocal|intimate|whisper/.test(allPrompts(inst)));
  // 整曲模式选了女声：画像可填，但没有人声轨，量不了的项目写明“量不了”，不猜
  const fem = prompt.write(structuredClone(resMix), { vocal: 'female', voiceProfile: vp });
  assert.ok(fem.profile && /warm vocal tone/.test(fem.prompts.suno.full) && /whisper/.test(fem.prompts.suno.full), fem.prompts.suno.full);
  assert.equal(pfield(fem, 'vibrato').origin === 'auto' || /量不了/.test(pfield(fem, 'vibrato').status), true, pfield(fem, 'vibrato').status);
  assert.equal(byId(fem, 'profile.texture').source, 'user');
});

test('人声画像：段落差异只在和全曲不同时写；矛盾组合只提示不拦；预设只带通用特质，不带任何测量数值', async () => {
  const res = await stemRes();
  // 段落设置和全曲一样：不重复写
  let w = prompt.write(res, { voiceProfile: { delivery: ['sung'], power: 'soft', 'verse.delivery': ['sung'], 'chorus.power': 'soft' } });
  assert.ok(!byId(w, 'profile.sections') || !/chorus|verse/.test(byId(w, 'profile.sections').tag), JSON.stringify(byId(w, 'profile.sections')));
  // 不一样：写成“主歌…，副歌…”
  w = prompt.write(res, { voiceProfile: { delivery: ['sung'], 'verse.delivery': ['whisper'], 'chorus.delivery': ['belt'], 'chorus.power': 'strong' } });
  const sec = w.tags.filter(t => t.profile && /verse|chorus/.test(t.en)).map(t => t.en).join(' | ');
  assert.match(sec, /whisper[^|]*verse|verse[^|]*whisper/);
  assert.match(sec, /belt[^|]*chorus|chorus[^|]*belt/);
  assert.equal(w.profile.warnings.filter(x => /耳语/.test(x.zh) && /强声/.test(x.zh)).length, 0, '耳语在主歌、强声在副歌：不同段，不算矛盾');
  // 同一段里耳语 + 强声：提示，但照样写进提示词
  w = prompt.write(res, { voiceProfile: { delivery: ['whisper', 'belt'] } });
  assert.ok(w.profile.warnings.some(x => /耳语/.test(x.zh) && /强声/.test(x.zh) && x.fields.includes('delivery')), JSON.stringify(w.profile.warnings));
  assert.ok(/whisper/.test(w.prompts.suno.full) && /belt/.test(w.prompts.suno.full), w.prompts.suno.full);
  // 预设：只有名字、男女声、类目取值；没有音高、没有任何数值读数
  w = prompt.write(res, { voiceProfile: { emotion: ['healing'], lowNote: 60, highNote: 79 } });
  const p = w.profile.preset;
  assert.deepEqual(Object.keys(p).sort(), ['name', 'traits', 'vocal']);
  for (const k of vprofile.NOTE_FIELDS) assert.ok(!(k in p.traits), k);
  assert.ok(!/\d/.test(JSON.stringify(p)), JSON.stringify(p));
  assert.ok(p.traits.emotion.includes('healing') && p.traits.vibrato === 'light');
  // 套到另一首歌上：预设里的特质成为那首歌的选择，进提示词
  const other = prompt.write(structuredClone((await fixture()).resMix), { vocal: p.vocal || 'female', voiceProfile: vprofile.applyPreset(p) });
  assert.ok(other.prompts.suno.full.includes('light vibrato on held notes') && /healing|soothing|comforting/.test(other.prompts.suno.full), other.prompts.suno.full);
});

test('来源规则：自动预填是测量建议，来源是人声轨、不冒充用户选择；确认或改过以后才算用户选择；套用预设的每一项都标用户选择', async () => {
  const res = await stemRes();
  let w = prompt.write(res, {});
  const auto = w.findings.filter(f => f.area === 'profile');
  assert.ok(auto.length >= 5 && auto.every(f => f.source !== 'user' && f.origin === 'auto'), JSON.stringify(auto.map(f => [f.id, f.source])));
  assert.ok(!w.tags.some(t => t.profile && t.user), '没动过画像：Style 里没有标成“你选的”的词');
  assert.ok(!/your choices/.test(w.prompts.producer.en) && !/你选的/.test(w.prompts.producer.zh));
  // 置信度低的预填（只按音区推的声部）：留在表里，不进任何输出
  const vt = byId(w, 'profile.voiceType');
  assert.ok(vt && vt.level === 'low' && vt.source === 'vocal-stem' && !vt.tag && !/soprano/.test(allPrompts(w)));
  // 点「确认」（把同一个值作为你的选择传进来）：来源变成用户选择，写进提示词
  w = prompt.write(res, { voiceProfile: { voiceType: 'soprano' } });
  assert.deepEqual([byId(w, 'profile.voiceType').source, byId(w, 'profile.voiceType').origin, byId(w, 'profile.voiceType').level], ['user', 'confirmed', 'high']);
  assert.ok(w.prompts.suno.full.includes('soprano voice'));
  assert.ok(w.findings.filter(f => f.area === 'profile' && f.id !== 'profile.voiceType').every(f => f.source !== 'user'), '别的项目还是自动测量');
  // 套用预设：预设里的每一项都是用户选择
  const preset = vprofile.cleanPreset({ name: '温暖清澈女高音', vocal: 'female', traits: { voiceType: 'soprano', texture: ['warm', 'clear'], vibrato: 'clear', emotion: ['healing'] } });
  w = prompt.write(res, { vocal: preset.vocal, voiceProfile: vprofile.applyPreset(preset) });
  for (const id of Object.keys(preset.traits)) assert.equal(byId(w, 'profile.' + id).source, 'user', id);
  assert.ok(w.prompts.suno.full.length <= 1000);
  // 音域不在预设里：还是这首歌自己量的
  assert.deepEqual([byId(w, 'profile.range').source, byId(w, 'profile.range').tag], ['vocal-stem', 'vocal range A4-A5']);
});

test('歌词框标签也由画像驱动：主歌 / 副歌单独设的唱法和叠唱、和声出现的段落写到对应段落的标签里；只有标签的那一版和没选时不变', async () => {
  const res = await stemRes(), plain = prompt.write(res, {});
  const w = prompt.write(res, { voiceProfile: { 'verse.delivery': ['whisper'], 'chorus.delivery': ['belt'], 'chorus.stack': ['multi'], harmonySections: ['bridge'], texture: ['warm'], emotion: ['intimate'] } });
  const lines = w.prompts.lyrics.rich.split('\n'), base = plain.prompts.lyrics.rich.split('\n');
  assert.equal(lines.length, base.length);
  lines.forEach((line, i) => {
    const hint = /^\[Verse/.test(line) ? 'whispered' : /^\[(Drop|Chorus)/.test(line) ? 'belted, stacked harmonies' : /^\[Bridge/.test(line) ? 'layered vocals' : '';
    // 人声提示排在这一段量到的说明前面，后面的说明一个字不动
    assert.equal(line, hint ? base[i].replace(/^(\[[^:\]]+)(: )?/, (m, tag, sep) => tag + ': ' + hint + (sep ? ', ' : '')) : base[i], line);
  });
  assert.ok(lines.filter(l => /whispered/.test(l)).length >= 2 && lines.filter(l => /belted/.test(l)).length >= 2);
  // 分不出段落的选择（质地、情绪）不进歌词框
  assert.ok(!/warm|intimate/.test(w.prompts.lyrics.rich));
  assert.equal(w.prompts.lyrics.bare, plain.prompts.lyrics.bare);
  // 画像不生效（整曲模式没选人声、纯音乐）：歌词框一个字不变
  const { resMix } = await fixture();
  const vp = { 'verse.delivery': ['whisper'], harmonySections: ['chorus'] };
  assert.equal(prompt.write(structuredClone(resMix), { voiceProfile: vp }).prompts.lyrics.rich, prompt.write(structuredClone(resMix), {}).prompts.lyrics.rich);
  assert.equal(prompt.write(res, { vocal: 'instrumental', voiceProfile: vp }).prompts.lyrics.rich, prompt.write(res, { vocal: 'instrumental' }).prompts.lyrics.rich);
  // 输出还是原来那几样，没有多出新的卡片
  assert.deepEqual(Object.keys(w.prompts).sort(), Object.keys(plain.prompts).sort());
});
