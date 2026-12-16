// 开发用：对标定集的每一段，在真人声和分离人声上各跑一遍 js/voice.js，输出 JSON 行
// 用法: node voice_batch.js <calibDir> <out.jsonl> [from] [to]
const path = require('path'), fs = require('fs');
const repo = process.env.REPO || '/home/user/TheOne';
const { readWav } = require('/tmp/s2p-work/scripts/wav.js');
require(path.join(repo, 'js/sepcore.js'));
const voice = require(path.join(repo, 'js/voice.js'));
(async () => {
  const dir = process.argv[2], out = fs.createWriteStream(process.argv[3]);
  const tags = fs.readdirSync(dir).filter(f => /^\d+\.json$/.test(f)).map(f => f.replace('.json', '')).sort();
  for (const tag of tags.slice(Number(process.argv[4] || 0), Number(process.argv[5] || 1e9))) {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, tag + '.json')));
    const mix = readWav(path.join(dir, tag + '_mix.wav')).channels;
    const row = { tag, meta };
    for (const kind of ['true', 'est']) {
      const v = readWav(path.join(dir, tag + '_' + kind + '.wav')).channels;
      const r = await voice.analyze({ vocals: v, mix }, {});
      delete r._track; delete r.notes;
      r.activity.phrases = r.activity.phrases.length;
      r.glide = { slides: r.glide.slides.length, scoops: r.glide.scoops.length, falls: r.glide.falls.length, flips: r.glide.flips.length, notes: r.glide.notes, runs: r.glide.runs };
      r.vibrato.examples = undefined; r.harmony.examples = undefined; r.tails.examples = undefined;
      r.diction = { sib: r.diction.sibilants.length, sibRate: r.diction.sibRate, sibLevel: r.diction.sibLevel, farRate: r.diction.farRate, breaths: r.diction.breaths.length, breathShare: r.diction.breathShare };
      row[kind] = r;
    }
    out.write(JSON.stringify(row) + '\n');
    process.stderr.write(tag + ' ');
  }
  out.end();
})();
