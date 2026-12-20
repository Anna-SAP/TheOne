'use strict';
// Song2Prompt 的历史记录：存进去的是细听的结果（res）和人声选择，打开时拿同一份 res 重新写，所以要守住几件事：
//   1. 存取不走样：IndexedDB 用结构化克隆，导出 / 导入走 JSON；两条路还原出来的 res 写出的提示词、结论、解读和原来一字不差；
//   2. 上限 99 首：满了只移出最早的；导入不挤掉已有的、不重复放；
//   3. 导入的文件不可信：认不出的整份拒绝，缺东西的条目跳过，人声选择只认当前词表里有的；
//   4. 列表上的摘要和结果页顶上那一栏是同一套写法。
// 浏览器里的读写（IndexedDB）不在 Node 里跑，靠这里测的纯函数加上页面上的实测。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const demo = require('../js/demo.js');
const listen = require('../js/listen.js');
const prompt = require('../js/prompt.js');
const H = require('../js/history.js');
const s2p = require('../js/s2p.js');
const vp = require('../js/vocalprofile.js');

const SR = 22050;

/** 和 test/evidence.test.js 同一种素材：示例 A 当伴奏，加一条答案已知的“歌声”，分离结果直接给“完美”的 */
let base = null;
function fixture() {
  if (base) return base;
  base = (async () => {
    const spec = demo.DEMOS[0], song = demo.renderSong(spec), n = song.channels[0].length, bar = 4 * 60 / spec.bpm;
    const v = new Float32Array(n);
    let ph = 0;
    for (const sec of song.map) {
      if (sec.kind !== 'verse' && sec.kind !== 'chorus') continue;
      const ch = sec.kind === 'chorus';
      for (let t = sec.start; t + 2 * bar <= sec.end + 0.01; t += 2 * bar) {
        for (const nt of [{ t0: t + 0.1, t1: t + 0.9, m: ch ? 72 : 69 }, { t0: t + 1, t1: t + 1.8, m: ch ? 76 : 72 }, { t0: t + 1.9, t1: t + 3.5, m: ch ? 81 : 76 }]) {
          const a = Math.round(nt.t0 * SR), b = Math.min(n, Math.round(nt.t1 * SR)), len = (b - a) / SR;
          for (let i = a; i < b; i++) {
            const tt = (i - a) / SR;
            ph += 2 * Math.PI * 440 * Math.pow(2, (nt.m - 69) / 12) / SR;
            let s = 0;
            for (let k = 1; k <= 8; k++) s += Math.sin(k * ph) / k;
            v[i] += 0.22 * Math.min(1, tt / 0.03) * Math.min(1, (len - tt) / 0.05) * s;
          }
        }
      }
    }
    const mix = [Float32Array.from(song.channels[0], (s, i) => s * 0.75 + v[i]), Float32Array.from(song.channels[1], (s, i) => s * 0.75 + v[i])];
    const res = await listen.deepListen({ channels: mix, sampleRate: SR });
    await listen.withStems(res, mix, { vocals: [v, v], frames: { mix: [100], voc: [30], amb: [2] }, tags: null });
    res.separation = { ok: true, timing: { totalMs: 9400, cached: true, downloadMs: 500, initMs: 2100, separateMs: 3500, tagMs: 3300, workers: 4, segments: 23 } };
    const plain = await listen.deepListen(demo.renderSong(demo.DEMOS[2]));
    plain.separation = { ok: false, reason: 'demo', message: '示例曲目是合成的纯伴奏，没有做分离', detail: '', timing: null };
    return { res, plain };
  })();
  return base;
}

// 每种人声选择都要一样：人声画像改的是人声那几条结论和解读块。最后一条是旧版记录里的“补充人声细节”
const PROFILE = { language: 'english', delivery: ['sung', 'rap'], texture: ['bright', 'grainy'], resonance: ['nasal'], stack: ['response'], adlibs: ['english'], vibrato: 'light', breathiness: '', highNote: 72 };
const CHOICES = [{}, { vocal: 'female' }, { vocal: 'instrumental' }, { vocal: 'male', voiceProfile: PROFILE },
  { vocal: 'male', voiceDetails: { language: 'english', delivery: 'singAndRap', tone: 'nasal', layers: 'response', adlibs: 'english' } }];

