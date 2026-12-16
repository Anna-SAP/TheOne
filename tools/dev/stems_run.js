// 开发用：用浏览器端导出的人声轨 + 标签 + 整曲分析结果，跑 js/stems.js
// 用法: node stems_run.js <mix22k_s16.wav> <vocals.wav> <tags.json|-> <legacy.json> <out.json>
const path = require('path'), fs = require('fs');
const repo = process.env.REPO || '/home/user/TheOne';
const { readWav } = require('/tmp/s2p-work/scripts/wav.js');
const core = require(path.join(repo, 'js/sepcore.js'));
require(path.join(repo, 'js/tagdata.js')); require(path.join(repo, 'js/voice.js'));
const stems = require(path.join(repo, 'js/stems.js'));
(async () => {
  const [mixP, vocP, tagP, legP, outP] = process.argv.slice(2);
  const mix = readWav(mixP).channels, voc = readWav(vocP).channels;
  const legacy = JSON.parse(fs.readFileSync(legP)), d = legacy.d;
  let tags = null;
  if (tagP !== '-') {
    tags = JSON.parse(fs.readFileSync(tagP));
    ['mix', 'accomp', 'vocals'].forEach(k => tags[k].forEach(w => { w.logits = Float32Array.from(w.logits); w.embed = Float32Array.from(w.embed); }));
  }
  // 逐帧统计：这里没有浏览器那份，按同样的定义从两条轨近似重算（只用于开发）
  const n = Math.min(mix[0].length, voc[0].length), hop = 512, nf = Math.floor(n / hop);
  const fm = new Float64Array(nf), fv = new Float64Array(nf), fa = new Float64Array(nf);
  const fr = process.env.FRAMES ? JSON.parse(fs.readFileSync(process.env.FRAMES)) : null;
  for (let k = 0; k < nf; k++) { let a = 0, b = 0; for (let i = 0; i < hop; i++) { const m = (mix[0][k * hop + i] + mix[1][k * hop + i]) / 2, v = (voc[0][k * hop + i] + voc[1][k * hop + i]) / 2; a += m * m; b += v * v; } fm[k] = a; fv[k] = b; fa[k] = 0; }
  const frames = (tags && tags.frames) || fr || { hop, mix: fm, voc: fv, amb: fa };
  const t0 = Date.now();
  const S = await stems.analyze({ mix, vocals: voc, frames, tags }, { duration: n / 22050, sections: d.sections, bars: d.bars, pattern: d.pattern, meter: d.meter });
  console.error('stems ms', Date.now() - t0);
  if (S.voice) { delete S.voice._track; }
  fs.writeFileSync(outP, JSON.stringify(S, (k, v) => (ArrayBuffer.isView(v) ? Array.from(v) : v)));
  const I = S.instruments;
  console.log('quality', JSON.stringify(S.quality), 'crosstalk', JSON.stringify(S.crosstalk).slice(0, 300));
  console.log('vocal', JSON.stringify(S.vocal), 'drumSound', JSON.stringify(S.drumSound));
  if (I) {
    I.list.filter(x => x.spans.length).forEach(x => console.log('  ', x.id.padEnd(18), 'auc', x.auc, 'strong/clear/weak', x.strong, x.clear, x.weak, 'cov', x.coverage, 'spans', x.spans.map(s => s.t0 + '–' + s.t1 + '(' + s.peak + ')').join(' ')));
    console.log('  qualifiers', JSON.stringify(I.qualifiers));
    console.log('  extras', JSON.stringify(I.extras));
  }
  if (S.classes) { console.log('  vocal classes', S.classes.vocal.slice(0, 6).map(c => c.name + ' ' + c.mean + '/' + c.peak).join(', ')); console.log('  genre', S.classes.genre.slice(0, 6).map(c => c.name + ' ' + c.mean).join(', ')); console.log('  mood', S.classes.mood.slice(0, 4).map(c => c.name + ' ' + c.mean).join(', ')); }
  console.log('  levels', S.levels.map((l, i) => d.sections[i].role.slice(0, 4) + ' v' + l.vocal + ' a' + l.accomp + ' s' + l.sung).join(' | '));
})();
