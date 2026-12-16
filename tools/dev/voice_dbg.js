const path = require('path');
const repo = process.env.REPO || '/home/user/TheOne';
const { readWav } = require('/tmp/s2p-work/scripts/wav.js');
require(path.join(repo, 'js/sepcore.js'));
const voice = require(path.join(repo, 'js/voice.js'));
(async () => {
  const w = readWav(process.argv[2]); const t0 = parseFloat(process.argv[3]), t1 = parseFloat(process.argv[4]);
  const L = w.channels[0], R = w.channels[1] || L, n = L.length;
  const mid = new Float32Array(n); for (let i = 0; i < n; i++) mid[i] = (L[i] + R[i]) / 2;
  const F = await voice._internals.frames(mid, null);
  const P = voice._internals.track(F);
  const step = parseInt(process.argv[5] || '4');
  for (let t = Math.round(t0 * voice.FPS); t < Math.round(t1 * voice.FPS); t += step) {
    const c = F.cand[t];
    console.log((t / voice.FPS).toFixed(2), 'lv', F.level[t].toFixed(0), 'pick', isNaN(P.midi[t]) ? '  -  ' : P.midi[t].toFixed(1), '|', c ? c.slice().sort((a, b) => a.tau - b.tau).map(x => (69 + 12 * Math.log2(22050 / x.tau / 440)).toFixed(1) + ':' + x.v.toFixed(2)).join('  ') : '');
  }
})();
