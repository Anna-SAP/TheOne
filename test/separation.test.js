'use strict';
// 人声 / 伴奏分离里不碰模型运行时的那一半：切段、正反变换、套掩码、模型容器、标签器的输入特征，
// 以及“什么情况下不跑、怎么报失败”。模型本身的效果不在这里测（要真模型和真歌，见 README 的验收步骤）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const core = require('../js/sepcore.js');
const tagcore = require('../js/tagcore.js');
const separate = require('../js/separate.js');

const ROOT = path.join(__dirname, '..');

function noise(n, seed) {
  let s = seed || 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) { s = (s * 1664525 + 1013904223) >>> 0; out[i] = (s / 4294967296 - 0.5) * 0.6; }
  return out;
}
function snrDb(ref, got) {
  let e = 0, p = 0;
  for (let i = 0; i < ref.length; i++) { p += ref[i] * ref[i]; e += (ref[i] - got[i]) * (ref[i] - got[i]); }
  return 10 * Math.log10(p / Math.max(e, 1e-30));
}

test('切段：每个样点恰好由一段负责，读进来的范围两头留足余量', () => {
  for (const n of [1, core.KEEP - 1, core.KEEP, core.KEEP + 1, 5 * core.KEEP + 12345, 22050 * 244]) {
    const segs = core.plan(n);
    let at = 0;
    segs.forEach((s, k) => {
      assert.equal(s.index, k);
      assert.equal(s.outFrom, at, '段与段首尾相接');
      assert.ok(s.outLen > 0 && s.outLen <= core.KEEP);
      assert.equal(s.readFrom, s.outFrom - core.KEEP_FROM);
      // 留用的部分用到的帧，左右都在这一段读进来的范围里，而且离边界至少 MARGIN 帧
      assert.ok(core.KEEP_FROM >= core.MARGIN * core.HOP);
      assert.ok(core.KEEP_FROM + core.KEEP + core.MARGIN * core.HOP <= core.SPAN);
      at += s.outLen;
    });
    assert.equal(at, n, `n=${n}: 所有段加起来正好是整首歌`);
  }
  assert.equal(core.plan(0).length, 0);
});

test('取一段：越过歌曲两头的部分补零', () => {
  const x = new Float32Array(1000).fill(1);
  const a = core.readSpan(x, -100);
  assert.equal(a.length, core.SPAN);
  assert.equal(a[99], 0);
  assert.equal(a[100], 1);
  assert.equal(a[1099], 1);
  assert.equal(a[1100], 0);
});

test('正变换再反变换：留用的那一段和原信号一致（误差低于 −90 dB）', () => {
  const x = noise(core.SPAN, 7);
  const stft = new core.Stft();
  const re = new Float32Array(core.FRAMES * core.HALF), im = new Float32Array(core.FRAMES * core.HALF);
  stft.forward(x, re, im);
  const y = stft.inverse(re, im, core.KEEP_FROM, core.KEEP);
  assert.equal(y.length, core.KEEP);
  const snr = snrDb(x.subarray(core.KEEP_FROM, core.KEEP_FROM + core.KEEP), y);
  assert.ok(snr > 90, `snr=${snr.toFixed(1)} dB`);
});

test('变换认得出一个正弦：能量集中在对应的频点上', () => {
  const x = new Float32Array(core.SPAN), bin = 100, hz = bin * core.SR / core.N;
  for (let i = 0; i < x.length; i++) x[i] = Math.sin(2 * Math.PI * hz * i / core.SR);
  const stft = new core.Stft();
  const re = new Float32Array(core.FRAMES * core.HALF), im = new Float32Array(core.FRAMES * core.HALF);
  stft.forward(x, re, im);
  const t = 200 * core.HALF;
  let best = 0, bestAt = -1, total = 0, near = 0;
  for (let f = 0; f < core.HALF; f++) {
    const e = re[t + f] * re[t + f] + im[t + f] * im[t + f];
    total += e;
    if (Math.abs(f - bin) <= 2) near += e;
    if (e > best) { best = e; bestAt = f; }
  }
  assert.equal(bestAt, bin);
  assert.ok(near / total > 0.999, `集中度 ${near / total}`);
});

