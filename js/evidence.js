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
  function r1(x) { return Math.round(x * 10) / 10; }
  function r2(x) { return Math.round(x * 100) / 100; }
  function n0(x) { return String(Math.round(x)); }
  function n1(x) { return (Math.round(x * 10) / 10).toFixed(1); }
  function n2(x) { return (Math.round(x * 100) / 100).toFixed(2); }
  function pct(x) { return Math.round(100 * x) + '%'; }
  function sdb(x) { var r = Math.round(x * 10) / 10; return (r >= 0 ? '+' : '−') + Math.abs(r).toFixed(1); }
  function clock(sec) { sec = Math.max(0, Math.round(sec || 0)); return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'); }
  function span(t0, t1) { return clock(t0) + '–' + clock(t1); }
  function cap(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }
  function andList(a) { return a.length <= 1 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1]; }
  function levelOf(c) { return c >= 0.75 ? 'high' : c >= 0.5 ? 'medium' : 'low'; }
  var LEVEL_ZH = { high: '高', medium: '中', low: '低' };
  var SOURCE_ZH = { 'vocal-stem': '人声轨', 'accomp-stem': '伴奏轨', mix: '整曲', model: '声音类别模型', user: '你选的' };

  /**
   * 参照人群：87 个片段的真人声轨上，各项读数的 10 / 25 / 50 / 75 / 90 分位。
   * “比一般更……”都是和这组数比，不是凭感觉定的门槛。样本是欧美流行、摇滚为主的 19 首歌，偏小，只当粗略的参照。
   */
  var REF = {
    hnr: [14.7, 17.1, 20.2, 24.4, 27.2],          // 谐波比噪声高多少 dB
    h1h2: [-5.8, -1.3, 0.5, 2.7, 6.1],            // 基频比二次谐波高多少 dB
    tilt: [-25.2, -19.1, -13.4, -9.5, -6.1],      // 2.5–5 kHz 比 150–800 Hz 低多少 dB
    vibShare: [0, 0.07, 0.2, 0.34, 0.52],         // 长音里带颤音的时间占比
    sibRate: [0.03, 0.1, 0.22, 0.4, 0.57],        // 每唱 1 秒有几个齿音
    width: [-19.3, -14.9, -10.8, -7.1, -2.5],     // 人声轨的侧声道比中间低多少 dB
    rt60: [0.15, 0.44, 0.74, 1.26, 2.23],         // 句尾衰减 60 dB 要几秒（由 −5 到 −25 dB 的斜率外推）
    slides: [0, 0.88, 1.85, 3.43, 4.47],          // 每唱 10 秒有几次滑音
    scoops: [0, 0.59, 1.05, 1.83, 2.53],
    breathShare: [0, 0, 0.07, 0.2, 0.36]
  };

  /**
   * 各类测量在分离出来的人声轨上的可靠程度（基础置信度），按这首歌的分离质量分三档。
   * 依据是标定里“真人声轨 vs 分离人声轨”的吻合度（秩相关 / 误差的 80 分位）：
   *   唱了多少、何时进 0.97；声像宽度 0.97；高频倾斜 0.95；谐噪比 0.84；滑音次数 0.87；颤音占比 0.78；
   *   基频与二次谐波之差 0.78；齿音频率 0.82；最高音 0.74（差的三分之一里 80 分位误差 2.7 个半音）；
   *   最低音 0.74 但常差一个八度；句尾衰减时间 0.60；第二条音高（和声）0.45；回声 0.12（不报）。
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
    'Brass instrument': ['brass', '铜管'], Harmonica: ['harmonica', '口琴'], 'Wind chime': ['wind chimes', '风铃'], 'Scratching (performance technique)': ['turntable scratching', '搓碟']
  };
  var GENRE_WORD = {
    'Pop music': 'pop', 'Hip hop music': 'hip hop', 'Rock music': 'rock', 'Heavy metal': 'heavy metal', 'Punk rock': 'punk rock', Grunge: 'grunge', 'Progressive rock': 'progressive rock',
    'Rock and roll': 'rock and roll', 'Psychedelic rock': 'psychedelic rock', 'Rhythm and blues': 'R&B', 'Soul music': 'soul', Reggae: 'reggae', Country: 'country', 'Swing music': 'swing',
    Bluegrass: 'bluegrass', Funk: 'funk', 'Folk music': 'folk', Jazz: 'jazz', Disco: 'disco', 'Classical music': 'classical', Opera: 'opera', 'Electronic music': 'electronic', 'House music': 'house',
    Techno: 'techno', Dubstep: 'dubstep', 'Drum and bass': 'drum and bass', Electronica: 'electronica', 'Electronic dance music': 'EDM', 'Ambient music': 'ambient', 'Trance music': 'trance',
    'Music of Latin America': 'latin', 'Salsa music': 'salsa', Flamenco: 'flamenco', Blues: 'blues', 'New-age music': 'new age', 'Gospel music': 'gospel', Ska: 'ska', 'Independent music': 'indie',
    'Soundtrack music': 'soundtrack', Lullaby: 'lullaby'
  };

  // ---------- 小工具 ----------

  function make(o) {
    var c = clamp(o.confidence == null ? 0.6 : o.confidence, 0, 1);
    return {
      id: o.id, area: o.area, topic: o.topic, claim: o.claim, tag: o.tag || null, evidence: o.evidence || [], measures: o.measures || {},
      confidence: r2(c), level: levelOf(c), source: o.source || 'mix', caveats: o.caveats || [], detail: o.detail || '',
      slot: o.slot || null, group: o.group || o.area, pri: o.pri == null ? 50 : o.pri, short: !!o.short, entry: o.entry || null, item: o.item || null
    };
  }
  function ev(t0, t1, zh, en) { return { t0: r1(Math.max(0, t0)), t1: r1(Math.max(t0 + 0.5, t1)), zh: zh, en: en || '' }; }

  /** 段落名：同名的段落加序号（verse 2 / 主歌 2） */
  function sectionNames(ctx) {
    var secs = ctx.F.secs, total = {}, seen = {};
    secs.forEach(function (s) { total[s.role] = (total[s.role] || 0) + 1; });
    return secs.map(function (s) {
      seen[s.role] = (seen[s.role] || 0) + 1;
      var k = total[s.role] > 1 ? ' ' + seen[s.role] : '';
      return { en: ctx.roleEn(s.role) + k, zh: ctx.roleZh(s.role) + k };
    });
  }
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
    if (item.isTempo) return F.reliable && !F.free ? 0.9 : 0.5;
    if (item.isKey) return d.key.clarity >= 0.65 ? 0.85 : d.key.clarity >= 0.55 ? 0.7 : 0.5;
    if (item.group === 'genre') return item.pri >= 100 ? 0.6 : 0.5;
    if (item.group === 'tempo') return F.reliable ? 0.8 : 0.5;
    if (item.group === 'harmony') return d.key.clarity >= 0.6 ? 0.7 : 0.55;
    if (item.slot === 'drums' || item.group === 'rhythm') return check.drums;
    if (item.group === 'instrument') return /置信度 0\.(4|5|60|61|62|63|64)/.test(item.why || '') ? 0.45 : 0.65;
    if (item.group === 'melody') return ctx.mode === 'stems' ? 0.6 : 0.5;
    if (item.group === 'vocal') return 0.5;
    if (item.group === 'arrange' || item.group === 'form') return 0.75;
    if (item.group === 'space') return 0.6;
    return 0.6;
  }

  // 几条常见的编曲描述词，写成带数字的整句（其余的直接用描述词本身）
  function legacyClaim(item, ctx) {
    var F = ctx.F, en = item.en, hook = /drop/.test(en) ? 'drop' : 'chorus', hz = hook === 'drop' ? 'Drop' : '副歌';
    if (/^(big chorus lift|hard-hitting drop)$/.test(en) && F.lift != null) {
      return { en: 'The ' + hook + ' is ' + n1(F.lift) + ' dB louder than the verses.', zh: hz + '比主歌响 ' + n1(F.lift) + ' dB。' };
    }
    return { en: cap(en) + '.', zh: item.zh + '。' };
  }

  function fromLegacy(item, i, ctx, check) {
    var c = legacyConfidence(item, ctx, check), caveats = [];
    var isDrum = item.slot === 'drums' || item.group === 'rhythm';
    if (isDrum && check.drumNote) caveats.push(check.drumNote);
    if ((item.group === 'melody' || (item.group === 'vocal' && !item.user)) && ctx.mode !== 'stems') {
      caveats.push('没有分离：这是整曲里最突出的那条旋律线，可能跟到了乐器');
    }
    return make({
      id: 'mix.' + (item.group || 'x') + '.' + i, area: item.user ? 'vocal' : LEGACY_AREA[item.group] || 'global', topic: item.user ? '人声（手动确认）' : LEGACY_TOPIC[item.group] || '其他',
      claim: legacyClaim(item, ctx), tag: { en: item.en, zh: item.zh }, evidence: item.user ? [] : legacyEvidence(item, ctx), detail: item.why || '',
      confidence: c, source: item.user ? 'user' : 'mix', caveats: caveats, slot: item.slot, group: item.group, pri: item.pri, short: item.short, item: item
    });
  }

  // ---------- 2. 鼓：整曲的鼓型和伴奏轨、声音类别模型互相核对 ----------

  /**
   * 现有分析把鼓活跃度过 0.35 的段落都算“有鼓”，钢琴的起音也可能过这条线。这里再看两样：
   *   - 声音类别模型在这些段落的时间窗里有没有听出鼓 / 镲
   *   - 各段的鼓活跃度相对全曲最高的那一段有多少（不到六成的只算“轻”）
   */
  function drumCheck(ctx) {
    var F = ctx.F, S = ctx.S, out = { drums: 0.75, drumNote: '', probe: null, full: [], light: [], entry: null };
    if (!F.drums) return out;
    var secs = F.secs, top = Math.max.apply(null, secs.map(function (s) { return s.drums || 0; }));
    secs.forEach(function (s, i) {
      if (s.drums >= Math.max(0.35, 0.6 * top)) out.full.push(i);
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

  function rhythmFindings(ctx, check, names, list) {
    var F = ctx.F, S = ctx.S, secs = F.secs;
    if (!F.drums) return;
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
          en: 'The drum pattern reaches full strength at ' + clock(e.start) + ' (' + names[check.entry].en + '); earlier sections carry only light percussive activity.',
          zh: '鼓型在 ' + clock(e.start) + '（' + names[check.entry].zh + '）才满起来，之前的段落只有很轻的打击成分。'
        },
        tag: { en: 'full drums enter at ' + clock(e.start), zh: clock(e.start) + ' 鼓才满起来' },
        evidence: [ev(e.start, e.end, names[check.entry].zh + '：鼓活跃度 ' + n2(e.drums), names[check.entry].en)].concat(before.slice(-1).map(function (s) { return ev(s.start, s.end, '之前一段：鼓活跃度 ' + n2(s.drums)); })),
        measures: { activity: r2(e.drums), before: r2(topBefore) }, confidence: Math.min(0.7, check.drums), source: 'mix', slot: 'arrange', group: 'arrange', pri: 40,
        entry: { t: e.start, en: 'full drums', zh: '鼓满起来' }
      }));
    }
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

  function vocalFindings(ctx, names, list) {
    var S = ctx.S, F = ctx.F, V = S.voice, secs = F.secs, tier = tierOf(S), cav = tierCaveat(S), note = ctx.note, noteZh = ctx.noteZh;
    var sung = V.activity.sung, dur = F.f.duration, some = enough(sung, 30, 0.6);
    var rel = function (k) { return REL[k][tier] * some; };
    var src = 'vocal-stem';

    // 3.1 在不在、何时进、哪些段没有人声
    var quiet = [];
    secs.forEach(function (s, i) { if (S.levels[i] && S.levels[i].sung < 0.05 && s.end - s.start >= 6) quiet.push(i); });
    var gapEn = quiet.map(function (i) { return names[i].en + ' (' + span(secs[i].start, secs[i].end) + ')'; }), gapZh = quiet.map(function (i) { return names[i].zh + '（' + span(secs[i].start, secs[i].end) + '）'; });
    list.push(make({
      id: 'vocal.presence', area: 'vocal', topic: '人声出现的位置',
      claim: {
        en: 'The vocal enters at ' + clock(V.activity.first) + ' and sings for ' + n0(sung) + ' s (' + pct(V.activity.share) + ' of the track)' + (gapEn.length ? '; no singing in the ' + andList(gapEn.slice(0, 3)) : '') + '.',
        zh: '人声在 ' + clock(V.activity.first) + ' 进来，一共唱了 ' + n0(sung) + ' 秒（占全曲 ' + pct(V.activity.share) + '）' + (gapZh.length ? '；' + gapZh.slice(0, 3).join('、') + '没有人声' : '') + '。'
      },
      evidence: [ev(V.activity.first, V.activity.first + 8, '第一句'), ev(Math.max(0, V.activity.last - 8), V.activity.last, '最后一句')].concat(quiet.slice(0, 2).map(function (i) { return ev(secs[i].start, secs[i].end, names[i].zh + '：没有人声'); })),
      measures: { firstSec: V.activity.first, lastSec: V.activity.last, sungSec: sung, share: V.activity.share, phrases: V.activity.phrases.length },
      confidence: REL.presence[tier], source: src, caveats: cav, entry: { t: V.activity.first, en: 'vocal', zh: '人声' }
    }));

    // 3.2 男声 / 女声（音区 + 声音类别模型；你手动选了就以你选的为准）
    var vt = vocalType(S);
    if (vt.type) {
      var user = ctx.opts && ctx.opts.vocal, agree = !user || user === vt.type || user === 'duet';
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
          en: 'The line climbs in the ' + names[topI].en + ' (' + span(ts.start, ts.end) + '), centred on ' + note(by[topI].median) + ', ' + n0(by[topI].median - R.median) + ' semitones above its overall centre.',
          zh: names[topI].zh + '（' + span(ts.start, ts.end) + '）的音区明显抬高，中心在 ' + noteZh(by[topI].median) + '，比全曲中心高 ' + n0(by[topI].median - R.median) + ' 个半音。'
        },
        tag: { en: 'vocal climbs to around ' + note(by[topI].median) + ' at ' + clock(ts.start), zh: clock(ts.start) + ' 起人声抬到 ' + noteZh(by[topI].median) + ' 一带' },
        evidence: [ev(ts.start, ts.end, names[topI].zh + '：中心 ' + noteZh(by[topI].median) + '，' + noteZh(by[topI].lo) + '–' + noteZh(by[topI].hi))],
        measures: { sectionMedian: by[topI].median, overallMedian: R.median }, confidence: rel('rangeMain'), source: src, caveats: cav, slot: 'vocal', group: 'vocal', pri: 46
      }));
    }

    // 3.5 音色质感
    var Tm = V.timbre;
    if (Tm && Tm.frames >= 60) {
      var wh = where(Tm.h1h2, REF.h1h2), wn = where(Tm.hnr, REF.hnr), wt = where(Tm.tilt, REF.tilt), en = [], zh = [], tag = null;
      if (wh === 4) { en.push('the fundamental dominates (' + n0(Tm.h1h2) + ' dB above the second harmonic; typical ' + n1(REF.h1h2[2]) + ')'); zh.push('基频压过泛音（比二次谐波高 ' + n0(Tm.h1h2) + ' dB，一般只有 ' + n1(REF.h1h2[2]) + '）'); }
      if (wh === 0) { en.push('upper harmonics are strong (second harmonic ' + n0(-Tm.h1h2) + ' dB above the fundamental)'); zh.push('泛音很强（二次谐波比基频高 ' + n0(-Tm.h1h2) + ' dB）'); }
      if (wt <= 1) { en.push('little energy above 2.5 kHz (' + n0(-Tm.tilt) + ' dB below the body; typical ' + n0(-REF.tilt[2]) + ')'); zh.push('2.5 kHz 以上很少（比 150–800 Hz 低 ' + n0(-Tm.tilt) + ' dB，一般低 ' + n0(-REF.tilt[2]) + '）'); }
      if (wt >= 3) { en.push('a forward upper-mid edge (2.5–5 kHz only ' + n0(-Tm.tilt) + ' dB below the body; typical ' + n0(-REF.tilt[2]) + ')'); zh.push('2.5–5 kHz 很靠前（只比 150–800 Hz 低 ' + n0(-Tm.tilt) + ' dB，一般低 ' + n0(-REF.tilt[2]) + '）'); }
      if (wn >= 3) { en.push('a clean, steady tone (harmonics ' + n0(Tm.hnr) + ' dB above the noise)'); zh.push('音很干净（谐波比噪声高 ' + n0(Tm.hnr) + ' dB）'); }
      if (wn <= 1) { en.push('a noisy component in the tone (harmonics only ' + n0(Tm.hnr) + ' dB above the noise; typical ' + n0(REF.hnr[2]) + ')'); zh.push('音里带噪声成分（谐波只比噪声高 ' + n0(Tm.hnr) + ' dB，一般 ' + n0(REF.hnr[2]) + '）'); }
      if (wh >= 3 && wt <= 1) tag = { en: 'soft, hushed vocal tone', zh: '轻柔、收着的嗓音' };
      else if (wn <= 1 && wh >= 3) tag = { en: 'breathy vocals', zh: '带气声的嗓音' };
      else if (wn <= 1 && wh <= 2) tag = { en: 'raspy, gritty vocals', zh: '带沙哑颗粒的嗓音' };
      else if (wt >= 3 && wh <= 1) tag = { en: 'bright, forward vocals', zh: '明亮靠前的嗓音' };
      else if (wn >= 3) tag = { en: 'clear, pure vocal tone', zh: '干净纯净的嗓音' };
      var hl = Tm.high && Tm.low && Tm.high.frames >= 30 && Tm.low.frames >= 30 ? Tm.high.h1h2 - Tm.low.h1h2 : null;
      if (hl != null && hl >= 6) { en.push('the upper register turns lighter (fundamental ' + n0(hl) + ' dB more dominant than in the low register)'); zh.push('高音区换成更轻的发声（基频比低音区更突出 ' + n0(hl) + ' dB）'); }
      if (en.length) {
        list.push(make({
          id: 'vocal.tone', area: 'vocal', topic: '音色质感', claim: { en: 'Tone: ' + en.join('; ') + '.', zh: '音色：' + zh.join('；') + '。' }, tag: tag,
          evidence: (V.vibrato.examples || []).slice(0, 1).map(function (x) { return ev(x.t0, x.t1, '一个稳住的长音'); }).concat([ev(V.activity.first, V.activity.first + 8, '第一句')]),
          measures: { h1h2Db: Tm.h1h2, hnrDb: Tm.hnr, tiltDb: Tm.tilt, airDb: Tm.air, frames: Tm.frames, highVsLowH1h2: hl == null ? '—' : r1(hl) },
          confidence: rel('tone') * enough(Tm.frames, 400, 0.7), source: src, caveats: cav, slot: 'vocal', group: 'vocal', pri: 62, short: true,
          detail: '在 ' + Tm.frames + ' 帧稳住的音上量频谱，和 87 段真人声的分布比'
        }));
      }
    }

    // 3.6 气声与咬字
    var Dc = V.diction, cls = (S.classes && S.classes.vocal) || [], hum = null;
    cls.forEach(function (c) { if (c.name === 'Humming') hum = c; });
    if (Dc) {
      var ws = where(Dc.sibRate, REF.sibRate), humming = hum && hum.peak >= 0.5 && hum.over >= 2;
      var dn = [], dz = [], dtag = null, dev = [];
      if (humming) {
        dn.push('parts of the vocal are hummed or wordless (the sound-class model hears humming in ' + hum.over + ' of ' + hum.windows + ' sung windows, strongest at ' + clock(hum.peakAt) + ')');
        dz.push('有成段的哼唱或无词吟唱（声音类别模型在 ' + hum.windows + ' 个有人声的时间窗里有 ' + hum.over + ' 个听出哼唱，最明显在 ' + clock(hum.peakAt) + '）');
        dev.push(ev(hum.peakAt, hum.peakAt + 10, '模型听出哼唱（' + n2(hum.peak) + '）'));
        dtag = { en: 'hummed, wordless vocal passages', zh: '成段的哼唱 / 无词吟唱' };
      }
      if (ws <= 1) { dn.push('sibilant consonants are rare (' + n2(Dc.sibRate) + ' per second of singing; typical ' + n2(REF.sibRate[2]) + ')'); dz.push('齿音很少（每唱 1 秒 ' + n2(Dc.sibRate) + ' 个，一般 ' + n2(REF.sibRate[2]) + '）'); if (!dtag) dtag = { en: 'soft consonants, legato delivery', zh: '咬字轻、连着唱' }; }
      if (ws >= 3) { dn.push('crisp, frequent sibilants (' + n2(Dc.sibRate) + ' per second of singing; typical ' + n2(REF.sibRate[2]) + ')'); dz.push('齿音清楚而且多（每唱 1 秒 ' + n2(Dc.sibRate) + ' 个，一般 ' + n2(REF.sibRate[2]) + '）'); dtag = { en: 'crisp, articulate diction', zh: '咬字清楚利落' }; }
      var br = Dc.breaths || [];
      if (br.length >= 4 && Dc.breathShare >= REF.breathShare[3]) {
        dn.push('audible breaths before ' + br.length + ' phrases'); dz.push(br.length + ' 个乐句前听得见换气');
        br.slice(0, 2).forEach(function (b) { dev.push(ev(Math.max(0, b.t0 - 0.5), b.t1 + 2, '换气声')); });
      }
      (Dc.sibilants || []).slice(0, ws >= 3 ? 2 : 0).forEach(function (s) { dev.push(ev(Math.max(0, s.t - 1), s.t + 2, '齿音')); });
      if (dn.length) {
        list.push(make({
          id: 'vocal.diction', area: 'vocal', topic: '气声与咬字', claim: { en: 'Delivery: ' + dn.join('; ') + '.', zh: '唱法：' + dz.join('；') + '。' }, tag: dtag,
          evidence: dev.length ? dev : [ev(V.activity.first, V.activity.first + 8, '第一句')],
          measures: { sibilantsPerSec: Dc.sibRate, sibilants: (Dc.sibilants || []).length, breaths: br.length, hummingPeak: hum ? hum.peak : 0, hummingWindows: hum ? hum.over : 0, strayHissPerSec: Dc.farRate == null ? '—' : Dc.farRate },
          confidence: rel('diction') * (humming && ws > 1 ? 0.85 : 1), source: humming ? 'model' : src, slot: 'vocal', group: 'vocal', pri: 60, short: true,
          caveats: cav.concat(Dc.farRate != null && Dc.farRate > 0.15 ? ['离人声很远的地方也有类似的高频短声（每秒 ' + n2(Dc.farRate) + ' 个）：多半是漏进人声轨的镲，齿音数偏多'] : [])
        }));
      }
    }

    // 3.7 颤音
    var Vb = V.vibrato;
    if (Vb && Vb.held >= 4) {
      var wv = where(Vb.share, REF.vibShare), vc, vtag;
      if (Vb.share < 0.07) {
        vc = { en: 'Held notes stay straight: vibrato on only ' + pct(Vb.share) + ' of ' + n0(Vb.held) + ' s of long notes.', zh: '长音基本是直的：' + n0(Vb.held) + ' 秒的长音里只有 ' + pct(Vb.share) + ' 带颤音。' };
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
        evidence: (Vb.examples || []).slice(0, 3).map(function (x) { return ev(x.t0, x.t1, noteZh(x.midi) + '：' + n1(x.rate) + ' Hz、±' + x.extent + ' 音分'); }),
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
    var W = V.width, H = V.harmony;
    if (W && W.overall != null) {
      var ww = where(W.overall, REF.width), ln, lz, ltag = null;
      if (ww >= 3) {
        ln = 'The vocal is wide (side only ' + n0(-W.overall) + ' dB below the centre; typical ' + n0(-REF.width[2]) + '): doubled or stacked takes, or a wide stereo effect.';
        lz = '人声铺得很开（侧声道只比中间低 ' + n0(-W.overall) + ' dB，一般低 ' + n0(-REF.width[2]) + '）：有叠唱 / 和声，或者加了很宽的立体声效果。';
        ltag = { en: 'wide, layered vocals', zh: '铺开的叠唱人声' };
      } else if (ww <= 1) {
        ln = 'A single voice held in the centre (side ' + n0(-W.overall) + ' dB below the centre; typical ' + n0(-REF.width[2]) + ').';
        lz = '单独一条人声收在正中（侧声道比中间低 ' + n0(-W.overall) + ' dB，一般低 ' + n0(-REF.width[2]) + '）。';
        ltag = { en: 'single centred lead vocal', zh: '居中的单人主唱' };
      } else {
        ln = 'One lead voice with ordinary stereo spread (side ' + n0(-W.overall) + ' dB below the centre), no sign of wide stacking.';
        lz = '一条主唱、声像宽度普通（侧声道比中间低 ' + n0(-W.overall) + ' dB），没有铺开叠唱的迹象。';
      }
      // 哪一段明显更宽（比全曲宽 4 dB 以上）
      var wideI = -1;
      (W.bySection || []).forEach(function (w, i) { if (w != null && S.levels[i] && S.levels[i].sung >= 0.2 && w - W.overall >= 4 && (wideI < 0 || w > W.bySection[wideI])) wideI = i; });
      var lev = [ev(V.activity.first, V.activity.first + 8, '第一句：全曲侧声道比中间低 ' + n0(-W.overall) + ' dB')];
      if (wideI >= 0) {
        ln += ' It widens in the ' + names[wideI].en + ' (' + span(secs[wideI].start, secs[wideI].end) + ', ' + n0(-W.bySection[wideI]) + ' dB).';
        lz += names[wideI].zh + '（' + span(secs[wideI].start, secs[wideI].end) + '）明显更宽（' + n0(-W.bySection[wideI]) + ' dB）。';
        lev.push(ev(secs[wideI].start, secs[wideI].end, names[wideI].zh + '：侧声道比中间低 ' + n0(-W.bySection[wideI]) + ' dB'));
        if (!ltag) ltag = { en: 'vocal widens with layers at ' + clock(secs[wideI].start), zh: clock(secs[wideI].start) + ' 起人声加层变宽' };
      }
      list.push(make({
        id: 'vocal.layers', area: 'vocal', topic: '和声与叠唱', claim: { en: ln, zh: lz }, tag: ltag, evidence: lev,
        measures: { sideVsMidDb: W.overall, secondPitchShare: H ? H.share : '—', heldNotesChecked: H ? H.notes : '—' },
        confidence: rel('width'), source: src, caveats: cav, slot: 'vocal', group: 'vocal', pri: 44
      }));
    }
    if (H && H.notes >= 8) {
      var hs = H.share >= 0.25;
      list.push(make({
        id: 'vocal.harmony', area: 'vocal', topic: '和声与叠唱',
        claim: hs
          ? { en: 'A second pitch line shows up on ' + pct(H.share) + ' of held notes (harmony vocal).', zh: '有 ' + pct(H.share) + ' 的长音上能找到第二条音高（和声声部）。' }
          : { en: 'No harmony line found on held notes (' + pct(H.share) + ' of ' + H.notes + ').', zh: '长音上没有找到第二条音高（' + H.notes + ' 个里 ' + pct(H.share) + '）。' },
        evidence: (H.examples || []).slice(0, 2).map(function (x) { return ev(x.t0, x.t1, '第二条音高在 ' + (x.interval > 0 ? '上方 ' : '下方 ') + n1(Math.abs(x.interval)) + ' 个半音'); }),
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
        confidence: REL.tail[tier] * enough(Tl.rtCount, 8, 0.7) * (Tl.rtSpread != null && Tl.rtSpread > Tl.rt60 ? 0.8 : 1), source: src, slot: 'vocal', group: 'vocal', pri: 42,
        caveats: cav.concat(['句尾常被下一句或伴奏盖住，这是由 −5 到 −25 dB 的一段斜率外推的；回声 / 延迟的检测不可靠，没有下结论'])
      }));
    }
  }

  // ---------- 4. 编曲：乐器、进出、背景层（伴奏轨 + 声音类别模型） ----------

  function instrumentConfidence(x, bleed) {
    var base = x.strong >= 2 || x.clear >= 4 ? 0.85 : x.clear >= 2 || x.strong >= 1 ? 0.65 : 0.45;
    var cap_ = x.auc >= 0.92 ? 0.85 : x.auc >= 0.85 ? 0.7 : 0.55;
    return Math.min(base, cap_) * (bleed ? 0.9 : 1);
  }

  function arrangementFindings(ctx, names, list) {
    var S = ctx.S, F = ctx.F, I = S.instruments, secs = F.secs, dur = F.f.duration;
    if (!I) return;
    var bleed = !!(S.crosstalk && S.crosstalk.voiceInAccomp && S.crosstalk.voiceInAccomp.share > 0.5);
    var q = I.qualifiers, legacyLayer = function (id) { return (F.layers || []).some(function (L) { return L.id === id && L.sure; }); };
    var found = [];
    function add(id, en, zh, x, extraMeasures, weak) {
      var c = instrumentConfidence(x, bleed) * (weak || 1), all = x.coverage >= 0.8;
      var sp = x.spans.slice(0, 4), first = sp[0], si = sectionAt(secs, first.t0 + 0.5);
      var whereEn = all ? 'throughout' : 'at ' + sp.map(function (s) { return span(s.t0, s.t1); }).join(', ');
      var whereZh = all ? '全曲都在' : '出现在 ' + sp.map(function (s) { return span(s.t0, s.t1); }).join('、');
      var only = !all && x.spans.length === 1 && si >= 0 && first.t1 <= secs[si].end + 3;
      var roleTag = only && secs[si].role === 'intro' ? [' intro', '前奏的'] : only && secs[si].role === 'outro' ? [' outro', '尾奏的'] : ['', ''];
      found.push({ id: id, t: first.t0, en: en, zh: zh });
      list.push(make({
        id: 'inst.' + id, area: 'arrangement', topic: '乐器构成与进出',
        claim: { en: cap(en) + ' ' + whereEn + ' (' + x.clear + ' of ' + x.windows + ' windows).', zh: zh + whereZh + '（' + x.windows + ' 个时间窗里 ' + x.clear + ' 个听出）。' },
        tag: { en: en + roleTag[0], zh: roleTag[1] + zh },
        evidence: sp.map(function (s) { return ev(s.t0, s.t1, zh + '（' + (s.peak >= 3 ? '很明确' : '明确') + '，' + s.windows + ' 个窗）'); }),
        measures: Object.assign({ windowsClear: x.clear, windowsStrong: x.strong, windowsTotal: x.windows, coverage: x.coverage, classAuc: x.auc }, extraMeasures || {}),
        confidence: c, source: 'model', slot: 'instrument', group: 'instrument', pri: all ? 66 : 60 - Math.min(10, found.length), short: c >= 0.75 && found.length <= 2,
        caveats: (x.auc < 0.85 ? ['这一类乐器模型本身认得不准（测试集 AUC ' + n2(x.auc) + '）'] : []).concat(bleed ? ['伴奏轨里还漏着人声，可能影响判断'] : []),
        detail: '伴奏轨每 10 秒一窗（步长 ' + n0(I.hop) + ' 秒）过声音类别模型；过“误报 5%”那条线算听出',
        entry: all ? null : { t: first.t0, en: en, zh: zh }
      }));
    }
    var by = I.byId, has = function (id) { return by[id] && by[id].spans.length > 0; };
    // 键盘
    if (has('piano')) {
      var ep = q.piano['Electric piano'] >= 0.1 && q.piano['Electric piano'] > q.piano.Piano;
      add('piano', ep ? 'electric piano' : 'piano', ep ? '电钢琴' : '钢琴', by.piano, { electricPianoProb: q.piano['Electric piano'], pianoProb: q.piano.Piano });
    }
    if (has('organ')) add('organ', 'organ', '风琴', by.organ);
    if (has('synthesizer')) {
      var pad = legacyLayer('pad');
      add('synthesizer', pad ? 'synth pad' : 'synthesizer', pad ? '合成器铺底' : '合成器', by.synthesizer);
    }
    // 吉他
    if (has('guitar')) {
      var eg = q.guitar['Electric guitar'], ag = q.guitar['Acoustic guitar'], dist = legacyLayer('distorted_guitar');
      var gen = dist ? 'distorted electric guitar' : eg >= 0.05 && eg >= 2 * ag ? 'electric guitar' : ag >= 0.05 && ag >= 2 * eg ? 'acoustic guitar' : 'guitar';
      var gzh = dist ? '失真电吉他' : gen === 'electric guitar' ? '电吉他' : gen === 'acoustic guitar' ? '木吉他' : '吉他';
      add('guitar', gen, gzh, by.guitar, { electricGuitarProb: eg, acousticGuitarProb: ag });
    }
    // 弓弦：大提琴和小提琴都听出来就并成一条
    if (has('cello') && has('violin')) {
      var c1 = by.cello, v1 = by.violin, merged = c1.spans.concat(v1.spans).sort(function (a, b) { return a.t0 - b.t0; }), cov = 0;
      merged.forEach(function (s) { cov += s.t1 - s.t0; });
      add('strings', 'bowed strings', '弓弦乐', { strong: c1.strong + v1.strong, clear: c1.clear + v1.clear, windows: c1.windows, auc: Math.max(c1.auc, v1.auc), coverage: r2(Math.min(1, cov / dur)), spans: merged },
        { celloWindows: c1.clear, violinWindows: v1.clear });
    } else if (has('cello')) add('cello', 'cello', '大提琴', by.cello);
    else if (has('violin')) add('violin', 'violin', '小提琴', by.violin);
    ['saxophone', 'trumpet', 'trombone', 'flute', 'clarinet', 'accordion', 'mallet_percussion', 'banjo', 'mandolin', 'ukulele'].forEach(function (id) {
      if (has(id)) add(id, INST[id][0], INST[id][1], by[id]);
    });
    // 贝斯：模型这一类认得一般，只在现有分析没给出贝斯类型时补一条
    if (has('bass') && !(F.tbass && F.tbass.kind && F.tbass.kind !== 'none')) add('bass', 'bass', '贝斯', by.bass);
    // 不在 20 类里的几样：只看模型的原始类别，没有标定过 → 最多低置信度
    (I.extras || []).forEach(function (x) {
      var w = EXTRA[x.name];
      if (!w) return;
      var sp = x.spans.slice(0, 3), c = x.peak >= 0.3 && x.spans.some(function (s) { return s.clear >= 2; }) ? 0.55 : 0.4;
      list.push(make({
        id: 'bg.' + x.name.toLowerCase().replace(/[^a-z]+/g, '-'), area: 'background', topic: '背景音层次',
        claim: { en: cap(w[0]) + ' at ' + sp.map(function (s) { return span(s.t0, s.t1); }).join(', ') + ' (model probability up to ' + n2(x.peak) + ').', zh: w[1] + '出现在 ' + sp.map(function (s) { return span(s.t0, s.t1); }).join('、') + '（模型概率最高 ' + n2(x.peak) + '）。' },
        tag: { en: w[0], zh: w[1] }, evidence: sp.map(function (s) { return ev(s.t0, s.t1, w[1]); }), measures: { peakProb: x.peak, spans: x.spans.length },
        confidence: c, source: 'model', slot: 'instrument', group: 'instrument', pri: 36, caveats: ['只有声音类别模型的原始类别作依据，这一类没有单独标定过'],
        entry: c >= 0.5 ? { t: sp[0].t0, en: w[0], zh: w[1] } : null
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

  // ---------- 5. 段落动态、两条轨的平衡、整体音色（数字说话） ----------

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

  // ---------- 6. 声音类别模型对曲风的印象（只作参考） ----------

  function genreFindings(ctx, list) {
    var S = ctx.S, g = S && S.classes && S.classes.genre;
    if (!g || !g.length || g[0].mean < 0.1) return;
    var top = g.filter(function (x) { return x.mean >= 0.1 && GENRE_WORD[x.name]; }).slice(0, 2);
    if (!top.length) return;
    var strong = top[0].mean >= 0.3, primary = String(ctx.F.primary && ctx.F.primary.en || '').toLowerCase();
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

  // ---------- 7. 汇总 ----------

  /**
   * @param {object} ctx
   *   F, res      prompt.features(res) 和 deepListen 的结果（res.stems 是分轨分析，可能没有；res.separation 说明为什么没有）
   *   items       现有流程给出的候选描述词（顺序就是同一格里的先后）
   *   groove      {en, zh} 律动那一句
   *   opts        {vocal, voiceDetails}
   *   note/noteZh MIDI → 音名；roleEn/roleZh 段落名
   */
  function build(ctx) {
    var res = ctx.res, S = res.stems || null, F = ctx.F;
    ctx.S = S;
    ctx.mode = S ? 'stems' : 'mix';
    var names = sectionNames(ctx), list = [], check = drumCheck(ctx);
    var voiced = !!(S && S.voice);
    // 现有的候选描述词：去掉情绪词、泛化的混音形容词；有人声轨的读数时，去掉整曲旋律线上的音域 / 颤音 / 滑音
    var kept = ctx.items.filter(function (it) {
      if (it.group === 'mood' || it.slot === 'mood') return false;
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
        tag: ctx.opts && ctx.opts.vocal ? null : { en: 'instrumental', zh: '纯音乐' }, evidence: [ev(0, F.f.duration, '全曲')], measures: { sungSec: S.vocal.sung, share: S.vocal.share },
        confidence: 0.7, source: 'vocal-stem', slot: 'vocal', group: 'vocal', pri: 92, short: true
      }));
    }
    if (S) { arrangementFindings(ctx, names, list); genreFindings(ctx, list); }
    dynamicsFindings(ctx, names, list);

    // 整曲模式：哪些结论因此变弱，写明白
    var notes = [], sep = res.separation || null;
    if (!S) {
      notes.push((sep && sep.message ? sep.message : '这一首没有做人声 / 伴奏分离') + ' 下面的结论全部来自整曲，没有分轨：');
      notes.push('人声的音域、颤音、滑音：是整曲里最突出的那条旋律线上的读数，可能跟到了乐器，置信度下调；');
      notes.push('人声的音色、气声、咬字、叠唱、混响：没有干净的人声可量，不写；');
      notes.push('乐器构成和各段的进出：只有基于频谱规则的粗判，没有声音类别模型的时间线；');
      notes.push('鼓的质感（闷 / 亮、有没有踩镲）：不写。速度、调、和弦、鼓型、段落和响度不受影响。');
      list.forEach(function (z) {
        if (z.source !== 'mix' || !z.item) return;
        if (z.group === 'melody' || (z.group === 'vocal' && !z.item.user) || z.group === 'instrument') { z.confidence = r2(z.confidence * 0.85); z.level = levelOf(z.confidence); }
      });
    } else {
      var q = S.quality;
      if (q.sdr != null) notes.push('已在浏览器里分离出人声和伴奏。估计分离质量 ' + n1(q.sdr) + ' dB（' + (q.tier === 'good' ? '好' : q.tier === 'fair' ? '一般' : '差') + '）：' +
        '判给人声的能量占 ' + pct(q.vocShare) + '，拿不准的能量占 ' + pct(q.ambShare) + '。');
      var ct = S.crosstalk || {};
      if (ct.voiceInAccomp && ct.voiceInAccomp.clear) notes.push('伴奏轨里还听得出人声的时间窗：' + ct.voiceInAccomp.clear + ' / ' + ct.voiceInAccomp.windows + '。');
      if (ct.vocalFloor) notes.push('人声轨在没人唱的地方还剩 ' + n0(ct.vocalFloor.db) + ' dB（相对唱着的时候）。');
      if (!S.instruments) notes.push('声音类别模型没有跑成：乐器构成只有基于频谱规则的粗判。');
    }
    // 同一格里按置信度稳定排序不是这里的事：顺序交给 prompt.js 的 SLOTS
    return { mode: ctx.mode, findings: list, notes: notes, quality: S ? S.quality : null, names: names };
  }

  /** 结论 → Suno Style 的候选词（低置信度的不进）。现有流程的那几个标志位原样带上 */
  function itemsOf(E) {
    var out = [];
    E.findings.forEach(function (z) {
      if (!z.tag || z.level === 'low') return;
      var o = { en: z.tag.en, zh: z.tag.zh, why: whyOf(z), group: z.group, slot: z.slot || 'arrange', pri: z.pri, short: z.short, fid: z.id };
      if (z.item) ['user', 'lead', 'isTempo', 'isKey', 'voiceField', 'choice', 'detail'].forEach(function (k) { if (z.item[k] !== undefined) o[k] = z.item[k]; });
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
    var times = z.evidence.filter(function (e) { return e.t1 - e.t0 < 200; }).slice(0, 3).map(function (e) { return span(e.t0, e.t1); });
    if (times.length) parts.push('证据：' + times.join('、'));
    parts.push('置信度' + LEVEL_ZH[z.level] + '（' + n2(z.confidence) + '，' + SOURCE_ZH[z.source] + '）');
    return parts.join('；');
  }

  /**
   * 制作人描述：只用中、高置信度的结论。顺序：曲风 / 速度 / 拍号 / 调 → 和声 → 人声 → 编曲（乐器按进来的先后）→ 鼓 → 段落 → 音色与空间。
   * @param {Array} style 已经排好、控过长度的 Style 条目（prompt.js 的 buildPrompts 给的）：标题那一行和各组的短语只用进了 Style 的
   */
  function describe(E, style) {
    var ok = E.findings.filter(function (z) { return z.level !== 'low'; }), byId = {};
    ok.forEach(function (z) { byId[z.id] = z; });
    var inStyle = {};
    (style || []).forEach(function (x) { if (x.fid) inStyle[x.fid] = true; });
    var legacy = function (pred) { return ok.filter(function (z) { return z.item && (!style || inStyle[z.id]) && pred(z); }); };
    var en = [], zh = [];
    // 标题行
    var head = legacy(function (z) { return z.group === 'genre' || z.group === 'tempo' || z.group === 'key'; });
    if (head.length) { en.push(cap(head.map(function (z) { return z.tag.en; }).join(', ')) + '.'); zh.push(head.map(function (z) { return z.tag.zh; }).join('，') + '。'); }
    var harm = legacy(function (z) { return z.group === 'harmony'; });
    if (harm.length) { en.push('Harmony: ' + harm.map(function (z) { return z.tag.en; }).join(', ') + '.'); zh.push('和声：' + harm.map(function (z) { return z.tag.zh; }).join('，') + '。'); }
    // 人声
    var vIds = ['vocal.type', 'vocal.presence', 'vocal.range', 'vocal.register', 'vocal.tone', 'vocal.diction', 'vocal.vibrato', 'vocal.glide', 'vocal.layers', 'vocal.space', 'vocal.none'];
    var ve = [], vz = [];
    var manual = ok.filter(function (z) { return z.source === 'user'; });
    if (manual.length) { ve.push(cap(manual.map(function (z) { return z.tag.en; }).join(', ')) + ' (confirmed by you).'); vz.push(manual.map(function (z) { return z.tag.zh; }).join('、') + '（你确认的）。'); }
    vIds.forEach(function (id) { var z = byId[id]; if (z && !(id === 'vocal.type' && manual.length)) { ve.push(z.claim.en); vz.push(z.claim.zh); } });
    var mel = legacy(function (z) { return (z.group === 'melody' || z.group === 'vocal') && z.source !== 'user'; });
    if (mel.length) { ve.push((byId['vocal.presence'] ? 'Melodic line (from the full mix): ' : 'Lead line: ') + mel.map(function (z) { return z.tag.en; }).join(', ') + '.'); vz.push((byId['vocal.presence'] ? '旋律线（整曲上量的）：' : '主旋律：') + mel.map(function (z) { return z.tag.zh; }).join('，') + '。'); }
    if (ve.length) { en.push('Vocals — ' + ve.join(' ')); zh.push('人声：' + vz.join('')); }
    // 编曲
    var ae = [], az = [];
    if (byId['arr.opening']) { ae.push(byId['arr.opening'].claim.en); az.push(byId['arr.opening'].claim.zh); }
    var entries = ok.filter(function (z) { return z.entry; }).sort(function (a, b) { return a.entry.t - b.entry.t; });
    if (entries.length >= 2) {
      ae.push('Order of entry: ' + entries.map(function (z) { return z.entry.en + ' ' + clock(z.entry.t); }).join(' → ') + '.');
      az.push('进来的先后：' + entries.map(function (z) { return z.entry.zh + ' ' + clock(z.entry.t); }).join(' → ') + '。');
    }
    ok.filter(function (z) { return /^(inst|bg)\./.test(z.id); }).forEach(function (z) { ae.push(z.claim.en); az.push(z.claim.zh); });
    var inst = legacy(function (z) { return z.group === 'instrument'; });
    if (inst.length) { ae.push((ae.length ? 'Also measured on the full mix: ' : 'Instruments: ') + inst.map(function (z) { return z.tag.en; }).join(', ') + '.'); az.push((az.length ? '整曲上还量到：' : '配器：') + inst.map(function (z) { return z.tag.zh; }).join('，') + '。'); }
    if (ae.length) { en.push('Arrangement — ' + ae.join(' ')); zh.push('编曲：' + az.join('')); }
    // 鼓
    var re_ = [], rz_ = [];
    ['rhythm.groove', 'rhythm.sound', 'rhythm.entry'].forEach(function (id) { if (byId[id]) { re_.push(byId[id].claim.en); rz_.push(byId[id].claim.zh); } });
    var said = /^(dembow rhythm|four-on-the-floor kick|trap drums|(?:snare )?backbeat on 2 and 4|syncopated kick on |half-time groove|offbeat open hi-hats|16th-note hi-hats|8th-note hi-hats|sidechain pumping|swung |dense, pounding drums|beatless|rubato, free tempo|no fixed pulse|3\/4 time|4\/4 time)/;
    var rh = legacy(function (z) { return (z.group === 'rhythm' || z.slot === 'drums') && !(byId['rhythm.groove'] && said.test(z.tag.en)); });
    if (rh.length) { re_.push('Details: ' + rh.map(function (z) { return z.tag.en; }).join(', ') + '.'); rz_.push('细节：' + rh.map(function (z) { return z.tag.zh; }).join('，') + '。'); }
    if (re_.length) { en.push('Drums — ' + re_.join(' ')); zh.push('鼓：' + rz_.join('')); }
    // 段落
    var fe = [], fz = [];
    legacy(function (z) { return z.group === 'arrange' || z.group === 'form'; }).forEach(function (z) { fe.push(z.claim.en); fz.push(z.claim.zh); });
    if (byId['form.dynamics']) { fe.push(byId['form.dynamics'].claim.en); fz.push(byId['form.dynamics'].claim.zh); }
    if (fe.length) { en.push('Form — ' + fe.join(' ')); zh.push('段落：' + fz.join('')); }
    // 音色与空间
    var me = [], mz = [];
    ['mix.balance', 'mix.top'].forEach(function (id) { if (byId[id]) { me.push(byId[id].claim.en); mz.push(byId[id].claim.zh); } });
    var mix = legacy(function (z) { return z.group === 'sound' || z.group === 'space'; });
    if (mix.length) { me.push(cap(mix.map(function (z) { return z.tag.en; }).join(', ')) + '.'); mz.push(mix.map(function (z) { return z.tag.zh; }).join('、') + '。'); }
    if (me.length) { en.push('Mix — ' + me.join(' ')); zh.push('混音：' + mz.join('')); }
    return { en: en.join(' '), zh: zh.join('') };
  }

  /** 界面上的依据表：一条结论一行 */
  function rows(E) {
    var order = { global: 0, harmony: 1, vocal: 2, melody: 3, arrangement: 4, background: 5, rhythm: 6, form: 7, mix: 8, space: 9 };
    return E.findings.slice().sort(function (a, b) { return (order[a.area] - order[b.area]) || 0; }).map(function (z) {
      return {
        id: z.id, topic: z.topic, claim: z.claim.zh, claimEn: z.claim.en, tag: z.tag ? z.tag.en : '', tagZh: z.tag ? z.tag.zh : '',
        evidence: z.evidence, measures: z.measures, detail: z.detail, confidence: z.confidence, level: z.level, levelZh: LEVEL_ZH[z.level],
        source: z.source, sourceZh: SOURCE_ZH[z.source], caveats: z.caveats, user: z.source === 'user', inPrompts: !!z.tag && z.level !== 'low'
      };
    });
  }

  var api = { build: build, itemsOf: itemsOf, describe: describe, rows: rows, whyOf: whyOf, REF: REF, REL: REL, GENERIC: GENERIC, levelOf: levelOf, LEVEL_ZH: LEVEL_ZH, SOURCE_ZH: SOURCE_ZH,
    _internals: { vocalType: vocalType, drumCheck: drumCheck, legacyEvidence: legacyEvidence, instrumentConfidence: instrumentConfidence, where: where, make: make } };
  T.evidence = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
