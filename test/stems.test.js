'use strict';
// 分轨之后的那一层分析：分离质量的估计、乐器时间线的判定规则、鼓的质感、段落里唱了多少。
// 判定规则用一份很小的假“探针”来测（两维向量、几条线），这样每个窗该是哪一档是确定的；
// 仓库里真正的探针数据另有一条测试核对它自洽。
const test = require('node:test');
const assert = require('node:assert/strict');
const stems = require('../js/stems.js');
const tagdata = require('../js/tagdata.js');
const I = stems._internals;

const SR = 22050;
const logit = p => Math.log(p / (1 - p));

function withProbe(fake, fn) {
  const T = globalThis.TheOne, real = T.tagdata;
  T.tagdata = fake;
  try { return fn(); } finally { T.tagdata = real; }
}
// 假探针：类 0 的分数 = embed[0]，类 1 的分数 = embed[1]。线：弱 1、明确 2、很明确 3、非常明确 4
const LABELS = ['Guitar', 'Harp', 'Flute', 'Piano', 'Electric piano', 'Keyboard (musical)', 'Acoustic guitar', 'Electric guitar', 'Singing', 'Choir'];
function fakeProbe(classes, head) {
  return {
    labels: LABELS,
    probe: {
      classes, auc: classes.map(() => 0.95), recall: classes.map(() => [0.5, 0.6, 0.7, 0.8]),
      very: classes.map(() => 4), strong: classes.map(() => 3), clear: classes.map(() => 2), weak: classes.map(() => 1),
      b: classes.map(() => 0), W: classes.map((_, c) => classes.map((__, k) => (k === c ? 1 : 0))), head
    }
  };
}
/** 每 5 秒一个 10 秒的窗；scores[k] 是各类的分数，probs[k] 是 {类别名: 概率} */
function windows(scores, probs) {
  return scores.map((s, k) => {
    const logits = new Float32Array(LABELS.length).fill(-12);
    Object.entries((probs && probs[k]) || {}).forEach(([name, p]) => { logits[LABELS.indexOf(name)] = logit(p); });
    return { t: k * 5, embed: Float32Array.from(s), logits };
  });
}

test('分离质量：按“拿不准的能量 ÷ 判给人声的能量”估，分三档；几乎没有人声时不估', () => {
  const q = (mix, voc, amb) => I.qualityOf({ mix: [mix], voc: [voc], amb: [amb] });
  // 2.94 − 7.62·log10(amb ÷ voc)
  const good = q(100, 40, 4);
  assert.equal(good.tier, 'good');
  assert.ok(Math.abs(good.sdr - (2.94 + 7.62)) < 0.06, `sdr=${good.sdr}`);
  const fair = q(100, 20, 7);
  assert.equal(fair.tier, 'fair');
  assert.ok(fair.sdr >= stems.SDR_FAIR && fair.sdr < stems.SDR_GOOD);
  const poor = q(100, 20, 14);
  assert.equal(poor.tier, 'poor');
  assert.ok(Math.abs(poor.sdr - (2.94 - 7.62 * Math.log10(0.7))) < 0.06);
  assert.ok(good.sdr > fair.sdr && fair.sdr > poor.sdr, '拿不准的越多，估计的质量越低');
  assert.equal(good.vocShare, 0.4);
  assert.equal(good.ambShare, 0.04);
  assert.equal(q(100, 0.3, 5).tier, 'none', '判给人声的能量不到 0.5%：当作没有人声，不估质量');
  assert.equal(q(100, 0.3, 5).sdr, null);
  assert.equal(q(0, 0, 0).tier, 'none');
  assert.equal(q(100, 50, 0).sdr, 15, '封顶 15 dB');
});

test('连成段：过线的窗相邻就并，中间隔一个“弱”的窗也并，隔一个没过线的不并', () => {
  const rows = Array.from({ length: 10 }, (_, k) => ({ t0: k * 5, t1: k * 5 + 10 }));
  const sp = I.spansOf(rows, [0, 2, 3, 1, 2, 0, 0, 2, 0, 4], 5, 55);
  assert.equal(sp.length, 3);
  assert.deepEqual([sp[0].t0, sp[0].t1, sp[0].windows, sp[0].clear, sp[0].peak], [7.5, 27.5, 4, 3, 3]);
  assert.deepEqual([sp[1].t0, sp[1].t1, sp[1].windows, sp[1].clear], [37.5, 42.5, 1, 1], '单独一个窗：只算窗的中间一半');
  assert.deepEqual([sp[2].t0, sp[2].t1, sp[2].peak], [47.5, 55, 4], '最后一个窗一直算到结尾');
  const first = I.spansOf(rows, [2, 2, 0, 0, 0, 0, 0, 0, 0, 0], 5, 55);
  assert.deepEqual([first[0].t0, first[0].t1], [0, 12.5], '第一个窗从 0 算起');
  assert.equal(I.spansOf(rows, [1, 1, 1, 0, 0, 0, 0, 0, 0, 0], 5, 55).length, 0, '只有“弱”不成段');
});

