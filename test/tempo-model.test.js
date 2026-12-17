'use strict';
// 速度模型的端到端检验：合成的、答案已知的歌，从音频一路走到提示词和页面上的表。
//   1. 网格歌曲（trap 编曲：半速军鼓、3+3+2 底鼓、每拍一个拨奏音、808 式低音、踩镲晚进）：
//      固定速度 + 两种数法 + 候选验证分；段落之间只报律动和鼓的变化，不报分段 BPM；关系小调按循环起点判；
//      不落到“四踩 + swing”“cinematic”“rubato”上。换调、换速度照样成立——规则不是为某一首歌写的。
//   2. 同一份编曲换成普通贝斯：记慢的那种数法，快的那种照样写出来；每小节两个和弦时循环起点仍然找得到。
//   3. 真的在渐快的音乐：才出现分段 BPM 和速度曲线，并写明是实测到的变化；突然换速度的不算漂移。
const test = require('node:test');
const assert = require('node:assert/strict');
const demo = require('../js/demo.js');
const listen = require('../js/listen.js');
const prompt = require('../js/prompt.js');
const s2p = require('../js/s2p.js');

// ---------- 合成 ----------
const PLUCK = [[0, 0, 0.45], [1, 2, 0.45], [2, 4, 0.45], [3, 2, 0.45], [4, 0, 0.45], [5, 2, 0.45], [6, 4, 0.45], [7, 6, 0.45]];
/** trap 编曲：i–VI–III–VII 四小节一轮，前奏 8 小节没有鼓和低音，鼓第 9 小节进，八分踩镲第 17 小节才进 */
function trapSpec(bpm, tonic, sub) {
  const base = Object.assign({ prog: [0, 5, 2, 6], pad: 0.25, bass: 0.9, bassDiv: 1, lead: PLUCK, leadOct: 0, leadAmp: 0.6 },
    sub ? { bass: 1.8, bassFold: 23, bassHarm: [1, 0.2], bassHold: 0.95 } : {});
  const drums = { kick: [0, 1.5, 3], snare: [2] };
  return {
    bpm, tonic, mode: 'minor', seed: 5, drive: 1.1,
    kinds: {
      intro: Object.assign({}, base, { bass: 0, kick: [], snare: [], hat: 0, gain: 0.5 }),
      hookdry: Object.assign({}, base, drums, { hat: 0, gain: 0.9 }),
      hook: Object.assign({}, base, drums, { hat: 0.8, hatDiv: 2, gain: 1 }),
      verse: Object.assign({}, base, drums, { hat: 0.8, hatDiv: 2, gain: 0.85, leadAmp: 0.4 })
    },
    sections: [{ kind: 'intro', bars: 8 }, { kind: 'hookdry', bars: 8 }, { kind: 'hook', bars: 16 }, { kind: 'verse', bars: 24 }, { kind: 'hookdry', bars: 8 }, { kind: 'hook', bars: 16 }]
  };
}
/** 速度按 bpmAt(t) 变的一段音乐：底鼓、军鼓、八分踩镲、四个和弦的铺底和低音；parts 给出每一段从第几秒起、用哪组和弦、鼓多满 */
function driftSong(dur, bpmAt, parts) {
  const SR = 22050, n = Math.round((dur + 1) * SR), L = new Float32Array(n), R = new Float32Array(n);
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  function kick(t0, a) {
    let ph = 0;
    for (let i = 0, s0 = Math.round(t0 * SR); i < 0.25 * SR && s0 + i < n; i++) {
      const t = i / SR;
      ph += 2 * Math.PI * (45 + 110 * Math.exp(-t * 28)) / SR;
      const v = a * Math.sin(ph) * Math.exp(-t * 11);
      L[s0 + i] += v; R[s0 + i] += v;
    }
  }
  function noise(t0, a, decay, bright) {
    let prev = 0;
    for (let i = 0, s0 = Math.round(t0 * SR); i < decay * 5 * SR && s0 + i < n; i++) {
      const x = rnd() * 2 - 1, v = (bright ? x - prev : (x + prev) / 2) * a * Math.exp(-(i / SR) / decay);
      prev = x;
      L[s0 + i] += v; R[s0 + i] += v;
    }
  }
  function tone(t0, len, f, a) {
    for (let i = 0, s0 = Math.round(t0 * SR), m = Math.round(len * SR); i < m && s0 + i < n; i++) {
      const env = Math.min(1, i / 400, (m - i) / 400), v = a * env * (Math.sin(2 * Math.PI * f * i / SR) + 0.4 * Math.sin(4 * Math.PI * f * i / SR));
      L[s0 + i] += v; R[s0 + i] += v;
    }
  }
  const hz = m => 440 * Math.pow(2, (m - 69) / 12);
  let t = 0, k = 0;
  while (t < dur) {
    const beat = 60 / bpmAt(t), part = parts.filter(p => t >= p.from).pop();
    if (k % 4 === 0) {
      const ch = part.prog[(k / 4) % part.prog.length];
      ch.forEach(m => tone(t, 4 * beat * 0.97, hz(m), 0.07 * part.gain));
      tone(t, 4 * beat * 0.9, hz(ch[0] - 24), 0.2 * part.gain);
    }
    if (part.drums) {
      if (k % 2 === 0) kick(t, 0.8 * part.gain); else noise(t, 0.4 * part.gain, 0.05, false);
      noise(t, 0.12 * part.gain, 0.012, true); noise(t + beat / 2, 0.08 * part.gain, 0.012, true);
      if (part.drums > 1) { noise(t + beat / 4, 0.06 * part.gain, 0.012, true); noise(t + 3 * beat / 4, 0.06 * part.gain, 0.012, true); }
    } else noise(t, 0.1 * part.gain, 0.012, true);
    t += beat; k++;
  }
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(L[i]));
  for (let i = 0; i < n; i++) { L[i] *= 0.9 / peak; R[i] *= 0.9 / peak; }
  return { channels: [L, R], sampleRate: SR };
}
const AM = [[57, 60, 64], [53, 57, 60], [48, 52, 55], [55, 59, 62]], FM = [[53, 57, 60], [55, 59, 62], [52, 55, 59], [57, 60, 64]];
const PARTS = [{ from: 0, prog: AM, drums: 1, gain: 0.7 }, { from: 34, prog: FM, drums: 2, gain: 1 }, { from: 68, prog: AM, drums: 1, gain: 0.8 }];

