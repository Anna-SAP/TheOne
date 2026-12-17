'use strict';
// 速度候选的网格验证（tempo.js）。全部用合成的起音包络，答案已知：
// “间隔重复”不等于“网格对齐”——差 2/3、3/2 的候选要靠对不上网格排除；同一张网格的倍速 / 半速要一起留下；
// 固定速度、实测漂移、读不准三种情况要分得开。
const test = require('node:test');
const assert = require('node:assert/strict');
const tempo = require('../js/tempo.js');

const FPS = 22050 / 256;
function env(dur, hits) {
  const n = Math.round(dur * FPS), e = new Float32Array(n);
  hits.forEach(h => { const i = Math.round(h.t * FPS); if (i >= 0 && i < n) { e[i] += h.a; if (i + 1 < n) e[i + 1] += 0.4 * h.a; } });
  return e;
}
/** 半速的 trap 鼓：底鼓 3+3+2、第 3 拍军鼓、八分踩镲、每拍一个有音高的音头 */
function trapLanes(bpm, dur) {
  const beat = 60 / bpm, bar = 4 * beat, kick = [], snare = [], hat = [], pitched = [];
  for (let b = 0; b * bar < dur; b++) {
    const t0 = b * bar;
    [0, 1.5, 3].forEach(p => kick.push({ t: t0 + p * beat, a: 1 }));
    snare.push({ t: t0 + 2 * beat, a: 1 });
    for (let k = 0; k < 8; k++) hat.push({ t: t0 + k * beat / 2, a: 0.5 });
    for (let k = 0; k < 4; k++) pitched.push({ t: t0 + k * beat, a: 0.8 });
  }
  return { onset: env(dur, [...kick, ...snare, ...hat, ...pitched]), kick: env(dur, kick), snare: env(dur, snare), hat: env(dur, hat), pitched: env(dur, pitched) };
}
/** 一拍一下、后半拍轻轻一下的节拍，速度随时间按 bpmAt(t) 变 */
function clicks(dur, bpmAt) {
  const hits = [];
  let t = 0, k = 0;
  while (t < dur) { hits.push({ t, a: k % 4 === 0 ? 1 : 0.6 }); hits.push({ t: t + 30 / bpmAt(t), a: 0.3 }); t += 60 / bpmAt(t); k++; }
  const e = env(dur, hits);
  return { onset: e, kick: e, snare: new Float32Array(e.length), hat: e, pitched: new Float32Array(e.length) };
}
const near = (a, b, tol) => Math.abs(a / b - 1) <= tol;
const sameGrid = (a, b) => [1, 2, 0.5, 4, 0.25].some(m => near(a, b * m, 0.005));
const by = (T, bpm) => T.candidates.find(c => near(c.bpm, bpm, 0.01));

test('老估计落在真速度的 2/3 上（160 读成 107）：这个候选对不上网格，不能胜出；160 和 80 是同一张网格的两种数法，都留下', () => {
  for (const bpm of [132, 150, 160, 174]) {
    const old = bpm * 2 / 3, T = tempo.analyze(trapLanes(bpm, 90), FPS, { bpms: [old], loopSec: 16 * 60 / bpm });
    assert.equal(tempo.stabilityKind(T), 'fixed', `${bpm}: 网格歌曲应判固定`);
    const wrong = T.candidates[0], right = by(T, bpm), half = by(T, bpm / 2);
    assert.ok(near(wrong.bpm, old, 1e-6), '第一个候选是原来会选的那个');
    assert.equal(wrong.supported, false, `${bpm}: 2/3 的候选没有网格支撑`);
    assert.ok(wrong.score <= 0.2, `${bpm}: 2/3 候选的验证分 ${wrong.score}`);
    assert.ok(right && right.supported && right.score >= 0.9, `${bpm}: 真速度有支撑 ${right && right.score}`);
    assert.ok(half && half.supported && half.score >= 0.9, `${bpm}: 半速和它同一张网格，也有支撑`);
    assert.equal(right.grid, half.grid, '倍速 / 半速量的是同一张网格');
    // 每个候选都带验证分和各条检验的读数
    T.candidates.forEach(c => {
      ['score', 'grid', 'accent'].forEach(k => assert.equal(typeof c[k], 'number', `${c.bpm}.${k}`));
      assert.equal(typeof c.supported, 'boolean');
      assert.ok(c.loop && typeof c.loop.fit === 'number' && c.ioi && typeof c.ioi.fit === 'number', '循环周期和音头间隔两条都参与了');
    });
    // 循环是 16 拍：按真速度是整 4 小节，按 2/3 数是 10.67 拍，对不上
    assert.equal(right.loop.fit, 1);
    assert.equal(wrong.loop.fit, 0);
    assert.equal(right.ioi.fit, 1, '每拍一个音头：间隔正好一拍');
    assert.equal(wrong.ioi.fit, 0, '按 2/3 数，音头间隔是 2/3 拍：只有复合拍子才说得通');
    const pick = tempo.choose(T, old, {});
    assert.equal(pick.changed, true);
    assert.equal(pick.why, 'grid');
    assert.ok(near(pick.bpm, bpm, 0.003), `${bpm}: 改选到 ${pick.bpm}`);
    assert.ok(T.stability.residualMs <= 10, `${bpm}: 网格残差 ${T.stability.residualMs} 毫秒`);
  }
});

