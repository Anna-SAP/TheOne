// 开发用：整曲分析结果（legacy json）+ 分轨分析（现算）→ prompt.write，打印各份输出
// 用法: node write_run.js <mix22k_s16.wav> <vocals.wav|-> <tags.json|-> <legacy.json> [vocal]
const path = require('path'), fs = require('fs');
const repo = process.env.REPO || '/home/user/TheOne';
const { readWav } = require('/tmp/s2p-work/scripts/wav.js');
require(path.join(repo, 'js/sepcore.js')); require(path.join(repo, 'js/tagdata.js')); require(path.join(repo, 'js/voice.js')); require(path.join(repo, 'js/stems.js'));
const listen = require(path.join(repo, 'js/listen.js')), prompt = require(path.join(repo, 'js/prompt.js'));
(async () => {
  const [mixP, vocP, tagP, legP, vocal] = process.argv.slice(2);
  const res = JSON.parse(fs.readFileSync(legP));
  if (vocP !== '-') {
    const mix = readWav(mixP).channels, voc = readWav(vocP).channels;
    let tags = null, frames = null;
    if (tagP !== '-') {
      tags = JSON.parse(fs.readFileSync(tagP)); frames = tags.frames;
      ['mix', 'accomp', 'vocals'].forEach(k => tags[k].forEach(w => { w.logits = Float32Array.from(w.logits); w.embed = Float32Array.from(w.embed); }));
    }
    if (process.env.NOTAGS) tags = null;
    const t0 = Date.now();
    await listen.withStems(res, mix, { vocals: voc, frames, tags });
    console.error('withStems ms', Date.now() - t0);
  } else res.separation = { ok: false, reason: 'download', message: '分离模型没有下载下来。' };
  const w = prompt.write(res, vocal ? { vocal } : {});
  if (process.env.OUT) fs.writeFileSync(process.env.OUT, JSON.stringify({ prompts: w.prompts, findings: w.findings, evidence: w.evidence, quick: w.quick, tags: w.tags }, null, 1));
  const P = w.prompts;
  console.log('MODE', w.evidence.mode, '| quality', JSON.stringify(w.evidence.quality));
  console.log('NOTES', w.evidence.notes.join(' '));
  console.log('\nPRODUCER EN (' + P.producer.en.length + '):\n' + P.producer.en);
  console.log('\nPRODUCER ZH (' + P.producer.zh.length + '):\n' + P.producer.zh);
  console.log('\nSUNO FULL (' + P.suno.full.length + '):\n' + P.suno.full);
  console.log('\nSUNO SHORT (' + P.suno.short.length + '):\n' + P.suno.short);
  if (process.env.MORE) { console.log('\nUDIO:\n' + P.udio.en); console.log('\nMUSICFUL:\n' + P.musicful.en); console.log('\nSUNO ZH:\n' + P.suno.zh); }
  console.log('\nFINDINGS:');
  w.findings.forEach(f => console.log(' [' + f.levelZh + ' ' + f.confidence.toFixed(2) + ' ' + f.sourceZh + ']', f.id.padEnd(18), f.inPrompts ? '✓' : '·', f.claim.slice(0, 150), '| ev:', f.evidence.slice(0, 3).map(e => Math.round(e.t0) + '-' + Math.round(e.t1)).join(',')));
})();