test('JSON 写不下的值（NaN、±Infinity、−0、undefined、类型化数组）导出再导入原样回来；普通数据和原生 JSON 一字不差', () => {
  const x = { a: [1, NaN, -0, Infinity, -Infinity, undefined, 2], f: new Float32Array([1.5, NaN, -0]), i: new Int16Array([-3, 7]), n: { z: -0, keep: 0, gone: undefined }, s: 'NaN' };
  const y = H.fromJSON(H.toJSON(x));
  assert.ok(Number.isNaN(y.a[1]));
  assert.ok(Object.is(y.a[2], -0) && Object.is(y.n.z, -0) && Object.is(y.n.keep, 0));
  assert.equal(y.a[3], Infinity);
  assert.equal(y.a[4], -Infinity);
  assert.ok(5 in y.a && y.a[5] === undefined, '数组里的 undefined 占住位置，不是空洞');
  assert.equal(y.a.length, 7);
  assert.ok(y.f instanceof Float32Array && y.i instanceof Int16Array);
  assert.ok(y.f[0] === 1.5 && Number.isNaN(y.f[1]) && Object.is(y.f[2], -0));
  assert.deepEqual(Array.from(y.i), [-3, 7]);
  assert.ok('gone' in y.n && y.n.gone === undefined, '对象里值为 undefined 的键也留着（和结构化克隆一样）');
  assert.equal(y.s, 'NaN', '字符串原样');
  const plain = { a: [1, 2.5, 'x', null, true], b: { c: '中文' } };
  assert.equal(H.toJSON(plain), JSON.stringify(plain));
  // 导入的文件里有 __proto__ 键：不会改到对象的原型
  const evil = H.fromJSON('{"__proto__":{"polluted":1},"a":{"__proto__":{"x":1}}}');
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.getPrototypeOf(evil.a), Object.prototype);
});

test('存进去再拿出来（IndexedDB 的结构化克隆、导出导入的 JSON）：每种人声选择写出的全部内容和原来一模一样，写的时候也不改 res', async () => {
  const { res, plain } = await fixture();
  for (const r of [res, plain]) {
    const before = structuredClone(r);
    const viaDb = structuredClone(r);
    const viaFile = H.fromJSON(H.toJSON(r));
    assert.deepEqual(viaFile, r, '导出导入的 res 和原来一样');
    for (const opts of CHOICES) {
      const w = prompt.write(r, opts);
      assert.deepEqual(prompt.write(viaDb, opts), w, '结构化克隆：' + JSON.stringify(opts));
      assert.deepEqual(prompt.write(viaFile, opts), w, 'JSON：' + JSON.stringify(opts));
    }
    // 存的是渲染之后的 res：prompt.write 不能改它，不然存进去的和当时页面上用的不是同一份
    assert.deepEqual(r, before);
  }
});

test('上限 99 首：不满不移；满了再存一首，从最早的开始移出，正好腾出一个位置；同一时刻存的按 id 定先后', () => {
  const mk = (n, t0 = 1000) => Array.from({ length: n }, (_, i) => ({ id: 'e' + String(i).padStart(3, '0'), savedAt: t0 + i }));
  assert.equal(H.LIMIT, 99);
  assert.deepEqual(H.overflow(mk(0)), []);
  assert.deepEqual(H.overflow(mk(98)), [], '98 首再存一首正好 99');
  assert.deepEqual(H.overflow(mk(99)).map(e => e.id), ['e000'], '满了只移出最早的一首');
  assert.deepEqual(H.overflow(mk(101)).map(e => e.id), ['e002', 'e001', 'e000'], '比上限还多（旧数据）时移到剩 98 首');
  const shuffled = mk(99).reverse();
  assert.deepEqual(H.overflow(shuffled).map(e => e.id), ['e000'], '和存进去的先后无关，按保存时间');
  assert.deepEqual(H.overflow(mk(5), 3).map(e => e.id), ['e002', 'e001', 'e000']);
  const tie = [{ id: 'b', savedAt: 5 }, { id: 'a', savedAt: 5 }, { id: 'c', savedAt: 9 }];
  assert.deepEqual(H.byNewest(tie).map(e => e.id), ['c', 'b', 'a']);
  assert.deepEqual(H.byNewest(tie.slice().reverse()).map(e => e.id), ['c', 'b', 'a']);
});