test('乐器时间线：每个窗按四条线分档，数出各档的窗数、连成段、标出在哪些段落里', () => {
  const scores = [[0, 0], [2.5, 0], [3.5, 0], [4.5, 0], [1.5, 0], [0, 0], [0, 2.5], [0, 0]];
  const sections = [{ start: 0, end: 15 }, { start: 15, end: 45 }];
  const R = withProbe(fakeProbe(['saxophone', 'flute']), () => I.instrumentsOf({ window: 10, accomp: windows(scores) }, 45, sections));
  assert.equal(R.windows, 8);
  assert.equal(R.hop, 5);
  const sax = R.byId.saxophone, fl = R.byId.flute;
  assert.deepEqual([sax.very, sax.strong, sax.clear, sax.weak], [1, 2, 3, 4]);
  assert.deepEqual(sax.spans.map(s => [s.t0, s.t1, s.peak]), [[7.5, 22.5, 4]]);
  assert.deepEqual(sax.sections, [true, true], '和第一段重叠 7.5 秒、第二段 7.5 秒：都算在');
  assert.deepEqual([fl.very, fl.strong, fl.clear, fl.weak], [0, 0, 1, 1]);
  assert.deepEqual(fl.sections, [false, true]);
  assert.equal(sax.head, null, '没有“分类头有判别力”的标记：不做同类概率的检查');
  assert.deepEqual(R.rows[3].levels, [4, 0]);
  assert.equal(sax.windows, 8);
  assert.ok(Math.abs(sax.coverage - 15 / 45) < 0.01);
});

test('乐器时间线：比全曲各窗的中位电平低 20 dB 以上的窗不看（尾音、淡出里什么都可能认出来）', () => {
  const scores = [[4.5, 0], [4.5, 0], [0, 0], [0, 0], [4.5, 0]];
  const levelAt = (t0) => (t0 >= 20 ? -60 : -20);
  const R = withProbe(fakeProbe(['saxophone', 'flute']), () => I.instrumentsOf({ window: 10, accomp: windows(scores) }, 30, [{ start: 0, end: 30 }], levelAt));
  assert.equal(R.quietWindows, 1);
  assert.equal(R.byId.saxophone.clear, 2);
  assert.equal(R.rows[4].quiet, true);
  assert.deepEqual(R.rows[4].levels, [0, 0]);
});

