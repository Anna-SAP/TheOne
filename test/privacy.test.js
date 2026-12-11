'use strict';
// 页面承诺"音频只在浏览器里分析，不会上传"。这里守住它：代码里不出现任何能把数据送出去的接口。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const jsFiles = fs.readdirSync(path.join(root, 'js')).filter(f => f.endsWith('.js'));
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'styles.css'), 'utf8');
const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');

const NETWORK = [
  /\bfetch\s*\(/, /XMLHttpRequest/, /\bWebSocket\b/, /sendBeacon/, /\bEventSource\b/, /RTCPeerConnection/,
  /\bimport\s*\(/, /importScripts/, /new\s+Worker\s*\(/, /\.src\s*=/, /\.action\s*=/, /window\.open\s*\(/, /location\.(href|assign|replace)\s*=/
];

test('脚本里没有任何网络请求接口', () => {
  assert.ok(jsFiles.length >= 8, '应当扫到全部脚本');
  for (const f of jsFiles) {
    const src = stripComments(fs.readFileSync(path.join(root, 'js', f), 'utf8'));
    for (const re of NETWORK) assert.ok(!re.test(src), `js/${f} 里出现了 ${re}`);
    const urls = src.match(/https?:\/\/[^\s'"`)]+/g) || [];
    urls.forEach(u => assert.equal(u, 'http://www.w3.org/2000/svg', `js/${f} 里有外部地址 ${u}`));
  }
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
  for (const want of ['js/listen.js', 'js/prompt.js', 'js/s2p.js']) assert.ok(scripts.some(s => s[1].includes(want)), `缺少 ${want}`);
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
});