test('导入：同一个 id 的不重复放；按保存时间从新到旧放到满为止，不挤掉已有的记录', () => {
  const have = Array.from({ length: 96 }, (_, i) => ({ id: 'h' + i, savedAt: i }));
  const inc = [
    { entry: { id: 'h3', savedAt: 3 } },                 // 已经有了
    { entry: { id: 'n1', savedAt: 100 } }, { entry: { id: 'n2', savedAt: 300 } },
    { entry: { id: 'n3', savedAt: 200 } }, { entry: { id: 'n4', savedAt: 50 } },
    { entry: { id: 'n2', savedAt: 300 } }                 // 同一份文件里重复
  ];
  const plan = H.planImport(have, inc);
  assert.deepEqual(plan.add.map(r => r.entry.id), ['n2', 'n3', 'n1'], '只剩 3 个位置：放最新的三首');
  assert.equal(plan.dup, 2);
  assert.equal(plan.over, 1);
  assert.deepEqual(H.planImport([], inc.slice(1, 3)).add.map(r => r.entry.id), ['n2', 'n1']);
  assert.deepEqual(H.planImport(Array.from({ length: 99 }, (_, i) => ({ id: 'f' + i, savedAt: i })), inc.slice(1)).add, [], '满了一首都不放');
});

test('导出的 JSON：读得懂的格式、带提示词和分析结果；再导入回来，记录和 res 都和原来一样', async () => {
  const { res } = await fixture();
  const w = prompt.write(res, CHOICES[3]);
  const entry = {
    id: H.newId(Date.UTC(2026, 11, 18, 13, 30)), savedAt: Date.UTC(2026, 11, 18, 13, 30), updatedAt: Date.UTC(2026, 11, 18, 13, 31), name: 'con mua ngong qug',
    source: { kind: 'file', name: 'con mua ngong qug.mp3', size: 8300000, type: 'audio/mpeg', lastModified: 1766000000000 },
    summary: s2p.summaryOf(res, w), choices: { vocal: 'male', voiceProfile: PROFILE }, bytes: 120000
  };
  const text = H.toJSON(H.exportDoc([{ entry, res, prompts: s2p.exportPrompts(w) }], Date.UTC(2026, 11, 19)));
  const doc = JSON.parse(text);
  assert.equal(doc.format, H.FORMAT);
  assert.equal(doc.version, H.FORMAT_VERSION);
  assert.equal(doc.count, 1);
  assert.equal(doc.exportedAt, '2026-12-19T00:00:00.000Z');
  const r = doc.records[0];
  assert.deepEqual(Object.keys(r), ['id', 'name', 'savedAt', 'source', 'summary', 'choices', 'prompts', 'analysis'], '能读的在前，分析结果最后');
  assert.equal(r.savedAt, '2026-12-18T13:30:00.000Z');
  assert.equal(r.prompts.suno.full, w.prompts.suno.full);
  assert.equal(r.prompts.producer.en, w.prompts.producer.en);
  assert.equal(r.prompts.producer.zh, w.prompts.producer.zh);
  assert.equal(r.prompts.genre, w.genre.primary.en);

  const back = H.readExport(text);
  assert.equal(back.bad, 0);
  assert.equal(back.records.length, 1);
  const got = back.records[0];
  assert.deepEqual(got.res, res);
  assert.deepEqual(got.entry, { id: entry.id, savedAt: entry.savedAt, updatedAt: entry.savedAt, name: entry.name, source: entry.source, summary: entry.summary, choices: entry.choices });
  assert.deepEqual(prompt.write(got.res, CHOICES[3]), w);
});