test('乐器时间线：吉他 / 钢琴的窗要模型自带的类别不反对——同类概率不到 0.01、或者更像竖琴的窗不算', () => {
  const head = { family: [[0, 6, 7], [3, 4, 5]], p05: [0.05, 0.06], p10: [0.11, 0.11] };
  const scores = [[4.5, 0], [4.5, 0], [3.5, 0], [3.5, 0], [0, 4.5], [0, 4.5], [0, 0]];
  const probs = [
    { Guitar: 0.3 },                         // 正常：算
    { Guitar: 0.004 },                       // 探针过线，但模型自己几乎不认：不算
    { Guitar: 0.05, Harp: 0.2 },             // 更像竖琴：不算
    { 'Acoustic guitar': 0.1, Harp: 0.02 },  // 同类里任何一个类别够高就行：算
    { Piano: 0.02, 'Electric piano': 0.2 },  // 钢琴一类取最大的：算
    { Piano: 0.001 },                        // 不算
    {}
  ];
  const R = withProbe(fakeProbe(['guitar', 'piano'], head), () => I.instrumentsOf({ window: 10, accomp: windows(scores, probs) }, 40, [{ start: 0, end: 40 }]));
  const g = R.byId.guitar, p = R.byId.piano;
  assert.deepEqual([g.very, g.strong, g.clear, g.weak], [1, 2, 2, 4], '被否决的两个窗降成“弱”');
  assert.equal(g.head.vetoed, 2);
  assert.ok(Math.abs(g.head.mean - 0.2) < 0.001, `听出的两个窗上同类概率的平均：${g.head.mean}`);
  assert.deepEqual([g.head.p05, g.head.p10], [0.05, 0.11]);
  assert.deepEqual(R.rows.map(r => r.levels[0]), [4, 1, 1, 3, 0, 0, 0]);
  assert.deepEqual(g.spans.map(s => [s.t0, s.t1]), [[0, 7.5], [17.5, 22.5]], '连着两个窗被否决：前后不连成一段');
  assert.deepEqual([p.clear, p.head.vetoed], [1, 1]);
  // 限定词：只在“听出”的窗上平均
  assert.equal(R.qualifiers.guitar.windows, 2);
  assert.ok(Math.abs(R.qualifiers.guitar.Guitar - 0.15) < 0.002);
  assert.ok(Math.abs(R.qualifiers.guitar['Acoustic guitar'] - 0.05) < 0.002);
  assert.ok(Math.abs(R.qualifiers.piano['Electric piano'] - 0.2) < 0.002);
  // 只有一个窗被否决：它降成“弱”，前后仍然连成一段
  const R2 = withProbe(fakeProbe(['guitar', 'piano'], head), () => I.instrumentsOf({ window: 10,
    accomp: windows([[4.5, 0], [4.5, 0], [3.5, 0]], [{ Guitar: 0.3 }, { Guitar: 0.004 }, { Guitar: 0.2 }]) }, 20, [{ start: 0, end: 20 }]));
  assert.deepEqual(R2.byId.guitar.spans.map(s => [s.t0, s.t1, s.windows, s.clear]), [[0, 20, 3, 2]]);
});

test('背景音：20 类以外的只看模型的原始类别，概率过线的窗连成段，记下最高概率', () => {
  const scores = [[0, 0], [0, 0], [0, 0], [0, 0]];
  const probs = [{}, { Harp: 0.12 }, { Harp: 0.3 }, { Choir: 0.04 }];
  const R = withProbe(fakeProbe(['saxophone', 'flute']), () => I.instrumentsOf({ window: 10, accomp: windows(scores, probs) }, 25, [{ start: 0, end: 25 }]));
  const harp = R.extras.find(x => x.name === 'Harp');
  assert.ok(harp, '竖琴过了 0.1');
  assert.equal(harp.peak, 0.3);
  assert.deepEqual(harp.spans.map(s => [s.t0, s.t1]), [[7.5, 17.5]]);
  assert.ok(!R.extras.find(x => x.name === 'Choir'), '0.04 没过线');
});

test('乐器时间线：没有标签器的输出（下载失败、被跳过）时返回 null，不抛错', () => {
  assert.equal(I.instrumentsOf(null, 30, []), null);
  assert.equal(I.instrumentsOf({ window: 10, accomp: [] }, 30, []), null);
});

test('仓库里的探针数据自洽：20 类、192 维；四条线从高到低；只有吉他和钢琴的分类头有判别力', () => {
  const P = tagdata.probe, n = P.classes.length;
  assert.equal(n, 20);
  assert.equal(tagdata.labels.length, 527);
  assert.ok(P.trainClips > 5000 && P.testClips > 3000);
  ['auc', 'very', 'strong', 'clear', 'weak', 'recall', 'b', 'W'].forEach(k => assert.equal(P[k].length, n, k));
  P.classes.forEach((id, c) => {
    assert.equal(P.W[c].length, 192, id);
    assert.ok(P.very[c] > P.strong[c] && P.strong[c] > P.clear[c] && P.clear[c] > P.weak[c], `${id}: 四条线的顺序`);
    assert.ok(P.auc[c] > 0.75 && P.auc[c] < 1, `${id}: auc ${P.auc[c]}`);
    const r = P.recall[c];
    assert.ok(r.length === 4 && r[0] <= r[1] && r[1] <= r[2] && r[2] <= r[3], `${id}: 线放得越松认出的越多`);
    assert.ok(P.head.family[c].length >= 1 && P.head.family[c].every(i => i >= 0 && i < 527), `${id}: 同类的 AudioSet 类别`);
    assert.ok(P.head.p10[c] >= P.head.p05[c]);
  });
  const informative = P.classes.filter((_, c) => P.head.p10[c] >= 0.05);
  assert.deepEqual(informative, ['guitar', 'piano']);
  assert.deepEqual(P.head.family[P.classes.indexOf('piano')].map(i => tagdata.labels[i]), ['Piano', 'Electric piano', 'Keyboard (musical)']);
  assert.ok(P.head.family[P.classes.indexOf('guitar')].map(i => tagdata.labels[i]).includes('Acoustic guitar'));
  // 探针分数就是一个线性函数
  const embed = new Float32Array(192).fill(0.01), s = I.probeScores(P, embed);
  const want = P.b[3] + P.W[3].reduce((a, w) => a + w * 0.01, 0);
  assert.ok(Math.abs(s[3] - want) < 1e-4);
});