const cache = new Map();
async function heard(name, make) {
  if (!cache.has(name)) {
    const res = await listen.deepListen(make());
    cache.set(name, { res, d: res.d, w: prompt.write(res) });
  }
  return cache.get(name);
}
const trap = (bpm, tonic, sub) => heard(`trap ${bpm} ${tonic} ${sub}`, () => demo.renderSong(trapSpec(bpm, tonic, sub)));
const block = (w, id) => w.blocks.find(b => b.id === id);
const finding = (w, re) => w.findings.find(f => re.test(f.id));
const cand = (d, bpm) => d.tempo.candidates.find(c => Math.abs(c.bpm / bpm - 1) < 0.01);
const all = w => [w.prompts.suno.full, w.prompts.suno.short, w.prompts.udio.en, w.prompts.musicful.en, w.quick].join(' | ');

// ---------- 1. 网格歌曲 ----------

test('网格歌曲的速度：160 记主值、80 是同一张网格的半速数法，全曲固定；差 2/3 的候选列出来但没有网格支撑', async () => {
  const { d, w } = await trap(160, 8, true), t = d.tempo;
  assert.ok(Math.abs(t.bpm - 160) < 0.5, `主值 ${t.bpm}`);
  assert.equal(t.halved, false);
  assert.deepEqual([t.feel.kind, Math.round(t.feel.bpm)], ['half-time', 80]);
  assert.deepEqual([t.other.reading, Math.round(t.other.bpm)], ['backbeat', 80]);
  assert.equal(t.free, false);
  assert.equal(t.reliable, true);
  assert.equal(t.changing, null);
  assert.equal(t.tempoDrift, null, '固定速度：不带速度曲线');
  // 稳定性指标
  assert.equal(t.stability.kind, 'fixed');
  assert.ok(t.stability.residualMs <= 10, `网格残差 ${t.stability.residualMs} 毫秒`);
  assert.ok(t.stability.windowCv < 0.002 && t.stability.beatCv < 0.005, JSON.stringify(t.stability));
  assert.ok(t.confidence >= 0.9);
  // 候选和验证分
  const main = cand(d, 160), half = cand(d, 80), twoThirds = cand(d, 160 * 2 / 3), fourThirds = cand(d, 160 * 4 / 3);
  assert.ok(main.supported && main.score >= 0.9 && main.relation === 'primary');
  assert.ok(half.supported && half.score === main.score && half.relation === 'half', '半速数法和主值是同一张网格，分数一样');
  for (const c of [twoThirds, fourThirds]) {
    assert.ok(c, '2/3、4/3 的候选要列出来');
    assert.equal(c.supported, false);
    assert.ok(c.score <= 0.3, `${c.bpm}: ${c.score}`);
  }
  assert.equal(d.tempo.candidates.filter(c => c.relation === 'primary').length, 1);
  assert.ok(d.tempo.candidates.filter(c => !c.supported).every(c => c.relation !== 'primary'), '没有网格支撑的候选不当选');
  // 为什么记快的：踩镲、和声、低音三样都指着快的那一层
  assert.equal(t.count.primary, 'fast');
  assert.ok(t.count.hatsFast && t.count.chordRate >= 0.75 && t.count.subShare >= 0.25 && t.count.sustain >= 0.5, JSON.stringify(t.count));

  // 文字：全曲固定，不报分段 BPM，不拿 rubato 盖
  const tb = block(w, 'tempo');
  assert.equal(tb.kind, 'fixed');
  assert.equal(tb.drift, null);
  assert.match(tb.lead, /^159\.9 BPM，全曲固定，4\/4（半速律动，听感约 80 BPM）$/);
  assert.match(tb.body.join('\n'), /不是速度，所以不报分段 BPM/);
  assert.match(tb.body.join('\n'), /160\.0 BPM 验证分 1\.00（选定）；80\.0 BPM 验证分 1\.00（同一张网格的半速数法）/);
  assert.match(tb.body.join('\n'), /验证分 0\.\d\d（没有网格支撑，不能当选/);
  assert.equal(w.prompts.tempoTag.en, '160 BPM');
  assert.ok(w.prompts.suno.full.includes('160 BPM, half-time groove'), w.prompts.suno.full);
  assert.ok(!/rubato|free tempo|tempo shift|accelerando|ritardando|around \d+ BPM/i.test(all(w)), all(w));
  const f = finding(w, /tempo\.1$/);
  assert.match(f.claim, /^全曲固定在 159\.9 BPM，半速律动（同一张网格按 79\.9 BPM 数也成立）。$/);
  assert.equal(f.measures.stability, '全曲固定');
  assert.ok(f.measures.gridResidualMs <= 10 && /（无网格支撑）/.test(f.measures.candidates), JSON.stringify(f.measures));
  // 每一段都没有自己的 BPM
  assert.ok(w.findings.every(x => !/分段|各段.*BPM/.test(x.claim) || !/tempo/.test(x.id)));

  // 页面：头部一行、候选表；没有漂移就没有速度曲线表
  assert.deepEqual(s2p.tempoHead(t, tb), { value: '160 BPM', note: '全曲固定，半速感 80' });
  const rows = s2p.tempoTableModel(tb);
  assert.deepEqual([rows[0].bpm, rows[0].verdict, rows[0].chosen], ['160.0 BPM', '选定', true]);
  assert.deepEqual([rows[1].bpm, rows[1].verdict, rows[1].relation], ['80.0 BPM', '有网格支撑', '同一张网格的半速数法']);
  assert.ok(rows.some(r => !r.supported && r.verdict === '无网格支撑，不能当选'));
  rows.forEach(r => ['score', 'grid', 'accent'].forEach(k => assert.match(r[k], /^[01]\.\d\d$/, `${r.bpm}.${k}`)));
  assert.equal(s2p.driftTableModel(tb), null);
});

