const fs = require('fs'), path = require('path');
const repo = process.env.REPO || '/home/user/TheOne';
require(path.join(repo, 'js/sepcore.js'));
const tag = require(path.join(repo, 'js/tagcore.js'));
const rd = f => { const b = fs.readFileSync(f); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); };
const x = rd('/tmp/s2p-work/out/tagvec_in.f32'), y0 = rd('/tmp/s2p-work/out/tagvec_16k.f32'), m0 = rd('/tmp/s2p-work/out/tagvec_mel.f32');
let t0 = Date.now(); const y = tag.resample(x); const tr = Date.now() - t0;
let e = 0, s = 0; for (let i = 0; i < y.length; i++) { e += (y[i] - y0[i]) ** 2; s += y0[i] ** 2; }
console.log('resample len', y.length, y0.length, 'SNR vs python', (10 * Math.log10(s / e)).toFixed(1), 'dB', tr, 'ms');
t0 = Date.now(); const m = tag.melDb(y, 1000); const tm = Date.now() - t0;
let mx = 0, mean = 0; for (let i = 0; i < m.length; i++) { const d = Math.abs(m[i] - m0[i]); if (d > mx) mx = d; mean += d; }
console.log('mel len', m.length, m0.length, 'max abs diff', mx.toFixed(5), 'dB, mean', (mean / m.length).toFixed(6), tm, 'ms');
const f = tag.features(x); let mx2 = 0; for (let i = 0; i < f.length; i++) mx2 = Math.max(mx2, Math.abs(f[i] - m0[i]));
console.log('features() max abs diff', mx2.toFixed(5), 'windows(243.68s):', tag.windows(Math.round(243.68 * 22050)).length);