test('一段的全流程：掩码全 1 → 人声就是原曲；全 0 → 没有人声；0.5 → 一半；人声 + 伴奏 = 原曲', () => {
  const L = noise(core.SPAN, 3), R = noise(core.SPAN, 11);
  const job = new core.SegmentJob();
  const want = (ch) => ch.subarray(core.KEEP_FROM, core.KEEP_FROM + core.KEEP);
  const size = 2 * core.FRAMES * core.BINS;

  const input = job.load(L, R);
  assert.equal(input.length, size);
  assert.ok(input.every(v => v >= 0 && Number.isFinite(v)), '喂给模型的是幅度：非负、有限');
  let out = job.finish(new Float32Array(size).fill(1), core.KEEP);
  // 最高那个频点（奈奎斯特）不归人声，白噪声里它占的能量极小
  assert.ok(snrDb(want(L), out.left) > 25 && snrDb(want(R), out.right) > 25, `全 1：${snrDb(want(L), out.left).toFixed(1)} dB`);
  assert.ok(out.stats.mix.length === Math.ceil(core.KEEP / core.HOP));
  // 统计：掩码全 1 时判给人声的能量 = 混音能量，没有“拿不准”的部分
  for (let t = 0; t < out.stats.mix.length; t += 37) {
    assert.ok(Math.abs(out.stats.voc[t] / out.stats.mix[t] - 1) < 1e-5);
    assert.equal(out.stats.amb[t], 0);
  }

  job.load(L, R);
  out = job.finish(new Float32Array(size), core.KEEP);
  assert.ok(out.left.every(v => v === 0) && out.right.every(v => v === 0), '全 0：人声轨是静音');
  assert.ok(out.stats.voc.every(v => v === 0));

  job.load(L, R);
  out = job.finish(new Float32Array(size).fill(0.5), core.KEEP);
  const half = Float32Array.from(want(L), v => v * 0.5);
  assert.ok(snrDb(half, out.left) > 25, '掩码 0.5：人声是原曲的一半');
  // 伴奏 = 原曲 − 人声，两轨相加回到原曲（这是定义，不依赖模型）
  const acc = Float32Array.from(want(L), (v, i) => v - out.left[i]);
  const sum = Float32Array.from(acc, (v, i) => v + out.left[i]);
  assert.ok(snrDb(want(L), sum) > 120);
  // 掩码 0.5 落在“拿不准”的区间：这部分能量全部记进 amb
  for (let t = 0; t < out.stats.mix.length; t += 41) assert.ok(Math.abs(out.stats.amb[t] / out.stats.mix[t] - 1) < 1e-5);
});

test('一段的全流程：模型吐出 NaN 或越界的掩码也不会把坏数写进音频', () => {
  const L = noise(core.SPAN, 5), job = new core.SegmentJob(), size = 2 * core.FRAMES * core.BINS;
  job.load(L, L);
  const mask = new Float32Array(size);
  for (let i = 0; i < size; i++) mask[i] = i % 3 === 0 ? NaN : i % 3 === 1 ? 7 : -2;
  const out = job.finish(mask, 1000);
  assert.equal(out.left.length, 1000, '最后一段可以只交出不足一段的长度');
  assert.ok(out.left.every(Number.isFinite) && out.right.every(Number.isFinite));
  assert.ok(out.stats.voc.every(Number.isFinite));
});

