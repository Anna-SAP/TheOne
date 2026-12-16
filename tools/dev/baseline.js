'use strict';
// 用仓库现有流程（改造前）跑一首歌，存下结果当基线。用法：node baseline.js <wav> <out.json> [repoDir]
const path = require('node:path');
const fs = require('node:fs');
const { readWav } = require('./wav.js');
const repo = process.argv[4] || '/home/user/TheOne';
const listen = require(path.join(repo, 'js/listen.js'));
const prompt = require(path.join(repo, 'js/prompt.js'));

(async () => {
  const pcm = readWav(process.argv[2]);
  const t0 = Date.now();
  const res = await listen.deepListen(pcm, () => {});
  const ms = Date.now() - t0;
  const w = prompt.write(res, { vocal: 'female' });
  const out = {
    ms, quick: w.quick, producer: w.prompts.producer, suno: w.prompts.suno, udio: w.prompts.udio, musicful: w.prompts.musicful,
    genre: w.genre.primary.en, tags: w.tags,
    sections: res.d.sections.map(s => ({ role: s.role, start: +s.start.toFixed(2), end: +s.end.toFixed(2), bars: s.bars, loud: +s.loud.toFixed(1), drums: +s.drums.toFixed(2), chords: s.chords })),
    tempo: res.d.tempo, key: res.d.key, meter: res.d.meter,
    melody: res.d.melody && { present: res.d.melody.present, lo: res.d.melody.lo, hi: res.d.melody.hi, median: res.d.melody.median, vocalLike: res.d.melody.vocalLike, vibrato: res.d.melody.vibrato, glide: res.d.melody.glide },
    instruments: res.d.instruments && { layers: res.d.instruments.layers.map(l => ({ id: l.id, conf: l.conf, why: l.why })), bass: res.d.instruments.bass, perc: res.d.instruments.perc && Object.assign({}, res.d.instruments.perc, { perSection: undefined }) },
    space: res.d.space && { reverb: res.d.space.reverb, echo: res.d.space.echo, ending: res.d.space.ending, intro: res.d.space.intro, noise: res.d.space.noise }
  };
  fs.writeFileSync(process.argv[3], JSON.stringify(out, null, 1));
  console.log('ms', ms);
  console.log('QUICK:', w.quick);
  console.log('PRODUCER EN (' + w.prompts.producer.en.length + '):', w.prompts.producer.en);
  console.log('PRODUCER ZH:', w.prompts.producer.zh);
  console.log('SUNO FULL (' + w.prompts.suno.full.length + '):', w.prompts.suno.full);
  console.log('SUNO SHORT:', w.prompts.suno.short);
  console.log('SECTIONS:'); out.sections.forEach(s => console.log(' ', s.role.padEnd(9), String(s.start).padStart(7), String(s.end).padStart(7), 'bars', s.bars, 'loud', s.loud, 'drums', s.drums, JSON.stringify(s.chords)));
  console.log('TEMPO', JSON.stringify(out.tempo)); console.log('KEY', JSON.stringify(out.key));
  console.log('MELODY', JSON.stringify(out.melody));
  console.log('INSTR', JSON.stringify(out.instruments));
  console.log('SPACE', JSON.stringify(out.space));
})();
