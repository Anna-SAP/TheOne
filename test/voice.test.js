'use strict';
// 人声轨上的测量：用自己合成、答案已知的“歌声”（带泛音的音，指定音高、颤音、滑音、乐句位置）检验。
// 合成的声音很干净，这里验证的是“量的是不是对的那个东西”；真歌上有多准要靠带真实分轨的数据（见 README）。
const test = require('node:test');
const assert = require('node:assert/strict');
const voice = require('../js/voice.js');

const SR = 22050;

/** notes: [{t0, t1, midi, vib?:{rate, cents}, slideFrom?}] → 单声道 */
function sing(notes, seconds, gain) {
  const x = new Float32Array(Math.round(seconds * SR));
  let ph = 0;
  for (const n of notes) {
    const a = Math.round(n.t0 * SR), b = Math.round(n.t1 * SR), len = (b - a) / SR;
    for (let i = a; i < b; i++) {
      const t = (i - a) / SR;
      let m = n.midi;
      if (n.slideFrom != null && t < 0.18) m = n.slideFrom + (n.midi - n.slideFrom) * (t / 0.18);
      if (n.vib && t > 0.25) m += n.vib.cents / 100 * Math.sin(2 * Math.PI * n.vib.rate * t);
      ph += 2 * Math.PI * 440 * Math.pow(2, (m - 69) / 12) / SR;
      const env = Math.min(1, t / 0.03) * Math.min(1, (len - t) / 0.05);
      let s = 0;
      for (let h = 1; h <= 8; h++) s += Math.sin(h * ph) / h;
      x[i] += (gain || 0.25) * env * s;
    }
  }
  return x;
}
const VIB = { rate: 5.5, cents: 40 };
const LINE = [
  { t0: 1.0, t1: 2.5, midi: 57, vib: VIB }, { t0: 2.6, t1: 3.6, midi: 60 }, { t0: 3.7, t1: 5.2, midi: 64, vib: VIB, slideFrom: 60 },
  { t0: 8.0, t1: 9.5, midi: 62 }, { t0: 9.6, t1: 11.6, midi: 69, vib: VIB }, { t0: 11.7, t1: 12.7, midi: 57 }
];
const SECTIONS = [{ start: 0, end: 7 }, { start: 7, end: 16 }];

let cached = null;
async function measured() {
  if (!cached) {
    const v = sing(LINE, 16);
    cached = await voice.analyze({ vocals: [v, v], mix: [v, v] }, { sections: SECTIONS });
  }
  return cached;
}

test('音名和频率换算', () => {
  assert.equal(voice.noteName(69), 'A4');
  assert.equal(voice.noteName(60), 'C4');
  assert.equal(voice.noteName(51), 'D#3', '这里一律写升号；按调号改写成降号是出字那一层的事');
  assert.ok(Math.abs(voice.hzOf(69) - 440) < 1e-9);
  assert.ok(Math.abs(voice.hzOf(57) - 220) < 1e-9);
});

test('高音不掉八度：周期不是整数个样点的音（D5、E5、B5…）也跟在真周期上', async () => {
  // 高音的周期只有二三十个样点，它的 2、3、4 倍周期都在搜索范围里；哪个倍数离整数样点近，哪个谷就更深。
  // 只按谷深挑候选时，D5（37.5 个样点）会被读成 D4，B5（22.3 个样点）会被读成 E4
  for (const midi of [62, 69, 72, 74, 76, 79, 81, 83, 84]) {
    const notes = [0, 1, 2, 3].map(k => ({ t0: 1 + 2 * k, t1: 2.6 + 2 * k, midi }));
    const v = sing(notes, 10);
    const V = await voice.analyze({ vocals: [v, v], mix: [v, v] }, { sections: [{ start: 0, end: 10 }] });
    assert.ok(Math.abs(V.range.median - midi) < 0.3, `${voice.noteName(midi)}: 读成了 ${V.range.median}`);
    assert.ok(Math.abs(V.range.lo - midi) < 0.6 && Math.abs(V.range.hi - midi) < 0.6, `${voice.noteName(midi)}: ${V.range.lo}–${V.range.hi}`);
  }
});

test('哪里在唱：两句各自的起止误差在 0.1 秒内，唱了多久对得上', async () => {
  const V = await measured(), A = V.activity;
  assert.equal(A.phrases.length, 2, JSON.stringify(A.phrases));
  assert.ok(Math.abs(A.phrases[0].t0 - 1.0) < 0.1 && Math.abs(A.phrases[0].t1 - 5.2) < 0.1);
  assert.ok(Math.abs(A.phrases[1].t0 - 8.0) < 0.1 && Math.abs(A.phrases[1].t1 - 12.7) < 0.1);
  assert.ok(Math.abs(A.first - 1.0) < 0.1 && Math.abs(A.last - 12.7) < 0.1);
  assert.ok(Math.abs(A.sung - 8.9) < 0.4, `sung=${A.sung}`);
  assert.ok(Math.abs(A.share - 8.9 / 16) < 0.04);
});