test('模型容器：仓库里的两个模型文件读得出来，权重表不越界，格式不对的文件直接拒绝', () => {
  for (const [file, io] of [['models/spleeter-vocals-q8.s2pm.gz', 'mask'], ['models/ced-tiny-q8.s2pm.gz', 'logits']]) {
    const bytes = new Uint8Array(zlib.gunzipSync(fs.readFileSync(path.join(ROOT, file))));
    const model = core.parseContainer(bytes);
    assert.equal(model.header.format, 's2p-model');
    assert.equal(model.header.bits, 8);
    assert.ok(model.graph.length > 1000 && model.graph.length < 400000, '计算图单独存，很小');
    assert.ok(JSON.stringify(model.header.io).includes(io), `${file}: 头部写明了输入输出`);
    let last = 0;
    model.header.tensors.forEach(t => {
      const n = t.dims.reduce((a, b) => a * b, 1);
      assert.ok(t.off % 4 === 0 && t.off + n * 4 <= model.header.external.bytes, `${t.name} 越界`);
      assert.ok(t.q || t.f, `${t.name} 既不是量化的也不是 float32`);
      last = Math.max(last, t.off + n * 4);
    });
    assert.equal(last, model.header.external.bytes, '权重表正好铺满外部数据');
  }
  assert.throws(() => core.parseContainer(new Uint8Array(32)), /不是分离模型文件/);
  assert.throws(() => core.parseContainer(null), /不是分离模型文件/);
  const bad = new Uint8Array(16); bad.set([0x53, 0x32, 0x50, 0x4d]); new DataView(bad.buffer).setUint32(4, 9, true);
  assert.throws(() => core.parseContainer(bad), /版本/);
});

test('模型容器：8 位权重按“整数 × 这个通道的步长”还原，float32 的张量原样带出', () => {
  // 手工拼一个最小的容器：一个 [2, 3] 的量化张量（按第 0 维分通道）和一个 [2] 的 float32 张量
  const q = new Int8Array([1, -2, 3, 4, 5, -6]), scales = new Float32Array([0.5, 0.25]), f = new Float32Array([1.5, -2.5]);
  const payload = new Uint8Array(4 + 8 + 8 + 8);            // graph(4) | q(6→8) | scales(8) | f(8)
  payload.set([1, 2, 3, 4], 0);
  payload.set(new Uint8Array(q.buffer), 4);
  payload.set(new Uint8Array(scales.buffer), 12);
  payload.set(new Uint8Array(f.buffer), 20);
  const header = {
    format: 's2p-model', version: 1, bits: 8, graph: { off: 0, len: 4 }, external: { name: 'w.bin', bytes: 32 },
    tensors: [{ name: 'w', dims: [2, 3], off: 0, q: { axis: 0, dataOff: 4, scaleOff: 12 } }, { name: 'b', dims: [2], off: 24, f: { dataOff: 20 } }]
  };
  let text = JSON.stringify(header);
  while (text.length % 4) text += ' ';
  const bytes = new Uint8Array(12 + text.length + payload.length);
  bytes.set([0x53, 0x32, 0x50, 0x4d]);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(4, 1, true); dv.setUint32(8, text.length, true);
  for (let i = 0; i < text.length; i++) bytes[12 + i] = text.charCodeAt(i);
  bytes.set(payload, 12 + text.length);
  const model = core.parseContainer(bytes);
  assert.deepEqual(Array.from(model.graph), [1, 2, 3, 4]);
  const w = new Float32Array(core.expandWeights(model).buffer);
  assert.deepEqual(Array.from(w), [0.5, -1, 1.5, 1, 1.25, -1.5, 1.5, -2.5]);
  // 权重表指到外部数据之外：拒绝
  header.tensors[1].off = 28;
  let t2 = JSON.stringify(header); while (t2.length % 4) t2 += ' ';
  const b2 = new Uint8Array(12 + t2.length + payload.length);
  b2.set([0x53, 0x32, 0x50, 0x4d]);
  const d2 = new DataView(b2.buffer); d2.setUint32(4, 1, true); d2.setUint32(8, t2.length, true);
  for (let i = 0; i < t2.length; i++) b2[12 + i] = t2.charCodeAt(i);
  b2.set(payload, 12 + t2.length);
  assert.throws(() => core.expandWeights(core.parseContainer(b2)), /越界/);
});