test('网格歌曲的调：关系大小调按循环从哪个和弦起来判，备选调和依据都写出来，和弦名按判定的调统一拼写', async () => {
  const { d, w } = await trap(160, 8, true), k = d.key;
  assert.deepEqual([k.tonic, k.mode, k.name], [8, 'minor', 'G♯ 小调']);
  assert.deepEqual([k.alt.tonic, k.alt.mode, k.alt.name], [11, 'major', 'B 大调']);
  assert.equal(k.decidedBy, 'loopStart');
  const by = id => k.basis.find(b => b.id === id);
  assert.deepEqual([by('loopStart').chord, by('loopStart').favors], ['G♯m', 'self']);
  assert.deepEqual([by('bassStart').order.join('–'), by('bassStart').favors], ['G♯–E–B–F♯', 'self']);
  assert.equal(by('chordShare').favors, null, '两个主和弦占的时长差不多，这一条分不出来');
  assert.equal(by('profile').favors, 'rel', '只看音高分布指向关系大调');
  assert.deepEqual(d.chords.loop.chords, ['G♯m', 'E', 'B', 'F♯']);
  assert.deepEqual(d.chords.loop.bass, ['G♯', 'E', 'B', 'F♯']);
  assert.ok(d.chords.loop.repeats >= 12 && d.chords.loop.cover >= 0.8);
  // 升号调：不混进降号拼法（A♭m / G♯m 说的是同一个和弦，只留判定的调里的那一种）
  assert.ok(!/♭|b\b/.test(d.chords.perBar.flat().join(' ') + w.prompts.suno.full.replace(/\bbass\b|\bsub\b|\bbacked\b/g, '')), w.prompts.suno.full);
  assert.equal(w.prompts.keyTag.en, 'G# minor');
  assert.ok(w.prompts.suno.full.includes('G# minor, 4-bar G#m–E–B–F# loop, one bar per chord, bass line G#–E–B–F#'), w.prompts.suno.full);
  const text = block(w, 'harmony').body.join('\n');
  assert.match(text, /备选调是 B 大调（和它用同一套音的关系大调）。定成 G♯ 小调的依据：和弦循环从 G♯m 起/);
  assert.match(text, /低音的走向 G♯–E–B–F♯ 从 G♯ 起：支持 G♯ 小调/);
  assert.match(text, /最后按和弦循环从哪个和弦起来定。/);
  // 第一句的理由和逐条依据说的是同一件事：是循环的头，不是“和弦更偏向它”（两个主和弦占的时长分不出来）
  assert.match(text, /整首的音高分布更像它的关系大调（B 大调），但和弦循环是从 G♯m 起的.*所以读成 G♯ 小调。/);
  assert.match(w.prompts.keyTag.why, /和弦循环从 G♯m 起（[^）]*）：支持 G♯ 小调/);
  assert.ok(!/和弦更偏向|一直围着/.test(text + w.prompts.keyTag.why), text);
  const f = finding(w, /key\.\d+$/);
  assert.match(f.claim, /^G♯ 小调；备选是同一套音的 B 大调，按和弦循环从哪个和弦起来定。$/);
  assert.equal(f.measures.alternative, 'B 大调');
});