test('导入的文件不可信：认不出的整份拒绝，缺分析结果的条目跳过，id、来源、摘要、人声选择只留认得的', () => {
  assert.match(H.readExport('not json').error, /不是 JSON/);
  assert.match(H.readExport('{"records":[]}').error, /不是 Song2Prompt/);
  assert.match(H.readExport(JSON.stringify({ format: H.FORMAT, version: 99, records: [] })).error, /更新版本/);
  assert.match(H.readExport(JSON.stringify({ format: H.FORMAT, records: [] })).error, /版本/);
  const ok = { id: 'r1', name: '  歌  ', savedAt: '2026-12-18T13:30:00Z', analysis: { f: { duration: 200 }, d: {} } };
  const doc = {
    format: H.FORMAT, version: 1, records: [
      ok,
      { ...ok, id: 'r2', analysis: null },                       // 没有分析结果
      { ...ok, id: 'r3', analysis: { f: {}, d: {} } },            // 没有时长
      { ...ok, id: 'r4', savedAt: 'yesterday' },                  // 时间读不出
      { ...ok, id: 'r5', name: '   ' },                           // 没有名字
      { ...ok, id: 'bad id/../x', savedAt: 1766064600000, source: { kind: 'evil', name: 5, size: '9' }, summary: { tempo: 120, genre: 'pop', stems: 'yes' }, choices: { vocal: 'male', voiceDetails: { language: 'english', tone: 3 }, voiceProfile: { texture: ['warm', 5, {}], highNote: 72, lowNote: 'x'.repeat(100), mood: null, vibrato: 'light', mic: { a: 1 } } } },
      'junk'
    ]
  };
  const out = H.readExport(JSON.stringify(doc));
  assert.equal(out.bad, 5);
  assert.equal(out.records.length, 2);
  const [a, b] = out.records.map(r => r.entry);
  assert.equal(a.id, 'r1');
  assert.equal(a.name, '歌');
  assert.equal(a.savedAt, Date.UTC(2026, 11, 18, 13, 30));
  assert.deepEqual(a.source, { kind: 'file', name: '' });
  assert.deepEqual(a.choices, { vocal: '', voiceProfile: null });
  assert.notEqual(b.id, 'bad id/../x', '不像 id 的换一个新的');
  assert.match(b.id, /^[A-Za-z0-9_-]+$/);
  assert.equal(b.savedAt, 1766064600000);
  assert.deepEqual(b.source, { kind: 'file', name: '' });
  assert.deepEqual(b.summary, { tempo: '', key: '', genre: 'pop', duration: null, stems: true });
  // 这里只看类型：字符串、数、字符串数组留下（太长的截断），别的丢掉；取值认不认得由 restoreChoices 按词表再核
  assert.deepEqual(b.choices, { vocal: 'male', voiceDetails: { language: 'english' }, voiceProfile: { texture: ['warm'], highNote: 72, lowNote: 'x'.repeat(60), vibrato: 'light' } });
});

