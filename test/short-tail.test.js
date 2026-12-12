'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const space = require('../js/space.js');

// 同一条旋律、同一个末音，分别接短衰减、硬切、固定低电平及极短的门限释放。
async function ending(release, gain = 1, silence = 2) {
  const sr = 22050, stop = 8.4, mono = new Float32Array(Math.ceil(sr * (stop + silence)));
  for (let i = 0; i < mono.length; i++) {
    const t = i / sr, note = Math.min(16, Math.floor(t * 2)), age = t - note / 2;
    const f = [220, 330, 294, 247][note % 4];
    const x = 2 * Math.PI * f * age;
    const envelope = t < stop ? Math.min(1, age / 0.01, (0.45 - age) / 0.01) : release(t - stop);
    mono[i] = gain * 0.3 * Math.max(0, envelope) * (Math.sin(x) + 0.4 * Math.sin(2 * x));
  }
  const result = await space.analyze({ mono }, {});
  assert.ok(!result._error, result._error);
  return result.ending;
}

test('最后起音不足 1.5 秒也能识别持续衰减的短余响，整体增益和静音填充不改变判断', async () => {
  const sustained = t => Math.exp(-9 * t);
  const softTail = t => 0.9 * Math.exp(-20 * t) + 0.1 * Math.exp(-5 * t);
  for (const [release, gain, silence] of [[sustained, 1, 2], [sustained, 0.08, 3], [softTail, 1, 2]]) {
    const end = await ending(release, gain, silence);
    assert.equal(end.kind, 'ringout', end.why);
    assert.equal(end.shortTail, true);
    assert.equal(end.fastStop, false);
    assert.ok(end.sec >= 0.8 && end.sec < 1.1, end.why);
    assert.ok(end.tailSec > 0.4 && end.tailSec < 0.65, end.why);
  }
});

test('硬切、极短释放、低电平平台都不当作短余响', async () => {
  for (const release of [() => 0, t => Math.exp(-60 * t), t => t < 0.45 ? 0.02 : 0]) {
    const end = await ending(release);
    assert.equal(end.kind, 'cold', end.why);
    assert.ok(!end.shortTail);
  }
});