test('网格歌曲的律动和曲风：半速军鼓 + 3+3+2 底鼓 + 八分踩镲是 trap，不是四踩、不带 swing，也不因为拨奏循环就成了 cinematic', async () => {
  const { d, w } = await trap(160, 8, true), p = d.pattern;
  assert.deepEqual([p.halfTime, p.fourOnFloor, p.backbeat, p.hatDiv], [true, false, false, 8]);
  assert.deepEqual([p.kickHits, p.snareHits], [[0, 6, 12], [8]]);
  assert.ok(d.swing && Math.abs(d.swing.pct - 50) <= 2, `swing ${d.swing && d.swing.pct}`);
  assert.equal(w.genre.primary.en, 'trap');
  const cine = w.genre.ranked.find(g => /cinematic/.test(g.en));
  assert.ok(!cine || cine.score < 0.5, cine && String(cine.score));
  assert.ok(!/four-on-the-floor|swung|swing|shuffle|cinematic/i.test(all(w).replace(/straight groove/g, '')), all(w));
  assert.ok(w.prompts.suno.full.includes('deep sustained sub bass') || w.prompts.suno.full.includes('808'), w.prompts.suno.full);
  assert.match(finding(w, /^rhythm\.groove$/).claim, /^律动是第 3 拍的半速军鼓，再加八分踩镲。$/);
});