test('声音类别：人声的类别只看落在乐句里至少 2 秒的窗；曲风看整曲的窗', () => {
  const mk = (t, probs) => { const logits = new Float32Array(527).fill(-12); Object.entries(probs).forEach(([n, p]) => { logits[tagdata.labels.indexOf(n)] = logit(p); }); return { t, logits }; };
  const tags = {
    window: 10,
    vocals: [mk(0, { 'Female singing': 0.9 }), mk(10, { 'Male singing': 0.8 }), mk(20, { 'Male singing': 0.6, Humming: 0.3 })],
    mix: [mk(0, { 'Rock music': 0.5 }), mk(10, { 'Rock music': 0.3, 'Pop music': 0.2 })]
  };
  const C = I.classesOf(tags, [{ t0: 11, t1: 14 }, { t0: 22, t1: 29 }]);
  const v = name => C.vocal.find(x => x.name === name);
  assert.equal(v('Male singing').windows, 2, '第一个窗里没人唱，不算');
  assert.ok(Math.abs(v('Male singing').mean - 0.7) < 0.002);
  assert.equal(v('Female singing').mean, 0);
  assert.equal(v('Humming').over, 1);
  assert.equal(C.vocal[0].name, 'Male singing', '按平均概率排');
  assert.equal(C.genre[0].name, 'Rock music');
  assert.ok(Math.abs(C.genre[0].mean - 0.4) < 0.002);
  assert.equal(I.classesOf(null, []), null);
});

// ---- 鼓的质感：自己合成一段 4/4 的鼓，答案已知 ----
function drumLoop(opts) {
  const bpm = 120, beat = 60 / bpm, bars = 8, n = Math.round((bars * 4 * beat + 0.5) * SR), x = new Float32Array(n);
  let seed = 9;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 - 0.5; };
  const kick = (t) => { const a = Math.round(t * SR); for (let i = 0; i < 0.12 * SR && a + i < n; i++) x[a + i] += 0.8 * Math.sin(2 * Math.PI * 55 * i / SR) * Math.exp(-i / (0.035 * SR)); };
  // 军鼓：一段噪声。bright = 白噪声；否则过两级低通（约 500 Hz 以上每倍频程掉 12 dB），高频滤掉就闷了
  const snare = (t) => {
    const a = Math.round(t * SR); let lp1 = 0, lp2 = 0;
    for (let i = 0; i < 0.1 * SR && a + i < n; i++) {
      const w = rnd(), k = opts.bright ? 1 : 0.14;
      lp1 += k * (w - lp1); lp2 += k * (lp1 - lp2);
      x[a + i] += (opts.bright ? 0.5 : 3) * lp2 * Math.exp(-i / (0.03 * SR));
    }
  };
  const hat = (t) => { const a = Math.round(t * SR); let prev = 0; for (let i = 0; i < 0.03 * SR && a + i < n; i++) { const w = rnd(); x[a + i] += 0.35 * (w - prev) * Math.exp(-i / (0.008 * SR)); prev = w; } };
  const list = [];
  for (let b = 0; b < bars; b++) {
    const t0 = b * 4 * beat;
    list.push({ t0, t1: t0 + 4 * beat });
    kick(t0); kick(t0 + 2 * beat);
    snare(t0 + beat); snare(t0 + 3 * beat);
    if (opts.hats) for (let k = 0; k < 8; k++) hat(t0 + k * beat / 2);
  }
  return { x, bars: list };
}

