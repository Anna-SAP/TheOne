// 开发用：跑现有的 deepListen，把结果（去掉大数组）存成 JSON，另存一份完整的供后续模块调试
const path = require('path'), fs = require('fs');
const repo = process.env.REPO || '/home/user/TheOne';
const { readWav } = require('/tmp/s2p-work/scripts/wav.js');
['analysis', 'sniff', 'melody', 'timbre', 'space', 'listen'].forEach(m => { try { require(path.join(repo, 'js', m + '.js')); } catch (e) { console.error('skip', m, e.message); } });
const listen = require(path.join(repo, 'js/listen.js'));
(async () => {
  const wav = readWav(process.argv[2]);
  const t0 = Date.now();
  const res = await listen.deepListen({ channels: wav.channels, sampleRate: wav.sampleRate });
  console.error('deepListen ms', Date.now() - t0, 'keys d:', Object.keys(res.d).join(','));
  fs.writeFileSync(process.argv[3], JSON.stringify(res, (k, v) => (ArrayBuffer.isView(v) ? Array.from(v) : v)));
})();
