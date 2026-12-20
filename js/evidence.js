/*
 * Song2Prompt：结构化的证据数据。
 *
 * 分析结果先落成一条条“结论”（finding），每条都带：
 *   claim      一句话的结论（中英文）
 *   tag        能写进 Suno Style 的短语（没有就是 null）
 *   evidence   证据：在哪些时间量到的（t0–t1 秒）和一句说明，界面上可以点开听
 *   measures   测量值
 *   confidence 0–1，level = high（≥0.75）/ medium（≥0.5）/ low
 *   source     vocal-stem 人声轨 / accomp-stem 伴奏轨 / mix 整曲 / model 声音类别模型 / user 你选的
 *   caveats    这条为什么打了折
 *
 * 制作人描述、Suno / Udio / Musicful 的提示词都只从这份数据生成：低置信度的结论留在依据表里，不进任何提示词。
 * 这里不写“暗、暖、宽”这类放在哪首歌上都说得通的形容词；能写出来的词，后面都跟着这首歌自己的数。
 *
 * 置信度怎么来的：
 *   1. 这一类测量在自动分离的人声轨上有多可靠。标定方法：MUSDB18-HQ 的 87 个片段（19 首歌），
 *      同一段分别在真人声轨和本应用分离出来的人声轨上量一遍，看两边差多少（REL）。
 *   2. 这一首歌分得干不干净（stems.js 的 quality：good / fair / poor），以及两条轨互相漏了多少。
 *   3. 数据够不够（唱了多少秒、量到多少个音、几个时间窗）。
 *   没有分离成功时（整曲模式），人声和配器的结论只能从混在一起的声音里估，置信度整体下调，并在 notes 里写明。
 */