test('鼓的质感：亮的军鼓加踩镲 vs 闷的军鼓不加踩镲，两个读数都分得开', async () => {
  const a = drumLoop({ bright: true, hats: true }), b = drumLoop({ bright: false, hats: false });
  const A = await I.drumSoundOf(a.x, a.bars, {}), B = await I.drumSoundOf(b.x, b.bars, {});
  assert.equal(A.bars, 8);
  assert.deepEqual(A.snareAt, [4, 12], '反拍在第 2、4 拍');
  assert.ok(A.snareHigh > -8, `亮的军鼓：3 kHz 以上只比中频低 ${A.snareHigh} dB`);
  assert.ok(B.snareHigh < -15, `闷的军鼓：${B.snareHigh} dB`);
  assert.ok(A.hats > -20, `有踩镲：6 kHz 以上比全频低 ${A.hats} dB`);
  assert.ok(B.hats < -28, `没有踩镲：${B.hats} dB`);
  assert.ok(A.kickLow > 0.5 && B.kickLow > 0.5, '第 1 拍那一下以 120 Hz 以下为主');
  assert.ok(A.contrast >= 3 && B.contrast >= 3, '图形分明');
  // 半速：反拍只有第 3 拍
  const H = await I.drumSoundOf(a.x, a.bars, { halfTime: true });
  assert.deepEqual(H.snareAt, [8]);
  assert.equal(await I.drumSoundOf(a.x, a.bars.slice(0, 3), {}), null, '有鼓的小节不到 4 个：不下结论');
});

// ---- 全流程：人声用合成的（答案已知），伴奏是一个持续的和弦，分离结果直接给“完美”的 ----
function sing(notes, seconds) {
  const x = new Float32Array(Math.round(seconds * SR));
  let ph = 0;
  for (const nt of notes) {
    const a = Math.round(nt.t0 * SR), b = Math.round(nt.t1 * SR), len = (b - a) / SR;
    for (let i = a; i < b; i++) {
      const t = (i - a) / SR;
      ph += 2 * Math.PI * 440 * Math.pow(2, (nt.midi - 69) / 12) / SR;
      let s = 0;
      for (let h = 1; h <= 8; h++) s += Math.sin(h * ph) / h;
      x[i] += 0.25 * Math.min(1, t / 0.03) * Math.min(1, (len - t) / 0.05) * s;
    }
  }
  return x;
}
function pad(seconds, pan) {
  const x = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < x.length; i++) x[i] = 0.08 * pan * (Math.sin(2 * Math.PI * 130.8 * i / SR) + Math.sin(2 * Math.PI * 196 * i / SR) + Math.sin(2 * Math.PI * 329.6 * i / SR));
  return x;
}

test('全流程：人声什么时候进、唱了多少、各段唱了几成、两轨各多响，都对得上；人声 + 伴奏 = 原曲', async () => {
  const seconds = 24;
  const notes = [{ t0: 8.5, t1: 10, midi: 60 }, { t0: 10.1, t1: 12, midi: 64 }, { t0: 12.1, t1: 14, midi: 67 }, { t0: 16.5, t1: 18.5, midi: 65 }, { t0: 18.6, t1: 21, midi: 60 }];
  const v = sing(notes, seconds), aL = pad(seconds, 1), aR = pad(seconds, 0.4);
  const mixL = Float32Array.from(aL, (s, i) => s + v[i]), mixR = Float32Array.from(aR, (s, i) => s + v[i]);
  const sections = [{ start: 0, end: 8, drums: 0 }, { start: 8, end: 16, drums: 0 }, { start: 16, end: 24, drums: 0 }];
  const frames = { mix: [100, 100], voc: [30, 30], amb: [2, 2] };
  const seen = [];
  const S = await stems.analyze({ mix: [mixL, mixR], vocals: [v, v], frames, tags: null }, { duration: seconds, sections, bars: [], pattern: null, meter: 4 }, p => seen.push(p));
  assert.equal(S.mode, 'stems');
  assert.equal(S.quality.tier, 'good');
  assert.equal(S.vocal.present, true);
  assert.ok(Math.abs(S.vocal.first - 8.5) < 0.15, `first=${S.vocal.first}`);
  assert.ok(Math.abs(S.vocal.last - 21) < 0.15);
  assert.ok(Math.abs(S.vocal.sung - 9.7) < 0.6, `sung=${S.vocal.sung}`);
  // 各段：第一段没人唱；第二段唱了 5.5 ÷ 8；第三段 4.5 ÷ 8
  assert.equal(S.levels.length, 3);
  assert.ok(S.levels[0].sung < 0.02);
  assert.ok(Math.abs(S.levels[1].sung - 5.5 / 8) < 0.08, `第二段 ${S.levels[1].sung}`);
  assert.ok(Math.abs(S.levels[2].sung - 4.5 / 8) < 0.08, `第三段 ${S.levels[2].sung}`);
  assert.ok(S.levels[0].vocal < -60, '没人唱的段落里人声轨是静的');
  assert.ok(S.levels[1].vocal > S.levels[0].vocal + 40);
  assert.ok(Math.abs(S.levels[1].accomp - S.levels[0].accomp) < 0.5, '伴奏轨的电平不随人声变');
  // 伴奏左右不一样响：侧声道 ÷ 中间 = (1 − 0.4) ÷ (1 + 0.4)，约 −7.4 dB
  assert.ok(Math.abs(S.accompWidth - 20 * Math.log10(0.6 / 1.4)) < 0.3, `accompWidth=${S.accompWidth}`);
  assert.ok(Math.abs(S.levels[1].accompWidth - S.accompWidth) < 0.3);
  // 人声轨上的音域
  assert.equal(Math.round(S.voice.range.lo), 60);
  assert.equal(Math.round(S.voice.range.hi), 67);
  assert.equal(S.voice._track, undefined, '逐帧的轨迹不往外带');
  // 没有标签器的输出：乐器、类别这两项是空的，其余照常
  assert.equal(S.instruments, null);
  assert.equal(S.classes, null);
  assert.equal(S.crosstalk.voiceInAccomp, null);
  assert.ok(S.crosstalk.vocalFloor == null || S.crosstalk.vocalFloor.db < -40, '完美分离：没人唱的地方人声轨是静的');
  assert.ok(seen.length >= 4 && seen[seen.length - 1] === 1);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1] - 1e-9, '进度不倒退');
});