test('标签器的输入：22.05 kHz → 16 kHz 重采样保住音高和幅度，滤掉 8 kHz 以上', () => {
  const sr = tagcore.SR_IN, n = sr;
  const tone = (hz) => { const x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = Math.sin(2 * Math.PI * hz * i / sr); return x; };
  const y = tagcore.resample(tone(1000));
  assert.equal(y.length, Math.floor(n * 320 / 441));
  // 中间一段和 16 kHz 下直接生成的 1 kHz 正弦对得上
  let e = 0, p = 0;
  for (let k = 2000; k < y.length - 2000; k++) { const ref = Math.sin(2 * Math.PI * 1000 * k / 16000); e += (y[k] - ref) * (y[k] - ref); p += ref * ref; }
  assert.ok(10 * Math.log10(p / e) > 60, `1 kHz：${(10 * Math.log10(p / e)).toFixed(1)} dB`);
  const hi = tagcore.resample(tone(9500));          // 16 kHz 装不下的频率：要被滤掉，不能折回来
  let ph = 0;
  for (let k = 2000; k < hi.length - 2000; k++) ph += hi[k] * hi[k];
  assert.ok(10 * Math.log10(ph / (hi.length - 4000) / 0.5) < -60, '9.5 kHz 被压到 −60 dB 以下');
});

test('标签器的输入：10 秒一窗的 64×1000 mel 分贝谱；正弦落在对应的 mel 带；不足 10 秒补零', () => {
  const sr = tagcore.SR_IN, x = new Float32Array(tagcore.IN_SAMPLES);
  for (let i = 0; i < x.length; i++) x[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / sr);
  const f = tagcore.features(x);
  assert.equal(f.length, tagcore.BINS * tagcore.FRAMES);
  assert.ok(f.every(Number.isFinite));
  const col = (m, t) => { let best = -Infinity, at = -1; for (let b = 0; b < tagcore.BINS; b++) { const v = m[b * tagcore.FRAMES + t]; if (v > best) { best = v; at = b; } } return at; };
  const b440 = col(f, 500);
  const x2 = new Float32Array(tagcore.IN_SAMPLES);
  for (let i = 0; i < x2.length; i++) x2[i] = 0.5 * Math.sin(2 * Math.PI * 3000 * i / sr);
  const b3k = col(tagcore.features(x2), 500);
  assert.ok(b440 >= 5 && b440 <= 12 && b3k > b440 + 20, `440 Hz 在第 ${b440} 带，3 kHz 在第 ${b3k} 带`);
  // 相对最大值截到 −120 dB：没有比这更低的数
  let peak = -Infinity, floor = Infinity;
  for (const v of f) { if (v > peak) peak = v; if (v < floor) floor = v; }
  assert.ok(peak - floor <= 120 + 1e-3);
  // 只有 3 秒：后面补零，前 3 秒和整窗的结果一致
  const short = tagcore.features(x.subarray(0, 3 * sr));
  assert.equal(short.length, f.length);
  assert.equal(col(short, 150), b440);
  assert.ok(short[b440 * tagcore.FRAMES + 900] < short[b440 * tagcore.FRAMES + 150] - 60, '补零的部分是安静的');
});

test('标签器的时间窗：10 秒一窗、每 5 秒一个，最后一窗贴着结尾，短于 10 秒只有一窗', () => {
  const sr = tagcore.SR_IN;
  assert.deepEqual(tagcore.windows(3 * sr), [0]);
  assert.deepEqual(tagcore.windows(10 * sr), [0]);
  const w = tagcore.windows(27 * sr);
  assert.deepEqual(w.map(s => s / sr), [0, 5, 10, 15, 17]);
  assert.equal(w[w.length - 1] + tagcore.IN_SAMPLES, 27 * sr);
  assert.deepEqual(tagcore.windows(60 * sr, 10).map(s => s / sr), [0, 10, 20, 30, 40, 50]);
});