test('人声选择放回页面：只认当前词表里的主唱和画像取值；旧版的补充细节换算成画像', () => {
  assert.deepEqual(s2p.restoreChoices(undefined), { vocal: '', voiceProfile: {} });
  assert.deepEqual(s2p.restoreChoices({ vocal: 'robot', voiceProfile: { language: 'english' } }), { vocal: '', voiceProfile: { language: 'english' } });
  assert.deepEqual(s2p.restoreChoices({ vocal: 'duet', voiceProfile: null }), { vocal: 'duet', voiceProfile: {} });
  // 纯音乐不带画像：和界面上选「纯音乐」时清空是同一条规则
  assert.deepEqual(s2p.restoreChoices({ vocal: 'instrumental', voiceProfile: { language: 'english' }, voiceDetails: { tone: 'warm' } }), { vocal: 'instrumental', voiceProfile: {} });
  // 不认得的项目和取值丢掉；多选只留认得的；音高要在人声能唱到的范围里；空串（“这一项不写”）留着
  assert.deepEqual(s2p.restoreChoices({ vocal: 'male', voiceProfile: { language: 'english', delivery: ['yodel', 'rap'], mood: 'happy', texture: 'warm', vibrato: 'huge', breathiness: '', highNote: 72, lowNote: 5, 'chorus.power': 'strong' } }),
    { vocal: 'male', voiceProfile: { highNote: 72, breathiness: '', language: 'english', delivery: ['rap'], 'chorus.power': 'strong' } });
  // 旧版记录：五个单选 → 画像里的对应项（只有没有新画像时才换算）
  assert.deepEqual(s2p.restoreChoices({ vocal: 'male', voiceDetails: { language: 'english', delivery: 'singAndRap', tone: 'nasal', layers: 'harmony', adlibs: 'sung', mood: 'x' } }),
    { vocal: 'male', voiceProfile: { resonance: ['nasal'], texture: ['bright'], language: 'english', delivery: ['sung', 'rap'], stack: ['multi'], adlibs: ['sung'] } });
  assert.deepEqual(s2p.restoreChoices({ vocal: 'male', voiceDetails: { language: 'english' }, voiceProfile: { language: 'korean' } }).voiceProfile, { language: 'korean' });
  // 每一项的每个取值都放得回去
  for (const f of vp.FIELDS) {
    if (f.type === 'note') { assert.deepEqual(s2p.restoreChoices({ vocal: 'female', voiceProfile: { [f.id]: 60 } }).voiceProfile, { [f.id]: 60 }); continue; }
    for (const c of f.choices) {
      const v = f.type === 'multi' ? [c.id] : c.id;
      assert.deepEqual(s2p.restoreChoices({ vocal: 'female', voiceProfile: { [f.id]: v } }).voiceProfile, { [f.id]: v }, f.id + '/' + c.id);
    }
  }
  // 主唱的选项和界面上的那排按钮是同一张表
  assert.deepEqual(s2p.VOCAL_CHOICES.map(c => c[0]), ['', 'female', 'male', 'duet', 'instrumental']);
});

test('列表上的摘要：速度、调、曲风和结果页顶上那一栏同一套写法；小字里写着时间、分没分轨和选的人声', async () => {
  const { res, plain } = await fixture();
  const w = prompt.write(res, {}), tempoB = w.blocks.find(b => b.id === 'tempo');
  const s = s2p.summaryOf(res, w);
  assert.equal(s.tempo, s2p.tempoHead(res.d.tempo, tempoB).value);
  assert.equal(s.key, res.d.key.clarity >= 0.5 ? res.d.key.name : res.d.key.name + '?');
  assert.equal(s.genre, w.genre.primary.en);
  assert.equal(s.duration, Math.round(res.f.duration * 10) / 10);
  assert.equal(s.stems, true);
  assert.equal(s2p.summaryOf(plain, prompt.write(plain, {})).stems, false);
  const at = new Date(2026, 11, 18, 21, 30).getTime();
  assert.equal(H.stamp(at), '2026-12-18 21:30');
  const e = { savedAt: at, source: { kind: 'file' }, summary: { tempo: '118 BPM', key: 'G 大调', genre: 'rock', duration: 234, stems: true }, choices: { vocal: 'male', voiceDetails: { language: 'english', tone: 'nasal' } } };
  // 旧版的两项补充细节（英语、明亮带鼻腔共鸣）换算成画像里的三项：语言、质地、共鸣
  assert.equal(s2p.historyMeta(e, H.stamp), '2026-12-18 21:30 · 3:54 · 118 BPM · G 大调 · rock · 分轨 · 男声，画像改了 3 项');
  assert.equal(s2p.historyMeta({ ...e, choices: { vocal: 'female', voiceProfile: { texture: ['warm'], vibrato: 'light', junk: 1 } } }, H.stamp), '2026-12-18 21:30 · 3:54 · 118 BPM · G 大调 · rock · 分轨 · 女声，画像改了 2 项');
  assert.equal(s2p.historyMeta({ ...e, choices: { vocal: '', voiceProfile: { reverb: 'dry' } } }, H.stamp), '2026-12-18 21:30 · 3:54 · 118 BPM · G 大调 · rock · 分轨 · 人声画像改了 1 项');
  assert.equal(s2p.historyMeta({ ...e, summary: { ...e.summary, stems: false, tempo: '—' }, choices: { vocal: '' } }, H.stamp), '2026-12-18 21:30 · 3:54 · G 大调 · rock · 整曲分析');
  assert.equal(s2p.historyMeta({ ...e, source: { kind: 'demo' }, choices: { vocal: 'instrumental', voiceDetails: null } }), '3:54 · 118 BPM · G 大调 · rock · 示例 · 纯音乐');
});

