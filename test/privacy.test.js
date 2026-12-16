'use strict';
// 页面承诺"音频只在浏览器里分析，不会上传"。这里守住它：
//   1. 除了分离模型的加载（js/separate.js）和它的后台线程（js/sepworker.js），任何脚本里都不出现能联网的接口；
//   2. 那两个文件里允许的只有：用 GET 读本站自带的静态文件（模型和推理引擎）、开同源的后台线程、在线程里载入同目录脚本。
//      不允许带请求体，不允许别的方法，不允许站外地址；后台线程在载入第三方引擎之前先把联网接口摘掉；
//   3. 仓库里自带的第三方引擎和模型文件按校验值钉死，换了文件测试就红。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const root = path.join(__dirname, '..');
const jsFiles = fs.readdirSync(path.join(root, 'js')).filter(f => f.endsWith('.js'));
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'styles.css'), 'utf8');
const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
const read = f => stripComments(fs.readFileSync(path.join(root, 'js', f), 'utf8'));
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

const NETWORK = [
  /\bfetch\s*\(/, /XMLHttpRequest/, /\bWebSocket\b/, /sendBeacon/, /\bEventSource\b/, /RTCPeerConnection/,
  /\bimport\s*\(/, /importScripts/, /new\s+(?:\w+\.)?Worker\s*\(/, /\.src\s*=/, /\.action\s*=/, /window\.open\s*\(/, /location\.(href|assign|replace)\s*=/
];
// 只有这两个文件可以碰联网接口，各自放行的也只有列出来的这几种（下面的测试再逐个限定用法）
const ALLOWED = {
  'separate.js': [/\bfetch\s*\(/, /new\s+(?:\w+\.)?Worker\s*\(/],
  'sepworker.js': [/\bfetch\s*\(/, /XMLHttpRequest/, /\bWebSocket\b/, /\bEventSource\b/, /RTCPeerConnection/, /importScripts/]
};

test('除了分离模型的加载和它的后台线程，脚本里没有任何网络请求接口', () => {
  assert.ok(jsFiles.length >= 8, '应当扫到全部脚本');
  for (const f of jsFiles) {
    const src = read(f);
    const allowed = (ALLOWED[f] || []).map(String);
    for (const re of NETWORK) {
      if (allowed.includes(String(re))) continue;
      assert.ok(!re.test(src), `js/${f} 里出现了 ${re}`);
    }
    const urls = src.match(/https?:\/\/[^\s'"`)]+/g) || [];
    urls.forEach(u => assert.equal(u, 'http://www.w3.org/2000/svg', `js/${f} 里有外部地址 ${u}`));
  }
});

test('分离模型的加载：只用 GET 读本站的静态文件，不带请求体，不发任何用户数据', () => {
  const src = read('separate.js');
  // 只有一处 fetch，地址是文件表里的相对路径，选项只有同源凭据、缓存策略和取消信号
  const calls = src.match(/\bfetch\s*\([^)]*\)/g) || [];
  assert.deepEqual(calls, ['fetch(asset.path, init)'], 'fetch 只能有读静态文件这一处');
  const init = /var init = (\{[^}]*\});/.exec(src);
  assert.ok(init, '找不到 fetch 的选项');
  assert.equal(init[1].replace(/\s+/g, ' '), "{ credentials: 'same-origin', cache: 'default' }");
  assert.deepEqual(src.match(/\binit\.\w+\s*=/g), ['init.signal ='], 'fetch 的选项后面只能再加取消信号');
  for (const banned of [/method\s*:/, /\bbody\s*:/, /FormData/, /\bPOST\b/, /\bPUT\b/, /keepalive/, /no-cors/]) assert.ok(!banned.test(src), `js/separate.js 里出现了 ${banned}`);
  // 后台线程只开本站自己的那个脚本
  const workers = src.match(/new\s+(?:\w+\.)?Worker\s*\([^)]*\)/g) || [];
  assert.deepEqual(workers, ['new root.Worker(WORKER_PATH)']);

  const separate = require('../js/separate.js');
  assert.equal(separate.WORKER_PATH, 'js/sepworker.js');
  assert.equal(separate.ASSETS.length, 3);
  for (const a of separate.ASSETS) {
    assert.match(a.path, /^(vendor\/ort|models)\/[a-z0-9.-]+\.gz$/, `不是本站的静态文件：${a.path}`);
    assert.ok(!/^[a-z]+:|^\/\//i.test(a.path), `${a.path} 不能是站外地址`);
    const file = path.join(root, a.path);
    assert.ok(fs.existsSync(file), `${a.path} 不在仓库里`);
    const raw = fs.readFileSync(file);
    assert.equal(raw.length, a.bytes, `${a.path} 的大小和文件表对不上`);
    assert.equal(sha256(zlib.gunzipSync(raw)), a.sha256, `${a.path} 解压后的校验值和文件表对不上`);
  }
  assert.equal(separate.DOWNLOAD_BYTES, separate.ASSETS.reduce((s, a) => s + a.bytes, 0));
});

test('后台线程：先摘掉联网接口，再载入同目录脚本和仓库自带的推理引擎；自己不下载也不外发', () => {
  const src = read('sepworker.js');
  // 载入的只有这三个同源脚本
  const imports = src.match(/importScripts\s*\([^)]*\)/g) || [];
  assert.deepEqual(imports, ["importScripts('sepcore.js', 'tagcore.js', '../vendor/ort/ort.wasm.min.js')"]);
  // fetch / XMLHttpRequest / WebSocket 这些名字只出现在"摘掉"的那张表里，而且摘在载入引擎之前
  const lock = /\[([^\]]*)\]\.forEach\(function \(name\) \{\s*try \{ Object\.defineProperty\(self, name, \{ value: undefined, writable: false, configurable: false \}\); \}/.exec(src);
  assert.ok(lock, '找不到摘掉联网接口的那一段');
  const names = lock[1].split(',').map(s => s.trim().replace(/'/g, ''));
  for (const need of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'RTCPeerConnection', 'WebTransport']) assert.ok(names.includes(need), `没有摘掉 ${need}`);
  assert.ok(src.indexOf(lock[0]) < src.indexOf('importScripts'), '要先摘接口再载入引擎');
  const rest = src.replace(lock[0], '');
  for (const re of [/\bfetch\b/, /XMLHttpRequest/, /\bWebSocket\b/, /\bEventSource\b/, /RTCPeerConnection/, /sendBeacon/]) assert.ok(!re.test(rest), `js/sepworker.js 里除了摘掉的那张表，还出现了 ${re}`);
  // wasm 本体由页面读好传进来，引擎不用自己去取
  assert.match(src, /ort\.env\.wasm\.wasmBinary = msg\.wasm/);
  assert.match(src, /ort\.env\.wasm\.numThreads = 1/);
});

test('仓库自带的推理引擎没有被换过（onnxruntime-web 1.31.1，未改动）', () => {
  const pinned = {
    'vendor/ort/ort.wasm.min.js': 'b8a78c408c40da65fdc8ba0846f7b2948e92a4c6d6b23cc8e4165e428ad95443',
    'vendor/ort/ort-wasm-simd-threaded.mjs': '30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3',
    'vendor/ort/ort-wasm-simd-threaded.wasm.gz': 'ff3ceb5edf9744c42bf1467c8fe7d23c42b571ab7ada82a0dcdbad635964c3f9',
    'models/spleeter-vocals-q8.s2pm.gz': 'b737cc69bfa7f9955ef6859073907346414ac0a40512624597fa8d118fbe1a2b',
    'models/ced-tiny-q8.s2pm.gz': 'ed3bfc6c8f5c305232f1203c9e93177dfc41d0e491cafbd588aed29673be7675'
  };
  for (const [file, want] of Object.entries(pinned)) assert.equal(sha256(fs.readFileSync(path.join(root, file))), want, `${file} 变了`);
  // vendor 和 models 里没有别的可执行文件混进来
  const extra = [...fs.readdirSync(path.join(root, 'vendor/ort')).map(f => 'vendor/ort/' + f), ...fs.readdirSync(path.join(root, 'models')).map(f => 'models/' + f)]
    .filter(f => !pinned[f] && !/\/(LICENSE|NOTICE|README)(\.[a-z]+)?$/i.test(f));
  assert.deepEqual(extra, [], '多出了没有登记的文件');
});

test('页面只加载自己的脚本；外部资源只有原来就有的字体', () => {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length >= 8);
  for (const [, attrs, body] of scripts) {
    const src = /src="([^"]+)"/.exec(attrs);
    assert.ok(src, '不允许内联脚本');
    assert.match(src[1], /^js\/[a-z0-9]+\.js$/, `外部脚本：${src[1]}`);
    assert.ok(fs.existsSync(path.join(root, src[1])), `${src[1]} 不存在`);
    assert.equal(body.trim(), '');
  }
  for (const want of ['js/listen.js', 'js/prompt.js', 'js/s2p.js', 'js/separate.js', 'js/evidence.js']) assert.ok(scripts.some(s => s[1].includes(want)), `缺少 ${want}`);
  // 后台线程的脚本由 separate.js 按需开，不在页面里直接加载；第三方引擎只在后台线程里载入
  assert.ok(!scripts.some(s => /sepworker|vendor\//.test(s[1])), '后台线程脚本和第三方引擎不该在首屏加载');
  const hosts = new Set([...(html + css).matchAll(/https?:\/\/([^/\s'"`)]+)/g)].map(m => m[1]));
  hosts.forEach(h => assert.ok(['fonts.googleapis.com', 'fonts.gstatic.com'].includes(h), `新的外部地址：${h}`));
  assert.ok(!/<form\b/i.test(html), '页面里不该有提交表单');
  assert.ok(!/<(iframe|embed|object)\b/i.test(html));
});

test('两个模块的上传区都写着"不会上传"，选文件的控件只读本地', () => {
  const one = /<main id="view-one"[\s\S]*?<\/main>/.exec(html)[0];
  const s2p = /<main id="view-s2p"[\s\S]*?<\/main>/.exec(html)[0];
  for (const view of [one, s2p]) {
    assert.match(view, /只在你的浏览器里分析，不会上传/);
    assert.match(view, /<input[^>]+type="file"/);
  }
  // 模型要下载这件事也照实写在上传区
  assert.match(s2p, /下载约 17\.5 MB/);
});

test('部署：分离模型和推理引擎跟着页面一起发布', () => {
  const wf = fs.readFileSync(path.join(root, '.github/workflows/pages.yml'), 'utf8');
  const copy = /cp -r ([^\n]+) _site\//.exec(wf);
  assert.ok(copy, '找不到发布时的复制步骤');
  for (const need of ['index.html', 'styles.css', 'js', 'vendor', 'models']) assert.ok(copy[1].split(/\s+/).includes(need), `发布时漏了 ${need}`);
});