test('全流程：人声轨几乎是空的（纯音乐）→ 判为没有人声，不报任何人声读数', async () => {
  const seconds = 20, aL = pad(seconds, 1), aR = pad(seconds, 1), silent = new Float32Array(aL.length);
  const blip = sing([{ t0: 5, t1: 5.8, midi: 60 }], seconds);          // 0.8 秒的一声：不到 4 秒，不算有人声
  const S = await stems.analyze({ mix: [aL, aR], vocals: [blip, blip], frames: { mix: [100], voc: [0.2], amb: [1] }, tags: null },
    { duration: seconds, sections: [{ start: 0, end: 20, drums: 0 }], bars: [], pattern: null, meter: 4 });
  assert.equal(S.vocal.present, false);
  assert.equal(S.voice, null);
  assert.equal(S.quality.tier, 'none');
  const S2 = await stems.analyze({ mix: [aL, aR], vocals: [silent, silent], frames: { mix: [100], voc: [0], amb: [0] }, tags: null },
    { duration: seconds, sections: [{ start: 0, end: 20, drums: 0 }], bars: [], pattern: null, meter: 4 });
  assert.equal(S2.vocal.present, false);
  assert.equal(S2.vocal.sung, 0);
});

test('全流程：人声轨里只有零零碎碎的短音（分离的残留）→ 加起来再多也不算有人声；有成句的才算', async () => {
  // 管弦乐分离后的人声轨常是这样：十几个不到 1.5 秒的碎片，加起来超过 4 秒，但没有一句是成句的
  const seconds = 60, aL = pad(seconds, 1), aR = pad(seconds, 1), bits = [];
  for (let k = 0; k < 14; k++) bits.push({ t0: 3 + 4 * k, t1: 3 + 4 * k + 0.9, midi: 60 + (k % 5) });
  const ctx = { duration: seconds, sections: [{ start: 0, end: 60, drums: 0 }], bars: [], pattern: null, meter: 4 };
  const frag = sing(bits, seconds);
  const S = await stems.analyze({ mix: [aL, aR], vocals: [frag, frag], frames: { mix: [100], voc: [6], amb: [3] }, tags: null }, ctx);
  assert.equal(S.vocal.present, false, `碎片加起来 ${S.vocal.sung} 秒，但没有成句的`);
  assert.equal(S.voice, null);
  // 同样的总时长，连成三句：有人声
  const lines = [0, 1, 2].map(k => ({ t0: 5 + 15 * k, t1: 5 + 15 * k + 4.2, midi: 62 + 2 * k }));
  const sung = sing(lines, seconds);
  const S2 = await stems.analyze({ mix: [aL, aR], vocals: [sung, sung], frames: { mix: [100], voc: [30], amb: [3] }, tags: null }, ctx);
  assert.equal(S2.vocal.present, true);
  assert.ok(S2.voice && S2.vocal.sung >= 10);
});