test('导出的提示词就是结果页上能复制的那几张卡', async () => {
  const { res } = await fixture();
  for (const opts of CHOICES) {
    const w = prompt.write(res, opts), P = s2p.exportPrompts(w);
    assert.deepEqual(P.producer, { en: w.prompts.producer.en, zh: w.prompts.producer.zh });
    assert.equal(P.suno.full, w.prompts.suno.full);
    assert.equal(P.suno.short, w.prompts.suno.short);
    assert.equal(P.suno.exclude, w.prompts.suno.exclude);
    assert.equal(P.udio.en, w.prompts.udio.en);
    assert.equal(P.musicful.en, w.prompts.musicful.en);
    assert.deepEqual(P.lyrics, { rich: w.prompts.lyrics.rich, bare: w.prompts.lyrics.bare });
    assert.equal(P.brief && P.brief.en, w.prompts.brief && w.prompts.brief.en ? w.prompts.brief.en : undefined);
    assert.equal(P.summary, w.quick);
    assert.doesNotThrow(() => JSON.stringify(P));
  }
});

test('导出的文件名：带时间，只导一首时用歌名，去掉文件名里不能有的字符', () => {
  const at = new Date(2026, 11, 18, 21, 5).getTime();
  assert.equal(H.exportName(at), 'song2prompt-history-20261218-2105.json');
  assert.equal(H.exportName(at, 'con mua ngong qug'), 'song2prompt-con mua ngong qug-20261218-2105.json');
  assert.equal(H.exportName(at, 'a/b:c*?"<>|d\n'), 'song2prompt-a_b_c_d_-20261218-2105.json');
  assert.equal(H.exportName(at, '   '), 'song2prompt-history-20261218-2105.json');
  const ids = new Set(Array.from({ length: 200 }, () => H.newId(at)));
  assert.equal(ids.size, 200, '同一毫秒里存的也不撞 id');
});

test('页面：历史记录的脚本在界面之前加载；界面用到的每个元素都在页面上；导入只读本地文件', () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const src = fs.readFileSync(path.join(root, 'js', 's2p.js'), 'utf8');
  assert.ok(html.indexOf('js/history.js') > 0 && html.indexOf('js/history.js') < html.indexOf('js/s2p.js'));
  const ids = [...src.matchAll(/\$\('(s2p-history[a-z-]*)'\)/g)].map(m => m[1]);
  assert.ok(ids.length >= 8);
  for (const id of ids) assert.match(html, new RegExp('id="' + id + '"'), '页面上少了 #' + id);
  const s2pView = /<main id="view-s2p"[\s\S]*?<\/main>/.exec(html)[0];
  assert.match(s2pView, /<section id="s2p-history"[\s\S]*?不上传/);
  assert.match(s2pView, /<input id="s2p-history-file" type="file" accept="\.json,application\/json" hidden>/);
});