test('踩镲晚进：鼓第 9 小节进、八分踩镲第 17 小节才进，报出进入的时间和它之后出现在哪几段', async () => {
  const { d, w } = await trap(160, 8, true), H = d.hats;
  assert.equal(H.div, 8);
  assert.equal(H.entry.bar, 16);
  assert.ok(Math.abs(H.entry.t - 24) < 0.3, String(H.entry.t));
  assert.deepEqual(H.spans.map(s => [s.b0, s.b1]), [[16, 56], [64, 80]]);
  const f = finding(w, /^rhythm\.hats$/);
  assert.match(f.claim, /^八分踩镲进得晚：0:24（第 17 小节）才有成段的踩镲，而鼓在 0:12 就进来了；之后踩镲出现在 0:24–1:24、1:36–2:00/);
  assert.equal(f.tag, '8th-note hi-hats enter late, at 0:24');
  assert.ok(w.prompts.suno.full.includes('8th-note hi-hats enter late, at 0:24'));
  assert.ok(f.evidence.length >= 1 && f.evidence.every(e => typeof e.t0 === 'number' && e.t1 > e.t0), '每条证据带时间');
});

test('换个调、换个速度照样成立：规则不认歌', async () => {
  for (const [bpm, tonic, name, loop] of [[144, 2, 'D 小调', 'Dm–B♭–F–C'], [172, 5, 'F 小调', 'Fm–D♭–A♭–E♭']]) {
    const { d, w } = await trap(bpm, tonic, true);
    assert.ok(Math.abs(d.tempo.bpm - bpm) < 0.5, `${bpm}: 主值 ${d.tempo.bpm}`);
    assert.equal(Math.round(d.tempo.feel.bpm), bpm / 2);
    assert.equal(d.tempo.stability.kind, 'fixed');
    assert.equal(cand(d, bpm * 2 / 3).supported, false);
    assert.equal(d.key.name, name, `${bpm}: ${d.key.name}`);
    // 降号调按降号拼；循环从小主和弦起（段落少时靠踩镲进出的小节把一轮的头对齐）
    assert.equal(d.chords.loop.chords.join('–'), loop);
    assert.equal(d.key.basis.find(b => b.id === 'loopStart').favors, 'self');
    assert.equal(w.genre.primary.en, 'trap');
    assert.equal(block(w, 'tempo').kind, 'fixed');
    assert.ok(Math.abs(d.hats.entry.t - 16 * 240 / bpm) < 0.3, `${bpm}: 踩镲 ${d.hats.entry.t}`);
  }
});

// ---------- 2. 同一份编曲，普通贝斯 ----------

test('没有 808 式低音时照慢的记（80，军鼓在 2、4 拍），快的那种数法（160，半速感）照样写出来；每小节两个和弦，循环起点仍然找得到', async () => {
  const { d, w } = await trap(160, 8, false), t = d.tempo;
  assert.ok(Math.abs(t.bpm - 80) < 0.3, `主值 ${t.bpm}`);
  assert.equal(t.count.primary, 'slow');
  assert.ok(t.count.subShare < 0.25, '普通贝斯：超低频不够，不按 trap 的习惯记快的');
  assert.deepEqual([t.other.reading, Math.round(t.other.bpm)], ['half-time', 160]);
  assert.equal(t.stability.kind, 'fixed');
  const fast = cand(d, 160);
  assert.ok(fast.supported && fast.relation === 'double' && fast.score === cand(d, 80).score);
  const tb = block(w, 'tempo');
  assert.deepEqual(s2p.tempoHead(t, tb), { value: '80 BPM', note: '全曲固定，也可数成 160（半速感）' });
  assert.match(tb.body.join("\n"), /同一张网格有两种数法，说的是同一个律动：按 160 BPM 数，军鼓每小节只在第 3 拍（半速律动）；按 80 BPM 数，军鼓在 2、4 拍。这里按慢的记成 80 BPM：记快的要踩镲、和声、低音三样都指着快的那一层，这一首低频里没有 808 那样拖长的超低频（超低频占 12%）。/);
  // 调：按小节对不出一小节一个和弦的循环，改按半小节找，照样从 G♯m 起
  assert.equal(d.chords.loop, null);
  assert.deepEqual(d.chords.perBar.slice(8, 12), [['G♯m', 'E'], ['B', 'F♯'], ['G♯m', 'E'], ['B', 'F♯']]);
  assert.equal(d.key.name, 'G♯ 小调');
  assert.equal(d.key.decidedBy, 'loopStart');
  const ls = d.key.basis.find(b => b.id === 'loopStart');
  assert.deepEqual([ls.chord, ls.favors, ls.half], ['G♯m', 'self', true]);
  assert.ok(ls.aligned >= 0.6 && ls.starts >= 3, JSON.stringify(ls));
  assert.match(block(w, 'harmony').body.join('\n'), /和弦循环（每半小节一个和弦）从 G♯m 起/);
});