test('老估计差 3/2、4/3 也一样：改选到有网格支撑的那一族，没有支撑的候选从不当选', () => {
  for (const bpm of [120, 140, 160]) {
    for (const ratio of [3 / 2, 4 / 3, 3 / 4]) {
      const old = bpm * ratio, T = tempo.analyze(trapLanes(bpm, 80), FPS, { bpms: [old] });
      assert.equal(T.candidates[0].supported, false, `${bpm}×${ratio}`);
      const pick = tempo.choose(T, old, {});
      assert.equal(pick.changed, true, `${bpm}×${ratio}`);
      assert.ok(sameGrid(pick.bpm, bpm), `${bpm}×${ratio}: 选到 ${pick.bpm}`);
      assert.equal(pick.pick.supported, true);
    }
  }
});

test('老估计本来就对：有网格支撑就不动（倍速 / 半速的取舍留给数拍规则）', () => {
  const T = tempo.analyze(trapLanes(160, 90), FPS, { bpms: [160], loopSec: 6 });
  const pick = tempo.choose(T, 160, {});
  assert.deepEqual({ bpm: pick.bpm, changed: pick.changed, why: pick.why }, { bpm: 160, changed: false, why: 'supported' });
  assert.equal(by(T, 160 * 2 / 3).supported, false, '2/3 的候选列出来，但标明没有支撑');
  assert.equal(by(T, 80).supported, true);
});

test('固定速度：各窗的局部速度几乎不变，判 fixed；曲线仍然有，但各窗读数差不到 0.5%', () => {
  const T = tempo.analyze(clicks(90, () => 120), FPS, { bpms: [120] });
  assert.equal(tempo.stabilityKind(T), 'fixed');
  assert.ok(T.stability.spread < 0.005 && T.stability.cv < 0.002, JSON.stringify(T.stability));
  assert.ok(T.stability.residualMs <= 10);
  const C = tempo.tempoCurve(T, 120);
  assert.ok(C.hi - C.lo < 0.6, `${C.lo}–${C.hi}`);
});

test('实测漂移：一路加速的节拍判 drift，曲线给出起止、范围、中位、平均和走向；各段的中位数跟着走', () => {
  const T = tempo.analyze(clicks(90, t => 100 + 60 * t / 90), FPS, { bpms: [128] });
  assert.equal(tempo.stabilityKind(T), 'drift');
  assert.equal(T.stability.fixed, false);
  assert.ok(T.stability.clearShare >= 0.9, '每一窗里脉冲都清楚：这是在变，不是读不准');
  const C = tempo.tempoCurve(T, tempo.choose(T, 128, {}).bpm);
  assert.equal(C.shape, 'accelerando');
  assert.ok(C.from >= 100 && C.from <= 115 && C.to >= 145 && C.to <= 160, `${C.from} → ${C.to}`);
  assert.ok(C.lo >= 100 && C.hi <= 160 && C.lo < C.median && C.median < C.hi, `${C.lo} / ${C.median} / ${C.hi}`);
  assert.ok(Math.abs(C.mean - 130) < 5, `平均 ${C.mean}`);
  const S = tempo.sectionTempos(C.curve, [{ start: 0, end: 30 }, { start: 30, end: 60 }, { start: 60, end: 90 }, { start: 90, end: 91 }]);
  assert.ok(S[0].bpm < S[1].bpm && S[1].bpm < S[2].bpm, S.map(s => s.bpm).join(' / '));
  S.slice(0, 3).forEach(s => assert.ok(s.lo <= s.bpm && s.bpm <= s.hi && s.n >= 2));
  assert.deepEqual({ bpm: S[3].bpm, lo: S[3].lo, hi: S[3].hi }, { bpm: null, lo: null, hi: null }, '段落里读数不到两个：不报');
});

