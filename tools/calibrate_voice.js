#!/usr/bin/env node
'use strict';
// 标定的第 2 步（见 tools/calibrate.py）：对标定目录里的每一段，在真人声轨和分离出来的人声轨上各跑一遍 js/voice.js，
// 一段一行 JSON。只在重新标定时才需要跑。
// 用法: node tools/calibrate_voice.js <标定目录> <out.jsonl> [从第几段] [到第几段]
const fs = require('node:fs');
const path = require('node:path');
const voice = require('../js/voice.js');

/** 读 WAV（PCM16 / PCM24 / PCM32 / float32）→ 各声道的 Float32Array */
function readWav(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('不是 WAV：' + file);
  let off = 12, fmt = null, data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4), size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') fmt = { tag: buf.readUInt16LE(off + 8), ch: buf.readUInt16LE(off + 10), sr: buf.readUInt32LE(off + 12), bits: buf.readUInt16LE(off + 22) };
    if (id === 'data') { data = buf.subarray(off + 8, Math.min(buf.length, off + 8 + size)); break; }
    off += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw new Error('WAV 文件不完整：' + file);
  if (fmt.sr !== 22050) throw new Error('要 22.05 kHz 的 WAV：' + file);
  const isFloat = fmt.tag === 3 || (fmt.tag === 0xfffe && fmt.bits === 32), bytes = fmt.bits / 8, n = Math.floor(data.length / bytes / fmt.ch);
  const channels = Array.from({ length: fmt.ch }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) for (let c = 0; c < fmt.ch; c++) {
    const p = (i * fmt.ch + c) * bytes;
    channels[c][i] = isFloat ? data.readFloatLE(p) : fmt.bits === 16 ? data.readInt16LE(p) / 32768 : fmt.bits === 24 ? data.readIntLE(p, 3) / 8388608 : data.readInt32LE(p) / 2147483648;
  }
  return channels;
}

(async () => {
  const [dir, outFile, from, to] = process.argv.slice(2);
  if (!dir || !outFile) { console.error('用法: node tools/calibrate_voice.js <标定目录> <out.jsonl> [从第几段] [到第几段]'); process.exit(2); }
  const out = fs.createWriteStream(outFile);
  const tags = fs.readdirSync(dir).filter(f => /^\d+\.json$/.test(f)).map(f => f.replace('.json', '')).sort();
  for (const tag of tags.slice(Number(from || 0), Number(to || 1e9))) {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, tag + '.json'), 'utf8'));
    const mix = readWav(path.join(dir, tag + '_mix.wav'));
    const row = { tag, meta };
    for (const kind of ['true', 'est']) {
      const r = await voice.analyze({ vocals: readWav(path.join(dir, tag + '_' + kind + '.wav')), mix }, {});
      // 只留汇总的数，逐帧的轨迹和例子不存
      delete r._track; delete r.notes;
      r.activity.phrases = r.activity.phrases.length;
      r.glide = { slides: r.glide.slides.length, scoops: r.glide.scoops.length, falls: r.glide.falls.length, flips: r.glide.flips.length, notes: r.glide.notes, runs: r.glide.runs };
      r.diction = { sibRate: r.diction.sibRate, sibLevel: r.diction.sibLevel, farRate: r.diction.farRate, breaths: r.diction.breaths.length, breathShare: r.diction.breathShare };
      for (const k of ['vibrato', 'harmony', 'tails']) if (r[k]) delete r[k].examples;
      row[kind] = r;
    }
    out.write(JSON.stringify(row) + '\n');
    process.stderr.write(tag + ' ');
  }
  out.end();
  process.stderr.write('\n');
})();
