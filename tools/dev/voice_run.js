// 开发用：在一条人声 WAV 上跑 js/voice.js，打印摘要，并把逐帧音高存成 JSON 供 Python 对比
// 用法: node voice_run.js <vocals.wav> [track.json]
const path = require('path'), fs = require('fs');
const repo = process.env.REPO || '/home/user/TheOne';
const { readWav } = require('/tmp/s2p-work/scripts/wav.js');
require(path.join(repo, 'js/sepcore.js'));
const voice = require(path.join(repo, 'js/voice.js'));
(async () => {
  const w = readWav(process.argv[2]);
  if (w.sampleRate !== 22050) throw new Error('need 22.05k');
  const t0 = Date.now();
  const mixPath = process.env.MIX;
  const mix = mixPath ? readWav(mixPath).channels : null;
  const res = await voice.analyze({ vocals: w.channels, mix }, {});
  const ms = Date.now() - t0;
  const tr = res._track; delete res._track;
  const nm = voice.noteName;
  console.log('ms', ms, 'activity', JSON.stringify({ share: res.activity.share, sung: res.activity.sung, first: res.activity.first, last: res.activity.last, phrases: res.activity.phrases.length, ref: res.activity.ref }));
  const r = res.range;
  if (r) console.log('range', nm(r.lo), '@' + r.loAt, '–', nm(r.hi), '@' + r.hiAt, 'p5', nm(r.p5), 'median', nm(r.median), 'p95', nm(r.p95), 'tuning', r.tuning, 'inTune', r.inTune);
  console.log('vibrato', JSON.stringify(res.vibrato));
  const g = res.glide;
  console.log('notes', g.notes, 'runs', g.runs, 'slides', g.slides.length, 'scoops', g.scoops.length, 'falls', g.falls.length, 'flips', g.flips.length);
  console.log('slides ex', JSON.stringify(g.slides.slice(0, 6)));
  console.log('scoops ex', JSON.stringify(g.scoops.slice(0, 6)));
  console.log('flips', JSON.stringify(g.flips.slice(0, 10)));
  console.log('timbre', JSON.stringify(res.timbre));
  const d = res.diction; console.log('diction', JSON.stringify({ sib: d.sibilants.length, sibRate: d.sibRate, sibLevel: d.sibLevel, farRate: d.farRate, breaths: d.breaths.length, breathShare: d.breathShare, breathEx: d.breaths.slice(0, 4) }));
  console.log('width', JSON.stringify(res.width));
  console.log('harmony', JSON.stringify({ checked: res.harmony.checked, notes: res.harmony.notes, share: res.harmony.share, intervals: res.harmony.intervals, ex: res.harmony.examples.slice(0, 6) }));
  const tl = res.tails; console.log('tails', JSON.stringify(Object.assign({}, tl, { examples: tl.examples.slice(0, 4) })));
  if (process.argv[3]) fs.writeFileSync(process.argv[3], JSON.stringify({ midi: Array.from(tr.midi, v => isNaN(v) ? null : Math.round(v * 100) / 100), active: Array.from(tr.active), level: Array.from(tr.level, v => Math.round(v * 10) / 10) }));
})();