test('音符：六个音的音高都在 0.1 个半音内，起止在 0.25 秒内（滑进来的那个音从滑完算起）', async () => {
  const V = await measured();
  assert.equal(V.notes.length, LINE.length);
  V.notes.forEach((n, i) => {
    assert.ok(Math.abs(n.midi - LINE[i].midi) < 0.1, `第 ${i} 个音：${n.midi}`);
    assert.ok(Math.abs(n.t0 - LINE[i].t0) < 0.25 && Math.abs(n.t1 - LINE[i].t1) < 0.1, `第 ${i} 个音：${n.t0}–${n.t1}`);
  });
});

test('音域：最低 A3、最高 A4、中位 D4，最高音出现的时间对得上', async () => {
  const R = (await measured()).range;
  assert.equal(Math.round(R.lo), 57);
  assert.equal(Math.round(R.hi), 69);
  assert.equal(Math.round(R.median), 62);
  assert.equal(R.span, 12);
  assert.ok(Math.abs(R.hiAt - 9.6) < 0.2, `hiAt=${R.hiAt}`);
  assert.ok(R.p5 <= R.median && R.median <= R.p95);
  assert.ok(Math.abs(R.tuning) <= 5, '合成的音在标准音高上，量出来的整体偏移应接近 0 音分');
});

test('颤音：三个带颤音的长音都认出来，速率 5.5 Hz、幅度约 ±40 音分；不带颤音的音不算', async () => {
  const B = (await measured()).vibrato;
  assert.equal(B.count, 3);
  assert.ok(Math.abs(B.rate - 5.5) < 0.3, `rate=${B.rate}`);
  assert.ok(Math.abs(B.extent - 40) < 8, `extent=${B.extent}`);
  assert.deepEqual(B.examples.map(e => e.midi).sort((a, b) => a - b), [57, 64, 69]);
  // 带颤音的时长 ÷ 长音总时长：5.0 ÷ 8.5 上下
  assert.ok(B.share > 0.45 && B.share < 0.7, `share=${B.share}`);
});

test('直着唱：一个颤音都不报', async () => {
  const v = sing(LINE.map(n => ({ t0: n.t0, t1: n.t1, midi: n.midi })), 16);
  const V = await voice.analyze({ vocals: [v, v], mix: [v, v] }, { sections: SECTIONS });
  assert.equal(V.vibrato.count, 0);
  assert.equal(V.vibrato.share, 0);
  assert.equal(V.glide.scoops.length + V.glide.slides.length, 0, '没有滑音');
});

test('滑音：从下面滑上去的那个音记成一次上滑，幅度约 4 个半音', async () => {
  const G = (await measured()).glide;
  assert.equal(G.scoops.length, 1, JSON.stringify(G.scoops));
  assert.ok(Math.abs(G.scoops[0].t - 3.7) < 0.15);
  assert.ok(G.scoops[0].cents > 250 && G.scoops[0].cents < 450, `cents=${G.scoops[0].cents}`);
  assert.equal(G.falls.length, 0);
});

test('音色与咬字：纯泛音的合成音谐波远高于噪声，没有齿音，没有气声', async () => {
  const V = await measured();
  assert.ok(V.timbre.hnr > 25, `hnr=${V.timbre.hnr}`);
  assert.ok(V.timbre.frames > 200);
  assert.equal(V.diction.sibilants.length, 0);
  assert.equal(V.diction.breathShare, 0);
});

test('叠唱与和声：左右完全一样的单声道人声 → 侧声道几乎没有，长音上找不到第二条音高', async () => {
  const V = await measured();
  assert.ok(V.width.overall < -40, `width=${V.width.overall}`);
  assert.equal(V.harmony.share, 0);
});

test('和声：长音上叠一条高三度的声音 → 认出第二条音高', async () => {
  const lead = sing([{ t0: 1, t1: 4, midi: 60 }, { t0: 5, t1: 8, midi: 62 }, { t0: 9, t1: 12, midi: 64 }], 14);
  const harm = sing([{ t0: 1, t1: 4, midi: 64 }, { t0: 5, t1: 8, midi: 65 }, { t0: 9, t1: 12, midi: 67 }], 14, 0.15);
  const v = Float32Array.from(lead, (s, i) => s + harm[i]);
  const V = await voice.analyze({ vocals: [v, v], mix: [v, v] }, { sections: [{ start: 0, end: 14 }] });
  assert.ok(V.harmony.share >= 0.5, `share=${V.harmony.share}`);
});

test('没有人声：静音的人声轨不报乐句、不报音域，也不抛错', async () => {
  const mix = sing(LINE, 16), silent = new Float32Array(mix.length);
  const V = await voice.analyze({ vocals: [silent, silent], mix: [mix, mix] }, { sections: SECTIONS });
  assert.equal(V.activity.phrases.length, 0);
  assert.equal(V.activity.sung, 0);
  assert.ok(!V.range || V.range.lo == null || V.notes.length === 0);
});

test('进度回调：从 0 走到 1，不倒退', async () => {
  const v = sing(LINE, 16), seen = [];
  await voice.analyze({ vocals: [v, v], mix: [v, v] }, { sections: SECTIONS }, p => seen.push(p));
  assert.ok(seen.length >= 3);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1] - 1e-9);
  assert.ok(seen[seen.length - 1] > 0.95 && seen[seen.length - 1] <= 1 + 1e-9);
});