// ---------- 3. 真实的速度变化 ----------

test('渐快的音乐：判成实测漂移，才给分段 BPM 和速度曲线；平均值和范围、起止一起给，写明不是律动感的变化', async () => {
  const { d, w } = await heard('accel', () => driftSong(100, t => 100 + 60 * t / 100, PARTS)), t = d.tempo;
  assert.equal(t.stability.kind, 'drift');
  assert.equal(t.free, true);
  assert.equal(t.changing, null, '一路在变，不是“从 A 换到 B”');
  const D = t.tempoDrift;
  assert.equal(D.shape, 'accelerando');
  assert.ok(D.from >= 100 && D.from <= 115 && D.to >= 145 && D.to <= 160, `${D.from} → ${D.to}`);
  assert.ok(D.lo < D.median && D.median < D.hi && D.hi - D.lo >= 30, `${D.lo} / ${D.median} / ${D.hi}`);
  assert.ok(D.curve.length >= 20);
  const tb = block(w, 'tempo');
  assert.equal(tb.kind, 'drift');
  assert.match(tb.lead, /^速度实测在变：渐快，\d+ → \d+ BPM（范围 \d+–\d+）$/);
  // 分段：每段的中位数和它自己的最低–最高，后面的段比前面的快
  const S = tb.drift.sections.filter(s => typeof s.bpm === 'number');
  assert.ok(S.length >= 2, `分了 ${S.length} 段`);
  S.forEach(s => assert.ok(s.lo <= s.bpm && s.bpm <= s.hi && s.t1 > s.t0 && s.label, JSON.stringify(s)));
  for (let i = 1; i < S.length; i++) assert.ok(S[i].bpm > S[i - 1].bpm, S.map(s => s.bpm).join(' / '));
  // 提示词：写渐快和起止，不单拿一个平均数代表全曲
  assert.match(w.prompts.tempoTag.en, /^accelerando from \d+ to \d+ BPM$/);
  assert.match(w.prompts.tempoTag.why, /范围 \d+–\d+ BPM（中位 \d+、平均 \d+，只是摘要）。这是实测到的速度变化，不是律动感的变化/);
  assert.ok(!new RegExp(`(^|, )${Math.round(D.mean)} BPM(,|$)`).test(w.prompts.suno.full), w.prompts.suno.full);
  assert.ok(!/rubato|tempo shift/.test(all(w)), all(w));
  // 页面：头部写起止，速度曲线表每段一行
  assert.deepEqual(s2p.tempoHead(t, tb), { value: `${Math.round(D.from)}→${Math.round(D.to)} BPM`, note: '实测在变：渐快' });
  const M = s2p.driftTableModel(tb);
  assert.ok(M && M.rows.length === tb.drift.sections.length && M.curve.points.length === D.curve.length, JSON.stringify(M && [M.rows.length, M.curve && M.curve.points.length]));
  M.rows.forEach(r => { assert.match(r.bpm, /^\d+(\.\d)? BPM$/); assert.match(r.range, /^\d+(\.\d)?–\d+(\.\d)?$/); });
  assert.match(M.summary, /平均/);
  assert.match(M.summary, /范围/);
});

test('突然换速度不是漂移：两段各自稳住的速度，报“从 A 换到 B”，不出速度曲线', async () => {
  const { d, w } = await heard('jump', () => driftSong(100, t => (t < 50 ? 90 : 140), [{ from: 0, prog: AM, drums: 1, gain: 0.8 }]));
  assert.ok(Array.isArray(d.tempo.changing) && Math.abs(d.tempo.changing[0] - 90) < 3 && Math.abs(d.tempo.changing[1] - 140) < 4, JSON.stringify(d.tempo.changing));
  assert.equal(d.tempo.stability.kind, 'change');
  assert.equal(d.tempo.tempoDrift, null);
  const tb = block(w, 'tempo');
  assert.equal(tb.kind, 'change');
  assert.equal(s2p.driftTableModel(tb), null);
  assert.match(w.prompts.tempoTag.en, /^tempo shift from \d+ to \d+ BPM$/);
});