test('分离前的检查：缺功能、本地打开、太长、内存太小都直接给出原因，不进浏览器试', () => {
  const ok = { worker: true, wasm: true, fetch: true, protocol: 'https:', cores: 8, memory: 8 };
  const n = 22050 * 240;
  assert.equal(separate.precheck(n, ok), null);
  assert.equal(separate.precheck(n, Object.assign({}, ok, { worker: false })).reason, 'unsupported');
  assert.equal(separate.precheck(n, Object.assign({}, ok, { wasm: false })).reason, 'unsupported');
  assert.equal(separate.precheck(n, Object.assign({}, ok, { protocol: 'file:' })).reason, 'local');
  assert.equal(separate.precheck(22050 * 16 * 60, ok).reason, 'long');
  assert.equal(separate.precheck(n, Object.assign({}, ok, { memory: 1 })).reason, 'memory');
  assert.equal(separate.precheck(n, Object.assign({}, ok, { memory: 0 })), null, '报不出内存的浏览器按够用算');
  const f = separate.precheck(n, Object.assign({}, ok, { protocol: 'file:' }));
  assert.equal(f.ok, false);
  assert.equal(f.message, separate.REASONS.local);
});

test('开几个后台线程：按核数和内存来，内存不到 2 GB 不开，段数少就不多开', () => {
  assert.equal(separate.poolSize(24, { cores: 8, memory: 8 }), 4);
  assert.equal(separate.poolSize(24, { cores: 4, memory: 8 }), 3);
  assert.equal(separate.poolSize(24, { cores: 8, memory: 4 }), 2);
  assert.equal(separate.poolSize(24, { cores: 8, memory: 2 }), 1);
  assert.equal(separate.poolSize(24, { cores: 8, memory: 1 }), 0);
  assert.equal(separate.poolSize(2, { cores: 8, memory: 8 }), 2);
  assert.equal(separate.poolSize(24, { cores: 1, memory: 8 }), 1);
  assert.equal(separate.poolSize(24, {}), 1, '什么都报不出来：按 2 核 4 GB 算，开 1 个');
});

test('失败原因：每一种都有给用户看的说法；要下载的三个文件大小和校验值与仓库里的一致', () => {
  for (const k of ['unsupported', 'local', 'memory', 'long', 'download', 'corrupt', 'init', 'slow', 'crash', 'skipped', 'cancelled']) {
    assert.ok(typeof separate.REASONS[k] === 'string' && separate.REASONS[k].length >= 3, k);
  }
  let total = 0;
  separate.ASSETS.forEach(a => {
    const raw = fs.readFileSync(path.join(ROOT, a.path));
    assert.equal(raw.length, a.bytes, `${a.path} 的大小`);
    assert.ok(separate.isGzip(raw), `${a.path} 是 gzip`);
    assert.equal(crypto.createHash('sha256').update(zlib.gunzipSync(raw)).digest('hex'), a.sha256, `${a.path} 的校验值`);
    total += raw.length;
  });
  assert.equal(separate.DOWNLOAD_BYTES, total);
  // 首次下载的总量：三个文件加上两个引擎脚本，页面上写的是“约 17.5 MB”
  const scripts = fs.statSync(path.join(ROOT, 'vendor/ort/ort.wasm.min.js')).size + fs.statSync(path.join(ROOT, 'vendor/ort/ort-wasm-simd-threaded.mjs')).size;
  const mb = (total + scripts) / 1e6;
  assert.ok(mb > 17.3 && mb < 17.6, `首次下载 ${mb.toFixed(2)} MB`);
  assert.ok(!separate.isGzip(new Uint8Array([1, 2, 3])));
});

test('不能分离时不抛错：返回带原因的失败结果，后面照常走整曲分析', async () => {
  const x = new Float32Array(22050 * 3);
  // Node 里没有 Worker：start() 也只是给出“不支持”，promise 正常结束
  const run = separate.start([x, x], { env: { worker: false, wasm: true, fetch: true, protocol: 'https:' } });
  assert.equal(typeof run.cancel, 'function');
  assert.equal(typeof run.skip, 'function');
  const r = await run.promise;
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unsupported');
  assert.ok(r.message && r.timing && typeof r.timing.totalMs === 'number');
  const local = await separate.start([x, x], { env: { worker: true, wasm: true, fetch: true, protocol: 'file:' } }).promise;
  assert.equal(local.reason, 'local');
  // 取消和跳过在已经结束之后调用也不出错
  run.cancel(); run.skip();
});
