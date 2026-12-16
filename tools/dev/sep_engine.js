// 引擎测试：在无头浏览器里用仓库的 separate.js 分离一个 22.05k WAV，把人声存回磁盘
// 用法：NODE_PATH=$(npm root -g) node sep_engine.js <in22k.wav> <outVocals.wav> [repeat]
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
(async () => {
  const [inWav, outWav, repeat] = process.argv.slice(2);
  const base = process.env.BASE || 'http://127.0.0.1:8792';
  const browser = await chromium.launch();
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.on('console', m => { if (m.type() === 'error' || process.env.VERBOSE) console.log('[page]', m.type(), m.text()); });
  page.on('pageerror', e => console.log('[pageerror]', e.message));
  await page.route('**/__test/in.wav', r => r.fulfill({ status: 200, contentType: 'audio/wav', body: fs.readFileSync(inWav) }));
  await page.route('**/__test/save', r => { fs.writeFileSync(outWav, r.request().postDataBuffer()); r.fulfill({ status: 200, body: 'ok' }); });
  await page.route('**/__test/tags', r => { fs.writeFileSync(outWav.replace(/\.wav$/, '') + '.tags.json', r.request().postDataBuffer()); r.fulfill({ status: 200, body: 'ok' }); });
  const reqs = [];
  page.on('request', r => reqs.push(r.method() + ' ' + r.url()));
  await page.goto(base + '/index.html');
  const runs = [];
  for (let k = 0; k < (Number(repeat) || 1); k++) {
    const res = await page.evaluate(async () => {
      const buf = await (await fetch('/__test/in.wav')).arrayBuffer();
      const dv = new DataView(buf);
      // 只处理 16 位 PCM 的简单 WAV
      let off = 12, fmt = null, data = null;
      while (off + 8 <= buf.byteLength) {
        const id = String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3));
        const len = dv.getUint32(off + 4, true);
        if (id === 'fmt ') fmt = { ch: dv.getUint16(off + 10, true), sr: dv.getUint32(off + 12, true), bits: dv.getUint16(off + 22, true) };
        if (id === 'data') { data = { off: off + 8, len }; break; }
        off += 8 + len + (len & 1);
      }
      const n = data.len / (fmt.ch * 2);
      const chans = [];
      for (let c = 0; c < fmt.ch; c++) { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = dv.getInt16(data.off + (i * fmt.ch + c) * 2, true) / 32768; chans.push(a); }
      const log = [];
      const t0 = performance.now();
      const h = TheOne.separate.start(chans, { onProgress: p => { if (p.phase !== 'separate' || p.done % 6 === 0) log.push(Math.round(performance.now() - t0) + 'ms ' + JSON.stringify(p)); } });
      const r = await h.promise;
      const ms = performance.now() - t0;
      if (!r.ok) return { ok: false, r: { reason: r.reason, message: r.message, detail: r.detail, timing: r.timing }, log };
      // 存成 16 位立体声 WAV
      const out = new DataView(new ArrayBuffer(44 + n * 4));
      const W = (o, s) => { for (let i = 0; i < s.length; i++) out.setUint8(o + i, s.charCodeAt(i)); };
      W(0, 'RIFF'); out.setUint32(4, 36 + n * 4, true); W(8, 'WAVEfmt '); out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 2, true);
      out.setUint32(24, fmt.sr, true); out.setUint32(28, fmt.sr * 4, true); out.setUint16(32, 4, true); out.setUint16(34, 16, true); W(36, 'data'); out.setUint32(40, n * 4, true);
      for (let i = 0; i < n; i++) for (let c = 0; c < 2; c++) out.setInt16(44 + (i * 2 + c) * 2, Math.max(-32768, Math.min(32767, Math.round(r.vocals[c][i] * 32768))), true);
      await fetch('/__test/save', { method: 'POST', body: out.buffer });
      let sm = 0, sv = 0, sa = 0; for (let i = 0; i < r.frames.mix.length; i++) { sm += r.frames.mix[i]; sv += r.frames.voc[i]; sa += r.frames.amb[i]; }
      const tg = r.tags ? { n: [r.tags.mix.length, r.tags.accomp.length, r.tags.vocals.length], acc0: Array.from(r.tags.accomp[2].logits.slice(0, 6)).map(v => +v.toFixed(3)), accTop: (() => { const l = r.tags.accomp[2].logits; let b = 0; for (let i = 1; i < l.length; i++) if (l[i] > l[b]) b = i; return b; })(), emb0: Array.from(r.tags.accomp[2].embed.slice(0, 4)).map(v => +v.toFixed(3)) } : null;
      if (r.tags) { const pack = k => r.tags[k].map(w => ({ t: w.t, logits: Array.from(w.logits), embed: Array.from(w.embed) })); await fetch('/__test/tags', { method: 'POST', body: JSON.stringify({ window: r.tags.window, mix: pack('mix'), accomp: pack('accomp'), vocals: pack('vocals'), frames: { hop: r.frames.hop, mix: Array.from(r.frames.mix), voc: Array.from(r.frames.voc), amb: Array.from(r.frames.amb) }, timing: r.timing }) }); }
      return { ok: true, ms, tg, timing: r.timing, seconds: n / fmt.sr, vocShare: sv / sm, ambShare: sa / sm, log: log.slice(0, 12), cores: navigator.hardwareConcurrency, mem: navigator.deviceMemory, iso: self.crossOriginIsolated };
    });
    runs.push(res);
    console.log(JSON.stringify(res, null, 1));
  }
  console.log(reqs.filter(u => !/__test/.test(u)).join('\n'));
  await browser.close();
})();