(function (root) {
  'use strict';
  var T = root.TheOne = root.TheOne || {};

  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
  function isNum(x) { return typeof x === 'number' && isFinite(x); }
  function r1(x) { return Math.round(x * 10) / 10; }
  function r2(x) { return Math.round(x * 100) / 100; }
  function n0(x) { return String(Math.round(x)); }
  function n1(x) { return (Math.round(x * 10) / 10).toFixed(1); }
  function n2(x) { return (Math.round(x * 100) / 100).toFixed(2); }
  function pct(x) { return Math.round(100 * x) + '%'; }
  function sdb(x) { var r = Math.round(x * 10) / 10; return (r >= 0 ? '+' : '−') + Math.abs(r).toFixed(1); }
  function clock(sec) { sec = Math.max(0, Math.round(sec || 0)); return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'); }
  /** 时间范围；不到一秒的（一个长音、一个齿音）或者头尾读出来是同一秒的，只写一个时间点 */
  function span(t0, t1) { return t1 - t0 < 1 || clock(t0) === clock(t1) ? clock(t0) : clock(t0) + '–' + clock(t1); }
  /** 句首大写。以和弦级数开头的（i–VI–III–VII、bVII–I–ii）不动：小写的 i 是小三和弦，开头的 b 是降号，大写了意思就变了 */
  function cap(s) { return !s || /^[b#♭♯]?[ivIV]+(?:[–\-°+]|\b)/.test(s) ? s : s.charAt(0).toUpperCase() + s.slice(1); }
  function andList(a) { return a.length <= 1 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1]; }
  function levelOf(c) { return c >= 0.75 ? 'high' : c >= 0.5 ? 'medium' : 'low'; }
  var LEVEL_ZH = { high: '高', medium: '中', low: '低' };
  // 人声画像：类目、词表、自动测量 → 取值的映射都在 vocalprofile.js
  var VP = (root.TheOne && root.TheOne.vocalprofile) || (typeof require === 'function' && require('./vocalprofile.js'));
  var SOURCE_ZH = { 'vocal-stem': '人声轨', 'accomp-stem': '伴奏轨', mix: '整曲', model: '声音类别模型', user: '你选的' };

  /**
   * 参照人群：87 个片段的真人声轨上，各项读数的 10 / 25 / 50 / 75 / 90 分位。
   * “比一般更……”都是和这组数比，不是凭感觉定的门槛。样本是欧美流行、摇滚为主的 19 首歌，偏小，只当粗略的参照。
   */
  var REF = {
    hnr: [14.7, 17.1, 20.2, 24.4, 27.2],          // 谐波比噪声高多少 dB
    h1h2: [-5.8, -1.3, 0.5, 2.8, 6.1],            // 基频比二次谐波高多少 dB
    tilt: [-25.2, -19.1, -13.4, -9.5, -6.1],      // 2.5–5 kHz 比 150–800 Hz 低多少 dB
    vibShare: [0, 0.06, 0.18, 0.34, 0.52],        // 长音里带颤音的时间占比
    sibRate: [0.03, 0.1, 0.22, 0.4, 0.57],        // 每唱 1 秒有几个齿音
    width: [-19.3, -14.9, -10.8, -7.1, -2.5],     // 人声轨的侧声道比中间低多少 dB
    rt60: [0.15, 0.44, 0.74, 1.26, 2.22],         // 句尾衰减 60 dB 要几秒（由 −5 到 −25 dB 的斜率外推）
    slides: [0, 0.88, 1.85, 3.43, 4.47],          // 每唱 10 秒有几次滑音
    scoops: [0, 0.59, 1.05, 1.83, 2.53],
    breathShare: [0, 0, 0.07, 0.2, 0.36]
  };

  /**
   * 各类测量在分离出来的人声轨上的可靠程度（基础置信度），按这首歌的分离质量分三档。
   * 依据是标定里“真人声轨 vs 分离人声轨”的吻合度（秩相关 / 误差的 80 分位）：
   *   唱了多少、何时进 0.97；声像宽度 0.97；高频倾斜 0.95；谐噪比 0.83；滑音次数 0.89；颤音占比 0.77；
   *   基频与二次谐波之差 0.76；齿音频率 0.82；最高音 0.72（差的三分之一里 80 分位误差 2.7 个半音）；
   *   最低音 0.74 但常差一个八度；句尾衰减时间 0.63；第二条音高（和声）0.45；回声 0.14（不报）。
   */
  var REL = {
    presence: { good: 0.9, fair: 0.9, poor: 0.75 },
    rangeMain: { good: 0.85, fair: 0.65, poor: 0.4 },
    rangeTop: { good: 0.85, fair: 0.7, poor: 0.45 },
    tone: { good: 0.7, fair: 0.6, poor: 0.4 },
    diction: { good: 0.65, fair: 0.6, poor: 0.5 },
    vibrato: { good: 0.7, fair: 0.65, poor: 0.5 },
    glide: { good: 0.7, fair: 0.65, poor: 0.45 },
    width: { good: 0.85, fair: 0.8, poor: 0.6 },
    tail: { good: 0.6, fair: 0.45, poor: 0.35 },
    harmony: { good: 0.4, fair: 0.35, poor: 0.3 },
    balance: { good: 0.7, fair: 0.6, poor: 0.4 }
  };

  // 放在任何一首歌上都说得通的混音形容词：不再写进提示词（见文件头）。量到的具体数另写成结论
  var GENERIC = /^(warm, rolled-off highs|bright, airy top end|wide stereo image|narrow, mono-focused mix|big dynamic contrast|dynamic, uncompressed mix|open transients|punchy percussive mix|lush sustained textures|mostly sustained tones|bass-heavy mix|light low end|mono low end|stereo-wide low end|dense wall-of-sound mix|loud modern master|gritty, noisy texture)$/;
  // 整曲旋律线上读出来的音域、颤音、滑音：有了人声轨的读数就不再用（同一件事不出现两个数）
  var MIX_VOCAL = /( range |register \(|centred on |soars to |climbs higher|jumps up an octave|higher .* melody|vibrato|slides between|glid|straight-toned)/;

  var INST = {
    piano: ['piano', '钢琴'], organ: ['organ', '风琴'], synthesizer: ['synthesizer', '合成器'], guitar: ['guitar', '吉他'], bass: ['bass', '贝斯'],
    cello: ['cello', '大提琴'], violin: ['violin', '小提琴'], mallet_percussion: ['mallet percussion', '音板类打击乐'], saxophone: ['saxophone', '萨克斯'],
    trumpet: ['trumpet', '小号'], trombone: ['trombone', '长号'], flute: ['flute', '长笛'], clarinet: ['clarinet', '单簧管'], accordion: ['accordion', '手风琴'],
    banjo: ['banjo', '班卓琴'], mandolin: ['mandolin', '曼陀林'], ukulele: ['ukulele', '尤克里里']
  };
  var EXTRA = {
    Harp: ['harp-like plucked figure', '竖琴式的拨奏音型'], Choir: ['choir-like voices', '合唱式的人声层'], Pizzicato: ['pizzicato strings', '弦乐拨奏'],
    'Brass instrument': ['brass', '铜管'], Harmonica: ['harmonica', '口琴'], 'String section': ['string section', '弦乐组'], Orchestra: ['orchestral backing', '管弦乐铺底'],
    'Wind chime': ['wind chimes', '风铃'], Chime: ['chimes', '钟琴式的叮当声'], Bell: ['bell', '钟声'], 'Church bell': ['church bell', '教堂钟声'], 'Jingle bell': ['jingle bells', '铃铛'],
    'Tubular bells': ['tubular bells', '管钟'], Glockenspiel: ['glockenspiel', '钟琴'], Vibraphone: ['vibraphone', '颤音琴'], 'Marimba, xylophone': ['marimba or xylophone', '马林巴 / 木琴'],
    Steelpan: ['steelpan', '钢鼓'], 'Singing bowl': ['singing bowl', '颂钵'], Gong: ['gong', '锣'], Timpani: ['timpani', '定音鼓'], Tabla: ['tabla', '塔布拉鼓'],
    Tambourine: ['tambourine', '铃鼓'], Maraca: ['shaker', '沙锤'], Cowbell: ['cowbell', '牛铃'], Clapping: ['handclaps', '拍手'], 'Finger snapping': ['finger snaps', '响指'], Whistling: ['whistling', '口哨'],
    Theremin: ['theremin-like lead', '特雷门式的滑音主音'], Sitar: ['sitar', '西塔琴'], Didgeridoo: ['didgeridoo', '迪吉里杜管'], Bagpipes: ['bagpipes', '风笛'], 'Steel guitar, slide guitar': ['slide guitar', '滑棒吉他'],
    'Scratching (performance technique)': ['turntable scratching', '搓碟'], Distortion: ['heavily distorted sound', '重失真的音色'], Echo: ['echo effect', '回声效果'], Static: ['static noise', '静电噪声'],
    'White noise': ['white-noise layer', '白噪声层'], Radio: ['radio-style sample', '收音机式的采样'],
    'Bird vocalization, bird call, bird song': ['birdsong-like chirping', '像鸟鸣的声音'], Rain: ['rain ambience', '雨声'], Thunder: ['thunder', '雷声'], Ocean: ['ocean ambience', '海浪声'], 'Waves, surf': ['surf ambience', '海浪声'],
    Wind: ['wind ambience', '风声'], Stream: ['running water', '流水声'], Fire: ['fire crackle', '火焰噼啪声'], Crackle: ['crackle', '噼啪声'],
    Applause: ['applause', '掌声'], Crowd: ['crowd noise', '人群声'], Cheering: ['cheering', '欢呼声'], Laughter: ['laughter', '笑声'], Telephone: ['telephone sound', '电话声'], Siren: ['siren', '警笛声'],
    'Heart sounds, heartbeat': ['heartbeat-like pulse', '心跳式的脉冲'], 'Tick-tock': ['clock ticking', '钟表滴答声'], 'Whoosh, swoosh, swish': ['whoosh effects', '嗖嗖的过渡音效']
  };
  var GENRE_WORD = {
    'Pop music': 'pop', 'Hip hop music': 'hip hop', 'Rock music': 'rock', 'Heavy metal': 'heavy metal', 'Punk rock': 'punk rock', Grunge: 'grunge', 'Progressive rock': 'progressive rock',
    'Rock and roll': 'rock and roll', 'Psychedelic rock': 'psychedelic rock', 'Rhythm and blues': 'R&B', 'Soul music': 'soul', Reggae: 'reggae', Country: 'country', 'Swing music': 'swing',
    Bluegrass: 'bluegrass', Funk: 'funk', 'Folk music': 'folk', Jazz: 'jazz', Disco: 'disco', 'Classical music': 'classical', Opera: 'opera', 'Electronic music': 'electronic', 'House music': 'house',
    Techno: 'techno', Dubstep: 'dubstep', 'Drum and bass': 'drum and bass', Electronica: 'electronica', 'Electronic dance music': 'EDM', 'Ambient music': 'ambient', 'Trance music': 'trance',
    'Music of Latin America': 'latin', 'Salsa music': 'salsa', Flamenco: 'flamenco', Blues: 'blues', 'New-age music': 'new age', 'Gospel music': 'gospel', Ska: 'ska', 'Independent music': 'indie',
    'Soundtrack music': 'soundtrack', Lullaby: 'lullaby'
  };

  // 没有分轨的原因（separate.js 的 reason）→ 英文的一句话；中文的那句在 separate.js 里
  var REASON_EN = {
    unsupported: 'This browser cannot run the separation model.', local: 'The page was opened from a local file, so the separation model could not be loaded.',
    memory: 'This device does not have enough memory for separation.', long: 'The track is too long to separate in the browser.',
    download: 'The separation model could not be downloaded.', corrupt: 'The downloaded separation model failed its integrity check.', init: 'The separation model failed to start.',
    slow: 'Separation was too slow on this device and was stopped.', crash: 'The separation worker stopped unexpectedly.', skipped: 'Separation was skipped.', cancelled: 'Separation was cancelled.',
    demo: 'The built-in demo track is synthesized and instrumental, so no separation was run.',
    analysis: 'Separation finished, but the analysis of the separated stems failed.'
  };

  // ---------- 小工具 ----------

  function make(o) {
    var c = r2(clamp(o.confidence == null ? 0.6 : o.confidence, 0, 1));
    return {
      id: o.id, area: o.area, topic: o.topic, claim: o.claim, tag: o.tag || null, evidence: o.evidence || [], measures: o.measures || {},
      confidence: c, level: levelOf(c), source: o.source || 'mix', caveats: o.caveats || [], detail: o.detail || '',
      slot: o.slot || null, group: o.group || o.area, pri: o.pri == null ? 50 : o.pri, short: !!o.short, entry: o.entry || null, item: o.item || null
    };
  }
  function ev(t0, t1, zh, en) { return { t0: r1(Math.max(0, t0)), t1: r1(Math.max(t0 + 0.5, t1)), zh: zh, en: en || '' }; }

  /** 段落名：同名的段落加序号（verse 2 / 主歌 2） */
  function sectionNames(ctx) {
    if (ctx.names && ctx.names.length === ctx.F.secs.length) return ctx.names;
    var secs = ctx.F.secs, en = secs.map(function (s) { return ctx.roleEn(s.role); }), zh = secs.map(function (s) { return ctx.roleZh(s.role); }), total = {}, seen = {};
    en.forEach(function (n) { total[n] = (total[n] || 0) + 1; });
    return secs.map(function (s, i) {
      seen[en[i]] = (seen[en[i]] || 0) + 1;
      var k = total[en[i]] > 1 ? ' ' + seen[en[i]] : '';
      // the：没有编号的段落名前面要冠词（the chorus / verse 2）
      return { en: en[i] + k, zh: zh[i] + k, the: (k ? '' : 'the ') + en[i] + k };
    });
  }
  /** 一个时间点在全曲的什么位置（给提示词用：Suno 读不懂 3:20，读得懂 late in the song） */
  function whenWord(t, dur) {
    var x = dur > 0 ? t / dur : 0;
    return x < 0.25 ? ['early in the song', '开头不久'] : x < 0.6 ? ['midway through', '中段'] : x < 0.88 ? ['late in the song', '后段'] : ['at the very end', '结尾'];
  }
  function asciiChord(c) { return String(c).replace(/♭/g, 'b').replace(/♯/g, '#'); }
  /** 英文句子里音名、和弦名、调名后面的 # / b 换回 ♯ / ♭（Abrupt、Bm 这类不动：b 后面只能跟数字、m 或者不是字母） */
  function uniAcc(s) { return String(s).replace(/\b([A-G])#/g, '$1♯').replace(/\b([A-G])b(?=\d|m?(?![A-Za-z]))/g, '$1♭'); }
  function sectionAt(secs, t) {
    for (var i = 0; i < secs.length; i++) if (t >= secs[i].start - 0.01 && t < secs[i].end) return i;
    return secs.length && t >= secs[secs.length - 1].end ? secs.length - 1 : -1;
  }
  function tierOf(S) { return S && S.quality && S.quality.tier !== 'none' ? S.quality.tier : 'fair'; }
  function tierCaveat(S) {
    var q = S.quality;
    if (!q || q.sdr == null) return [];
    if (q.tier === 'poor') return ['这首歌分得不干净（估计分离质量 ' + n1(q.sdr) + ' dB，6.4 以下算差）：人声轨里混着伴奏，这条只作参考'];
    if (q.tier === 'fair') return ['分离质量一般（估计 ' + n1(q.sdr) + ' dB）'];
    return [];
  }
  /** 数据够不够：x 达到 full 记 1，往下线性降到 floor */
  function enough(x, full, floor) { return clamp(floor + (1 - floor) * x / full, floor, 1); }
  function where(v, ref) { return v <= ref[0] ? 0 : v <= ref[1] ? 1 : v < ref[3] ? 2 : v < ref[4] ? 3 : 4; }   // 0 最低一成 … 4 最高一成

  // ---------- 1. 现有分析（整曲）里的描述词 → 结论 ----------

  /** 从依据的文字里把 m:ss 读出来当证据的时间点；没有就按类别给默认的时间范围 */
  function legacyEvidence(item, ctx) {
    var F = ctx.F, dur = F.f.duration, out = [], seen = {}, re = /(\d+):([0-5]\d)(?!\d)/g, m;
    var why = String(item.why || '');
    while ((m = re.exec(why)) && out.length < 4) {
      var t = Number(m[1]) * 60 + Number(m[2]);
      if (t > dur + 1 || seen[t]) continue;
      seen[t] = true;
      var si = sectionAt(F.secs, t), end = si >= 0 ? Math.min(F.secs[si].end, t + 20) : t + 10;
      out.push(ev(t, Math.min(dur, Math.max(t + 4, end)), clock(t) + ' 起'));
    }
    if (out.length) return out;
    if (item.slot === 'drums' || item.group === 'rhythm') {
      F.secs.forEach(function (s) { if (s.drums >= 0.35 && out.length < 3) out.push(ev(s.start, s.end, '有鼓的段落（鼓活跃度 ' + n2(s.drums) + '）')); });
      if (out.length) return out;
    }
    return [ev(0, dur, '全曲')];
  }

  var LEGACY_AREA = { genre: 'global', tempo: 'global', key: 'harmony', harmony: 'harmony', vocal: 'vocal', melody: 'melody', instrument: 'arrangement', sound: 'mix', rhythm: 'rhythm', arrange: 'form', form: 'form', space: 'space', mood: 'global' };
  var LEGACY_TOPIC = { genre: '曲风', tempo: '速度与拍号', key: '调', harmony: '和声进行', vocal: '人声', melody: '旋律线', instrument: '配器', sound: '音色与母带', rhythm: '鼓组律动', arrange: '段落编排', form: '段落编排', space: '空间与效果' };

  function legacyConfidence(item, ctx, check) {
    var F = ctx.F, d = F.d;
    if (item.user) return 1;
    // 速度：prompt.js 按验证分和稳定性给的置信度（固定 0.5–0.95、实测漂移 0.5–0.85、读不准 0.5）；老结果没有这份数据时照旧
    if (item.isTempo) return ctx.core && ctx.core.tempo ? ctx.core.tempo.confidence : F.reliable && !F.free ? 0.9 : 0.5;
    if (item.isKey) return d.key.clarity >= 0.65 ? 0.85 : d.key.clarity >= 0.55 ? 0.7 : 0.5;
    if (item.group === 'genre') return item.pri >= 100 ? 0.6 : 0.5;
    if (item.group === 'tempo') return F.reliable ? 0.8 : 0.5;
    if (item.group === 'harmony' || item.slot === 'harmony') return d.key.clarity >= 0.6 ? 0.7 : 0.55;
    if (item.slot === 'drums' || item.group === 'rhythm') return check.drums;
    // 现有流程里置信度 0.45–0.65 的乐器用含糊的说法写：伴奏轨上有声音类别模型的时间线时，这一档让位给模型的结论；没有时照旧写
    if (item.group === 'instrument') return /置信度 0\.(4|5|60|61|62|63|64)/.test(item.why || '') ? (ctx.S && ctx.S.instruments ? 0.45 : 0.6) : 0.7;
    if (item.group === 'melody') return 0.65;
    if (item.group === 'vocal') return 0.65;
    if (item.group === 'arrange' || item.group === 'form') return 0.75;
    if (item.group === 'space') return 0.6;
    return 0.6;
  }

  // 几条常见的编曲描述词，写成带数字的整句（其余的直接用描述词本身）
  function legacyClaim(item, ctx, check) {
    var F = ctx.F, en = item.en, hook = /drop/.test(en) ? 'drop' : 'chorus', hz = hook === 'drop' ? 'Drop' : '副歌';
    // 速度、调：整句由 prompt.js 给（固定 / 实测漂移 / 读不准；调带备选调和定调依据）
    if (item.isTempo && ctx.core && ctx.core.tempo) return { en: ctx.core.tempo.en, zh: ctx.core.tempo.zh };
    if (item.isKey && ctx.core && ctx.core.key) return { en: ctx.core.key.en, zh: ctx.core.key.zh };
    if (/^(big chorus lift|hard-hitting drop)$/.test(en) && F.lift != null) {
      return { en: 'The ' + hook + ' is ' + n1(F.lift) + ' dB louder than the verses.', zh: hz + '比主歌响 ' + n1(F.lift) + ' dB。' };
    }
    if (en === 'jazzy' && F.seventh != null) {
      return { en: 'Jazz-leaning harmony: ' + pct(F.seventh) + ' of the chords carry a seventh.', zh: '和声偏爵士：' + pct(F.seventh) + ' 的和弦带七音。' };
    }
    // 鼓什么时候进来：写成带时间和小节数的整句（按每段量到的鼓说，和“有没有鼓”用同一条线）
    var secs = F.secs, first = secs[0], entry = F.drumEntry || null, counted = F.reliable && !F.free && !F.changing;
    if (/^(drumless intro|intro without drums or bass)$/.test(en) && first && first.end > first.start) {
      var names = sectionNames(ctx), low = /bass/.test(en), at = entry && entry.index === 1 ? secs[1] : null;
      // 第二段只是刚过线的轻鼓、鼓型到后面才满起来：不说“鼓进来”，说“先进来一层轻的鼓”
      var light = !!at && check && check.entry != null && check.entry > 1;
      var bars = counted && first.bars > 0;
      return {
        en: 'The ' + (bars ? first.bars + '-bar ' : '') + 'intro (' + span(first.start, first.end) + ') has no drums' + (low ? ' and no low end' : '') +
          (at ? (light ? '; a lighter drum part comes in at ' : '; the drums enter at ') + clock(at.start) + ' (' + names[1].en + ')' : '') + '.',
        zh: '前奏（' + span(first.start, first.end) + (bars ? '，' + first.bars + ' 小节' : '') + '）没有鼓' + (low ? '，也没有低频' : '') +
          (at ? (light ? '；' + clock(at.start) + '（' + names[1].zh + '）先进来一层轻的鼓' : '；鼓在 ' + clock(at.start) + '（' + names[1].zh + '）进来') : '') + '。'
      };
    }
    if (/^drums( and bass)? enter at the first/.test(en) && entry && entry.index >= 2 && secs[entry.index]) {
      var nm = sectionNames(ctx)[entry.index], e = secs[entry.index], both = /and bass/.test(en), inBars = counted && entry.bars > 0;
      return {
        en: 'The drums' + (both ? ' and the low end' : '') + ' hold back until ' + nm.the + ' at ' + clock(e.start) + (inBars ? ', ' + entry.bars + ' bars in' : '') + '.',
        zh: '鼓' + (both ? '和低频' : '') + '一直等到 ' + clock(e.start) + ' 的' + nm.zh + '才进来' + (inBars ? '（前面 ' + entry.bars + ' 小节没有鼓）' : '') + '。'
      };
    }
    return { en: cap(en) + '.', zh: item.zh + '。' };
  }

  function fromLegacy(item, i, ctx, check) {
    var c = legacyConfidence(item, ctx, check), caveats = [];
    var isDrum = item.slot === 'drums' || item.group === 'rhythm';
    if (isDrum && check.drumNote) caveats.push(check.drumNote);
    if ((item.group === 'melody' || (item.group === 'vocal' && !item.user)) && ctx.mode !== 'stems') {
      caveats.push('没有分轨：这是整曲里最突出的那条旋律线上的读数，可能跟到了乐器，置信度下调');
    }
    var core = ctx.core && (item.isTempo ? ctx.core.tempo : item.isKey ? ctx.core.key : null);
    var evs = item.user ? [] : core && core.evidence && core.evidence.length ? core.evidence.slice(0, 4).map(function (e) { return ev(e.t0, e.t1, e.zh); }) : legacyEvidence(item, ctx);
    return make({
      id: 'mix.' + (item.group || 'x') + '.' + i, area: item.user ? 'vocal' : item.slot === 'harmony' ? 'harmony' : LEGACY_AREA[item.group] || 'global',
      topic: item.user ? '人声（手动确认）' : item.slot === 'mood' ? '和声色彩' : item.slot === 'harmony' && !item.isKey ? '和声进行' : LEGACY_TOPIC[item.group] || '其他',
      claim: legacyClaim(item, ctx, check), tag: { en: item.en, zh: item.zh }, evidence: evs, detail: core && core.detail ? core.detail : item.why || '',
      measures: core && core.measures ? core.measures : {},
      confidence: c, source: item.user ? 'user' : 'mix', caveats: caveats, slot: item.slot, group: item.group, pri: item.pri, short: item.short, item: item
    });
  }

  // ---------- 2. 鼓：整曲的鼓型和伴奏轨、声音类别模型互相核对 ----------

  /**
   * 现有分析把鼓活跃度过 0.35 的段落都算“有鼓”，钢琴的起音也可能过这条线。这里再看两样：
   *   - 声音类别模型在这些段落的时间窗里有没有听出鼓 / 镲
   *   - 各段的鼓活跃度相对全曲最高的那一段有多少（不到六成的只算“轻”）
   */
  /**
   * 一段的鼓算“满”的门槛。鼓活跃度是相对全曲 80 分位那一小节的比值：到了 0.6 就已经是这首歌平常的鼓量；
   * 只有一小段特别密（比如副歌的十六分踩镲把它推到 2.7）时，不能拿它的六成去要求主歌，否则主歌里完整的鼓型会被说成“很轻”
   */
  function fullDrums(top) { return Math.max(0.35, Math.min(0.6, 0.6 * top)); }

  function drumCheck(ctx) {
    var F = ctx.F, S = ctx.S, out = { drums: 0.75, drumNote: '', probe: null, full: [], light: [], entry: null };
    if (!F.drums) return out;
    var secs = F.secs, top = Math.max.apply(null, secs.map(function (s) { return s.drums || 0; })), need = fullDrums(top);
    secs.forEach(function (s, i) {
      if (s.drums >= need) out.full.push(i);
      else if (s.drums >= 0.35) out.light.push(i);
    });
    if (out.full.length) out.entry = out.full[0];
    var I = S && S.instruments;
    if (I && I.byId.drums) {
      var dr = I.byId.drums, cy = I.byId.cymbals, rows = I.rows, di = -1, ci = -1, n = 0, hit = 0;
      for (var k = 0; k < I.list.length; k++) { if (I.list[k].id === 'drums') di = k; if (I.list[k].id === 'cymbals') ci = k; }
      rows.forEach(function (r) {
        var mid = (r.t0 + r.t1) / 2, si = sectionAt(secs, mid);
        if (si < 0 || out.full.indexOf(si) < 0 || r.quiet) return;
        n++;
        if (r.levels[di] >= 2 || r.levels[ci] >= 2) hit++;
      });
      out.probe = { windows: n, hit: hit, share: n ? r2(hit / n) : 0, drumsClear: dr.clear, cymbalsClear: cy ? cy.clear : 0 };
      if (n >= 3 && hit / n >= 0.3) out.drums = 0.9;
      else if (n >= 3 && hit === 0) {
        out.drums = 0.55;
        out.drumNote = '声音类别模型在有鼓型的 ' + n + ' 个时间窗里都没有听出鼓组：打击乐很轻或者被处理得很闷，鼓型只作参考';
      }
    }
    return out;
  }

  /**
   * 踩镲这一层什么时候进、在哪几段有。只在“进得晚”或者“时有时无”的时候写：
   *   - 晚进：成段的踩镲（撑够 4 小节）比第一段有鼓的段落晚 4 小节以上
   *   - 时有时无：有鼓的小节里，带这层踩镲的不到七成
   * 从头打到尾的踩镲，律动那一句里已经说了，不重复。
   * 依据是整曲 6 kHz 以上的起音在十六分网格上的位置（listen.js 的 hatLayer）：人声的齿音、军鼓的噪声也在这个频段，
   * 但它们一小节里落不满六成的格子。
   */
  function hatFinding(ctx, check, names, list) {
    var F = ctx.F, H = F.hatsTl, secs = F.secs, bars = F.d.bars || [];
    if (!H || !H.entry || !H.spans || !H.spans.length || !bars.length) return;
    var firstDrum = -1;
    secs.forEach(function (s, i) { if (firstDrum < 0 && s.drums >= 0.35) firstDrum = i; });
    if (firstDrum < 0) return;
    var drumT = secs[firstDrum].start, drumBars = 0;
    bars.forEach(function (b) { var si = sectionAt(secs, (b.t0 + b.t1) / 2); if (si >= 0 && secs[si].drums >= 0.35) drumBars++; });
    if (drumBars < 8) return;
    var barSec = (bars[bars.length - 1].t1 - bars[0].t0) / bars.length, lateBars = (H.entry.t - drumT) / Math.max(0.5, barSec);
    var late = lateBars >= 4, share = Math.min(1, H.bars / drumBars), patchy = share < 0.7;
    if (!late && !patchy) return;
    var divEn = H.div === 16 ? '16th-note' : '8th-note', divZh = H.div === 16 ? '十六分' : '八分';
    var long = H.spans.filter(function (sp) { return sp.b1 - sp.b0 >= 4; });
    var shown = (long.length ? long : H.spans).slice(0, 4), times = shown.map(function (sp) { return span(sp.t0, sp.t1); });
    var en, zh, tag;
    if (late) {
      en = 'The ' + divEn + ' hi-hats come in late: no steady hat layer until ' + clock(H.entry.t) + ' (bar ' + (H.entry.bar + 1) + '), although the drums start at ' + clock(drumT) +
        '; the hats then play at ' + andList(times) + ' (' + pct(share) + ' of the bars with drums).';
      zh = divZh + '踩镲进得晚：' + clock(H.entry.t) + '（第 ' + (H.entry.bar + 1) + ' 小节）才有成段的踩镲，而鼓在 ' + clock(drumT) + ' 就进来了；之后踩镲出现在 ' + times.join('、') + '（占有鼓小节的 ' + pct(share) + '）。';
      tag = { en: divEn + ' hi-hats enter late, at ' + clock(H.entry.t), zh: divZh + '踩镲到 ' + clock(H.entry.t) + ' 才进' };
    } else {
      en = 'The ' + divEn + ' hi-hats come and go: they play at ' + andList(times) + ' (' + pct(share) + ' of the bars with drums) and drop out in between.';
      zh = divZh + '踩镲时有时无：出现在 ' + times.join('、') + '（占有鼓小节的 ' + pct(share) + '），其余有鼓的地方没有这一层。';
      tag = { en: divEn + ' hi-hats drop in and out by section', zh: divZh + '踩镲按段落进出' };
    }
    // 和“鼓到某处才满起来”说的是同一个时间点（差不到 2 秒）时，两件事并成一个词，时间线上也只留一项
    var full = list.filter(function (z) { return z.id === 'rhythm.entry'; })[0] || null, same = !!(late && full && full.entry && Math.abs(full.entry.t - H.entry.t) <= 2);
    if (same) {
      tag = { en: 'full drums with ' + divEn + ' hi-hats hold back until ' + clock(H.entry.t), zh: '鼓和' + divZh + '踩镲到 ' + clock(H.entry.t) + ' 才满起来' };
      full.tag = null; full.entry = null;
    }
    var evs = shown.slice(0, 3).map(function (sp) { return ev(sp.t0, sp.t1, '有' + divZh + '踩镲（第 ' + (sp.b0 + 1) + '–' + sp.b1 + ' 小节）'); });
    if (late) evs.unshift(ev(drumT, H.entry.t, '有鼓，但没有成段的踩镲'));
    list.push(make({
      id: 'rhythm.hats', area: 'rhythm', topic: '鼓组进出', claim: { en: en, zh: zh }, tag: tag, evidence: evs,
      measures: { hatDivision: divZh + '音符', hatEntrySec: H.entry.t, hatEntryBar: H.entry.bar + 1, drumsFromSec: drumT, hatBars: H.bars, drumBars: drumBars, hatShare: r2(share) },
      confidence: Math.min(0.7, check.drums) * enough(H.bars, 12, 0.7), source: 'mix', slot: 'arrange', group: 'arrange', pri: 41,
      entry: late ? { t: H.entry.t, en: same ? 'full drums with ' + divEn + ' hi-hats' : divEn + ' hi-hats', zh: same ? '鼓满起来、' + divZh + '踩镲进来' : divZh + '踩镲', sec: sectionAt(secs, H.entry.t + 0.5) } : null,
      caveats: ['踩镲是按 6 kHz 以上的起音在十六分网格上的位置认的；一小节里六成以上的格子有起音才算有这一层，零星两三小节的不算'],
      detail: '逐小节看 6 kHz 以上的起音落在' + divZh + '格子上的比例；连着 4 小节以上都有，才算这一层“进来了”'
    }));
  }

  function rhythmFindings(ctx, check, names, list) {
    var F = ctx.F, S = ctx.S, secs = F.secs;
    if (!F.drums) {
      // 拍点稳定、但逐小节叠不出固定鼓型：照实说“稳，但鼓型不清楚”，不硬报鼓位
      if (F.pulseOnly && ctx.groove && ctx.groove.en) {
        list.push(make({
          id: 'rhythm.groove', area: 'rhythm', topic: '鼓组律动', claim: { en: ctx.groove.en, zh: ctx.groove.zh }, evidence: [ev(0, F.f.duration, '全曲')],
          measures: { pulseStability: r2(F.f.pulse), percShare: r2(F.perc) }, confidence: 0.55, source: 'mix',
          detail: '拍点的稳定度够（' + n2(F.f.pulse) + '），打击成分占能量的 ' + pct(F.perc) + '，但逐小节叠在十六分网格上读不出固定的鼓型'
        }));
      }
      return;
    }
    var spans = check.full.slice(0, 3).map(function (i) { return ev(secs[i].start, secs[i].end, names[i].zh + '（鼓活跃度 ' + n2(secs[i].drums) + '）', names[i].en); });
    if (ctx.groove && ctx.groove.en) {
      list.push(make({
        id: 'rhythm.groove', area: 'rhythm', topic: '鼓组律动', claim: { en: ctx.groove.en, zh: ctx.groove.zh }, evidence: spans,
        measures: F.p ? { kick: r2(F.p.levels.kick), snare: r2(F.p.levels.snare), hat: r2(F.p.levels.hat), kickSteps: (F.p.kickHits || []).join(' '), snareSteps: (F.p.snareHits || []).join(' ') } : {},
        confidence: check.drums, source: 'mix', caveats: check.drumNote ? [check.drumNote] : [], detail: '逐小节把起音叠在十六分网格上读出来的鼓型'
      }));
    }
    // 鼓真正满起来的位置（和“过 0.35 就算有鼓”不一致时才单写一条）
    var legacyEntry = F.drumEntry ? F.drumEntry.index : -1;
    if (check.entry != null && check.entry > 0 && check.entry !== legacyEntry) {
      var e = secs[check.entry], before = secs.slice(0, check.entry), topBefore = Math.max.apply(null, before.map(function (s) { return s.drums; }));
      list.push(make({
        id: 'rhythm.entry', area: 'rhythm', topic: '鼓组进出',
        claim: {
          en: 'The drums reach full strength at ' + clock(e.start) + ' (' + names[check.entry].en + ', drum activity ' + n2(e.drums) + '); in every earlier section the drum activity stays at or below ' + n2(topBefore) + ', a much lighter part.',
          zh: '鼓在 ' + clock(e.start) + '（' + names[check.entry].zh + '，鼓活跃度 ' + n2(e.drums) + '）才满起来；之前各段的鼓活跃度最高只有 ' + n2(topBefore) + '，打得轻得多。'
        },
        tag: { en: 'full drums hold back until ' + clock(e.start), zh: '鼓到 ' + clock(e.start) + ' 才满起来' },
        evidence: [ev(e.start, e.end, names[check.entry].zh + '：鼓活跃度 ' + n2(e.drums), names[check.entry].en)].concat(before.slice(-1).map(function (s) { return ev(s.start, s.end, '之前一段：鼓活跃度 ' + n2(s.drums)); })),
        measures: { activity: r2(e.drums), before: r2(topBefore) }, confidence: Math.min(0.7, check.drums), source: 'mix', slot: 'arrange', group: 'arrange', pri: 40,
        entry: { t: e.start, en: 'full drums', zh: '鼓满起来', sec: check.entry }
      }));
    }
    hatFinding(ctx, check, names, list);
    var D = S && S.drumSound;
    if (D && D.contrast >= 3) {
      var muffled = D.snareHigh <= -14, bright = D.snareHigh >= -7, noHats = D.hats <= -28, hats = D.hats >= -21;
      if (muffled || bright || noHats || hats) {
        var en = [], zh = [], tagEn = [], tagZh = [];
        var hitEn = F.ht ? 'The beat-3 hit' : 'The backbeat hit', hitZh = F.ht ? '第 3 拍那一下' : '反拍那一下';
        if (muffled) { en.push(hitEn + ' is muffled: ' + n0(-D.snareHigh) + ' dB less new energy above 3 kHz than at 300–3000 Hz'); zh.push(hitZh + '很闷：3 kHz 以上的新能量比 300–3000 Hz 低 ' + n0(-D.snareHigh) + ' dB'); tagEn.push('soft, muffled drums'); tagZh.push('很闷的软鼓'); }
        if (bright) { en.push(hitEn + ' is bright and open: energy above 3 kHz is only ' + n0(-D.snareHigh) + ' dB below the 300–3000 Hz band'); zh.push(hitZh + '明亮、打得开：3 kHz 以上只比 300–3000 Hz 低 ' + n0(-D.snareHigh) + ' dB'); tagEn.push('bright, open snare'); tagZh.push('明亮打开的军鼓'); }
        if (noHats) { en.push('there is no hi-hat or cymbal layer (energy above 6 kHz is ' + n0(-D.hats) + ' dB below the total)'); zh.push('没有踩镲或镲片这一层（6 kHz 以上的新能量比全频低 ' + n0(-D.hats) + ' dB）'); tagEn.push('no hi-hats'); tagZh.push('不带踩镲'); }
        if (hats) { en.push('hi-hats and cymbals are prominent (energy above 6 kHz only ' + n0(-D.hats) + ' dB below the total)'); zh.push('踩镲和镲片很突出（6 kHz 以上只比全频低 ' + n0(-D.hats) + ' dB）'); tagEn.push('prominent hi-hats and cymbals'); tagZh.push('突出的踩镲和镲片'); }
        list.push(make({
          id: 'rhythm.sound', area: 'rhythm', topic: '鼓的质感', claim: { en: cap(en.join('; ')) + '.', zh: zh.join('；') + '。' },
          tag: { en: tagEn.join(', '), zh: tagZh.join('、') }, evidence: spans, measures: { snareHighDb: D.snareHigh, hatsDb: D.hats, kickLowShare: D.kickLow, contrastDb: D.contrast, bars: D.bars },
          confidence: 0.7 * enough(D.bars, 12, 0.7), source: 'accomp-stem', slot: 'drums', group: 'rhythm', pri: 58, short: true,
          detail: '伴奏轨上 ' + D.bars + ' 个有鼓的小节，按十六分位置统计各频段新冒出来的能量'
        }));
      }
    }
  }

  // ---------- 3. 人声（人声轨） ----------

  function vocalType(S) {
    var V = S.voice, cls = (S.classes && S.classes.vocal) || [];
    var get = function (name) { for (var i = 0; i < cls.length; i++) if (cls[i].name === name) return cls[i]; return { mean: 0, peak: 0, peakAt: 0, over: 0, windows: 0 }; };
    var f = get('Female singing'), m = get('Male singing'), med = V.range.median;
    var byPitch = med >= 63 ? 'female' : med <= 53 ? 'male' : null;
    var byModel = f.mean >= 0.08 && f.mean >= 3 * m.mean ? 'female' : m.mean >= 0.08 && m.mean >= 3 * f.mean ? 'male' : null;
    var type = byModel || byPitch, c = 0;
    if (byModel && byPitch) c = byModel === byPitch ? 0.8 : 0.35;
    else if (byModel) c = 0.65;
    else if (byPitch) c = 0.5;
    return { type: type, confidence: c, byPitch: byPitch, byModel: byModel, female: f, male: m };
  }

  var SING_ZH = { 'Male singing': '男声演唱', 'Female singing': '女声演唱', Singing: '演唱', 'Child singing': '童声演唱', Humming: '哼唱', Choir: '合唱' };

  /**
   * 一组段落（比如所有副歌）里的人声音符，按时长加权：最常停留的那个音（四舍五入到半音）和它占的比例、第二常停的音、
   * 10% / 50% / 90% 分位。只算 0.1 秒以上的稳定音符；加起来不到 3 秒的不下结论
   */
  function partStats(notes, secs, idx) {
    var xs = [], tot = 0, hist = {};
    (notes || []).forEach(function (n) {
      var d = n.t1 - n.t0;
      if (d < 0.1 || !isNum(n.midi)) return;
      for (var k = 0; k < idx.length; k++) {
        if (n.t0 >= secs[idx[k]].start && n.t0 < secs[idx[k]].end) { xs.push({ m: n.midi, d: d }); tot += d; var key = Math.round(n.midi); hist[key] = (hist[key] || 0) + d; return; }
      }
    });
    if (!xs.length || tot < 3) return null;
    xs.sort(function (x, y) { return x.m - y.m; });
    var at = function (q) { var acc = 0; for (var i = 0; i < xs.length; i++) { acc += xs[i].d; if (acc >= q * tot) return xs[i].m; } return xs[xs.length - 1].m; };
    var top = Object.keys(hist).sort(function (x, y) { return hist[y] - hist[x]; });
    return {
      sec: r1(tot), notes: xs.length, centre: +top[0], hold: r2(hist[top[0]] / tot), second: top.length > 1 ? +top[1] : null, secondHold: top.length > 1 ? r2(hist[top[1]] / tot) : 0,
      lo: Math.round(at(0.1)), median: at(0.5), hi: Math.round(at(0.9)), sections: idx.slice()
    };
  }

  function vocalFindings(ctx, names, list) {
    var S = ctx.S, F = ctx.F, V = S.voice, secs = F.secs, tier = tierOf(S), cav = tierCaveat(S), note = ctx.note, noteZh = ctx.noteZh;
    var sung = V.activity.sung, dur = F.f.duration, some = enough(sung, 30, 0.6);
    // “唱了多少秒”是各个乐句的总长（句子里不到 0.35 秒的换气和清辅音也算在唱）；占比用同一个数除以全曲时长，两个数才对得上。
    // V.activity.share 是另一个量（有音高的帧占全曲的比例，比它小），只放在测量值里
    var sungShare = Math.min(1, sung / Math.max(1, dur));
    var rel = function (k) { return REL[k][tier] * some; };
    var src = 'vocal-stem';
    // 串音把读数往哪边推：伴奏漏进人声轨，只会让“人声”显得更宽、更亮、噪声更多、齿音更多、尾巴更长。
    // 分得不干净时，这个方向上的结论再打一次折；反方向的（更窄、更暗、更干净、更干）不受这个影响
    var bleedK = tier === 'poor' ? 0.7 : tier === 'fair' ? 0.9 : 1;
    var bleedNote = bleedK < 1 ? ['人声轨里混着的伴奏只会把这个读数往这一边推（更宽 / 更亮 / 噪声更多 / 尾巴更长），所以再打了折'] : [];

    // 3.1 在不在、何时进、哪些段没有人声
    var quiet = [];
    secs.forEach(function (s, i) { if (S.levels[i] && S.levels[i].sung < 0.05 && s.end - s.start >= 6) quiet.push(i); });
    var gapEn = quiet.map(function (i) { return names[i].the + ' (' + span(secs[i].start, secs[i].end) + ')'; }), gapZh = quiet.map(function (i) { return names[i].zh + '（' + span(secs[i].start, secs[i].end) + '）'; });
    list.push(make({
      id: 'vocal.presence', area: 'vocal', topic: '人声出现的位置',
      claim: {
        en: 'The vocal enters at ' + clock(V.activity.first) + ' and sings for ' + n0(sung) + ' s (' + pct(sungShare) + ' of the track)' + (gapEn.length ? '; no singing in ' + andList(gapEn.slice(0, 3)) : '') + '.',
        zh: '人声在 ' + clock(V.activity.first) + ' 进来，一共唱了 ' + n0(sung) + ' 秒（占全曲 ' + pct(sungShare) + '）' + (gapZh.length ? '；' + gapZh.slice(0, 3).join('、') + '没有人声' : '') + '。'
      },
      evidence: [ev(V.activity.first, V.activity.first + 8, '第一句'), ev(Math.max(0, V.activity.last - 8), V.activity.last, '最后一句')].concat(quiet.slice(0, 2).map(function (i) { return ev(secs[i].start, secs[i].end, names[i].zh + '：没有人声'); })),
      measures: { firstSec: V.activity.first, lastSec: V.activity.last, sungSec: sung, sungShare: r2(sungShare), voicedShare: V.activity.share, phrases: V.activity.phrases.length },
      confidence: REL.presence[tier], source: src, caveats: cav, entry: { t: V.activity.first, en: 'vocal', zh: '人声', sec: sectionAt(secs, V.activity.first + 2) }
    }));

    // 3.2 男声 / 女声（音区 + 声音类别模型；你手动选了就以你选的为准）
    var vt = vocalType(S);
    if (vt.type) {
      var user = ctx.opts && ctx.opts.vocal, agree = !user || user === vt.type || user === 'duet' || user === 'instrumental';
      list.push(make({
        id: 'vocal.type', area: 'vocal', topic: '男声 / 女声',
        claim: { en: (vt.type === 'female' ? 'Female' : 'Male') + ' lead vocal.', zh: (vt.type === 'female' ? '女声' : '男声') + '主唱。' },
        // 你选过人声时，标签用你选的那一条（现有流程里已经有），这里不重复出词
        tag: user ? null : { en: vt.type === 'female' ? 'female vocals' : 'male vocals', zh: vt.type === 'female' ? '女声' : '男声' },
        evidence: [ev(vt[vt.type].peakAt, vt[vt.type].peakAt + 10, '模型最有把握的一窗（' + n2(vt[vt.type].peak) + '）')],
        measures: { medianNote: noteZh(V.range.median), femaleProb: vt.female.mean, maleProb: vt.male.mean, byPitch: vt.byPitch || '—', byModel: vt.byModel || '—' },
        confidence: agree ? vt.confidence : 0.3, source: 'model', slot: 'vocal', group: 'vocal', pri: 92, short: true,
        caveats: (agree ? [] : ['和你手动选的不一致，以你选的为准']).concat(vt.byPitch && vt.byModel ? [] : ['音区和模型只有一边给出了判断']),
        detail: '中位音高 ' + noteZh(V.range.median) + '；模型在人声轨上的平均概率：女声 ' + n2(vt.female.mean) + '、男声 ' + n2(vt.male.mean)
      }));
    }

    // 3.2b 唱法：唱 / 半说半唱 / 说唱。声音类别模型在人声轨上听到的“说话、说唱”和“演唱”谁占上风，再看唱的时间里有多少稳在音高上。
    // 模型把它听成“演唱”的（绝大多数流行、摇滚人声）不写这一条
    var Dl = F.delivery;
    if (Dl && Dl.kind !== 'sung') {
      var vcls = (S.classes && S.classes.vocal) || [], byRap = Dl.rap >= 0.1, spoke = null;
      vcls.forEach(function (c) { if (c.name === (byRap ? 'Rapping' : 'Speech')) spoke = c; });
      var spEn = byRap ? 'rapping' : 'speech', spZh = byRap ? '说唱' : '说话', spMean = byRap ? Dl.rap : Dl.speech;
      var singEn = Dl.singName ? Dl.singName.toLowerCase() : 'singing', singZh = SING_ZH[Dl.singName] || '演唱';
      var heard = 'the sound-class model hears ' + spEn + ' in ' + (spoke ? spoke.over : Dl.over) + ' of ' + Dl.windows + ' windows of the vocal stem (mean ' + n2(spMean) + ', against ' + n2(Dl.sing) + ' for ' + singEn + ')';
      var heardZh = '声音类别模型在人声轨的 ' + Dl.windows + ' 个时间窗里有 ' + (spoke ? spoke.over : Dl.over) + ' 个听成“' + spZh + '”（平均概率 ' + n2(spMean) + '，“' + singZh + '”只有 ' + n2(Dl.sing) + '）';
      var den, dzh, dtag;
      if (Dl.kind === 'sing-rap') {
        den = 'Half-sung, half-spoken delivery: ' + heard + ', yet ' + pct(Dl.pitched) + ' of the vocal time still sits on a stable pitch.';
        dzh = '半说半唱：' + heardZh + '，但有人声的时间里仍有 ' + pct(Dl.pitched) + ' 稳在音高上。';
        dtag = { en: 'melodic rap vocals, half-sung half-spoken delivery', zh: '旋律说唱式的半说半唱' };
      } else if (Dl.kind === 'rap') {
        den = 'Rapped delivery: ' + heard + ', and only ' + pct(Dl.pitched) + ' of the vocal time sits on a stable pitch.';
        dzh = '说唱：' + heardZh + '，有人声的时间里只有 ' + pct(Dl.pitched) + ' 稳在音高上。';
        dtag = { en: 'rapped vocals', zh: '说唱' };
      } else {
        den = 'Spoken or rapped delivery: ' + heard + '.';
        dzh = '念白或说唱：' + heardZh + '。';
        dtag = { en: 'spoken, rap-style vocal delivery', zh: '说唱式的念白' };
      }
      list.push(make({
        id: 'vocal.delivery', area: 'vocal', topic: '唱法', claim: { en: den, zh: dzh }, tag: dtag,
        evidence: spoke && spoke.peak > 0 ? [ev(spoke.peakAt, spoke.peakAt + 10, '“' + spZh + '”概率最高的一窗（' + n2(spoke.peak) + '）')] : [ev(V.activity.first, V.activity.first + 8, '第一句')],
        measures: { speechProb: Dl.speech, rapProb: Dl.rap, singProb: Dl.sing, singClass: singZh, speechWindows: Dl.over, windowsTotal: Dl.windows, pitchedShare: Dl.pitched == null ? '—' : r2(Dl.pitched) },
        confidence: 0.65 * enough(Dl.windows, 8, 0.7), source: 'model', slot: 'vocal', group: 'vocal', pri: 88, short: true,
        caveats: ['“说话 / 说唱 / 演唱”是声音类别模型在分离出来的人声轨上的印象，不是量出来的；压得很扁、贴着一个音念的唱法和真正的说唱，它分不细'],
        detail: '人声轨上逐个 10 秒的时间窗看“' + spZh + '”和各种“演唱”类别的概率；稳在音高上的比例 = 稳定音符的总时长 ÷ 有人声的总时长'
      }));
    }

    // 3.3 音域与音区
    var R = V.range, loAt = R.loAt, hiAt = R.hiAt;
    list.push(make({
      id: 'vocal.range', area: 'vocal', topic: '音域与音区',
      claim: {
        en: 'The voice spans ' + note(R.lo) + '–' + note(R.hi) + ', with most notes between ' + note(R.p5) + ' and ' + note(R.p95) + ' around ' + note(R.median) + '; the top note ' + note(R.hi) + ' comes at ' + clock(hiAt) + '.',
        zh: '人声音域 ' + noteZh(R.lo) + '–' + noteZh(R.hi) + '，绝大多数音落在 ' + noteZh(R.p5) + '–' + noteZh(R.p95) + '，中心在 ' + noteZh(R.median) + '；最高音 ' + noteZh(R.hi) + ' 出现在 ' + clock(hiAt) + '。'
      },
      tag: { en: 'vocal range ' + note(R.lo) + '-' + note(R.hi), zh: '人声音域 ' + noteZh(R.lo) + '–' + noteZh(R.hi) },
      evidence: [ev(Math.max(0, hiAt - 2), hiAt + 3, '最高音 ' + noteZh(R.hi)), ev(Math.max(0, loAt - 2), loAt + 3, '最低音 ' + noteZh(R.lo))],
      measures: { lowMidi: R.lo, highMidi: R.hi, p5: R.p5, median: R.median, p95: R.p95, spanSemitones: R.span, notes: V.glide.notes },
      confidence: Math.min(rel('rangeMain'), rel('rangeTop')), source: src, caveats: cav.concat(['最低音比最高音更容易量错（分离后的低音区常混进伴奏）']), slot: 'vocal', group: 'vocal', pri: 70, short: true
    }));

    // 3.4 各段的音区：副歌比主歌高多少；或者哪一段明显更高
    var by = R.bySection || [], med = function (role) {
      var xs = [];
      secs.forEach(function (s, i) { if (s.role === role && by[i] && by[i].sung >= 3) xs.push(by[i].median); });
      xs.sort(function (a, b) { return a - b; });
      return xs.length ? xs[xs.length >> 1] : null;
    };
    var mv = med('verse'), mc = med('chorus'), topI = -1;
    by.forEach(function (b, i) { if (b && b.sung >= 4 && (topI < 0 || b.median > by[topI].median)) topI = i; });
    if (mv != null && mc != null && Math.abs(mc - mv) >= 2.5) {
      var up = mc > mv, ci = -1;
      secs.forEach(function (s, i) { if (ci < 0 && s.role === 'chorus' && by[i]) ci = i; });
      list.push(make({
        id: 'vocal.register', area: 'vocal', topic: '音域与音区',
        claim: {
          en: 'The chorus sits ' + n0(Math.abs(mc - mv)) + ' semitones ' + (up ? 'higher' : 'lower') + ' than the verses (centred on ' + note(mc) + ' vs ' + note(mv) + ').',
          zh: '副歌的音区比主歌' + (up ? '高' : '低') + ' ' + n0(Math.abs(mc - mv)) + ' 个半音（中心 ' + noteZh(mc) + '，主歌 ' + noteZh(mv) + '）。'
        },
        tag: up ? { en: 'chorus sung higher than the verses, around ' + note(mc), zh: '副歌比主歌高，围绕 ' + noteZh(mc) } : null,
        evidence: secs.map(function (s, i) { return by[i] && (s.role === 'verse' || s.role === 'chorus') ? ev(s.start, s.end, names[i].zh + '：中心 ' + noteZh(by[i].median)) : null; }).filter(Boolean).slice(0, 4),
        measures: { verseMedian: mv, chorusMedian: mc }, confidence: rel('rangeMain'), source: src, caveats: cav, slot: 'vocal', group: 'vocal', pri: 46
      }));
    } else if (topI >= 0 && by[topI].median - R.median >= 3) {
      var ts = secs[topI];
      list.push(make({
        id: 'vocal.register', area: 'vocal', topic: '音域与音区',
        claim: {
          en: 'The line climbs in ' + names[topI].the + ' (' + span(ts.start, ts.end) + '), centred on ' + note(by[topI].median) + ', ' + n0(by[topI].median - R.median) + ' semitones above its overall centre.',
          zh: names[topI].zh + '（' + span(ts.start, ts.end) + '）的音区明显抬高，中心在 ' + noteZh(by[topI].median) + '，比全曲中心高 ' + n0(by[topI].median - R.median) + ' 个半音。'
        },
        tag: { en: 'vocal climbs to around ' + note(by[topI].median) + ' ' + whenWord(ts.start, dur)[0], zh: whenWord(ts.start, dur)[1] + '人声抬到 ' + noteZh(by[topI].median) + ' 一带' },
        evidence: [ev(ts.start, ts.end, names[topI].zh + '：中心 ' + noteZh(by[topI].median) + '，' + noteZh(by[topI].lo) + '–' + noteZh(by[topI].hi))],
        measures: { sectionMedian: by[topI].median, overallMedian: R.median }, confidence: rel('rangeMain'), source: src, caveats: cav, slot: 'vocal', group: 'vocal', pri: 46
      }));
    }

    // 3.4b 主歌和副歌各自的中心音与音域（同一个角色的段落合在一起，按音符时长加权）。
    // “锁在某个音上”= 这部分的音符时间有一半以上停在同一个半音上；不到一半的写“在 X–Y 一带”
    var partIdx = function (role) {
      var idx = [];
      secs.forEach(function (sc, i) { if (sc.role === role && by[i] && by[i].sung >= 3 && S.levels[i] && S.levels[i].sung >= 0.25) idx.push(i); });
      return idx;
    };
    var chIdx = partIdx('chorus'), vsIdx = partIdx('verse');
    var chP = chIdx.length ? partStats(V.notes, secs, chIdx) : null, vsP = vsIdx.length ? partStats(V.notes, secs, vsIdx) : null;
    if (chP && vsP) {
      var gap = chP.median - vsP.median, apart = Math.abs(gap) >= 2.5;
      var rngEn = function (P) { return note(P.lo) === note(P.hi) ? note(P.lo) : note(P.lo) + '–' + note(P.hi); }, rngZh = function (P) { return P.lo === P.hi ? noteZh(P.lo) : noteZh(P.lo) + '–' + noteZh(P.hi); };
      // 一半以上的时间停在同一个音：“锁在”；三成以上：点出最常停的一两个音；再分散的只给范围和中位（最常停的那个音这时没有代表性）
      var oneEn = function (P) {
        if (P.hold >= 0.5) return 'held on ' + note(P.centre) + ' (' + pct(P.hold) + ' of its note time; most notes within ' + rngEn(P) + ')';
        if (P.hold >= 0.3) return 'most notes within ' + rngEn(P) + ', most often on ' + note(P.centre) + ' (' + pct(P.hold) + ')' + (P.second != null && P.secondHold >= 0.25 ? ' and ' + note(P.second) + ' (' + pct(P.secondHold) + ')' : '');
        return 'most notes within ' + rngEn(P) + ', centred on ' + note(Math.round(P.median));
      };
      var oneZh = function (P) {
        if (P.hold >= 0.5) return '锁在 ' + noteZh(P.centre) + '（占这部分音符时间的 ' + pct(P.hold) + '；绝大多数音在 ' + rngZh(P) + '）';
        if (P.hold >= 0.3) return '绝大多数音在 ' + rngZh(P) + '，最常停在 ' + noteZh(P.centre) + '（' + pct(P.hold) + '）' + (P.second != null && P.secondHold >= 0.25 ? '和 ' + noteZh(P.second) + '（' + pct(P.secondHold) + '）' : '');
        return '绝大多数音在 ' + rngZh(P) + '，中心在 ' + noteZh(Math.round(P.median));
      };
      // 差几个半音在“副歌比主歌高多少”那一条里（按各段的中位数算）；这里只说高低，免得同一件事出现两个算法不同的数
      var relEn = !apart ? '' : gap > 0 ? ', lower' : ', higher';
      var relZh = !apart ? '' : gap > 0 ? '更低，' : '更高，';
      // 进提示词的条件比进依据表严：有一部分锁在一个音上，或者两部分的中位差了 4 个半音以上（音区大半重叠的两个范围写进去只是噪声）
      var ptag = null, below = gap > 0 && vsP.hi <= chP.lo, above = gap < 0 && vsP.lo >= chP.hi;
      if (Math.abs(gap) >= 4 || chP.hold >= 0.5 || vsP.hold >= 0.5) {
        var cEn = chP.hold >= 0.5 ? 'chorus vocal held on ' + note(chP.centre) : 'chorus vocal around ' + rngEn(chP).replace('–', '-');
        var cZh = chP.hold >= 0.5 ? '副歌人声锁在 ' + noteZh(chP.centre) : '副歌人声在 ' + rngZh(chP) + ' 一带';
        // 主歌的范围整个落在副歌的范围下面（上面）才说“降到（升到）”，有重叠的只报范围
        var vEn = vsP.hold >= 0.5 ? 'verse vocal held on ' + note(vsP.centre) : 'verse vocal ' + (below ? 'drops to ' : above ? 'rises to ' : 'around ') + rngEn(vsP).replace('–', '-');
        var vZh = vsP.hold >= 0.5 ? '主歌锁在 ' + noteZh(vsP.centre) : '主歌' + (below ? '降到 ' : above ? '升到 ' : '在 ') + rngZh(vsP) + ' 一带';
        ptag = { en: cEn + ', ' + vEn, zh: cZh + '，' + vZh };
      }
      var pev = [];
      chIdx.slice(0, 2).concat(vsIdx.slice(0, 2)).forEach(function (i) {
        pev.push(ev(secs[i].start, secs[i].end, names[i].zh + '：最常停在 ' + noteZh(by[i].centre) + (isNum(by[i].hold) ? '（' + pct(by[i].hold) + '）' : '') + '，' + noteZh(by[i].lo) + '–' + noteZh(by[i].hi)));
      });
      list.push(make({
        id: 'vocal.parts', area: 'vocal', topic: '音域与音区',
        claim: {
          en: 'By part — chorus vocal: ' + oneEn(chP) + '. Verse vocal' + relEn + ': ' + oneEn(vsP) + '.',
          zh: '分段看：副歌的人声' + oneZh(chP) + '；主歌' + relZh + oneZh(vsP) + '。'
        },
        tag: ptag, evidence: pev,
        measures: {
          chorusCentre: chP.centre, chorusHold: chP.hold, chorusPartMedian: Math.round(chP.median), chorusLow: chP.lo, chorusHigh: chP.hi, chorusNoteSec: chP.sec, chorusSections: chIdx.length,
          verseCentre: vsP.centre, verseHold: vsP.hold, versePartMedian: Math.round(vsP.median), verseLow: vsP.lo, verseHigh: vsP.hi, verseNoteSec: vsP.sec, verseSections: vsIdx.length
        },
        confidence: rel('rangeMain') * enough(Math.min(chP.sec, vsP.sec), 10, 0.7), source: src, caveats: cav, slot: 'vocal', group: 'vocal', pri: 47,
        detail: '同一个角色的段落合在一起，只算 0.1 秒以上的稳定音符，按时长加权；音域取 10%–90% 分位'
      }));
      // 两条说的是同一件事时（副歌比主歌高多少 / 各自在哪儿），提示词里只留更具体的这一条
      if (ptag) list.forEach(function (z) { if (z.id === 'vocal.register' && z.measures.verseMedian != null) z.tag = null; });
    }

    // 3.5 音色质感：基频和泛音的比例、高频有多少、高低音区是不是两种发声
    var Tm = V.timbre, wn = Tm && Tm.frames >= 60 ? where(Tm.hnr, REF.hnr) : null;
    if (Tm && Tm.frames >= 60) {
      var wh = where(Tm.h1h2, REF.h1h2), wt = where(Tm.tilt, REF.tilt), en = [], zh = [], tag = null;
      if (wh === 4) { en.push('the fundamental dominates (' + n0(Tm.h1h2) + ' dB above the second harmonic; typical ' + n1(REF.h1h2[2]) + ')'); zh.push('基频压过泛音（比二次谐波高 ' + n0(Tm.h1h2) + ' dB，一般只有 ' + n1(REF.h1h2[2]) + '）'); }
      else if (wh === 3) { en.push('the fundamental is a little stronger than usual (' + n1(Tm.h1h2) + ' dB above the second harmonic; typical ' + n1(REF.h1h2[2]) + ')'); zh.push('基频比一般略突出（比二次谐波高 ' + n1(Tm.h1h2) + ' dB，一般 ' + n1(REF.h1h2[2]) + '）'); }
      if (wh === 0) { en.push('upper harmonics are strong (second harmonic ' + n0(-Tm.h1h2) + ' dB above the fundamental)'); zh.push('泛音很强（二次谐波比基频高 ' + n0(-Tm.h1h2) + ' dB）'); }
      if (wt <= 1) { en.push('little energy above 2.5 kHz (' + n0(-Tm.tilt) + ' dB below the 150–800 Hz body; typical ' + n0(-REF.tilt[2]) + ')'); zh.push('2.5 kHz 以上很少（比 150–800 Hz 低 ' + n0(-Tm.tilt) + ' dB，一般低 ' + n0(-REF.tilt[2]) + '）'); }
      if (wt >= 3) { en.push('a forward upper-mid edge (2.5–5 kHz only ' + n0(-Tm.tilt) + ' dB below the 150–800 Hz body; typical ' + n0(-REF.tilt[2]) + ')'); zh.push('2.5–5 kHz 很靠前（只比 150–800 Hz 低 ' + n0(-Tm.tilt) + ' dB，一般低 ' + n0(-REF.tilt[2]) + '）'); }
      if (wh >= 3 && wt <= 1) tag = { en: 'soft, rounded vocal tone with few overtones', zh: '柔和圆润、泛音少的嗓音' };
      else if (wt >= 3 && wh <= 1) tag = { en: 'bright, forward vocals', zh: '明亮靠前的嗓音' };
      else if (wt >= 3) tag = { en: 'vocals with a bright upper-mid edge', zh: '中高频靠前的嗓音' };
      else if (wt <= 1) tag = { en: 'mellow vocal tone, little top end', zh: '高频很少的醇厚嗓音' };
      var hl = Tm.high && Tm.low && Tm.high.frames >= 30 && Tm.low.frames >= 30 ? Tm.high.h1h2 - Tm.low.h1h2 : null;
      // 真人声的这个差值很少超过 20 dB；再大多半是某一头的音高跟错了八度（基频那一格是空的），不当成发声的变化
      if (hl != null && hl >= 6 && hl <= 25) { en.push('the upper register turns lighter (fundamental ' + n0(hl) + ' dB more dominant than in the low register)'); zh.push('高音区换成更轻的发声（基频比低音区更突出 ' + n0(hl) + ' dB）'); }
      if (en.length) {
        list.push(make({
          id: 'vocal.tone', area: 'vocal', topic: '音色质感', claim: { en: 'Tone: ' + en.join('; ') + '.', zh: '音色：' + zh.join('；') + '。' }, tag: tag,
          evidence: (V.vibrato.examples || []).slice(0, 1).map(function (x) { return ev(x.t0, x.t1, '一个稳住的长音'); }).concat([ev(V.activity.first, V.activity.first + 8, '第一句')]),
          measures: { h1h2Db: Tm.h1h2, tiltDb: Tm.tilt, airDb: Tm.air, frames: Tm.frames, highVsLowH1h2: hl == null ? '—' : r1(hl) },
          confidence: rel('tone') * enough(Tm.frames, 400, 0.7) * (wt >= 3 || wh === 0 ? bleedK : 1), source: src, caveats: cav.concat(wt >= 3 || wh === 0 ? bleedNote : []), slot: 'vocal', group: 'vocal', pri: 62, short: true,
          detail: '在 ' + Tm.frames + ' 帧稳住的音上量频谱，和 87 段真人声的分布比'
        }));
      }
    }

    // 3.6 气声与咬字：音里的噪声成分（谐噪比）、换气声、哼唱；齿音单独一条
    var Dc = V.diction, cls = (S.classes && S.classes.vocal) || [], hum = null;
    cls.forEach(function (c) { if (c.name === 'Humming') hum = c; });
    var humming = !!(hum && hum.peak >= 0.5 && hum.over >= 2);
    if (Dc) {
      var dn = [], dz = [], tags = [], dev = [], noisy = wn != null && wn <= 1;
      if (humming) {
        dn.push('parts of the vocal are hummed or wordless (the sound-class model hears humming in ' + hum.over + ' of ' + hum.windows + ' sung windows, strongest at ' + clock(hum.peakAt) + ')');
        dz.push('有成段的哼唱或无词吟唱（声音类别模型在 ' + hum.windows + ' 个有人声的时间窗里有 ' + hum.over + ' 个听出哼唱，最明显在 ' + clock(hum.peakAt) + '）');
        dev.push(ev(hum.peakAt, hum.peakAt + 10, '模型听出哼唱（' + n2(hum.peak) + '）'));
        tags.push(['hummed, wordless vocal passages', '成段的哼唱 / 无词吟唱']);
      }
      if (wn != null) {
        var whh = where(Tm.h1h2, REF.h1h2);
        if (noisy) {
          dn.push('a breathy or noisy component in the tone (harmonics only ' + n0(Tm.hnr) + ' dB above the noise; typical ' + n0(REF.hnr[2]) + ')'); dz.push('音里带明显的气声 / 噪声成分（谐波只比噪声高 ' + n0(Tm.hnr) + ' dB，一般 ' + n0(REF.hnr[2]) + '）');
          if (whh >= 3) tags.push(['breathy vocals', '带气声的嗓音']); else if (whh <= 1) tags.push(['raspy, gritty vocals', '带沙哑颗粒的嗓音']);
        } else if (wn >= 3) {
          dn.push('a clean tone with little breath noise (harmonics ' + n0(Tm.hnr) + ' dB above the noise; typical ' + n0(REF.hnr[2]) + ')'); dz.push('音很干净，几乎没有气声（谐波比噪声高 ' + n0(Tm.hnr) + ' dB，一般 ' + n0(REF.hnr[2]) + '）');
          if (!humming) tags.push(['clean, clear vocal tone', '干净清亮的嗓音']);
        } else {
          dn.push('breath noise in the tone is ordinary (harmonics ' + n0(Tm.hnr) + ' dB above the noise; typical ' + n0(REF.hnr[2]) + ')'); dz.push('气声成分不突出（谐波比噪声高 ' + n0(Tm.hnr) + ' dB，一般 ' + n0(REF.hnr[2]) + '）');
        }
      }
      var br = Dc.breaths || [];
      if (br.length >= 4 && Dc.breathShare >= REF.breathShare[3]) {
        dn.push('audible breaths before ' + br.length + ' phrases'); dz.push(br.length + ' 个乐句前听得见换气');
        br.slice(0, 2).forEach(function (b) { dev.push(ev(Math.max(0, b.t0 - 0.5), b.t1 + 2, '换气声')); });
        tags.push(['audible breaths between phrases', '听得见换气']);
      }
      if (dn.length) {
        list.push(make({
          id: 'vocal.breath', area: 'vocal', topic: '气声与咬字', claim: { en: 'Breath: ' + dn.join('; ') + '.', zh: '气声：' + dz.join('；') + '。' },
          tag: tags.length ? { en: tags.slice(0, 2).map(function (x) { return x[0]; }).join(', '), zh: tags.slice(0, 2).map(function (x) { return x[1]; }).join('、') } : null,
          evidence: dev.length ? dev : [ev(V.activity.first, V.activity.first + 8, '第一句')],
          measures: { hnrDb: Tm ? Tm.hnr : '—', breaths: br.length, breathShare: Dc.breathShare, hummingPeak: hum ? hum.peak : 0, hummingWindows: hum ? hum.over : 0 },
          confidence: rel('diction') * (noisy ? bleedK : 1), source: humming ? 'model' : src, slot: 'vocal', group: 'vocal', pri: 60, short: true, caveats: cav.concat(noisy ? bleedNote : [])
        }));
      }
      var ws = where(Dc.sibRate, REF.sibRate), stray = Dc.farRate != null && Dc.farRate > 0.15, sn_ = null, sz_ = null, stag_ = null;
      if (ws <= 1) { sn_ = 'Diction: sibilant consonants are rare (' + n2(Dc.sibRate) + ' per second of singing; typical ' + n2(REF.sibRate[2]) + ').'; sz_ = '咬字：齿音很少（每唱 1 秒 ' + n2(Dc.sibRate) + ' 个，一般 ' + n2(REF.sibRate[2]) + '）。'; if (!humming) stag_ = { en: 'soft consonants, legato delivery', zh: '咬字轻、连着唱' }; }
      else if (ws >= 3) { sn_ = 'Diction: crisp, frequent sibilants (' + n2(Dc.sibRate) + ' per second of singing; typical ' + n2(REF.sibRate[2]) + ').'; sz_ = '咬字：齿音清楚而且多（每唱 1 秒 ' + n2(Dc.sibRate) + ' 个，一般 ' + n2(REF.sibRate[2]) + '）。'; stag_ = { en: 'crisp, articulate diction', zh: '咬字清楚利落' }; }
      if (sn_) {
        var sib = (Dc.sibilants || []).slice(0, 3).map(function (x) { return ev(Math.max(0, x.t - 1), x.t + 2, '齿音'); });
        list.push(make({
          id: 'vocal.diction', area: 'vocal', topic: '气声与咬字', claim: { en: sn_, zh: sz_ }, tag: stag_, evidence: sib.length ? sib : [ev(V.activity.first, V.activity.first + 8, '第一句')],
          measures: { sibilantsPerSec: Dc.sibRate, sibilants: (Dc.sibilants || []).length, strayHissPerSec: Dc.farRate == null ? '—' : Dc.farRate },
          confidence: rel('diction') * (ws >= 3 ? bleedK * (stray ? 0.8 : 1) : 1), source: src, slot: 'vocal', group: 'vocal', pri: 56,
          caveats: cav.concat(ws >= 3 ? bleedNote : []).concat(stray ? ['离人声很远的地方也有类似的高频短声（每秒 ' + n2(Dc.farRate) + ' 个）：多半是漏进人声轨的镲，齿音数偏多'] : [])
        }));
      }
    }

    // 3.7 颤音
    var Vb = V.vibrato;
    if (Vb && Vb.held >= 4) {
      var wv = where(Vb.share, REF.vibShare), vc, vtag;
      if (Vb.share < 0.07) {
        // 四舍五入后是 0% 时不写“只有 0%”
        vc = Math.round(100 * Vb.share) < 1
          ? { en: 'Held notes stay straight: no vibrato found in ' + n0(Vb.held) + ' s of long notes.', zh: '长音是直的：' + n0(Vb.held) + ' 秒的长音里没有量到颤音。' }
          : { en: 'Held notes stay straight: vibrato on only ' + pct(Vb.share) + ' of ' + n0(Vb.held) + ' s of long notes.', zh: '长音基本是直的：' + n0(Vb.held) + ' 秒的长音里只有 ' + pct(Vb.share) + ' 带颤音。' };
        vtag = { en: 'straight-toned held notes', zh: '长音直声不加颤音' };
      } else {
        var many = wv >= 3;
        vc = {
          en: (many ? 'Frequent vibrato' : 'Vibrato on some held notes') + ': ' + pct(Vb.share) + ' of ' + n0(Vb.held) + ' s of long notes, about ' + n1(Vb.rate) + ' Hz and ±' + Vb.extent + ' cents.',
          zh: (many ? '颤音用得多' : '部分长音带颤音') + '：' + n0(Vb.held) + ' 秒的长音里有 ' + pct(Vb.share) + '，约 ' + n1(Vb.rate) + ' Hz、上下 ' + Vb.extent + ' 音分。'
        };
        vtag = many ? { en: 'expressive vibrato', zh: '明显的颤音' } : { en: 'light vibrato on held notes', zh: '长音带轻微颤音' };
      }
      list.push(make({
        id: 'vocal.vibrato', area: 'vocal', topic: '颤音与滑音', claim: vc, tag: vtag,
        evidence: (Vb.examples || []).length ? Vb.examples.slice(0, 3).map(function (x) { return ev(x.t0, x.t1, noteZh(x.midi) + '：' + n1(x.rate) + ' Hz、±' + x.extent + ' 音分'); })
          : (V.notes || []).slice().sort(function (a, b) { return (b.t1 - b.t0) - (a.t1 - a.t0); }).slice(0, 3).map(function (x) { return ev(x.t0, x.t1, '长音 ' + noteZh(x.midi) + '，没有颤音'); }),
        measures: { heldSec: Vb.held, share: Vb.share, notesWithVibrato: Vb.count, rateHz: Vb.rate, extentCents: Vb.extent },
        confidence: rel('vibrato') * enough(Vb.held, 12, 0.7), source: src, caveats: cav, slot: 'vocal', group: 'vocal', pri: 50
      }));
    }

    // 3.8 滑音
    var G = V.glide, per10 = sung > 0 ? G.slides.length / sung * 10 : 0, sc10 = sung > 0 ? G.scoops.length / sung * 10 : 0;
    if (G.notes >= 20) {
      var wsl = where(per10, REF.slides), gn = [], gz = [], gtag = null;
      if (wsl >= 3) {
        gn.push('frequent slides between notes: ' + G.slides.length + ' (' + n1(per10) + ' per 10 s of singing; typical ' + n1(REF.slides[2]) + ')');
        gz.push('音与音之间常用滑音连过去：' + G.slides.length + ' 次（每唱 10 秒 ' + n1(per10) + ' 次，一般 ' + n1(REF.slides[2]) + '）');
        gtag = { en: 'smooth slides between notes', zh: '音与音之间常有滑音' };
      } else if (per10 <= 0.5) {
        gn.push('notes are hit directly, almost no slides (' + G.slides.length + ' in ' + n0(sung) + ' s)'); gz.push('几乎不用滑音，音直接落到位（' + n0(sung) + ' 秒里 ' + G.slides.length + ' 次）');
      }
      if (where(sc10, REF.scoops) >= 3 && G.scoops.length >= 5) { gn.push(G.scoops.length + ' phrases start with a scoop up into the note'); gz.push(G.scoops.length + ' 句从下方滑进第一个音'); if (!gtag) gtag = { en: 'scooped phrase onsets', zh: '句首从下方滑进' }; }
      if (gn.length) {
        var big = G.slides.slice().sort(function (a, b) { return Math.abs(b.semitones) - Math.abs(a.semitones); }).slice(0, 3);
        list.push(make({
          id: 'vocal.glide', area: 'vocal', topic: '颤音与滑音', claim: { en: cap(gn.join('; ')) + '.', zh: gz.join('；') + '。' }, tag: gtag,
          evidence: big.map(function (x) { return ev(Math.max(0, x.t0 - 0.8), x.t1 + 1, '滑了 ' + (x.semitones > 0 ? '+' : '−') + n1(Math.abs(x.semitones)) + ' 个半音，用 ' + x.ms + ' 毫秒'); }),
          measures: { slides: G.slides.length, per10SungSec: r2(per10), scoops: G.scoops.length, falls: G.falls.length, notes: G.notes },
          confidence: rel('glide'), source: src, caveats: cav, slot: 'vocal', group: 'vocal', pri: 48
        }));
      }
    }

    // 3.9 和声与叠唱：声像宽度（可靠）+ 第二条音高（不可靠，只作低置信度的补充）
    // 文件本身是单声道（或左右两个声道完全一样）：没有声像可量，“收在正中”只是文件格式的结果，不写
    var W = V.width, H = V.harmony, monoFile = F.f.width == null || F.f.width < 1e-5;
    // 侧声道低到 40 dB 以下就已经听不出来了，再往下的数（合成的、完全居中的人声可以低到一百多）没有意义，写成“40 dB 以上”
    var farEn = function (w) { return w < -40 ? 'more than 40' : n0(-w); }, farZh = function (w) { return w < -40 ? ' 40 dB 以上' : ' ' + n0(-w) + ' dB'; };
    if (W && W.overall != null && !monoFile) {
      var ww = where(W.overall, REF.width), ln, lz, ltag = null;
      if (ww >= 3) {
        ln = 'The vocal is wide (side only ' + n0(-W.overall) + ' dB below the centre; typical ' + n0(-REF.width[2]) + '): doubled or stacked takes, or a wide stereo effect.';
        lz = '人声铺得很开（侧声道只比中间低 ' + n0(-W.overall) + ' dB，一般低 ' + n0(-REF.width[2]) + '）：有叠唱 / 和声，或者加了很宽的立体声效果。';
        ltag = { en: 'wide, layered vocals', zh: '铺开的叠唱人声' };
      } else if (ww <= 1) {
        ln = 'A single voice held in the centre (side ' + farEn(W.overall) + ' dB below the centre; typical ' + n0(-REF.width[2]) + ').';
        lz = '单独一条人声收在正中（侧声道比中间低' + farZh(W.overall) + '，一般低 ' + n0(-REF.width[2]) + '）。';
        ltag = { en: 'single centred lead vocal', zh: '居中的单人主唱' };
      } else {
        ln = 'One lead voice with ordinary stereo spread (side ' + n0(-W.overall) + ' dB below the centre), no sign of wide stacking.';
        lz = '一条主唱、声像宽度普通（侧声道比中间低 ' + n0(-W.overall) + ' dB），没有铺开叠唱的迹象。';
      }
      // 副歌和主歌的宽度对比：每一遍副歌都比任何一段主歌宽、平均宽 2 dB 以上（只有两段可比时要 4 dB），才算“副歌更宽”。
      // 更宽的原因量不出来（叠了几遍 / 和声 / 加宽效果都会这样），照实写成“像是叠唱或加宽”。
      // 串音的检查：伴奏漏进人声轨也会让它显得更宽；副歌的伴奏本身如果比主歌的伴奏宽出 3 dB 以上，这个差就可能是漏进来的，降一档并写明
      var stack = null, wsec = W.bySection || [];
      var wIdx = function (role) {
        var idx = [];
        secs.forEach(function (sc, i) { if (sc.role === role && wsec[i] != null && by[i] && by[i].sung >= 3 && S.levels[i] && S.levels[i].sung >= 0.25) idx.push(i); });
        return idx;
      };
      var cw = wIdx('chorus'), vw = wIdx('verse');
      if (cw.length && vw.length) {
        var avg = function (idx, f) { return idx.reduce(function (a2, i) { return a2 + f(i); }, 0) / idx.length; };
        var cMean = avg(cw, function (i) { return wsec[i]; }), vMean = avg(vw, function (i) { return wsec[i]; });
        var cMin = Math.min.apply(null, cw.map(function (i) { return wsec[i]; })), vMax = Math.max.apply(null, vw.map(function (i) { return wsec[i]; }));
        var wdiff = cMean - vMean, needDb = cw.length + vw.length >= 3 ? 2 : 4;
        if (cMin > vMax && wdiff >= needDb) {
          var aw = function (i) { return S.levels[i].accompWidth; }, known = function (idx) { return idx.filter(function (i) { return aw(i) != null; }); };
          var ck = known(cw), vk = known(vw), bleedy = ck.length && vk.length ? avg(ck, aw) - avg(vk, aw) >= 3 : false;
          stack = { c: cw, v: vw, cMean: r1(cMean), vMean: r1(vMean), diff: r1(wdiff), bleedy: bleedy };
        }
      }
      if (stack) {
        var passes = stack.c.length > 1 ? 'in every chorus than in any verse' : 'in the chorus than in the verse' + (stack.v.length > 1 ? 's' : '');
        var passesZh = stack.c.length > 1 ? '每一遍副歌都比' + (stack.v.length > 1 ? '任何一段主歌' : '主歌') + '宽' : '副歌比' + (stack.v.length > 1 ? '每一段主歌' : '主歌') + '都宽';
        var cmpEn = ' (side ' + n1(-stack.cMean) + ' dB below the centre against ' + n1(-stack.vMean) + ' dB; ' + stack.c.length + ' chorus and ' + stack.v.length + ' verse section' + (stack.c.length + stack.v.length > 2 ? 's' : '') + ')';
        var cmpZh = '（侧声道比中间低 ' + n1(-stack.cMean) + ' dB，主歌低 ' + n1(-stack.vMean) + ' dB；' + stack.c.length + ' 段副歌、' + stack.v.length + ' 段主歌）';
        var whyEn = ': consistent with doubled or stacked takes, or a widening effect, on the chorus.', whyZh = '：副歌像是叠了几遍，或者加了加宽的效果。';
        if (ww >= 3) { ln += ' It is wider still ' + passes + cmpEn + '.'; lz += passesZh + cmpZh + '。'; }
        else {
          ln = (ww <= 1 ? 'The lead vocal sits near the centre overall (side ' + farEn(W.overall) + ' dB below the centre)' : 'The lead vocal has an ordinary stereo spread overall (side ' + n0(-W.overall) + ' dB below the centre)') +
            ', but it is wider ' + passes + cmpEn + whyEn;
          lz = (ww <= 1 ? '人声整体收在中间（侧声道比中间低' + farZh(W.overall) + '）' : '人声整体的声像宽度普通（侧声道比中间低 ' + n0(-W.overall) + ' dB）') + '，但' + passesZh + cmpZh + whyZh;
          ltag = { en: 'wider, layered chorus vocals', zh: '副歌人声更宽，像叠唱加宽' };
        }
      }
      // 哪一段明显更宽（比全曲宽 4 dB 以上）
      var wideI = -1;
      (W.bySection || []).forEach(function (w, i) { if (w != null && S.levels[i] && S.levels[i].sung >= 0.2 && w - W.overall >= 4 && (wideI < 0 || w > W.bySection[wideI])) wideI = i; });
      var lev = [ev(V.activity.first, V.activity.first + 8, '第一句：全曲侧声道比中间低' + farZh(W.overall))];
      if (stack) {
        lev = [];
        stack.c.slice(0, 2).concat(stack.v.slice(0, 2)).forEach(function (i) { lev.push(ev(secs[i].start, secs[i].end, names[i].zh + '：侧声道比中间低 ' + n1(-wsec[i]) + ' dB')); });
        if (wideI >= 0 && stack.c.indexOf(wideI) >= 0) wideI = -1;
      }
      if (wideI >= 0) {
        ln += ' It widens in ' + names[wideI].the + ' (' + span(secs[wideI].start, secs[wideI].end) + ': side ' + n0(-W.bySection[wideI]) + ' dB below the centre).';
        lz += names[wideI].zh + '（' + span(secs[wideI].start, secs[wideI].end) + '）明显更宽（侧声道只比中间低 ' + n0(-W.bySection[wideI]) + ' dB）。';
        lev.push(ev(secs[wideI].start, secs[wideI].end, names[wideI].zh + '：侧声道比中间低 ' + n0(-W.bySection[wideI]) + ' dB'));
      }
      list.push(make({
        id: 'vocal.layers', area: 'vocal', topic: '和声与叠唱', claim: { en: ln, zh: lz }, tag: ltag, evidence: lev,
        measures: stack
          ? { sideVsMidDb: W.overall, chorusSideDb: stack.cMean, verseSideDb: stack.vMean, chorusWiderDb: stack.diff, chorusSections: stack.c.length, verseSections: stack.v.length, secondPitchShare: H ? H.share : '—', heldNotesChecked: H ? H.notes : '—' }
          : { sideVsMidDb: W.overall, secondPitchShare: H ? H.share : '—', heldNotesChecked: H ? H.notes : '—' },
        // 副歌更宽这个对比：量到的是宽度差，“叠唱”是解读，封顶在中等；伴奏也跟着变宽时再降一档
        confidence: stack && ww < 3 ? Math.min(0.7, rel('width') * enough(stack.diff, 4, 0.7)) * bleedK * (stack.bleedy ? 0.7 : 1) : rel('width') * (ww >= 3 ? bleedK : 1),
        source: src, slot: 'vocal', group: 'vocal', pri: 44,
        caveats: cav.concat(ww >= 3 || (stack && bleedK < 1) ? bleedNote : [])
          .concat(stack ? ['量到的是副歌和主歌的宽度差；是叠了几遍、加了和声还是加宽效果，从宽度上分不出来'] : [])
          .concat(stack && stack.bleedy ? ['副歌的伴奏本身也比主歌的伴奏宽：这个差有可能是伴奏漏进人声轨造成的，降了一档'] : [])
      }));
    }
    if (H && H.notes >= 8) {
      var hs = H.share >= 0.25;
      list.push(make({
        id: 'vocal.harmony', area: 'vocal', topic: '和声与叠唱',
        claim: hs
          ? { en: 'A second pitch line shows up on ' + pct(H.share) + ' of held notes (harmony vocal).', zh: '有 ' + pct(H.share) + ' 的长音上能找到第二条音高（和声声部）。' }
          : { en: 'No harmony line found on held notes (' + pct(H.share) + ' of ' + H.notes + ').', zh: '长音上没有找到第二条音高（' + H.notes + ' 个里 ' + pct(H.share) + '）。' },
        evidence: (H.examples || []).length ? H.examples.slice(0, 2).map(function (x) { return ev(x.t0, x.t1, '第二条音高在 ' + (x.interval > 0 ? '上方 ' : '下方 ') + n1(Math.abs(x.interval)) + ' 个半音'); })
          : [ev(V.activity.first, V.activity.last, '查过的 ' + H.notes + ' 个长音都在这一段里')],
        measures: { share: H.share, notes: H.notes }, confidence: REL.harmony[tier], source: src, slot: 'vocal', group: 'vocal', pri: 30,
        caveats: ['这项检测和真人声轨上的读数只有弱相关（0.45），不进提示词']
      }));
    }

    // 3.10 混响与延迟：句尾的衰减
    var Tl = V.tails;
    if (Tl && Tl.rt60 != null && Tl.rtCount >= 4) {
      var wr = where(Tl.rt60, REF.rt60), sn, sz, stag = null;
      if (wr >= 3) {
        sn = 'Long reverb on the vocal: phrase ends take about ' + n1(Tl.rt60) + ' s to die away (typical ' + n1(REF.rt60[2]) + ' s; ' + Tl.rtCount + ' phrase ends measured).';
        sz = '人声混响长：句尾大约 ' + n1(Tl.rt60) + ' 秒才衰减干净（一般 ' + n1(REF.rt60[2]) + ' 秒；量了 ' + Tl.rtCount + ' 个句尾）。';
        stag = { en: 'long reverb tail on the vocals', zh: '人声带长混响' };
      } else if (wr <= 1) {
        sn = 'Dry, close vocal: phrase ends die away in about ' + n1(Tl.rt60) + ' s (typical ' + n1(REF.rt60[2]) + ' s).';
        sz = '人声很干、很近：句尾大约 ' + n1(Tl.rt60) + ' 秒就收干净（一般 ' + n1(REF.rt60[2]) + ' 秒）。';
        stag = { en: 'dry, close-up vocals', zh: '很干很近的人声' };
      } else {
        sn = 'Moderate reverb on the vocal: phrase ends die away in about ' + n1(Tl.rt60) + ' s.';
        sz = '人声混响中等：句尾大约 ' + n1(Tl.rt60) + ' 秒衰减干净。';
      }
      var tails = (Tl.examples || []).filter(function (x) { return x.rt60 != null; }).slice(0, 3);
      list.push(make({
        id: 'vocal.space', area: 'vocal', topic: '混响与延迟', claim: { en: sn, zh: sz }, tag: stag,
        evidence: tails.map(function (x) { return ev(Math.max(0, x.t - 1.5), x.t + 2.5, '句尾：衰减 60 dB 约 ' + n1(x.rt60) + ' 秒'); }),
        measures: { rt60Sec: Tl.rt60, spreadSec: Tl.rtSpread, phraseEnds: Tl.rtCount, at300msDb: Tl.at300 },
        confidence: REL.tail[tier] * enough(Tl.rtCount, 8, 0.7) * (Tl.rtSpread != null && Tl.rtSpread > Tl.rt60 ? 0.8 : 1) * (wr >= 3 ? bleedK : 1), source: src, slot: 'vocal', group: 'vocal', pri: 42,
        caveats: cav.concat(wr >= 3 ? bleedNote : []).concat(['句尾常被下一句或伴奏盖住，这是由 −5 到 −25 dB 的一段斜率外推的；回声 / 延迟（重复的回声）现在量不准，没有下结论'])
      }));
    }
  }

  // ---------- 4. 编曲：乐器、进出、背景层（伴奏轨 + 声音类别模型） ----------

  /**
   * 一件乐器的置信度。每个时间窗的“听出”是按误报率定的线（0.5% / 2% / 5%，下面叫“非常明确 / 很明确 / 明确”），
   * 一首歌有 20 类 × 几十个窗，零星一两个窗过线本来就会碰巧出现，所以看的是过线的窗够不够多、有没有非常明确的：
   *   - 高：至少 2 个窗非常明确，而且总数够（常见乐器 4 窗以上；少见的 5 窗以上且 2 窗很明确）。
   *     实测：吉他摇滚里吉他每个窗都非常明确；柔和编曲里拿不准的“像吉他的拨弦”一个窗也到不了这条线
   *   - 中：常见乐器（吉他、钢琴、合成器、鼓、镲、贝斯）3 窗且有 1 窗很明确、或 5 窗以上、或 2 窗很明确；
   *     少见的（弦乐、管乐、手风琴等）至少 3 窗且其中 1 窗很明确
   *   - 其余是低：只留在依据表里
   *   - 这一类模型本身认得准不准（测试集 AUC）再封一次顶
   *   - 吉他、钢琴另看模型自带的同类概率（见 stems.js）：在“听出”的窗上平均下来低于 OpenMIC 里 95% 的真样本（p05），再打九折。
   *     OpenMIC 上探针过线而这个概率在 0.03–0.06 的片段，85% 真有这件乐器；0.06 以上是 95% 以上
   */
  var COMMON = { guitar: 1, piano: 1, synthesizer: 1, drums: 1, cymbals: 1, bass: 1 };
  function headFaint(x) { return !!(x.head && x.clear && x.head.mean < x.head.p05); }
  function instrumentConfidence(x, bleed, id) {
    var base, very = x.very || 0;
    if (COMMON[id]) base = very >= 2 && x.clear >= 4 ? 0.85 : (x.clear >= 3 && x.strong >= 1) || x.clear >= 5 || x.strong >= 2 ? 0.65 : 0.4;
    else base = very >= 2 && x.clear >= 5 && x.strong >= 2 ? 0.8 : x.clear >= 3 && x.strong >= 1 ? 0.6 : 0.35;
    var cap_ = x.auc >= 0.92 ? 0.85 : x.auc >= 0.85 ? 0.7 : 0.55;
    return Math.min(base, cap_) * (headFaint(x) ? 0.9 : 1) * (bleed ? 0.9 : 1);
  }
  // 现有分析里同一类乐器的说法（有的话保留它的词，分轨这边只补时间线，不重复出词）
  var FAMILY = { piano: /piano|keys/, organ: /organ/, synthesizer: /synth|pad\b|arp|saw|square|pluck/, guitar: /guitar/, strings: /string|violin|cello/, cello: /string|cello/, violin: /string|violin/, bass: /bass/,
    saxophone: /sax/, trumpet: /trumpet|brass|horn/, trombone: /trombone|brass|horn/, flute: /flute/, clarinet: /clarinet/, accordion: /accordion/, mallet_percussion: /mallet|vibraphone|marimba|xylophone|glockenspiel|bell/,
    banjo: /banjo/, mandolin: /mandolin/, ukulele: /ukulele/ };

  function arrangementFindings(ctx, names, list) {
    var S = ctx.S, F = ctx.F, I = S.instruments, secs = F.secs, dur = F.f.duration;
    if (!I) return;
    var bleed = !!(S.crosstalk && S.crosstalk.voiceInAccomp && S.crosstalk.voiceInAccomp.share > 0.5);
    var q = I.qualifiers, legacyLayer = function (id) { return (F.layers || []).some(function (L) { return L.id === id && L.sure; }); };
    var found = [];
    function add(id, en, zh, x, extraMeasures, note) {
      var c = instrumentConfidence(x, bleed, id), all = x.coverage >= 0.8;
      var sp = x.spans.slice(0, 4), more = x.spans.length - sp.length, first = sp[0], si = sectionAt(secs, first.t0 + 0.5);
      var times = sp.map(function (z) { return span(z.t0, z.t1); });
      // 时间段是“模型听得清的位置”，不是“只在这些位置演奏”：被别的声部盖住时模型常常听不出，所以措辞不说“出现在”
      var whereEn = all ? 'throughout' : 'heard clearly at ' + times.join(', ') + (more > 0 ? ' and ' + more + ' more' : '');
      var whereZh = all ? '全曲都在' : '在 ' + times.join('、') + (more > 0 ? ' 等 ' + x.spans.length + ' 处' : '') + ' 听得清';
      var only = !all && x.spans.length === 1 && si >= 0 && first.t1 <= secs[si].end + 3;
      var roleTag = only && secs[si].role === 'intro' ? [' intro', '前奏的'] : only && secs[si].role === 'outro' ? [' outro', '尾奏的'] : ['', ''];
      // 现有分析已经有同一类乐器的词：保留它的（带奏法），这里不重复出词
      var dupe = FAMILY[id] ? list.filter(function (z) { return z.item && z.group === 'instrument' && z.level !== 'low' && FAMILY[id].test(z.item.en); })[0] : null;
      found.push({ id: id, t: first.t0, en: en, zh: zh });
      list.push(make({
        id: 'inst.' + id, area: 'arrangement', topic: '乐器构成与进出',
        claim: {
          en: cap(en) + ' ' + whereEn + ' (' + (all || si < 0 ? '' : 'first in ' + names[si].the + '; ') + x.clear + ' of ' + x.windows + ' ten-second windows).',
          zh: zh + whereZh + '（' + (all || si < 0 ? '' : '最早在' + names[si].zh + '；') + x.windows + ' 个 10 秒的时间窗里 ' + x.clear + ' 个听出）。'
        },
        tag: dupe ? null : { en: en + roleTag[0], zh: roleTag[1] + zh },
        evidence: sp.map(function (z) { return ev(z.t0, z.t1, zh + '（' + (z.peak >= 4 ? '非常明确' : z.peak >= 3 ? '很明确' : '明确') + '，' + z.windows + ' 个窗）'); }),
        measures: Object.assign({ windowsClear: x.clear, windowsStrong: x.strong, windowsVery: x.very || 0, windowsTotal: x.windows, coverage: x.coverage, classAuc: x.auc }, x.head ? { headProb: x.head.mean, headVetoed: x.head.vetoed } : {}, extraMeasures || {}),
        confidence: c, source: 'model', slot: 'instrument', group: 'instrument', pri: all ? 66 : 60 - Math.min(10, found.length), short: c >= 0.75 && found.length <= 2,
        caveats: (x.auc < 0.85 ? ['这一类乐器模型本身认得不准（测试集 AUC ' + n2(x.auc) + '）'] : [])
          .concat(c < 0.5 ? ['只在零星的时间窗里过线，可能是碰巧（每个窗有 2%–5% 的误报）'] : [])
          .concat(headFaint(x) ? ['模型自带的同类概率偏低（这些窗平均 ' + n2(x.head.mean) + '；真有这件乐器的样本 95% 在 ' + n2(x.head.p05) + ' 以上）：可能混得很靠后，也可能是音色相近的别的乐器'] : [])
          .concat(x.head && x.head.vetoed ? ['另有 ' + x.head.vetoed + ' 个时间窗的分数也过了线，但模型自己给这类乐器的概率太低（不到 0.01）或者更像竖琴，没有算进来'] : [])
          .concat(note ? [note] : []).concat(bleed ? ['伴奏轨里还漏着人声，可能影响判断'] : [])
          .concat(all ? [] : ['没列出的时间不代表这件乐器停了：被别的声部盖住、或者混得靠后的时候，模型常常听不出']),
        detail: '伴奏轨每 10 秒一窗（步长 ' + n0(I.hop) + ' 秒）过声音类别模型；过“误报 5%”那条线算听出',
        entry: all ? { t: 0, en: en, zh: zh, sec: -1 } : { t: first.t0, en: en, zh: zh, sec: si }
      }));
    }
    var by = I.byId, has = function (id) { return by[id] && by[id].spans.length > 0; };
    // 键盘
    // 探针只有“钢琴”一类，电钢琴也落在里面。叫哪个名字看模型自带的两个类别：一边是另一边的 1.5 倍以上才下结论，否则只说是键盘
    if (has('piano')) {
      var epP = q.piano['Electric piano'], pnP = q.piano.Piano;
      var kind = epP >= 0.03 && epP >= 1.5 * pnP ? ['electric piano', '电钢琴'] : pnP >= 0.03 && pnP >= 1.5 * epP ? ['piano', '钢琴'] : ['keys', '键盘'];
      add('piano', kind[0], kind[1], by.piano, { electricPianoProb: epP, pianoProb: pnP },
        kind[0] === 'keys' ? '是钢琴还是电钢琴分不清：模型自带的两个类别概率接近（钢琴 ' + n2(pnP) + '、电钢琴 ' + n2(epP) + '）' : null);
    }
    if (has('organ')) add('organ', 'organ', '风琴', by.organ);
    if (has('synthesizer')) {
      var pad = legacyLayer('pad');
      add('synthesizer', pad ? 'synth pad' : 'synthesizer', pad ? '合成器铺底' : '合成器', by.synthesizer);
    }
    // 吉他
    if (has('guitar')) {
      var eg = q.guitar['Electric guitar'], ag = q.guitar['Acoustic guitar'], dist = legacyLayer('distorted_guitar');
      // 木吉他 / 电吉他：模型自带的两个类别里一边是另一边的 3 倍以上才下结论（一首歌里常常两种都有），否则只说吉他
      var gen = dist ? 'distorted electric guitar' : eg >= 0.05 && eg >= 3 * ag ? 'electric guitar' : ag >= 0.05 && ag >= 3 * eg ? 'acoustic guitar' : 'guitar';
      var gzh = dist ? '失真电吉他' : gen === 'electric guitar' ? '电吉他' : gen === 'acoustic guitar' ? '木吉他' : '吉他';
      add('guitar', gen, gzh, by.guitar, { electricGuitarProb: eg, acousticGuitarProb: ag });
    }
    // 弓弦：大提琴和小提琴都听出来就并成一条
    if (has('cello') && has('violin')) {
      var c1 = by.cello, v1 = by.violin, U = I.groups && I.groups.strings;
      if (!U) {
        // 没有并好的时间线时自己并：重叠或相接的时间段合成一段，窗数按合并后的时长折算，不把同一段时间算两遍
        var merged = [], cov = 0;
        c1.spans.concat(v1.spans).sort(function (a, b) { return a.t0 - b.t0; }).forEach(function (sp) {
          var last = merged[merged.length - 1];
          if (last && sp.t0 <= last.t1) { last.t1 = Math.max(last.t1, sp.t1); last.peak = Math.max(last.peak, sp.peak); last.windows = Math.max(last.windows, sp.windows, Math.round((last.t1 - last.t0) / (I.hop || 5))); }
          else merged.push({ t0: sp.t0, t1: sp.t1, peak: sp.peak, windows: sp.windows, clear: sp.clear });
        });
        merged.forEach(function (sp) { cov += sp.t1 - sp.t0; });
        U = { very: Math.max(c1.very || 0, v1.very || 0), strong: Math.max(c1.strong, v1.strong), clear: Math.max(c1.clear, v1.clear), windows: c1.windows, auc: Math.max(c1.auc, v1.auc), coverage: r2(Math.min(1, cov / dur)), spans: merged };
      }
      add('strings', 'bowed strings', '弓弦乐', U, { celloWindows: c1.clear, violinWindows: v1.clear });
    } else if (has('cello')) add('cello', 'cello', '大提琴', by.cello);
    else if (has('violin')) add('violin', 'violin', '小提琴', by.violin);
    ['saxophone', 'trumpet', 'trombone', 'flute', 'clarinet', 'accordion', 'mallet_percussion', 'banjo', 'mandolin', 'ukulele'].forEach(function (id) {
      if (has(id)) add(id, INST[id][0], INST[id][1], by[id]);
    });
    // 贝斯不看模型这一类（AUC 只有 0.8 上下）：低音线直接在低频里量，见 bassFindings
    // 不在 20 类里的几样：只看模型的原始类别，没有标定过 → 最多低置信度
    (I.extras || []).forEach(function (x) {
      var w = EXTRA[x.name];
      if (!w) return;
      // 概率到 0.35 以上、并且相邻两窗都听出，才给到“中”；其余都是低置信度的线索
      var sp = x.spans.slice(0, 3), c = x.peak >= 0.35 && x.spans.some(function (z) { return z.clear >= 2; }) ? 0.55 : 0.4, si = sectionAt(secs, sp[0].t0 + 0.5);
      list.push(make({
        id: 'bg.' + x.name.toLowerCase().replace(/[^a-z]+/g, '-').replace(/-$/, ''), area: 'background', topic: '背景音层次',
        claim: {
          en: 'Background: ' + w[0] + ' at ' + sp.map(function (z) { return span(z.t0, z.t1); }).join(', ') + ' (model probability up to ' + n2(x.peak) + ').',
          zh: '背景音：' + w[1] + '，出现在 ' + sp.map(function (z) { return span(z.t0, z.t1); }).join('、') + '（模型概率最高 ' + n2(x.peak) + '）。'
        },
        tag: { en: w[0], zh: w[1] }, evidence: sp.map(function (z) { return ev(z.t0, z.t1, w[1]); }), measures: { peakProb: x.peak, spans: x.spans.length },
        confidence: c, source: 'model', slot: 'instrument', group: 'instrument', pri: 36, caveats: ['只有声音类别模型的原始类别作依据，这一类没有单独标定过'],
        entry: c >= 0.5 ? { t: sp[0].t0, en: w[0], zh: w[1], sec: si } : null
      }));
    });
    // 开头只有一件乐器
    var first = secs[0];
    if (first && found.length) {
      var inFirst = [];
      I.list.forEach(function (x) { if (x.id !== 'voice' && x.id !== 'drums' && x.id !== 'cymbals' && x.sections[0]) inFirst.push(x.id); });
      if (inFirst.length === 1 && first.drums < 0.35 && first.end - first.start >= 4) {
        var f0 = list.filter(function (z) { return z.id === 'inst.' + (inFirst[0] === 'cello' || inFirst[0] === 'violin' ? (has('cello') && has('violin') ? 'strings' : inFirst[0]) : inFirst[0]); })[0];
        if (f0 && f0.level !== 'low') {
          var nm = f0.tag.en.replace(/ intro$/, ''), nz = f0.tag.zh.replace(/^前奏的/, '');
          list.push(make({
            id: 'arr.opening', area: 'arrangement', topic: '乐器构成与进出',
            claim: { en: 'The track opens on ' + nm + ' alone (' + span(first.start, first.end) + ', no drums).', zh: '开头只有' + nz + '（' + span(first.start, first.end) + '，没有鼓）。' },
            tag: { en: 'opens on solo ' + nm, zh: '开头只有' + nz }, evidence: [ev(first.start, first.end, names[0].zh + '：只听出' + nz)],
            measures: { drumsActivity: r2(first.drums) }, confidence: Math.min(0.7, f0.confidence), source: 'model', slot: 'arrange', group: 'arrange', pri: 54, short: true
          }));
        }
      }
    }
  }

  // ---------- 5. 和声进行、贝斯、伴奏的空间 ----------

  var PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  function parseChord(nm) {
    var m = /^([A-G])([♯#♭b]?)(m?)$/.exec(String(nm || ''));
    if (!m) return null;
    return { root: (PC[m[1]] + (m[2] === '♯' || m[2] === '#' ? 1 : m[2] === '♭' || m[2] === 'b' ? 11 : 0)) % 12, minor: !!m[3] };
  }
  /** 这个三和弦的三个音是不是都在调里（小调多放一个导音，属和弦用大三和弦不算调外） */
  function inKey(ch, key) {
    var scale = key.mode === 'minor' ? [0, 2, 3, 5, 7, 8, 10, 11] : [0, 2, 4, 5, 7, 9, 11];
    return (ch.minor ? [0, 3, 7] : [0, 4, 7]).every(function (iv) { return scale.indexOf((ch.root + iv - key.tonic + 24) % 12) >= 0; });
  }

  /**
   * 逐小节的和弦：有伴奏轨就用伴奏轨上认的（色度里没有人声的旋律音），否则用整曲上的。
   * 写三件事：用得最多的和弦、原样重复次数最多的一串进行（带每次出现的时间）、调外和弦。
   * 置信度看伴奏轨和整曲两边逐小节对照有多一致；没有分轨时没法对照，只给到中等偏下。
   */
  function harmonyFindings(ctx, names, list) {
    var F = ctx.F, d = F.d, S = ctx.S, bars = d.bars || [], mixBars = (d.chords && d.chords.perBar) || [];
    if (!bars.length || mixBars.length !== bars.length || !d.key) return;
    var acc = S && S.chords && S.chords.perBar && S.chords.perBar.length === bars.length ? S.chords : null;
    var seq = mixBars.map(function (b, i) { return acc ? acc.perBar[i] : (b && b[0]) || 'N'; });
    var known = seq.filter(function (c) { return parseChord(c); });
    if (known.length < 12) return;
    var cnt = {};
    known.forEach(function (c) { cnt[c] = (cnt[c] || 0) + 1; });
    var vocab = Object.keys(cnt).sort(function (a, b) { return cnt[b] - cnt[a]; }).slice(0, 4);
    // 换和弦的序列：连着相同的并成一个，没认出和弦的小节把序列断开
    var chains = [], cur = null, chain = null;
    seq.forEach(function (c, i) {
      if (!parseChord(c)) { cur = null; chain = null; return; }
      if (cur && cur.chord === c) { cur.len++; return; }
      cur = { chord: c, bar: i, len: 1 };
      if (!chain) { chain = []; chains.push(chain); }
      chain.push(cur);
    });
    // 原样重复最多的一串（2–4 个和弦）：不重叠地数
    var best = null;
    [4, 3, 2].forEach(function (n) {
      var seen = {};
      chains.forEach(function (ch) {
        for (var i = 0; i + n <= ch.length; i++) {
          var key = ch.slice(i, i + n).map(function (r) { return r.chord; }).join('→'), o = seen[key] || (seen[key] = { n: n, key: key, hits: [], lastEnd: -1, chords: ch.slice(i, i + n).map(function (r) { return r.chord; }) });
          var b0 = ch[i].bar, last = ch[i + n - 1], b1 = last.bar + last.len - 1;
          if (b0 <= o.lastEnd) continue;                       // 和上一次重叠
          o.hits.push({ b0: b0, b1: b1 }); o.lastEnd = ch[i + n - 2].bar + ch[i + n - 2].len - 1;
        }
      });
      Object.keys(seen).forEach(function (k) {
        var o = seen[k], need = n === 2 ? 4 : 3;
        if (o.hits.length < need) return;
        o.score = o.hits.length * (n - 1);
        if (!best || o.score > best.score || (o.score === best.score && o.hits[0].b0 < best.hits[0].b0)) best = o;
      });
    });
    // 调外和弦
    var out = Object.keys(cnt).filter(function (c) { return !inKey(parseChord(c), d.key) && cnt[c] >= 2; }).sort(function (a, b) { return cnt[b] - cnt[a]; }).slice(0, 4);
    var outBars = out.reduce(function (a, c) { return a + cnt[c]; }, 0);
    var agree = acc ? acc.agree : null, c0 = acc ? (agree >= 0.85 ? 0.7 : agree >= 0.7 ? 0.6 : 0.45) : (d.key.clarity >= 0.6 ? 0.5 : 0.4);
    var srcEn = acc ? 'from the accompaniment stem' : 'from the full mix', srcZh = acc ? '伴奏轨上认的' : '整曲上认的';
    var en = ['Chords by bar (' + srcEn + '): mostly ' + vocab.map(function (c) { return asciiChord(c) + ' (' + pct(cnt[c] / known.length) + ')'; }).join(', ')];
    var zh = ['逐小节的和弦（' + srcZh + '）：用得最多的是 ' + vocab.map(function (c) { return c + '（' + pct(cnt[c] / known.length) + '）'; }).join('、')];
    var evs = [];
    var cycleSaid = ctx.items.some(function (it) { return it.detail === 'cycle'; });
    if (best && !cycleSaid) {
      var times = best.hits.slice(0, 4).map(function (h) { return clock(bars[h.b0].t0); });
      en.push('the most repeated move is ' + best.chords.map(asciiChord).join(' → ') + ', ' + best.hits.length + ' times (' + times.join(', ') + (best.hits.length > 4 ? ' …' : '') + ')');
      zh.push('原样重复最多的一串是 ' + best.chords.join(' → ') + '，共 ' + best.hits.length + ' 次（' + times.join('、') + (best.hits.length > 4 ? ' …' : '') + '）');
      best.hits.slice(0, 4).forEach(function (h) { evs.push(ev(bars[h.b0].t0, bars[h.b1].t1, best.chords.join(' → '))); });
    }
    if (out.length && outBars / known.length >= 0.08) {
      en.push('chords from outside ' + ctx.keyEn + ': ' + out.map(function (c) { return asciiChord(c) + ' (' + cnt[c] + ' bars)'; }).join(', '));
      zh.push(d.key.name + '以外的和弦：' + out.map(function (c) { return c + '（' + cnt[c] + ' 小节）'; }).join('、'));
      var ob = seq.indexOf(out[0]);
      if (ob >= 0 && evs.length < 4) evs.push(ev(bars[ob].t0, bars[ob].t1 + 2, '调外和弦 ' + out[0]));
    }
    var cpb = d.chords.changesPerBar;
    if (cpb != null) {
      en.push(cpb >= 1.5 ? 'about two changes per bar' : cpb >= 0.75 ? 'about one change per bar' : cpb >= 0.4 ? 'a change about every two bars' : 'chords held for several bars');
      zh.push(cpb >= 1.5 ? '大约每小节换两次' : cpb >= 0.75 ? '大约每小节换一次' : cpb >= 0.4 ? '大约两小节换一次' : '一个和弦撑好几小节');
    }
    if (!evs.length) evs.push(ev(0, F.f.duration, '全曲逐小节的和弦'));
    // 现有流程已经按段落写出了级数进行（I–V–vi–IV verse progression 这一类）时，不再用和弦名把同一串和弦写第二遍：这条结论留在表和描述里
    var hasLoopTag = cycleSaid || ctx.items.some(function (it) { return /\bprogression\b|chord loop/.test(it.en); });
    list.push(make({
      id: 'harmony.progression', area: 'harmony', topic: '和声进行', claim: { en: cap(en.join('; ')) + '.', zh: zh.join('；') + '。' },
      tag: best && !hasLoopTag ? { en: best.chords.map(asciiChord).join('–') + ' chord movement', zh: best.chords.join('–') + ' 的和弦进行' } : null,
      evidence: evs,
      measures: { bars: known.length, top: vocab.map(function (c) { return c + ' ' + cnt[c]; }).join('，'), repeated: best ? best.chords.join('→') + ' ×' + best.hits.length : '—', outOfKeyBars: outBars, changesPerBar: cpb == null ? '—' : r2(cpb), agreeWithMix: agree == null ? '—' : agree },
      confidence: c0, source: acc ? 'accomp-stem' : 'mix', slot: 'harmony', group: 'harmony', pri: 52,
      caveats: ['只分大三和弦和小三和弦：七和弦、挂留和弦、转位都会被归到最近的三和弦']
        .concat(acc ? ['伴奏轨和整曲上认的和弦逐小节对照，' + pct(agree) + ' 一致（' + acc.bars + ' 小节）'] : ['没有分轨，人声的旋律音混在色度里，没法和伴奏轨对照']),
      detail: '逐拍的色度对三和弦模板，低音落在根音上加分，再按小节取多数'
    }));
  }

  /** 贝斯：现有分析在整曲低频里量到的低音线（音域、长短、密度、是不是跟着根音走）+ 低频在哪一段明显抬起来 */
  function bassFindings(ctx, names, list) {
    var F = ctx.F, B = F.d.instruments && F.d.instruments.bass, e = B && B.evidence, secs = F.secs, meter = F.d.meter || 4;
    if (!e || e.notes == null) return;
    var note = ctx.note, noteZh = ctx.noteZh;
    var los = secs.map(function (s) { return s.bands ? s.bands.lo : null; }), valid = los.filter(function (v) { return v != null; });
    var top = valid.length ? Math.max.apply(null, valid) : null, stepI = -1;
    // 低频第一次明显抬起来的那一段：比之前所有段落至少高 5 dB，并且接近全曲最高
    for (var i = 1; i < secs.length && stepI < 0; i++) {
      var before = Math.max.apply(null, los.slice(0, i).filter(function (v) { return v != null; }));
      if (los[i] != null && top != null && los[i] >= top - 3 && los[i] - before >= 5 && secs[i].end - secs[i].start >= 6) stepI = i;
    }
    if (e.cover < 0.15 || e.notes < 12) {
      list.push(make({
        id: 'bass.line', area: 'arrangement', topic: '贝斯',
        claim: { en: 'No continuous bass line found: clear bass notes cover only ' + pct(e.cover) + ' of the track.', zh: '没有找到连续的贝斯线：音高清楚的低音只占全曲 ' + pct(e.cover) + '。' },
        evidence: [ev(0, F.f.duration, '全曲的低频')], measures: { cover: e.cover, notes: e.notes }, confidence: 0.5, source: 'mix'
      }));
      return;
    }
    var perBar = e.newPerBeat * meter, long = e.longShare >= 0.7, short = e.longShare <= 0.3;
    var en = ['Bass between ' + note(B.lo) + ' and ' + note(B.hi) + ', sounding for ' + pct(e.cover) + ' of the track'], zh = ['贝斯在 ' + noteZh(B.lo) + '–' + noteZh(B.hi) + ' 之间，全曲 ' + pct(e.cover) + ' 的时间有音'];
    // perBar 量的是“有低音的拍里，几拍是在拍点上起新音的”：落在反拍上的音不算，所以不能说成“每小节几个音”
    en.push((long ? 'mostly long held notes' : short ? 'mostly short notes' : 'a mix of long and short notes') + ' (' + pct(e.longShare) + ' long)');
    zh.push((long ? '以长音为主' : short ? '以短音为主' : '长短音都有') + '（长音占 ' + pct(e.longShare) + '）');
    if (perBar < 0.25) { en.push('new notes almost never start on the beat'); zh.push('新音几乎不落在拍点上'); }
    else { en.push('a new note starts on about ' + n1(perBar) + ' of every ' + meter + ' beats'); zh.push('每 ' + meter + ' 拍里大约 ' + n1(perBar) + ' 拍起新音'); }
    if (B.roots != null) { en.push(pct(B.roots) + ' of the notes sit on the chord root'); zh.push(pct(B.roots) + ' 的音落在和弦根音上'); }
    if (B.kind && B.kind !== 'none' && B.en) { en.push('envelope reads as ' + B.en); zh.push('包络像' + B.zh); }
    var evs = [];
    if (stepI >= 0) {
      var stepDb = los[stepI] - Math.max.apply(null, los.slice(0, stepI).filter(function (v) { return v != null; }));
      en.push('the low end steps up at ' + clock(secs[stepI].start) + ' (' + names[stepI].en + ': ' + n1(stepDb) + ' dB above every earlier section)');
      zh.push('低频在 ' + clock(secs[stepI].start) + '（' + names[stepI].zh + '）明显抬起来（比之前各段至少高 ' + n1(stepDb) + ' dB）');
      evs.push(ev(secs[stepI].start, secs[stepI].end, names[stepI].zh + '：低频比之前高 ' + n1(stepDb) + ' dB'));
    }
    secs.forEach(function (sc, k) { if (evs.length < 3 && los[k] != null && top != null && los[k] >= top - 2 && k !== stepI) evs.push(ev(sc.start, sc.end, names[k].zh + '：低频 ' + sdb(los[k]) + ' dB')); });
    if (!evs.length) evs.push(ev(0, F.f.duration, '全曲的低频'));
    var hasLegacy = ctx.items.some(function (it) { return it.group === 'instrument' && /bass/.test(it.en); });
    // 低音线量的是整曲 32–260 Hz 里最突出的音高。最低也到不了 E3 的“低音线”不是贝斯：多半是人声或别的声部的低音区（清唱、无伴奏合唱）
    var notBass = B.lo >= 52 || !!(ctx.S && ctx.S.quality && ctx.S.quality.vocShare > 0.9);
    var tag = hasLegacy || notBass ? null : long && perBar <= 1.6 ? (B.roots >= 0.65 ? { en: 'sustained root-note bass', zh: '长音根音贝斯' } : { en: 'sustained bass notes', zh: '长音贝斯' })
      : perBar >= 3 ? { en: 'busy, moving bass line', zh: '密集走动的贝斯线' } : B.roots >= 0.7 ? { en: 'bass follows the chord roots', zh: '贝斯跟着和弦根音走' } : null;
    list.push(make({
      id: 'bass.line', area: 'arrangement', topic: '贝斯', claim: { en: en.join('; ') + '.', zh: zh.join('；') + '。' }, tag: tag, evidence: evs,
      measures: { lowNote: noteZh(B.lo), highNote: noteZh(B.hi), cover: e.cover, notes: e.notes, longShare: e.longShare, newNotesPerBar: r2(perBar), onRoots: B.roots == null ? '—' : B.roots, decayDbPerSec: e.decay },
      confidence: notBass ? 0.4 : e.cover >= 0.5 && e.notes >= 40 ? 0.6 : 0.5, source: 'mix', slot: 'instrument', group: 'instrument', pri: 50,
      entry: stepI >= 0 && !notBass ? { t: secs[stepI].start, en: 'low end steps up', zh: '低频抬起来', sec: stepI } : null,
      caveats: ['在整曲的 32–260 Hz 里跟的低音线，底鼓和低音区的键盘也会算进去']
        .concat(notBass ? ['这条线最低也只到 ' + noteZh(B.lo) + '，或者伴奏轨几乎是空的：多半是人声或别的声部的低音区，不是贝斯'] : []), detail: B.why || ''
    }));
  }

  /** 伴奏的声像宽度：哪一段铺得最开、哪一段最收（伴奏轨上量，去掉了居中的人声） */
  function spaceFindings(ctx, names, list) {
    var S = ctx.S, F = ctx.F, secs = F.secs;
    if (!S || !S.levels || S.accompWidth == null) return;
    // 单声道（或左右完全一样）的文件没有声像可言；伴奏轨几乎是空的（清唱）时量到的只是分离的残留
    if (F.f.width == null || F.f.width < 1e-5 || S.accompWidth < -40) return;
    if (S.quality && S.quality.vocShare > 0.9) return;
    var topLevel = Math.max.apply(null, S.levels.map(function (L) { return L.accomp; })), cand = [];
    secs.forEach(function (sc, i) { var L = S.levels[i]; if (L && L.accompWidth != null && sc.end - sc.start >= 8 && L.accomp >= topLevel - 20) cand.push({ i: i, w: L.accompWidth }); });
    if (cand.length < 2) return;
    var wide = cand.slice().sort(function (a, b) { return b.w - a.w; })[0], narrow = cand.slice().sort(function (a, b) { return a.w - b.w; })[0];
    var tier = tierOf(S), diff = wide.w - narrow.w, top = Math.max.apply(null, secs.map(function (x) { return x.drums || 0; }));
    var sideEn = function (w) { return w > -0.5 ? 'side about as loud as the centre' : 'side ' + n1(-w) + ' dB below the centre'; };
    var sideZh = function (w) { return w > -0.5 ? '侧声道和中间差不多响' : '侧声道比中间低 ' + n1(-w) + ' dB'; };
    var en, zh, tag = null;
    if (diff >= 4) {
      var rhythm = secs[narrow.i].drums >= fullDrums(top) && secs[wide.i].drums < 0.35;
      en = 'Stereo spread of the accompaniment changes by section: widest in ' + names[wide.i].the + ' (' + span(secs[wide.i].start, secs[wide.i].end) + ', ' + sideEn(wide.w) + '), most centred in ' +
        names[narrow.i].the + ' (' + span(secs[narrow.i].start, secs[narrow.i].end) + ', ' + sideEn(narrow.w) + ')' + (rhythm ? ': the drumless section is the wide one, the full-drum section pulls to the centre' : '') + '.';
      zh = '伴奏的声像宽度随段落变化：' + names[wide.i].zh + '（' + span(secs[wide.i].start, secs[wide.i].end) + '）铺得最开，' + sideZh(wide.w) + '；' +
        names[narrow.i].zh + '（' + span(secs[narrow.i].start, secs[narrow.i].end) + '）最收，' + sideZh(narrow.w) + (rhythm ? '：没有鼓的段落宽，鼓满起来的段落往中间收' : '') + '。';
      if (rhythm) tag = { en: 'wide-spread accompaniment in the drumless sections, tighter and centred once the drums are in', zh: '没有鼓的段落伴奏铺得很开，进鼓后往中间收' };
    } else {
      en = 'Stereo spread of the accompaniment stays even: side ' + n1(-S.accompWidth) + ' dB below the centre, within ' + n1(diff) + ' dB across sections.';
      zh = '伴奏的声像宽度全曲差不多：侧声道比中间低 ' + n1(-S.accompWidth) + ' dB，各段相差不到 ' + n1(Math.max(diff, 0.1)) + ' dB。';
    }
    list.push(make({
      id: 'space.width', area: 'space', topic: '段落的空间感', claim: { en: en, zh: zh }, tag: tag,
      evidence: [ev(secs[wide.i].start, secs[wide.i].end, names[wide.i].zh + '：' + sideZh(wide.w)), ev(secs[narrow.i].start, secs[narrow.i].end, names[narrow.i].zh + '：' + sideZh(narrow.w))],
      measures: { overallDb: S.accompWidth, widestDb: wide.w, narrowestDb: narrow.w, sections: cand.length },
      confidence: tier === 'poor' ? 0.55 : 0.75, source: 'accomp-stem', caveats: tierCaveat(S), slot: 'mix', group: 'space', pri: 38,
      detail: '伴奏轨（原混音减去人声轨）的侧声道（左减右）和中间（左加右）的能量比，逐段算'
    }));
  }

  // ---------- 6. 段落动态、两条轨的平衡、整体音色（数字说话） ----------

  function dynamicsFindings(ctx, names, list) {
    var F = ctx.F, S = ctx.S, secs = F.secs.filter(function (s) { return s.end - s.start >= 4; });
    if (secs.length >= 2 && !F.quiet) {
      var loud = secs.slice().sort(function (a, b) { return b.loud - a.loud; })[0], soft = secs.slice().sort(function (a, b) { return a.loud - b.loud; })[0];
      var li = F.secs.indexOf(loud), qi = F.secs.indexOf(soft);
      if (loud.loud - soft.loud >= 3) {
        list.push(make({
          id: 'form.dynamics', area: 'form', topic: '段落动态',
          claim: {
            en: 'Loudest section: ' + names[li].en + ' at ' + span(loud.start, loud.end) + ' (' + sdb(loud.loud) + ' dB vs the track average); quietest: ' + names[qi].en + ' at ' + span(soft.start, soft.end) + ' (' + sdb(soft.loud) + ' dB).',
            zh: '最响的一段是' + names[li].zh + '（' + span(loud.start, loud.end) + '，比全曲平均 ' + sdb(loud.loud) + ' dB），最轻的是' + names[qi].zh + '（' + span(soft.start, soft.end) + '，' + sdb(soft.loud) + ' dB）。'
          },
          evidence: [ev(loud.start, loud.end, names[li].zh + ' ' + sdb(loud.loud) + ' dB'), ev(soft.start, soft.end, names[qi].zh + ' ' + sdb(soft.loud) + ' dB')],
          measures: { loudestDb: r1(loud.loud), quietestDb: r1(soft.loud), rangeDb: r1(loud.loud - soft.loud), lraLu: r1(F.lra) }, confidence: 0.85, source: 'mix'
        }));
      }
    }
    // 人声和伴奏谁在前：只看唱得多的段落
    if (S && S.voice && S.levels) {
      var diffs = [], tier = tierOf(S);
      F.secs.forEach(function (s, i) { var L = S.levels[i]; if (L && L.sung >= 0.4 && s.end - s.start >= 6) diffs.push({ i: i, d: L.vocal - L.accomp }); });
      if (diffs.length >= 2) {
        var ds = diffs.map(function (x) { return x.d; }).sort(function (a, b) { return a - b; }), mid = ds[ds.length >> 1];
        if (mid >= 3 || mid <= -6) {
          var fw = mid >= 3;
          list.push(make({
            id: 'mix.balance', area: 'mix', topic: '人声与伴奏的平衡',
            claim: {
              en: fw ? 'Vocal-forward mix: the vocal stem runs ' + n1(mid) + ' dB above the accompaniment in sung sections.' : 'The vocal is tucked into the band: ' + n1(-mid) + ' dB below the accompaniment in sung sections.',
              zh: fw ? '人声很靠前：有人声的段落里，人声轨比伴奏轨高 ' + n1(mid) + ' dB。' : '人声埋在乐队里：有人声的段落里，人声轨比伴奏轨低 ' + n1(-mid) + ' dB。'
            },
            tag: fw ? { en: 'vocal-forward mix', zh: '人声靠前的混音' } : { en: 'vocals sit back in the mix', zh: '人声往后收的混音' },
            evidence: diffs.slice(0, 3).map(function (x) { return ev(F.secs[x.i].start, F.secs[x.i].end, names[x.i].zh + '：人声比伴奏 ' + sdb(x.d) + ' dB'); }),
            measures: { medianDiffDb: r1(mid), sections: diffs.length }, confidence: REL.balance[tier], source: 'vocal-stem', caveats: tierCaveat(S), slot: 'mix', group: 'sound', pri: 34
          }));
        }
      }
    }
    // 高频到哪儿为止：85% 的能量落在多少赫兹以下
    var ro = F.d.texture && F.d.texture.rolloffHz;
    if (ro && (ro <= 2200 || ro >= 6500)) {
      var dark = ro <= 2200;
      list.push(make({
        id: 'mix.top', area: 'mix', topic: '整体音色',
        claim: {
          en: dark ? '85% of the energy sits below ' + n1(ro / 1000) + ' kHz: the top end is held back.' : 'Energy extends high: 85% of it sits below ' + n1(ro / 1000) + ' kHz, a dense top end.',
          zh: dark ? '85% 的能量在 ' + n1(ro / 1000) + ' kHz 以下：高频收得很低。' : '高频铺得很满：85% 的能量要到 ' + n1(ro / 1000) + ' kHz 才收住。'
        },
        tag: dark ? { en: 'muted top end, little above ' + n0(ro / 1000 * 2) + ' kHz', zh: '高频收得很低' } : { en: 'dense, bright top end', zh: '高频铺得很满' },
        evidence: [ev(0, F.f.duration, '全曲的频谱（85% 滚降点 ' + n0(ro) + ' Hz）')], measures: { rolloffHz: Math.round(ro) }, confidence: 0.8, source: 'mix', slot: 'mix', group: 'sound', pri: 40
      }));
    }
  }

  // ---------- 7. 声音类别模型对曲风的印象（只作参考） ----------

  function genreFindings(ctx, list) {
    var S = ctx.S, g = S && S.classes && S.classes.genre;
    if (!g || !g.length || g[0].mean < 0.1) return;
    var top = g.filter(function (x) { return x.mean >= 0.1 && GENRE_WORD[x.name]; }).slice(0, 2);
    if (!top.length) return;
    var strong = top[0].mean >= 0.5, primary = String(ctx.F.primary && ctx.F.primary.en || '').toLowerCase();
    var word = GENRE_WORD[top[0].name], dup = primary.indexOf(word.toLowerCase()) >= 0;
    list.push(make({
      id: 'model.genre', area: 'global', topic: '曲风',
      claim: {
        en: 'The sound-class model hears ' + top.map(function (x) { return GENRE_WORD[x.name] + ' (' + n2(x.mean) + ')'; }).join(' and ') + '.',
        zh: '声音类别模型对曲风的印象：' + top.map(function (x) { return GENRE_WORD[x.name] + '（平均概率 ' + n2(x.mean) + '）'; }).join('、') + '。'
      },
      tag: dup ? null : { en: word, zh: word }, evidence: top.map(function (x) { return ev(x.peakAt, x.peakAt + 10, GENRE_WORD[x.name] + ' 最明显的一窗（' + n2(x.peak) + '）'); }),
      measures: { top: top[0].name, mean: top[0].mean, peak: top[0].peak }, confidence: strong ? 0.6 : 0.4, source: 'model', slot: 'genre', group: 'genre', pri: 60, short: strong,
      caveats: ['曲风是模型的整体印象，不是量出来的']
    }));
  }

  // ---------- 8. 汇总 ----------

  /**
   * @param {object} ctx
   *   F, res      prompt.features(res) 和 deepListen 的结果（res.stems 是分轨分析，可能没有；res.separation 说明为什么没有）
   *   items       现有流程给出的候选描述词（顺序就是同一格里的先后）
   *   groove      {en, zh} 律动那一句
   *   opts        {vocal, voiceProfile}（voiceProfile：人声画像里你选的各项；旧版的 voiceDetails 也认）
   *   note/noteZh MIDI → 音名；roleEn/roleZh 段落名
   */
  // 人声画像里一项改了之后，整曲旋律线上量到的哪些旧词就不该再写（没有分轨时那条线上的声部 / 颤音 / 滑音）
  var PROFILE_LEGACY = [
    [['voiceType', 'lowNote', 'highNote', 'coreLow', 'coreHigh'], /^(alto|mezzo|soprano|bass|baritone|tenor|high tenor) range\b|^vocal range /],
    [['vibrato'], /vibrato|straight-toned/],
    [['ornaments'], /slides between|glid/]
  ];
  // 画像接管了哪些人声结论的提示词短语：这些结论照常留在依据表里（数值、证据都在），短语改由画像的词表出
  var PROFILE_COVERS = ['vocal.delivery', 'vocal.range', 'vocal.tone', 'vocal.breath', 'vocal.diction', 'vocal.vibrato', 'vocal.glide', 'vocal.layers', 'vocal.harmony', 'vocal.space'];
  var ORIGIN_EN = { auto: 'measured', user: 'your choice', confirmed: 'measured, confirmed by you' }, ORIGIN_ZH = { auto: '自动测量', user: '你选的', confirmed: '自动测量，你确认了' };

  /**
   * 人声画像：人声轨上的结论映射成各项的预填值，再叠上你的选择，每一项出一条结论（area: 'profile'）。
   * 生效的条件：你选了男声 / 女声 / 对唱，或者分出了人声轨、上面有成段的人声（你没选纯音乐）。
   * 整曲模式下你没选人声时不生效：你没说有人声，就不夹带人声的细节。
   * @returns 解析好的画像（给界面和预设用），没生效是 null
   */
  function profileFindings(ctx, list) {
    var opts = ctx.opts || {}, S = ctx.S, F = ctx.F, voiced = !!(S && S.voice);
    var chosen = opts.vocal === 'male' || opts.vocal === 'female' || opts.vocal === 'duet';
    if (!VP || !(chosen || (voiced && opts.vocal !== 'instrumental'))) return null;
    var byId = {};
    list.forEach(function (z) { if (/^vocal\./.test(z.id)) byId[z.id] = z; });
    var tier = tierOf(S), some = voiced ? enough(S.voice.activity.sung, 30, 0.6) : 1;
    var vt = voiced ? vocalType(S) : null, sure = opts.vocal === 'male' || opts.vocal === 'female';
    var gender = sure ? opts.vocal : opts.vocal === 'duet' ? null : vt && vt.type && vt.confidence >= 0.5 ? vt.type : null;
    var A = voiced ? VP.auto({
      byId: byId, S: S, F: F, REF: REF, where: where, ev: ev, note: ctx.note, noteZh: ctx.noteZh, names: sectionNames(ctx),
      rel: function (k) { return REL[k][tier] * some; }, voiceTypeOf: ctx.voiceTypeOf, gender: gender, genderSure: sure
    }) : {};
    var user = VP.clean(opts.voiceProfile);
    if (VP.isEmpty(user) && opts.voiceDetails) user = VP.migrate(opts.voiceDetails);   // 旧版记录里的“补充人声细节”
    var R = VP.resolve(A, user, { vocal: opts.vocal || '', gender: gender, note: ctx.note, noteZh: ctx.noteZh, measured: voiced });

    // 短语改由画像出：被画像接管的结论不再自己出词
    PROFILE_COVERS.forEach(function (id) { if (byId[id]) { byId[id].said = byId[id].tag; byId[id].tag = null; } });
    // 你改掉了量到的值：那条测量照实留在表里，但不进提示词和描述
    Object.keys(R.fields).forEach(function (k) {
      var r = R.fields[k];
      if (!r.overrides || !r.auto) return;
      var parts = r.auto.parts ? r.auto.parts.filter(function (p) { return r.value.indexOf(p.value) < 0; }) : [r.auto];
      parts.forEach(function (p) {
        p.from.forEach(function (id) {
          var z = byId[id];
          if (!z || z.muted) return;
          z.muted = true;
          z.caveats = z.caveats.concat(['你在人声画像里改了这一项：这条测量照实留在表里，但不进提示词和描述']);
        });
      });
    });
    // 没有分轨时，整曲旋律线上量到的声部 / 颤音 / 滑音：你在画像里定了这一项，就以你定的为准
    PROFILE_LEGACY.forEach(function (rule) {
      var set = rule[0].some(function (k) { var o = R.fields[k].origin; return o === 'user' || o === 'confirmed' || o === 'cleared'; });
      if (!set) return;
      list.forEach(function (z) {
        if (!z.item || z.item.user || z.muted || !(z.group === 'melody' || z.group === 'vocal') || !rule[1].test(z.item.en)) return;
        z.muted = true;
        z.caveats = z.caveats.concat(['你在人声画像里定了这一项：整曲旋律线上量到的这条不再写']);
      });
    });

    // 自动测量的项：它依据的那几条结论有什么保留（分得不干净、串音把读数往哪边推），原样带过来
    var autoCaveats = function (e) {
      var out = [];
      (e.from.length ? e.from.map(function (id) { return byId[id] ? byId[id].caveats : []; }) : [voiced ? tierCaveat(S) : []]).forEach(function (cs) {
        cs.forEach(function (c) { if (out.indexOf(c) < 0 && !/^你在人声画像里/.test(c)) out.push(c); });
      });
      return out;
    };
    R.entries.forEach(function (e) {
      var how = e.written ? ORIGIN_EN[e.origin] : e.plain ? 'measured; within the usual range, so left out of the prompts' : 'measured at low confidence; left out of the prompts';
      var howZh = e.written ? ORIGIN_ZH[e.origin] : e.plain ? '自动测量；在常见范围里，不写进提示词' : '自动测量，置信度低；不写进提示词';
      var z = make({
        id: 'profile.' + e.id, area: 'profile', topic: e.catLabel + ' · ' + e.label,
        claim: { en: e.labelEn + ': ' + e.shown.en + ' (' + how + ').', zh: e.label + '：' + e.valueZh + '（' + howZh + '）。' },
        tag: e.phrase ? { en: e.phrase.en, zh: e.phrase.zh } : null, evidence: e.evidence, measures: e.measures, confidence: e.confidence, source: e.source, detail: e.detail,
        slot: 'vocal', group: 'vocal', pri: e.pri, short: !!e.short,
        caveats: (e.user ? [] : autoCaveats(e)).concat(e.user || e.written ? [] : [e.plain ? '读数在常见范围里：预填在画像里，但不写进提示词（放在哪首歌上都成立的话不写）。在画像里点「确认」才写' : '置信度低：预填在画像里只作线索，不进提示词。在画像里点「确认」才写'])
      });
      z.profile = { field: e.id, cat: e.cat, origin: e.origin, user: !!e.user, core: !!e.isCore, rank: e.core == null ? null : e.core };
      list.push(z);
    });
    return R;
  }

  function build(ctx) {
    var res = ctx.res, S = res.stems || null, F = ctx.F;
    ctx.S = S;
    ctx.mode = S ? 'stems' : 'mix';
    var names = sectionNames(ctx), list = [], check = drumCheck(ctx);
    var voiced = !!(S && S.voice);
    // 现有的候选描述词：去掉情绪词、泛化的混音形容词；有人声轨的读数时，去掉整曲旋律线上的音域 / 颤音 / 滑音
    var kept = ctx.items.filter(function (it) {
      // 情绪词（按大小调和能量推出来的 dark / uplifting / tender…）放在哪首歌上都成立，不进数据；
      // 排在同一个位置的“爵士味”是量出来的和声色彩（带七音的和弦占比），归在和声里，留下
      if (it.group === 'mood') return false;
      if ((it.slot === 'mix' || it.group === 'sound') && GENERIC.test(it.en)) return false;
      if (voiced && !it.user && !it.lead && (it.group === 'melody' || it.group === 'vocal') && MIX_VOCAL.test(it.en)) return false;
      return true;
    });
    kept.forEach(function (it, i) { list.push(fromLegacy(it, i, ctx, check)); });
    rhythmFindings(ctx, check, names, list);
    // “鼓从第一段主歌才进来”和“鼓型到后面才满起来”说的不是一回事时，前一条降为低置信度
    if (list.some(function (z) { return z.id === 'rhythm.entry'; })) {
      list.forEach(function (z) { if (z.item && /^drums( and bass)? enter at the first/.test(z.item.en)) { z.confidence = 0.4; z.level = 'low'; z.caveats.push('这一段的鼓活跃度刚过线，远不到全曲最高的六成，见“鼓组进出”'); } });
    }
    if (voiced) vocalFindings(ctx, names, list);
    else if (S && !S.vocal.present) {
      list.push(make({
        id: 'vocal.none', area: 'vocal', topic: '人声出现的位置',
        claim: { en: 'No sustained singing found (' + n0(S.vocal.sung) + ' s of voice-like sound in the vocal stem).', zh: '没有找到成段的人声（人声轨里只有 ' + n0(S.vocal.sung) + ' 秒像人声的声音）。' },
        tag: ctx.opts && ctx.opts.vocal ? null : { en: 'instrumental', zh: '纯音乐' }, evidence: [ev(0, F.f.duration, '全曲')], measures: { sungSec: S.vocal.sung, sungShare: r2(Math.min(1, S.vocal.sung / Math.max(1, F.f.duration))), voicedShare: S.vocal.share },
        confidence: 0.7, source: 'vocal-stem', slot: 'vocal', group: 'vocal', pri: 92, short: true
      }));
    }
    var profile = profileFindings(ctx, list);
    harmonyFindings(ctx, names, list);
    if (S) { arrangementFindings(ctx, names, list); genreFindings(ctx, list); }
    bassFindings(ctx, names, list);
    spaceFindings(ctx, names, list);
    dynamicsFindings(ctx, names, list);

    // 你选了纯音乐、人声轨上却量到了成段的人声：人声的结论照实留在表里，但不进提示词和描述（你要的是不带人声的版本）
    var mutedVocal = null;
    if (ctx.opts && ctx.opts.vocal === 'instrumental') {
      list.forEach(function (z) {
        if (z.source === 'user' || !(/^vocal\./.test(z.id) || z.id === 'mix.balance') || z.id === 'vocal.none') return;
        if (z.id === 'vocal.presence') mutedVocal = z;
        z.muted = true; z.entry = null;
        z.caveats.push('你选了纯音乐：这条照实留在表里，但不进提示词和描述');
      });
    }

    // 整曲模式：哪些结论因此变弱，写明白
    var notes = [], notesEn = [], sep = res.separation || null;
    if (!S) {
      notesEn.push((sep && REASON_EN[sep.reason] ? REASON_EN[sep.reason] : 'No vocal / accompaniment separation was run for this track.') + ' Every conclusion here comes from the full mix:');
      notesEn.push('vocal range, vibrato and slides are read from the most prominent melodic line in the mix, which may be an instrument (confidence lowered);');
      notesEn.push('vocal tone, breathiness, diction, layering and reverb are not reported (no clean vocal to measure);');
      notesEn.push('instrumentation and entries rest on spectral rules only, without the sound-class timeline;');
      notesEn.push('drum timbre and the per-section stereo spread of the accompaniment are not reported;');
      notesEn.push('the chord progression could not be cross-checked against an accompaniment stem (confidence lowered). Tempo, key, drum pattern, sections and loudness are unaffected.');
      notes.push((sep && sep.message ? String(sep.message).replace(/[。.]?$/, '。') : '这一首没有做人声 / 伴奏分离。') + '这里的结论全部来自整曲，没有分轨：');
      notes.push('人声的音域、颤音、滑音：是整曲里最突出的那条旋律线上的读数，可能跟到了乐器，置信度下调；');
      notes.push('人声的音色、气声、咬字、叠唱、混响：没有干净的人声可量，不写；');
      notes.push('乐器构成和各段的进出：只有基于频谱规则的粗判，没有声音类别模型的时间线；');
      notes.push('鼓的质感（闷 / 亮、有没有踩镲）、伴奏各段的声像宽度：不写；');
      notes.push('和弦进行：没法和伴奏轨对照，置信度下调。速度、调、鼓型、段落和响度不受影响。');
      // 这几类结论在整曲上只能从混在一起的声音里估：置信度下调 0.1 并写明原因。
      // 现有流程自己的门槛已经把拿不准的挡在外面了，所以下调不会让原本写得出来的词因为这一条掉出提示词（最低到 0.5）
      list.forEach(function (z) {
        if (z.source !== 'mix' || !z.item) return;
        if (z.group === 'melody' || (z.group === 'vocal' && !z.item.user) || z.group === 'instrument') {
          var was = z.confidence;
          z.confidence = was >= 0.5 ? Math.max(0.5, r2(was - 0.1)) : r2(was - 0.1);
          z.level = levelOf(z.confidence);
          z.reduced = true;
          if (z.group === 'instrument') z.caveats.push('没有分轨：乐器是按整曲的起音、衰减和泛音推断的，置信度下调');
        }
      });
    } else {
      var q = S.quality;
      if (q.sdr != null) notes.push('已在浏览器里分离出人声和伴奏。估计分离质量 ' + n1(q.sdr) + ' dB（' + (q.tier === 'good' ? '好' : q.tier === 'fair' ? '一般' : '差') + '）：' +
        '判给人声的能量占 ' + pct(q.vocShare) + '，拿不准的能量占 ' + pct(q.ambShare) + '。');
      if (q.sdr != null) notesEn.push('Vocals and accompaniment were separated in the browser. Estimated separation quality ' + n1(q.sdr) + ' dB (' + q.tier + '): ' +
        pct(q.vocShare) + ' of the energy assigned to the vocal, ' + pct(q.ambShare) + ' uncertain.');
      var ct = S.crosstalk || {};
      if (ct.voiceInAccomp && ct.voiceInAccomp.clear) {
        notes.push('伴奏轨里还听得出人声的时间窗：' + ct.voiceInAccomp.clear + ' / ' + ct.voiceInAccomp.windows + '。');
        notesEn.push('Voice is still audible in the accompaniment stem in ' + ct.voiceInAccomp.clear + ' of ' + ct.voiceInAccomp.windows + ' windows.');
      }
      if (ct.vocalFloor) {
        notes.push('人声轨在没人唱的地方还剩 ' + n0(ct.vocalFloor.db) + ' dB（相对唱着的时候）。');
        notesEn.push('Where nobody sings, the vocal stem still carries residue at ' + n0(ct.vocalFloor.db) + ' dB relative to sung passages.');
      }
      if (q.tier === 'poor') {
        notes.push('这首歌分得不干净：人声的音域、音色、叠唱、混响这些结论已经降为低置信度，不进提示词。');
        notesEn.push('This track separated poorly: vocal range, tone, layering and reverb findings were lowered to low confidence and kept out of the prompts.');
      }
      if (!S.instruments) { notes.push('声音类别模型没有跑成：乐器构成只有基于频谱规则的粗判。'); notesEn.push('The sound-class model did not run: instrumentation rests on spectral rules only.'); }
      if (voiced) {
        notes.push('没有写的：人声上的回声 / 延迟（量不准）、和声声部的音程（只作低置信度的线索）、合成器的具体音色。');
        notesEn.push('Not reported: echo / delay on the vocal (not measurable reliably), harmony-part intervals (low-confidence hint only), synth patch details.');
      }
    }
    // 每条结论（你手动选的除外）至少带一处时间证据：上面哪一条没给出具体位置，就照实标成“全曲”
    list.forEach(function (z) { if (z.source !== 'user' && !z.evidence.length) z.evidence = [ev(0, F.f.duration, '全曲')]; });
    // 音域图：人声轨上逐段的音域（没唱的段落留空），界面上那张图照这份画
    var range = null, VR = voiced && S.voice.range;
    if (VR && isNum(VR.p5) && isNum(VR.p95) && VR.p95 - VR.p5 <= 26) {
      var bySec = VR.bySection || [];
      range = {
        lo: Math.round(VR.p5), hi: Math.round(VR.p95), notes: ctx.spell || null, flat: !!ctx.flat, source: 'vocal-stem',
        sections: F.secs.map(function (sc, i) {
          var b = bySec[i], L = (S.levels || [])[i], ok = b && isNum(b.lo) && isNum(b.hi) && (!L || L.sung >= 0.1);
          return { label: names[i].zh, lo: ok ? Math.round(b.lo) : null, hi: ok ? Math.round(b.hi) : null, median: ok && isNum(b.median) ? Math.round(b.median) : null };
        })
      };
      if (!range.notes || !range.sections.some(function (x) { return x.lo != null; })) range = null;
    }
    // 同一格里按置信度稳定排序不是这里的事：顺序交给 prompt.js 的 SLOTS
    return { mode: ctx.mode, findings: list, notes: notes, notesEn: notesEn, quality: S ? S.quality : null, names: names, reason: sep ? sep.reason || null : null, range: range, noteZh: ctx.noteZh, mutedVocal: mutedVocal, profile: profile };
  }

  /** 结论 → Suno Style 的候选词（低置信度的不进）。现有流程的那几个标志位原样带上 */
  function itemsOf(E) {
    var out = [];
    E.findings.forEach(function (z) {
      if (!z.tag || z.level === 'low' || z.muted) return;
      var o = { en: z.tag.en, zh: z.tag.zh, why: whyOf(z), group: z.group, slot: z.slot || 'arrange', pri: z.pri, short: z.short, fid: z.id };
      if (z.item) ['user', 'lead', 'isTempo', 'isKey', 'detail'].forEach(function (k) { if (z.item[k] !== undefined) o[k] = z.item[k]; });
      // 人声画像的一项：profile 带着项目名、是不是核心特质；你选的那些标 user
      if (z.profile) { o.profile = z.profile; o.voiceField = z.profile.field; if (z.profile.user) o.user = true; }
      out.push(o);
    });
    return out;
  }

  /** 依据表里的一句话：证据的时间 + 测量 + 置信度 */
  function whyOf(z) {
    if (z.source === 'user') return z.detail || '你选的';
    var parts = [];
    if (z.detail) parts.push(z.detail);
    else if (z.claim && z.claim.zh) parts.push(z.claim.zh.replace(/。$/, ''));
    var whole = function (e) { return e.t0 <= 0.5 && /^全曲/.test(e.zh || ''); };
    var times = z.evidence.filter(function (e) { return !whole(e); }).slice(0, 3).map(function (e) { return span(e.t0, e.t1); });
    if (times.length) parts.push('证据：' + times.join('、'));
    else if (z.evidence.length) parts.push('证据：全曲');
    parts.push('置信度' + LEVEL_ZH[z.level] + '（' + n2(z.confidence) + '，' + SOURCE_ZH[z.source] + '）');
    return parts.join('；');
  }

  /**
   * 制作人描述：只用中、高置信度的结论。顺序：曲风 / 速度 / 拍号 / 调 → 和声 → 人声 → 编曲（乐器按进来的先后）→ 鼓 → 段落 → 音色与空间。
   * @param {Array} style 已经排好、控过长度的 Style 条目（prompt.js 的 buildPrompts 给的）：标题那一行和各组的短语只用进了 Style 的
   */
  function describe(E, style) {
    var ok = E.findings.filter(function (z) { return z.level !== 'low' && !z.muted; }), byId = {};
    ok.forEach(function (z) { byId[z.id] = z; });
    var inStyle = {};
    (style || []).forEach(function (x) { if (x.fid) inStyle[x.fid] = true; });
    var legacy = function (pred) { return ok.filter(function (z) { return z.item && (!style || inStyle[z.id]) && pred(z); }); };
    var en = [], zh = [];
    // 标题行
    var head = legacy(function (z) { return z.group === 'genre' || z.group === 'tempo' || z.group === 'key'; });
    if (head.length) { en.push(cap(head.map(function (z) { return z.tag.en; }).join(', ')) + '.'); zh.push(head.map(function (z) { return z.group === 'genre' ? z.tag.zh.replace(/（.*$/, '') : z.tag.zh; }).join('，') + '。'); }
    var harm = legacy(function (z) { return z.slot === 'harmony' && z.group !== 'key'; }), he = [], hz = [];
    if (harm.length) { he.push(cap(harm.map(function (z) { return z.tag.en; }).join(', ')) + '.'); hz.push(harm.map(function (z) { return z.tag.zh; }).join('，') + '。'); }
    legacy(function (z) { return z.slot === 'mood'; }).forEach(function (z) { he.push(z.claim.en); hz.push(z.claim.zh); });
    if (byId['harmony.progression']) { he.push(byId['harmony.progression'].claim.en); hz.push(byId['harmony.progression'].claim.zh); }
    if (he.length) { en.push('Harmony — ' + he.join(' ')); zh.push('和声：' + hz.join('')); }
    // 人声
    var vIds = ['vocal.type', 'vocal.delivery', 'vocal.presence', 'vocal.range', 'vocal.register', 'vocal.parts', 'vocal.tone', 'vocal.breath', 'vocal.diction', 'vocal.vibrato', 'vocal.glide', 'vocal.layers', 'vocal.space', 'vocal.none'];
    var ve = [], vz = [];
    var manual = ok.filter(function (z) { return z.source === 'user' && !z.profile; });
    // 你选了纯音乐：单独一句，不挂在“人声”名下
    var noVoice = manual.some(function (z) { return z.tag && z.tag.en === 'instrumental'; });
    var sungBy = manual.filter(function (z) { return !(z.tag && z.tag.en === 'instrumental'); });
    if (noVoice) { en.push('Instrumental throughout (your choice).'); zh.push('全曲为纯音乐（你选的）。'); }
    if (sungBy.length) { ve.push(cap(sungBy.map(function (z) { return z.tag.en; }).join(', ')) + ' (confirmed by you).'); vz.push(sungBy.map(function (z) { return z.tag.zh; }).join('、') + '（你确认的）。'); }
    vIds.forEach(function (id) { var z = byId[id]; if (z && !(id === 'vocal.type' && manual.length)) { ve.push(z.claim.en); vz.push(z.claim.zh); } });
    // 人声画像：写进提示词的每一项这里都有（和 Suno、Udio 用的是同一句话），自动测量的和你选的分开写；数值在上面那几句测量里
    var prof = ok.filter(function (z) { return z.profile && z.tag; }).sort(function (a, b) { return (b.profile.core ? 1 : 0) - (a.profile.core ? 1 : 0) || (a.profile.core ? a.profile.rank - b.profile.rank : 0); });
    var pAuto = prof.filter(function (z) { return !z.profile.user; }), pUser = prof.filter(function (z) { return z.profile.user; });
    if (pAuto.length) { ve.push('Vocal profile, measured: ' + pAuto.map(function (z) { return z.tag.en; }).join('; ') + '.'); vz.push('人声画像（自动测量）：' + pAuto.map(function (z) { return z.tag.zh; }).join('；') + '。'); }
    if (pUser.length) { ve.push('Vocal profile, your choices: ' + pUser.map(function (z) { return z.tag.en; }).join('; ') + '.'); vz.push('人声画像（你选的）：' + pUser.map(function (z) { return z.tag.zh; }).join('；') + '。'); }
    if (E.mutedVocal) {
      var mv = E.mutedVocal.measures;
      ve.push('The original does have a vocal (from ' + clock(mv.firstSec) + ', sung for ' + pct(mv.sungShare) + ' of the track); it is left out here because you chose instrumental.');
      vz.push('原曲其实有人声（' + clock(mv.firstSec) + ' 进来，唱了全曲的 ' + pct(mv.sungShare) + '）；你选了纯音乐，这里不写它。');
    }
    var mel = legacy(function (z) { return (z.group === 'melody' || z.group === 'vocal') && z.source !== 'user'; });
    // 没有任何人声结论（没选人声、也没有分轨）时，整曲上量到的那条旋律线只叫“主旋律”，不挂在“人声”名下
    var sungSaid = ve.length > 0;
    if (mel.length) {
      var lineEn = mel.map(function (z) { return z.tag.en; }).join(', ') + '.', lineZh = mel.map(function (z) { return z.tag.zh; }).join('，') + '。';
      if (sungSaid) { ve.push((byId['vocal.presence'] ? 'Melodic line (from the full mix): ' : 'Lead line: ') + lineEn); vz.push((byId['vocal.presence'] ? '旋律线（整曲上量的）：' : '主旋律：') + lineZh); }
      else { ve.push(cap(lineEn)); vz.push(lineZh); }
    }
    if (ve.length) { en.push((sungSaid ? 'Vocals — ' : 'Melody — ') + ve.join(' ')); zh.push((sungSaid ? '人声：' : '旋律：') + vz.join('')); }
    // 编曲
    var ae = [], az = [];
    if (byId['arr.opening']) { ae.push(byId['arr.opening'].claim.en); az.push(byId['arr.opening'].claim.zh); }
    var entries = ok.filter(function (z) { return z.entry; }).sort(function (a, b) { return a.entry.t - b.entry.t; });
    if (entries.length >= 2) {
      var nm = E.names, secOf = function (z, k) { var i = z.entry.sec; return i != null && i >= 0 && nm[i] ? (k ? '（' + nm[i].zh + '）' : ' (' + nm[i].en + ')') : ''; };
      ae.push('Order of entry: ' + entries.map(function (z) { return z.entry.en + ' ' + clock(z.entry.t) + secOf(z, 0); }).join(' → ') + '.');
      az.push('进来的先后：' + entries.map(function (z) { return z.entry.zh + ' ' + clock(z.entry.t) + secOf(z, 1); }).join(' → ') + '。');
    }
    ok.filter(function (z) { return /^(inst|bg)\./.test(z.id); }).forEach(function (z) { ae.push(z.claim.en); az.push(z.claim.zh); });
    if (byId['bass.line']) { ae.push(byId['bass.line'].claim.en); az.push(byId['bass.line'].claim.zh); }
    var inst = legacy(function (z) { return z.group === 'instrument'; });
    if (inst.length) { ae.push((ae.length ? 'Also measured on the full mix: ' : 'Instruments: ') + inst.map(function (z) { return z.tag.en; }).join(', ') + '.'); az.push((az.length ? '整曲上还量到：' : '配器：') + inst.map(function (z) { return z.tag.zh; }).join('，') + '。'); }
    if (ae.length) { en.push('Arrangement — ' + ae.join(' ')); zh.push('编曲：' + az.join('')); }
    // 鼓
    var re_ = [], rz_ = [];
    ['rhythm.groove', 'rhythm.sound', 'rhythm.entry', 'rhythm.hats'].forEach(function (id) { if (byId[id]) { re_.push(byId[id].claim.en); rz_.push(byId[id].claim.zh); } });
    var said = /^(dembow rhythm|four-on-the-floor kick|trap drums|(?:snare )?backbeat on 2 and 4|syncopated kick on |half-time groove|offbeat open hi-hats|16th-note hi-hats|8th-note hi-hats|sidechain pumping|swung |dense, pounding drums|beatless|rubato, free tempo|no fixed pulse|steady pulse|3\/4 time|4\/4 time)/;
    var rh = legacy(function (z) { return (z.group === 'rhythm' || z.slot === 'drums') && !(byId['rhythm.groove'] && said.test(z.tag.en)); });
    if (rh.length) { re_.push('Details: ' + rh.map(function (z) { return z.tag.en; }).join(', ') + '.'); rz_.push('细节：' + rh.map(function (z) { return z.tag.zh; }).join('，') + '。'); }
    if (re_.length) { en.push('Drums — ' + re_.join(' ')); zh.push('鼓：' + rz_.join('')); }
    // 段落
    var fe = [], fz = [];
    legacy(function (z) { return (z.group === 'arrange' || z.group === 'form') && z.slot !== 'harmony'; }).forEach(function (z) { fe.push(z.claim.en); fz.push(z.claim.zh); });
    if (byId['form.dynamics']) { fe.push(byId['form.dynamics'].claim.en); fz.push(byId['form.dynamics'].claim.zh); }
    if (fe.length) { en.push('Form — ' + fe.join(' ')); zh.push('段落：' + fz.join('')); }
    // 音色与空间
    var me = [], mz = [];
    ['space.width', 'mix.balance', 'mix.top'].forEach(function (id) { if (byId[id]) { me.push(byId[id].claim.en); mz.push(byId[id].claim.zh); } });
    var mix = legacy(function (z) { return z.group === 'sound' || z.group === 'space'; });
    if (mix.length) { me.push(cap(mix.map(function (z) { return z.tag.en; }).join(', ')) + '.'); mz.push(mix.map(function (z) { return z.tag.zh; }).join('、') + '。'); }
    if (me.length) { en.push('Space and mix — ' + me.join(' ')); zh.push('空间与混音：' + mz.join('')); }
    // 一组一段：标题行、和声、人声、编曲、鼓、段落、空间与混音
    return { en: en.join('\n'), zh: zh.join('\n') };
  }

  /**
   * 完整描述（brief）里要跟着证据数据走的几段：人声、配器、和声进行、空间。
   * 这份分析有多大把握（有没有分轨、哪些结论变弱）不写进完整描述：它会被整段复制去当提示词；那段说明在界面顶部的提示、解读块和依据表里。
   * 只用中、高置信度的结论；没有对应的结论就是 null（那一段沿用整曲分析的写法）
   */
  function briefParts(E) {
    var ok = E.findings.filter(function (z) { return z.level !== 'low' && !z.muted; }), byId = {};
    ok.forEach(function (z) { byId[z.id] = z; });
    // 结论的英文句子里音名、和弦名用 # / b（给 Suno 那几段用）；完整描述统一用 ♯ / ♭
    var join = function (pred) {
      var zs = ok.filter(pred);
      return zs.length ? { en: uniAcc(zs.map(function (z) { return z.claim.en; }).join(' ')), zh: zs.map(function (z) { return z.claim.zh; }).join('') } : null;
    };
    return {
      melody: E.mode === 'stems' ? join(function (z) { return /^vocal\./.test(z.id) || (z.source === 'user' && !z.profile) || (z.profile && z.tag); }) : null,
      instruments: join(function (z) { return /^(inst|bg|arr)\./.test(z.id) || z.id === 'bass.line' || z.id === 'rhythm.sound'; }),
      hasInstruments: ok.some(function (z) { return /^inst\./.test(z.id); }),
      harmony: byId['harmony.progression'] ? { en: uniAcc(byId['harmony.progression'].claim.en), zh: byId['harmony.progression'].claim.zh } : null,
      space: join(function (z) { return z.id === 'space.width' || z.id === 'mix.balance'; })
    };
  }

  /** “我听到了什么”的解读块：人声、配器两块换成证据数据里的结论（含低置信度的，标明不进提示词），最前面加一块说明分轨和把握 */
  function blocks(list, E) {
    var all = E.findings, byId = {};
    all.forEach(function (z) { byId[z.id] = z; });
    var line = function (z) { return z.claim.zh + '（置信度' + LEVEL_ZH[z.level] + ' ' + n2(z.confidence) + '，' + SOURCE_ZH[z.source] + (z.level === 'low' || z.muted ? '；不进提示词' : '') + '）'; };
    var out = (list || []).map(function (b) {
      if (!b) return b;
      var nb = b;
      if (b.id === 'melody' && E.mode === 'stems') {
        var vs = all.filter(function (z) { return /^vocal\./.test(z.id); });
        if (vs.length) {
          var r = byId['vocal.range'], p = byId['vocal.presence'], st = [], rTag = r ? r.tag || r.said : null;   // 画像接管了短语时，量到的音域在 said 里
          if (p) { st.push(['人声进入', clock(p.measures.firstSec)]); st.push(['唱的时间', pct(p.measures.sungShare)]); }
          if (rTag) st.push(['音域', rTag.zh.replace(/^人声音域 /, '')]);
          if (E.quality && E.quality.sdr != null) st.push(['分离质量', n1(E.quality.sdr) + ' dB']);
          nb = Object.assign({}, b, { lead: byId['vocal.none'] ? '没有找到成段的人声' : rTag ? rTag.zh + '（人声轨上量的）' : '人声轨上的测量', body: vs.map(line), stats: st });
          // 音域图只在音域这条结论站得住的时候画（分得不干净时人声轨里混着伴奏，图会误导）
          nb.range = r && r.level !== 'low' && E.range ? E.range : null;
        }
      } else if (b.id === 'instruments') {
        var is = all.filter(function (z) { return /^(inst|bg|arr)\./.test(z.id) || z.id === 'bass.line'; });
        if (is.length) {
          var named = is.filter(function (z) { return /^inst\./.test(z.id) && z.level !== 'low' && z.entry; }).map(function (z) { return z.entry.zh; });
          var rest = (b.body || []).filter(function (t) { return !(E.mode === 'stems' && /^只检查钢琴/.test(t)) && !/^低音线：/.test(t); });
          var hints = is.filter(function (z) { return /^inst\./.test(z.id) && z.level === 'low'; }).length;
          var st3 = (b.stats || []).filter(function (x) { return E.mode !== 'stems' || x[0] !== '乐器家族'; });
          if (E.mode === 'stems') st3 = [['听出的乐器', named.length + ' 类'], ['只作线索的', hints + ' 类']].concat(st3);
          nb = Object.assign({}, b, {
            stats: st3,
            lead: named.length ? '听出 ' + named.join('、') : b.lead,
            body: is.map(line).concat(rest).concat(E.mode === 'stems' ? ['乐器是声音类别模型在伴奏轨上逐个时间窗听的（20 类乐器，另加几十种背景音的原始类别）。零星一两个窗过线的只当线索，标为低置信度；乐器的型号、合成器的具体音色认不出。'] : [])
          });
        }
      } else if (b.id === 'harmony' && byId['harmony.progression']) {
        nb = Object.assign({}, b, { body: (b.body || []).concat([line(byId['harmony.progression'])]) });
      } else if (b.id === 'space' && byId['space.width']) {
        nb = Object.assign({}, b, { body: [line(byId['space.width'])].concat(b.body || []) });
      } else if (b.id === 'limits' && E.mode === 'stems') {
        nb = Object.assign({}, b, { lead: '歌词、是谁在唱、乐器型号不在测量范围里', body: (b.body || []).map(function (t) {
          if (/^量得到的：/.test(t)) return t.replace(/。$/, '') + '；分轨之后还有：人声轨上的音域、音色、气声与咬字、颤音和滑音、叠唱宽度、混响尾巴，伴奏轨上的乐器时间线、鼓的音色、各段的声像宽度。';
          if (/^听不出的：/.test(t)) return '听不出的：唱的什么词、什么语言、是谁在唱；乐器的具体型号、品牌和采样，合成器的具体音色；用了哪些插件和效果器；人声上的回声 / 延迟。这些都不会自动填入。男声 / 女声和乐器构成是声音类别模型听出来的，可能认错；人声、语言和听感细节可在上方确认。';
          return t;
        }) });
      } else if (b.id === 'drums') {
        var ds = ['rhythm.sound', 'rhythm.entry', 'rhythm.hats'].map(function (id) { return byId[id]; }).filter(Boolean);
        if (ds.length) nb = Object.assign({}, b, { body: (b.body || []).concat(ds.map(line)) });
      } else if (b.id === 'arrangement' && byId['rhythm.entry'] && byId['rhythm.entry'].entry) {
        // “鼓在 0:18 进来”和“鼓型到 1:02 才满起来”是两件事：前面那段只是刚过线的轻打击，一句话里两个时间都写上
        var full = byId['rhythm.entry'].entry.t, m0 = /^鼓在 (\d+):(\d\d) 进来/.exec(b.lead || '');
        if (m0 && (+m0[1]) * 60 + (+m0[2]) < full - 1) nb = Object.assign({}, b, { lead: b.lead.replace(/^鼓在 (\d+:\d\d) 进来/, '轻的打击成分在 $1 进来，鼓型到 ' + clock(full) + ' 才满起来') });
      }
      return nb;
    });
    var q = E.quality, st2 = [];
    if (E.mode === 'stems' && q && q.sdr != null) { st2.push(['估计分离质量', n1(q.sdr) + ' dB']); st2.push(['判给人声的能量', pct(q.vocShare)]); st2.push(['拿不准的能量', pct(q.ambShare)]); }
    var counts = { high: 0, medium: 0, low: 0 };
    all.forEach(function (z) { counts[z.level]++; });
    st2.push(['结论', all.length + ' 条（高 ' + counts.high + ' / 中 ' + counts.medium + ' / 低 ' + counts.low + '）']);
    out.unshift({
      id: 'evidence', title: E.mode === 'stems' ? '分轨与把握' : '这次没有分轨',
      lead: E.mode === 'stems' ? (q && q.tier === 'poor' ? '已分离，但分得不干净：人声的结论大多降级' : '已自动分离出人声和伴奏，分轨测量') : '只有整曲分析：人声和配器的结论变弱',
      body: E.notes.concat(['每条结论都带证据的时间、测量值和置信度，见上面「逐项结论与证据」那张表。低置信度的结论只留在表里，不进任何提示词。']), stats: st2
    });
    return out;
  }

  /**
   * 测量值在界面上怎么写：键 → [中文名, 写法]。
   * 写法：db（分贝）、pct（0–1 的比例）、s（秒）、hz、n（个数）、note（MIDI 音高 → 音名）、x（原样）
   */
  var MEASURES = {
    firstSec: ['第一句', 'clock'], lastSec: ['最后一句', 'clock'], sungSec: ['唱了', 's'], share: ['占比', 'pct'], sungShare: ['占全曲', 'pct'], voicedShare: ['其中有音高的时间占全曲', 'pct'], phrases: ['乐句', 'n'],
    medianNote: ['中位音高', 'x'], femaleProb: ['模型给“女声演唱”的平均概率', 'p'], maleProb: ['模型给“男声演唱”的平均概率', 'p'], byPitch: ['按中位音高看', 'x'], byModel: ['按模型看（两类概率谁高）', 'x'],
    lowMidi: ['最低', 'note'], highMidi: ['最高', 'note'], p5: ['5% 分位', 'note'], median: ['中位', 'note'], p95: ['95% 分位', 'note'], spanSemitones: ['跨度', 'st'], notes: ['音符', 'n'],
    sectionMedian: ['这一段的中心', 'note'], overallMedian: ['全曲中心', 'note'], verseMedian: ['主歌的中心', 'note'], chorusMedian: ['副歌的中心', 'note'],
    h1h2Db: ['基频比二次谐波', 'db'], tiltDb: ['2.5–5 kHz 比 150–800 Hz', 'db'], airDb: ['5 kHz 以上比 150–800 Hz', 'db'], frames: ['量了', 'frames'], highVsLowH1h2: ['高音区比低音区（基频突出度）', 'db'],
    hnrDb: ['谐波比噪声', 'db'], breaths: ['换气声', 'n'], breathShare: ['气声占比', 'pct'], hummingPeak: ['哼唱概率最高', 'p'], hummingWindows: ['听出哼唱的时间窗', 'n'],
    sibilantsPerSec: ['齿音', 'perSec'], sibilants: ['齿音总数', 'n'], strayHissPerSec: ['没唱时的嘶声', 'perSec'],
    heldSec: ['长音', 's'], notesWithVibrato: ['带颤音的长音', 'n'], rateHz: ['颤音速率', 'hz'], extentCents: ['颤音幅度', 'cents'],
    slides: ['滑音', 'n'], per10SungSec: ['每唱 10 秒', 'x'], scoops: ['从下面滑上去', 'n'], falls: ['句尾下滑', 'n'],
    sideVsMidDb: ['侧声道比中间', 'db'], secondPitchShare: ['有第二条音高的长音', 'pct'], heldNotesChecked: ['查了长音', 'n'],
    flips: ['真假声翻转', 'n'], flipsPer10SungSec: ['每唱 10 秒翻转', 'x'], quietestDb: ['人声最轻的段落', 'db'], loudestDb: ['人声最响的段落', 'db'], rangeDb: ['各段人声电平相差', 'db'],
    rt60Sec: ['句尾衰减', 's'], spreadSec: ['各句相差', 's'], phraseEnds: ['句尾', 'n'], at300msDb: ['300 毫秒后', 'db'],
    windowsClear: ['听出的时间窗', 'n'], windowsStrong: ['很明确的时间窗', 'n'], windowsVery: ['非常明确的时间窗', 'n'], windowsTotal: ['时间窗总数', 'n'], coverage: ['覆盖', 'pct'], classAuc: ['这一类的区分度（AUC）', 'x'],
    electricPianoProb: ['电钢琴概率', 'p'], pianoProb: ['钢琴概率', 'p'], electricGuitarProb: ['电吉他概率', 'p'], acousticGuitarProb: ['原声吉他概率', 'p'], celloWindows: ['像大提琴的窗', 'n'], violinWindows: ['像小提琴的窗', 'n'],
    headProb: ['模型自带的同类概率（听出的窗平均）', 'p'], headVetoed: ['分数过线但没算进来的时间窗', 'n'],
    lowNote: ['最低', 'x'], highNote: ['最高', 'x'], cover: ['有音的时间', 'pct'], longShare: ['长音占', 'pct'], newNotesPerBar: ['每小节里起新音的拍数', 'x'], onRoots: ['落在根音', 'pct'], decayDbPerSec: ['长音每秒衰减', 'db'],
    peakProb: ['模型概率最高', 'p'], spans: ['出现', 'times'], mean: ['平均概率', 'p'], peak: ['最高概率', 'p'], top: ['最多', 'x'],
    kick: ['底鼓强度', 'x'], snare: ['军鼓强度', 'x'], hat: ['高频起音强度', 'x'], kickSteps: ['底鼓落在十六分格', 'x'], snareSteps: ['军鼓落在十六分格', 'x'],
    activity: ['鼓活跃度', 'x'], before: ['之前最高', 'x'], drumsActivity: ['鼓活跃度', 'x'], pulseStability: ['拍点稳定度', 'x'], percShare: ['打击成分占能量', 'pct'],
    snareHighDb: ['反拍那一下 3 kHz 以上比中频', 'db'], hatsDb: ['6 kHz 以上比全频', 'db'], kickLowShare: ['第 1 拍 120 Hz 以下占', 'pct'], contrastDb: ['鼓型分明度', 'db'],
    bars: ['小节', 'n'], repeated: ['重复最多', 'x'], outOfKeyBars: ['调外和弦的小节', 'n'], changesPerBar: ['每小节换和弦', 'x'], agreeWithMix: ['和整曲上认的一致', 'pct'],
    loudestDb: ['最响的段落', 'db'], quietestDb: ['最轻的段落', 'db'], rangeDb: ['相差', 'db'], lraLu: ['响度起伏', 'lu'],
    overallDb: ['整体侧声道比中间', 'db'], widestDb: ['最宽的段落', 'db'], narrowestDb: ['最收的段落', 'db'], sections: ['比较了段落', 'n'],
    rolloffHz: ['85% 的能量在这以下', 'hz'], medianDiffDb: ['人声比伴奏（中位）', 'db'],
    // 速度（prompt.js 的 coreClaims）
    bpm: ['速度', 'bpm'], altBpm: ['同一张网格的另一种数法', 'bpm'], stability: ['稳定性', 'x'], gridResidualMs: ['起音离格线（中位）', 'ms'], windowCvPct: ['逐窗速度的波动（变异系数）', 'pctRaw'],
    candidates: ['候选速度（验证分数）', 'x'], fromBpm: ['开头', 'bpm'], toBpm: ['结尾', 'bpm'], lowBpm: ['最慢', 'bpm'], highBpm: ['最快', 'bpm'], medianBpm: ['中位', 'bpm'], meanBpm: ['平均', 'bpm'],
    firstBpm: ['前一段', 'bpm'], secondBpm: ['后一段', 'bpm'],
    // 调（coreClaims）
    clarity: ['调性清晰度', 'x'], alternative: ['备选调', 'x'], decidedBy: ['按什么定的', 'x'],
    // 踩镲进出
    hatDivision: ['踩镲的细分', 'x'], hatEntrySec: ['成段的踩镲进来', 'clock'], hatEntryBar: ['在第几小节', 'x'], drumsFromSec: ['鼓进来', 'clock'], hatBars: ['有踩镲的小节', 'n'], drumBars: ['有鼓的小节', 'n'], hatShare: ['占有鼓小节', 'pct'],
    // 唱法
    speechProb: ['模型给“说话”的平均概率', 'p'], rapProb: ['模型给“说唱”的平均概率', 'p'], singProb: ['“演唱”类别里最高的平均概率', 'p'], singClass: ['那个演唱类别', 'x'], speechWindows: ['听成说话的时间窗', 'n'], pitchedShare: ['稳在音高上的时间占', 'pct'],
    // 主歌 / 副歌各自的音区与宽度
    chorusCentre: ['副歌最常停的音', 'note'], chorusHold: ['占副歌音符时间', 'pct'], chorusPartMedian: ['副歌各段合起来的中位音', 'note'], versePartMedian: ['主歌各段合起来的中位音', 'note'], chorusLow: ['副歌 10% 分位', 'note'], chorusHigh: ['副歌 90% 分位', 'note'], chorusNoteSec: ['副歌的音符总长', 's'], chorusSections: ['副歌段落', 'n'],
    verseCentre: ['主歌最常停的音', 'note'], verseHold: ['占主歌音符时间', 'pct'], verseLow: ['主歌 10% 分位', 'note'], verseHigh: ['主歌 90% 分位', 'note'], verseNoteSec: ['主歌的音符总长', 's'], verseSections: ['主歌段落', 'n'],
    chorusSideDb: ['副歌的侧声道比中间', 'db'], verseSideDb: ['主歌的侧声道比中间', 'db'], chorusWiderDb: ['副歌比主歌宽', 'db']
  };
  var VALUE_ZH = { female: '女声', male: '男声', unknown: '分不出', mixed: '男女都有' };
  /** 一条结论的测量值，写成界面上能读的一串（没有登记的键原样带上） */
  function measureList(z, noteZh) {
    var m = z.measures || {};
    return Object.keys(m).map(function (k) {
      var v = m[k], def = MEASURES[k] || [k, 'x'], f = def[1], t;
      if (v == null || v === '') return null;
      if (typeof v !== 'number') t = VALUE_ZH[v] || String(v);
      else if (f === 'db') t = sdb(v) + ' dB';
      else if (f === 'pct') t = pct(v);
      else if (f === 'p') t = n2(v);
      else if (f === 's') t = n1(v) + ' 秒';
      else if (f === 'clock') t = clock(v);
      else if (f === 'hz') t = v >= 1000 ? n1(v / 1000) + ' kHz' : n1(v) + ' Hz';
      else if (f === 'n') t = n0(v) + ' 个';
      else if (f === 'times') t = n0(v) + ' 处';
      else if (f === 'frames') t = n0(v) + ' 帧';
      else if (f === 'st') t = n1(v) + ' 个半音';
      else if (f === 'cents') t = '±' + n0(v) + ' 音分';
      else if (f === 'perSec') t = '每秒 ' + n2(v) + ' 个';
      else if (f === 'lu') t = n1(v) + ' LU';
      else if (f === 'note') t = noteZh ? noteZh(Math.round(v)) : n1(v);
      else if (f === 'bpm') t = n1(v) + ' BPM';
      else if (f === 'ms') t = n0(v) + ' 毫秒';
      else if (f === 'pctRaw') t = (Math.round(v * 100) / 100) + '%';
      else t = String(Math.round(v * 100) / 100);
      return { key: k, label: def[0], text: t };
    }).filter(Boolean);
  }

  var AREA_ZH = { profile: '人声画像', global: '整体', harmony: '和声', vocal: '人声', melody: '主旋律（整曲上量的）', arrangement: '编曲：乐器与进出', background: '背景音', rhythm: '鼓与律动', form: '段落与动态', space: '空间', mix: '混音' };
  var AREA_ORDER = ['profile', 'vocal', 'melody', 'arrangement', 'background', 'harmony', 'rhythm', 'form', 'space', 'mix', 'global'];

  /** 人声选项旁边的一句：分轨之后男声 / 女声是自动判断的，这里说明判断结果，以及可以手动改 */
  function vocalHint(E) {
    if (!E || E.mode !== 'stems') return null;
    var byId = {};
    E.findings.forEach(function (z) { byId[z.id] = z; });
    if (byId['vocal.none']) return '人声轨上没有找到成段的人声，按纯音乐写。其实有人声的话，在这里选。';
    var t = byId['vocal.type'], p = byId['vocal.presence'];
    if (!p) return null;
    if (t && t.level !== 'low' && t.tag) return '已从人声轨自动判断为' + t.tag.zh + '（置信度 ' + n2(t.confidence) + '）。判断得不对，在这里改；想要不带人声的版本，选纯音乐。';
    return '人声轨上有成段的人声，但男声还是女声判断不出，提示词里先不写；你来选。';
  }

  /** 界面上的依据表：一条结论一行 */
  function rows(E) {
    var order = {};
    AREA_ORDER.forEach(function (a, i) { order[a] = i; });
    return E.findings.slice().sort(function (a, b) { return (order[a.area] - order[b.area]) || 0; }).map(function (z) {
      return {
        id: z.id, area: z.area, areaZh: AREA_ZH[z.area] || AREA_ZH.global, topic: z.topic, claim: z.claim.zh, claimEn: z.claim.en, tag: z.tag ? z.tag.en : '', tagZh: z.tag ? z.tag.zh : '',
        measureList: measureList(z, E.noteZh),
        evidence: z.evidence, measures: z.measures, detail: z.detail, confidence: z.confidence, level: z.level, levelZh: LEVEL_ZH[z.level],
        source: z.source, sourceZh: SOURCE_ZH[z.source], caveats: z.caveats, user: z.source === 'user', muted: !!z.muted, profile: z.profile ? z.profile.field : null, origin: z.profile ? z.profile.origin : null, inPrompts: !!z.tag && z.level !== 'low' && !z.muted
      };
    });
  }

  var api = { build: build, itemsOf: itemsOf, describe: describe, rows: rows, vocalHint: vocalHint, measureList: measureList, MEASURES: MEASURES, AREA_ZH: AREA_ZH, AREA_ORDER: AREA_ORDER, briefParts: briefParts, blocks: blocks, whyOf: whyOf, REASON_EN: REASON_EN, REF: REF, REL: REL, GENERIC: GENERIC, uniAcc: uniAcc, levelOf: levelOf, LEVEL_ZH: LEVEL_ZH, SOURCE_ZH: SOURCE_ZH,
    _internals: { vocalType: vocalType, drumCheck: drumCheck, legacyEvidence: legacyEvidence, instrumentConfidence: instrumentConfidence, where: where, make: make, parseChord: parseChord, inKey: inKey, whenWord: whenWord } };
  T.evidence = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
