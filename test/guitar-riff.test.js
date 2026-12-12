'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const timbre = require('../js/timbre.js');

const SR = 22050;
function randomSource() {
  let state = 343;
  return () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296;
}
const lowpass = x => Float32Array.from(x, (v, i) => (v + 2 * (x[i - 1] || 0) + (x[i - 2] || 0)) / 4);

// 4 小节闷音 + 8 小节放响。闷音的高次分音很快消失，放响段用 Karplus–Strong 拨弦。
// 两段都可以开关过载，放响段音箱之后另混进高频噪声，模拟持续镲片遮住音箱的高频滚降。
function riff(drive, intervals = [0, 7, 12]) {
  const raw = new Float32Array(24 * SR), rand = randomSource();
  for (let b = 0; b < 12; b++) {
    const root = [42, 47, 45, 40][b % 4];
    for (let q = 0; q < 8; q++) {
      intervals.forEach((iv, j) => {
        const f = 440 * 2 ** ((root + iv - 69) / 12);
        const start = Math.round((b * 2 + q / 4 + 0.01 + j * 0.004) * SR);
        if (b < 4) {
          for (let h = 1; h <= 8; h++) {
            const phase = rand() * 2 * Math.PI;
            for (let i = 0; i < 0.22 * SR; i++) {
              const t = i / SR, env = Math.exp(-t * (3 + h * h * 2)) * Math.min(1, t * 300, (0.22 - t) * 50);
              raw[start + i] += 0.12 / h * Math.sin(2 * Math.PI * f * h * t + phase) * env;
            }
          }
        } else {
          const line = Float32Array.from({ length: Math.floor(SR / f) + 1 }, () => 2 * rand() - 1);
          for (let i = 0; i < SR / 4 && start + i < raw.length; i++) {
            const k = i % line.length;
            raw[start + i] += 0.2 * line[k] * Math.min(1, (SR / 4 - i) / 200);
            line[k] = 0.499 * (line[k] + line[(k + 1) % line.length]);
          }
        }
      });
    }
  }
  const amp = lowpass(Float32Array.from(raw, (v, i) => drive ? 0.22 * Math.tanh((i < 8 * SR ? 8 : 56) * v) : v));
  const noise = Float32Array.from(raw, (_, i) => i >= 8 * SR ? rand() - 0.5 : 0);
  for (let i = 2; i < amp.length; i++) amp[i] += 0.075 * (noise[i] - 2 * noise[i - 1] + noise[i - 2]);
  return amp;
}

async function guitar(mono) {
  const r = await timbre.analyze({ mono }, {});
  assert.equal(r._error, undefined);
  return r.layers.find(l => l.id === 'distorted_guitar');
}

test('吉他：镲片盖住滚降时，闷音和持续过载强力和弦仍能凭分音和包络区分', async () => {
  const g = await guitar(riff(true));
  assert.ok(g && g.conf >= 0.65, JSON.stringify(g));
  const e = g.evidence;
  assert.ok(e.mutedRiff && e.mutedHits >= 5 && e.midLiftDb >= 8);
  assert.ok(e.cliffDb > -12 && e.flatness > 0, '持续镲片让原来的音箱滚降判据失效');
  assert.equal(e.articulation.length, 12);
  assert.ok(e.mutedBars >= 3 && e.openBars >= 4);
  assert.equal(e.articulation.slice(0, 4).filter(x => x === 'muted').length, e.mutedBars);
  assert.equal(e.articulation.slice(4).filter(x => x === 'open').length, e.openBars);
});

test('吉他：同一段五度和弦不加过载、只弹八度不弹五度，都不凭段落变化报失真', async () => {
  assert.equal(await guitar(riff(false)), undefined);
  assert.equal(await guitar(riff(true, [0, 12])), undefined);
});

test('吉他：只有中频平坦和高频滚降，没有低频谱峰的滤波噪声不报失真', async () => {
  let noise = Float32Array.from({ length: SR * 20 }, randomSource()).map(x => x - 0.5);
  for (let i = 0; i < 7; i++) noise = lowpass(noise);
  assert.equal(await guitar(noise), undefined);
});