test('一路放慢判 ritardando；来回浮动判 wander', () => {
  const R = tempo.analyze(clicks(90, t => 150 - 50 * t / 90), FPS, { bpms: [125] });
  assert.equal(tempo.stabilityKind(R), 'drift');
  assert.equal(tempo.tempoCurve(R, 125).shape, 'ritardando');
  const W = tempo.analyze(clicks(120, t => 120 + 10 * Math.sin(2 * Math.PI * t / 40)), FPS, { bpms: [120] });
  assert.equal(tempo.stabilityKind(W), 'drift');
  const C = tempo.tempoCurve(W, 120);
  assert.equal(C.shape, 'wander');
  assert.ok(C.lo < 115 && C.hi > 125, `${C.lo}–${C.hi}`);
});

test('读不准不是漂移：没有规律的起音判 unclear，候选都没有支撑，原来的估计原样留着', () => {
  let s = 12345;
  const rnd = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  const hits = [];
  for (let t = 0; t < 90; t += 0.05 + 0.4 * rnd()) hits.push({ t, a: 0.3 + rnd() });
  const e = env(90, hits), T = tempo.analyze({ onset: e, kick: e, snare: e, hat: e, pitched: e }, FPS, { bpms: [107] });
  assert.equal(tempo.stabilityKind(T), 'unclear');
  assert.ok(T.candidates.every(c => !c.supported));
  assert.deepEqual(tempo.choose(T, 107, {}), { bpm: 107, changed: false, why: 'no-pulse' });
});

test('和声循环的周期：色度每 6 秒原样回来一次，量出来就是 6 秒', () => {
  const fps = 10, n = 90 * fps, chroma = new Float32Array(n * 12);
  const roots = [8, 4, 11, 6];   // 四个和弦各 1.5 秒
  for (let t = 0; t < n; t++) {
    const r = roots[Math.floor(t / fps / 1.5) % 4];
    [0, 3 + (r === 8 ? 0 : 1), 7].forEach(iv => { chroma[t * 12 + (r + iv) % 12] = 1; });
  }
  const L = tempo.loopPeriod(chroma, n, fps);
  assert.ok(L && Math.abs(L.sec - 6) < 0.15, JSON.stringify(L));
  // 没有任何重复的色度：不报周期
  const flat = new Float32Array(n * 12).fill(1);
  assert.equal(tempo.loopPeriod(flat, n, fps), null);
});

test('换速度还是漂移：各窗的局部速度挤在两个台阶上是换速度，摊成一条斜线是漂移', () => {
  const curve = rels => ({ curve: rels.map((rel, i) => ({ t: 5 + 2.5 * i, rel })) });
  // 两段各自稳住的速度（中间两窗在过渡）
  const steps = curve([...Array(16).fill(1), 0.9, 0.82, ...Array(16).fill(0.78)]);
  assert.ok(tempo.plateauShare(steps) >= 0.9, String(tempo.plateauShare(steps)));
  // 固定速度：全在一个台阶上
  assert.equal(tempo.plateauShare(curve(Array(20).fill(1).map((x, i) => x + 0.001 * (i % 3)))), 1);
  // 一路渐快：哪两个台阶都只装得下一小部分
  const ramp = curve(Array.from({ length: 36 }, (_, i) => 0.8 + 0.4 * i / 35));
  assert.ok(tempo.plateauShare(ramp) < 0.4, String(tempo.plateauShare(ramp)));
  // 读数不到 4 个：不判
  assert.equal(tempo.plateauShare(curve([1, 1.2, 1.4])), null);
  assert.equal(tempo.plateauShare(null), null);
  // 真的合成一遍：突然从 90 换到 140 的节拍，台阶占大头；匀速渐快的不是
  const jump = tempo.analyze(clicks(100, t => (t < 50 ? 90 : 140)), FPS, { bpms: [120] });
  const accel = tempo.analyze(clicks(100, t => 100 + 60 * t / 100), FPS, { bpms: [128] });
  assert.ok(tempo.plateauShare(jump) >= 0.6, `突然换速度 ${tempo.plateauShare(jump)}`);
  assert.ok(tempo.plateauShare(accel) < 0.4, `渐快 ${tempo.plateauShare(accel)}`);
});
