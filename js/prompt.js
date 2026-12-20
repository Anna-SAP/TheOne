/*
 * THE ONE — Song2Prompt 的“写词”部分
 *
 * 输入：细听引擎（listen.js）对一首歌的测量 { f, d }。
 * 输出：
 *   1. 曲风判断（每一条依据都是量到的数）；
 *   2. 描述词：英文标签 + 中文释义 + 依据，拼成 Suno / Udio / Musicful 可以直接粘贴的提示词；
 *      Style 按“曲风 → 速度与律动感 → 调与和声 → 情绪 → 人声 / 旋律 → 配器 → 鼓 → 编曲 → 混音”排，
 *      超长时按优先级整条拿掉（不在词中间截断），互相矛盾的两条只留一条；
 *   3. 一份复刻用的完整描述（概览 / 律动与鼓 / 和声 / 旋律与人声 / 配器 / 编曲 / 混音与制作），
 *      和一版按量到的短板做了加强的“升华版” Style；
 *   4. 一份制作人口吻的中文解读（段落、鼓型、编曲、低频、和声、音色），每一句都落在这首歌自己的数字和时间点上。
 *
 * 这里不碰 DOM，Node 里也能跑（测试就是这么跑的）。
 * 听不出来的东西（人声、歌词）不写进描述词；人声只用用户自己选的。
 */
(function (root) {
  'use strict';

  var producer = (root.TheOne && root.TheOne.producer) || (typeof require === 'function' && require('./producer.js'));
  var evidence = (root.TheOne && root.TheOne.evidence) || (typeof require === 'function' && require('./evidence.js'));
  var vocalprofile = (root.TheOne && root.TheOne.vocalprofile) || (typeof require === 'function' && require('./vocalprofile.js'));

  // ---------- 小工具 ----------

  function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }
  function ramp(x, a, b) { return clamp((x - a) / (b - a), 0, 1); }
  /** 梯形：a→b 上升，b→c 满分，c→d 下降 */
  function trap(x, a, b, c, d) { return x <= b ? ramp(x, a, b) : 1 - ramp(x, c, d); }
  function mean(a) { var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return a.length ? s / a.length : 0; }
  /** 真的是一个数（null、undefined、NaN 都不算；isFinite(null) 会把 null 当成 0） */
  function isNum(x) { return typeof x === 'number' && isFinite(x); }
  function n0(x) { return String(Math.round(x)); }
  function n1(x) { return (Math.round(x * 10) / 10).toFixed(1); }
  function n2(x) { return (Math.round(x * 100) / 100).toFixed(2); }
  function pct(x) { return Math.round(x * 100) + '%'; }
  function signed(x) { return (x >= 0 ? '+' : '−') + n1(Math.abs(x)); }
  // 低于 −70 LUFS 是 analysis.js 的哨兵值（所有块都被门限挡掉），不当成真响度报
  function lufsStr(x) { return x <= -70 ? '低于 −70' : (x < 0 ? '−' : '') + n1(Math.abs(x)); }
  /** 峰值比响度：量出来偶尔是很小的负数（正弦扫频），不报负数 */
  function plrStr(x) { return n1(Math.max(0, x)); }
  /** 高频比中低频：按正负换说法，不写“低 -6 dB” */
  function brightStr(F, only) { return F.bright >= 0 ? '2 kHz 以上比中低频还高 ' + n1(F.bright) + ' dB' : '2 kHz 以上' + (only ? '只' : '') + '比中低频低 ' + n1(-F.bright) + ' dB'; }
  function time(sec) {
    sec = Math.max(0, Math.round(sec));
    return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
  }
  /** 精确到 0.1 秒的时间（1:43.6）：两件事落在同一个整秒上时用它分开 */
  function timeTenth(sec) {
    var t = Math.max(0, Math.round(sec * 10)) / 10, m = Math.floor(t / 60), r = t - m * 60;
    return m + ':' + (r < 10 ? '0' : '') + r.toFixed(1);
  }
  function uniq(arr) { var seen = {}; return arr.filter(function (x) { if (seen[x]) return false; seen[x] = 1; return true; }); }
  function cap(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }
  // euphoric、unique 这类开头读 /j/ 的词用 a
  function article(word) { return /^(eu|uni|use|usu|one)/i.test(word) ? 'a' : /^[aeiou]/i.test(word) ? 'an' : 'a'; }

  // listen 给的音名是中性拼法（C♯、E♭、F♯、A♭、B♭ 混着用）：调名、和弦名都按它出来
  var NOTE = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
  // 写进提示词的音名按调号统一成一套：升号调用 SHARP，降号调用 FLAT，一首歌里不会既有 C♯ 又有 A♭
  var SHARP = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
  var FLAT = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];
  /** Suno / Udio 这类英文提示词和歌词框里的写法：♯ → #，♭ → b（同一段文字里只用这一种） */
  function ascii(s) { return String(s).replace(/♯/g, '#').replace(/♭/g, 'b'); }
  /** timbre 的依据里带着中性拼法的音名（B1–A♭3）：照这首歌的拼法改写，别的字不动 */
  function respell(s) {
    return String(s || '').replace(/([A-G])([♯♭])(?=-?\d)/g, function (m, l, a) { return SPELL[({ C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[l] + (a === '♯' ? 1 : 11)) % 12]; });
  }
  /** 反过来：把 Suno 写法的音名、和弦名（C#4、Ab、Bbm）换回 ♯ / ♭，别的字不动 */
  function uniNotes(s) { return String(s).replace(/\b([A-G])#/g, '$1♯').replace(/\b([A-G])b(?=\d|m?(?![A-Za-z]))/g, '$1♭'); }
  /**
   * 这首歌用降号还是升号：主音本身带 ♯ / ♭ 就跟着它（C♯ 大调用升号，E♭ 大调用降号）；
   * 白键主音看调号：G D A E B 大调和 E B 小调是升号调，F 大调和 D G C F 小调是降号调；
   * C 大调和 A 小调没有调号，两个一起按降号：流行里最常见的变化和弦是 C 大调的 ♭VII、♭VI、♭III（B♭、A♭、E♭）和 A 小调的 ♭II（B♭）
   */
  function flatKey(k) {
    // 8 号音上的小调是 G♯ 小调（5 个升号，B 大调的关系小调），不是要 7 个降号的 A♭ 小调（listen.js 的 flatKey 是同一条规则）
    if (k.mode === 'minor' && k.tonic === 8) return false;
    var t = NOTE[k.tonic];
    if (/♭/.test(t)) return true;
    if (/♯/.test(t)) return false;
    var rel = k.mode === 'minor' ? (k.tonic + 3) % 12 : k.tonic;
    return rel === 0 || rel === 5 || rel === 10 || rel === 3 || rel === 8;
  }
  function spellOf(k) { return k && isNum(k.tonic) && NOTE[k.tonic] ? (flatKey(k) ? FLAT : SHARP) : SHARP; }
  // 当前这首歌的拼法：write() 开头按全曲的调设好，写完还原成中性拼法
  var SPELL = NOTE;
  /** 调名按这首歌的拼法（全曲的调和 listen 给的一样；转调段落的调也换成同一套）：C♯ 大调 / C♯ major */
  function keyZh(k) { return SPELL[k.tonic] + (k.mode === 'minor' ? ' 小调' : ' 大调'); }
  function keyEn(k) { return SPELL[k.tonic] + (k.mode === 'minor' ? ' minor' : ' major'); }

  // other（分段时没认出是哪一种的段落）在歌词框里写成 [Interlude]，中文也只有“间奏”这一个叫法，各块不再一会儿“过渡段”一会儿“间奏”
  var ROLE_ZH = {
    intro: '前奏', verse: '主歌', pre: '预副歌', build: '铺垫', chorus: '副歌', bridge: '桥段',
    breakdown: '抽空段', interlude: '间奏', outro: '尾奏', loop: '循环', other: '间奏'
  };
  // 完整描述等英文句子里的段落名（不直接印 listen 的内部 key：pre → pre-chorus，other → interlude）
  var ROLE_EN = {
    intro: 'intro', verse: 'verse', pre: 'pre-chorus', build: 'build', chorus: 'chorus', bridge: 'bridge',
    breakdown: 'breakdown', interlude: 'interlude', outro: 'outro', loop: 'loop', other: 'interlude'
  };
  // 舞曲的叫法：副歌叫 Drop，预副歌叫 Build
  var ROLE_ZH_EDM = { chorus: 'Drop 主段', pre: 'Build 铺垫', build: 'Build 铺垫' };
  // 歌词框里的英文标签 → 中文：同一个英文词只有一个中文叫法
  var TAG_ZH = {
    Intro: '前奏', Verse: '主歌', 'Pre-Chorus': '预副歌', Build: 'Build 铺垫', Chorus: '副歌', Drop: 'Drop 主段',
    Bridge: '桥段', Breakdown: '抽空段', Interlude: '间奏', Outro: '尾奏', Instrumental: '循环'
  };
  // 踩镲细分：写成“十六分”，不写“16 分”（这个页面上“分”是评分）
  var DIV_ZH = { 16: '十六分', 8: '八分', 4: '四分' };

  // ---------- 读出来的特征 ----------

  /** 第几拍的第几个十六分：1 / 1e / 1& / 1a（& 是后半拍） */
  function posName(step) {
    var b = Math.floor(step / 4) + 1, s = step % 4;
    return b + ['', 'e', '&', 'a'][s];
  }
  function posList(steps) { return steps.map(posName).join('、'); }

  // ---------- listen 新加的三份测量：主旋律、配器、空间（没有就是 null / 空：老结果或模块没加载） ----------

  /** 主旋律：present 并且音域是数，才拿来写 */
  function melodyOf(d) {
    var m = d.melody;
    if (!m || !m.present || !isNum(m.lo) || !isNum(m.hi) || !isNum(m.median)) return null;
    return m;
  }
  /**
   * 配器：只要置信度 ≥ 0.45 的家族。≥ 0.65 用确定的说法（en / zh），0.45–0.65 用含糊的说法（enSoft / zhSoft），更低一个字都不写
   */
  var LAYER_SURE = 0.65, LAYER_SOFT = 0.45;
  function layersOf(d) {
    var I = d.instruments;
    if (!I || !Array.isArray(I.layers)) return [];
    return I.layers.filter(function (L) { return L && L.conf >= LAYER_SOFT && L.en; }).map(function (L) {
      var sure = L.conf >= LAYER_SURE;
      return { id: L.id, conf: L.conf, sure: sure, en: sure ? L.en : L.enSoft || L.en, zh: sure ? L.zh : L.zhSoft || L.zh, role: L.role, share: L.share, why: respell(L.why), evidence: L.evidence || {} };
    }).sort(function (a, b) { return b.conf - a.conf; });
  }
  /** 贝斯类型：同样按置信度分确定 / 含糊；kind 'none' 或说不准就是 null */
  function bassOf(d) {
    var B = d.instruments && d.instruments.bass;
    if (!B || !B.kind || B.kind === 'none' || !(B.conf >= LAYER_SOFT) || !B.en) return null;
    return B;
  }

  /** 伴奏轨上没有踩镲这一层时（listen.withStems 给鼓型标了 noHats），整曲高频带上数出来的踩镲细分不算数 */
  function hatDivOf(p) { return p && !p.noHats ? p.hatDiv : 0; }
  function offHatsOf(p) { return !!(p && !p.noHats && p.offbeatHats); }

  /**
   * 速度属于哪一类：fixed 全曲固定 / drift 实测到漂移（有速度曲线）/ change 中途换了一个速度 / unclear 读不准 / none 没有拍子。
   * tempo.free 只说明“不是固定速度”，不等于自由速度：没有实测到漂移的，一律按读不准处理，不写成 rubato
   */
  function tempoKindOf(t) {
    if (!t || !t.bpm) return 'none';
    if (t.changing && t.changing.length === 2) return 'change';
    if (t.stability && t.stability.kind === 'drift' && t.tempoDrift && isNum(t.tempoDrift.lo) && isNum(t.tempoDrift.hi)) return 'drift';
    return t.free ? 'unclear' : 'fixed';
  }

  // 人声轨上声音类别模型的几个类别：唱（各种唱法里取最高的一个）、说话、说唱
  var SING_CLASSES = ['Male singing', 'Female singing', 'Singing', 'Child singing', 'Humming', 'Choir'];
  /**
   * 人声的交付方式（要有人声轨、也要声音类别模型跑成了，否则是 null）。两条互相独立的读数：
   *   咬字像不像说话：类别模型在人声轨上听到“说话”的平均概率 ≥ 0.12、至少是“唱歌”的 1.5 倍、并且一半以上的窗都过线
   *     （或者直接听到“说唱” ≥ 0.1）。唱出来的流行 / 摇滚人声，“唱歌”都远高于“说话”
   *   有没有音高：人声轨上量得出稳定音高的音符，时值加起来占人声时长的四成以上
   * 像说话 + 有音高 = 带音高的说唱式吟唱（sing-rap）；像说话 + 没有音高 = 说唱（rap）；其余不下结论
   */
  function deliveryOf(res) {
    var S = res && res.stems, C = S && S.classes && S.classes.vocal, V = S && S.voice;
    if (!S || !S.vocal || !S.vocal.present || !C || !C.length) return null;
    function cls(name) { for (var i = 0; i < C.length; i++) if (C[i].name === name) return C[i]; return null; }
    var speech = cls('Speech'), rap = cls('Rapping'), sing = null;
    SING_CLASSES.forEach(function (n) { var c = cls(n); if (c && (!sing || c.mean > sing.mean)) sing = c; });
    var windows = speech ? speech.windows : rap ? rap.windows : 0;
    if (windows < 4) return null;
    var sp = speech ? speech.mean : 0, sg = sing ? sing.mean : 0, rp = rap ? rap.mean : 0;
    var spoken = rp >= 0.1 || (sp >= 0.12 && sp >= 1.5 * sg && speech.over >= 0.5 * windows);
    var noteSec = V && V.range && isNum(V.range.noteSec) ? V.range.noteSec : null;
    var pitched = noteSec !== null && S.vocal.sung > 0 ? noteSec / S.vocal.sung : null;
    return {
      kind: !spoken ? 'sung' : pitched === null ? 'spoken' : pitched >= 0.4 ? 'sing-rap' : 'rap',
      speech: sp, sing: sg, singName: sing ? sing.name : null, rap: rp, over: speech ? speech.over : 0, windows: windows, pitched: pitched,
      hold: V && V.range && isNum(V.range.hold) ? V.range.hold : null
    };
  }
  /** 混音上声音类别模型听到的情绪类别（没有就是 null）：share 是过线的窗占全部窗的比例 */
  function moodClass(res, name) {
    var C = res && res.stems && res.stems.classes && res.stems.classes.mood;
    if (!C) return null;
    for (var i = 0; i < C.length; i++) if (C[i].name === name) return { mean: C[i].mean, share: C[i].windows ? C[i].over / C[i].windows : 0, over: C[i].over, windows: C[i].windows };
    return null;
  }
  function genreClass(res, name) {
    var C = res && res.stems && res.stems.classes && res.stems.classes.genre;
    if (!C) return null;
    for (var i = 0; i < C.length; i++) if (C[i].name === name) return { mean: C[i].mean, share: C[i].windows ? C[i].over / C[i].windows : 0, over: C[i].over, windows: C[i].windows };
    return null;
  }

  function features(res) {
    var f = res.f, d = res.d;
    var t = d.tempo;
    var tempoKind = tempoKindOf(t);
    // 没有拍子：鼓型和主副歌都是在假网格上叠出来的，不算数
    function recognized(q) { return !!(q && (q.fourOnFloor || q.backbeat || q.halfTime || q.dembow)); }
    // 最响段的鼓有时被主音遮住。先用有把握的局部鼓型，再查全曲，不让一个空的分类覆盖可靠读数。
    var p = !t.bpm ? null : recognized(d.pattern) ? d.pattern : d.songPattern || d.pattern || null;
    var hasPattern = recognized(p);
    // 有鼓：读出了成型的鼓型；或者鼓型没读清，但打击乐成分多、拍子也稳（失真吉他盖住军鼓的摇滚、很密的 techno）
    var drums = (hasPattern && (d.texture.perc >= 0.25 || p.hatDiv > 0)) || (d.texture.perc >= 0.35 && f.pulse >= 0.3);
    var secs = d.sections || [];
    var chorus = secs.filter(function (s) { return s.role === 'chorus'; });
    var verse = secs.filter(function (s) { return s.role === 'verse'; });
    var lift = t.bpm && chorus.length && verse.length ? mean(chorus.map(function (s) { return s.loud; })) - mean(verse.map(function (s) { return s.loud; })) : null;
    var drumLift = t.bpm && chorus.length && verse.length ? mean(chorus.map(function (s) { return s.drums; })) - mean(verse.map(function (s) { return s.drums; })) : null;
    var hi = f.bands.presence + f.bands.air, lo = f.bands.low + f.bands.lowMid + f.bands.mid;
    var perc = d.texture.perc, flat = clamp(d.texture.flatness || 0, 0, 1);
    // 频谱平坦度这么高，整段基本是宽频噪声（语料里最高的 techno 也只有 0.16）
    var noise = flat >= 0.3;
    // 几乎没有能听出音高的东西：打击乐占八成以上，或者是噪声。调、和弦、七音都不报
    var atonal = perc >= 0.8 || noise;
    // 鼓型的几个标志只在有鼓的时候算数：没有鼓组的钢琴也可能被读出“半速”
    var on = drums && p;
    var F = {
      f: f, d: d, p: p,
      bpm: t.bpm, grid: t.gridBpm, halved: !!t.halved, free: !!t.free, reliable: !!t.reliable,
      changing: t.changing && t.changing.length === 2 ? t.changing : null,
      // 速度的类别（见 tempoKindOf）。drifting 才是实测到的漂移，tdrift 是它的曲线、范围和各段中位数；unsure 是读不准
      tempoKind: tempoKind, drifting: tempoKind === 'drift', tdrift: tempoKind === 'drift' ? t.tempoDrift : null, unsure: tempoKind === 'unclear',
      meter: d.meter,
      fo: !!(on && p.fourOnFloor), bb: !!(on && p.backbeat), ht: !!(on && p.halfTime), dem: !!(on && p.dembow),
      hats: p ? hatDivOf(p) : 0, offHats: !!(p && offHatsOf(p)), sync: p ? p.syncopation : 0,
      hasPattern: drums && hasPattern, drums: drums,
      pulseOnly: !!(!drums && p && t.reliable && !t.free && !t.changing && f.pulse >= 0.5 && perc >= 0.22),
      swing: d.swing && d.swing.clear && d.swing.pct ? d.swing : null,
      // 泵感要有持续的中频可压：几乎全是打击乐时，读到的“下沉”只是鼓自己的衰减
      pump: d.pump && perc < 0.8 ? Math.max(0, d.pump.db) : 0,
      sub: d.low.subShare, sustain: d.low.sustain,
      lufs: f.lufs, plr: f.plr, lra: f.lra, quiet: f.lufs <= -70,
      width: f.width == null ? null : f.width, wHi: d.width ? d.width.high : null, wLow: d.width ? d.width.low : null, wMid: d.width ? d.width.mid : null,
      bright: 10 * Math.log10((hi + 1e-6) / (lo + 1e-6)), centroid: f.centroidHz,
      flat: flat, perc: perc, noise: noise, atonal: atonal,
      // 调能写进提示词：清晰度够，并且确实有音高
      tonal: d.key.clarity >= 0.5 && !atonal,
      mode: d.key.mode, clarity: d.key.clarity, penta: d.key.penta != null ? d.key.penta : f.key.penta,
      seventh: d.chords.seventh, chg: d.chords.changesPerBar,
      onsetRate: f.onsetRate,
      // 每 16 拍的局部速度波动（比例）；150 Hz 以下占全频能量的比例
      drift: t.drift == null ? null : t.drift, lowShare: f.bands ? f.bands.low : null,
      // 有鼓、拍子稳，局部速度却有 0.12%–1% 的浮动：语料里程序化的电子乐都在 0.08% 以下，现场乐队在 0.13% 以上
      slightDrift: !!(drums && t.bpm && t.drift != null && t.drift >= 0.0012 && t.drift <= 0.01 && !t.free && !(t.changing && t.changing.length === 2)),
      secs: secs, lift: lift, drumLift: drumLift,
      loop: !!d.loop,
      roles: uniq(secs.map(function (s) { return s.role; })),
      // 主旋律、配器、空间（listen 新加的；没有就是 null / 空）
      mel: atonal ? null : melodyOf(d), layers: noise ? [] : layersOf(d).filter(function (L) { return !(L.id === 'synth_lead' && mixedLine(d.melody)); }), tbass: noise ? null : bassOf(d),
      tperc: drums && d.instruments && d.instruments.perc ? d.instruments.perc : null, space: d.space || null,
      measured: { melody: d.melody !== undefined && d.melody !== null, instruments: !!d.instruments, space: !!d.space }
    };
    // 808 式的低音（timbre 按音区、超低频占比和衰减判的）；踩镲这一层的时间线；人声的交付方式；类别模型听到的情绪和曲风
    F.bass808 = !!(F.tbass && F.tbass.style === '808' && F.tbass.conf >= LAYER_SURE);
    F.hatsTl = drums && d.hats && d.hats.spans && d.hats.spans.length ? d.hats : null;
    F.delivery = deliveryOf(res);
    F.cls = { sad: moodClass(res, 'Sad music'), tender: moodClass(res, 'Tender music'), happy: moodClass(res, 'Happy music'), exciting: moodClass(res, 'Exciting music'), classical: genreClass(res, 'Classical music') };
    F.details = producer.inspect(F);
    if (F.details.loop) {
      var cycle = F.details.loop;
      F.chg = cycle.chords.filter(function (c, i, cs) { return c !== cs[(i + 1) % cs.length]; }).length / cycle.bars;
    }
    return F;
  }
  /** 某个乐器家族报出来了（置信度 ≥ 0.45）就返回它 */
  function layer(F, id) { for (var i = 0; i < F.layers.length; i++) if (F.layers[i].id === id) return F.layers[i]; return null; }
  function layerConf(F, id) { var L = layer(F, id); return L ? L.conf : 0; }
  /** 混响类型（只在 space 下了结论时有） */
  function revClass(F) { return F.space && F.space.reverb && F.space.reverb.class || null; }

  // 音区（不分男女，只看主旋律的中位音高，MIDI 数）：< 55（G3 以下）低音区，55–61 中低音区，62–68（D4–G♯4）中音区，
  // 69–75（A4–D♯5）中高音区，≥ 76（E5 起）高音区
  var REGISTER = [
    { max: 55, en: 'low', zh: '低音区' }, { max: 62, en: 'low-mid', zh: '中低音区' }, { max: 69, en: 'mid', zh: '中音区' },
    { max: 76, en: 'upper-mid', zh: '中高音区' }, { max: Infinity, en: 'high', zh: '高音区' }
  ];
  function register(midi) { for (var i = 0; i < REGISTER.length; i++) if (midi < REGISTER[i].max) return REGISTER[i]; return REGISTER[REGISTER.length - 1]; }
  // 用户选了女声 / 男声时的声部名。先按量到的主旋律中位音高（MIDI）分档：
  //   女声：58–64（B♭3–E4）alto，65–69（F4–A4）mezzo，70–81（B♭4–A5）soprano；中位 ≤ 57（A3）或 ≥ 82（B♭5）和女声对不上；
  //   男声：≤ 55（G3）bass，56–60（A♭3–C4）baritone，61–64（C♯4–E4）tenor；中位 ≥ 65（F4）和男声对不上（多半是女声、乐器或八度读错）。
  // 再看稳健音域（按时值的 5% / 95% 分位）装不装得进这个声部的音域，上下各放宽 2 个半音：
  //   alto F3–F5，mezzo A3–A5，soprano C4–C6；bass E2–E4，baritone A2–A4，tenor C3–C5。
  // 装不进就换成音域装得下、中位也落在它音域里的声部（分档离中位最近的那个）；哪个都装不下就不写声部，
  // 这样印出来的音域和声部名不会互相打架（不会出现“女低音 A♭2–A♭4”“男高音 C♯4–A♭5”）
  var VOICE_TYPES = {
    female: [
      { en: 'alto', zh: '女低音', med: [58, 64], lo: 53, hi: 77 }, { en: 'mezzo', zh: '女中音', med: [65, 69], lo: 57, hi: 81 },
      { en: 'soprano', zh: '女高音', med: [70, 81], lo: 60, hi: 84 }
    ],
    male: [
      { en: 'bass', zh: '男低音', med: [-Infinity, 55], lo: 40, hi: 64 }, { en: 'baritone', zh: '男中音', med: [56, 60], lo: 45, hi: 69 },
      { en: 'tenor', zh: '男高音', med: [61, 64], lo: 48, hi: 72 }
    ]
  };
  var VOICE_TOL = 2;
  function voiceType(vocal, M) {
    var types = VOICE_TYPES[vocal];
    if (!types || !M || !isNum(M.median) || !isNum(M.lo) || !isNum(M.hi)) return null;
    var med = Math.round(M.median);
    if (med < types[0].med[0] || med > types[types.length - 1].med[1]) return null;
    var gap = function (t) { return med < t.med[0] ? t.med[0] - med : med > t.med[1] ? med - t.med[1] : 0; };
    var fits = types.filter(function (t) { return M.lo >= t.lo - VOICE_TOL && M.hi <= t.hi + VOICE_TOL && med >= t.lo && med <= t.hi; });
    if (!fits.length) return null;
    fits.sort(function (a, b) { return gap(a) - gap(b); });
    return fits[0];
  }
  /** 声部音域的写法（依据里用）：alto F3–F5 */
  function voiceSpan(t, zh) { return noteName(t.lo, zh) + '–' + noteName(t.hi, zh); }
  /** 旋律块里交代分法的两句：边界音名按这首歌的拼法写（升号调写 C♯4，降号调写 D♭4） */
  function registerRule() {
    var b = REGISTER.map(function (r) { return r.max; }), nn = function (m) { return noteName(m, 1); };
    return '低于 ' + nn(b[0]) + ' 是' + REGISTER[0].zh + '，' + REGISTER.slice(1).map(function (r, i) {
      return i === REGISTER.length - 2 ? nn(b[i]) + ' 起' + r.zh : nn(b[i]) + '–' + nn(b[i + 1] - 1) + ' ' + r.zh;
    }).join('，');
  }
  function voiceRule() {
    var nn = function (m) { return noteName(m, 1); }, F_ = VOICE_TYPES.female, M_ = VOICE_TYPES.male;
    var band = function (t) { return !isFinite(t.med[0]) ? nn(t.med[1]) + ' 及以下' + t.zh : nn(t.med[0]) + '–' + nn(t.med[1]) + ' ' + t.zh; };
    var span = function (t) { return t.zh + ' ' + voiceSpan(t, 1); };
    return '声部的分法：先按中位分，女声 ' + F_.map(band).join('、') + '，男声 ' + M_.map(band).join('、') +
      '；整个音域还得落在这个声部的音域里（' + F_.map(span).join('、') + '，' + M_.map(span).join('、') + '，上下放宽 ' + VOICE_TOL + ' 个半音），装不下就换装得下的声部，哪个都装不下就不写。';
  }
  // 音域超过两个八度加一个全音（26 个半音）：一个人唱不了这么宽，多半混进了别的声部或八度读错，
  // 这时只有中位可信：音域、声部、音程、乐句、音阶这些都不写进 Style
  var SPAN_SANE = 26;
  /** 主旋律的跨度（半音）：没给 span 就按稳健音域的两头算 */
  function spanOf(M) { return isNum(M.span) ? M.span : isNum(M.hi) && isNum(M.lo) ? M.hi - M.lo : 0; }
  /**
   * 量到的主旋律混进了别的声部（跨度超过 SPAN_SANE）：音高稳不稳、颤音、滑音这些读数都来自这条混在一起的线。
   * timbre 的“合成器主音 / 音高很平的领奏线”正是从这几个读数认出来的，这时也不报
   */
  function mixedLine(M) { return !!(M && M.present && spanOf(M) > SPAN_SANE); }
  // 能唱到的音（不算哨音）：C2（36）到 E6（88）。量到的音域超出这一段，就不当成人声的音域写
  var SING_LO = 36, SING_HI = 88;
  // 主旋律像人声的程度（melody.vocalLike）：语料里标了人声的歌在 0.57–0.95，笛子、电钢、器乐融合的领奏在 0.42–0.45，
  // 其余器乐 0.38 以下，稳定的合成器 / 钢琴旋律 0–0.15。
  //   < 0.4：像乐器——选了人声，也把这条线当器乐领奏写；0.4–0.5：说不准——音域不算到人声头上，也不叫它乐器；≥ 0.5：可以当人声
  var VOCAL_LIKE_MIN = 0.4, VOCAL_LIKE_SURE = 0.5;

  /**
   * 量到的主旋律和用户选的人声是什么关系（描述词、完整描述、旋律块、歌词框共用这一个判断）：
   *   voice：选了人声，这条线像人声（≥ 0.5）、跨度合理（≤ 26 个半音）、落在人声能唱到的 C2–E6 里、声部也对得上（对唱不分声部）
   *          ——音域、唱法算到人声头上；
   *   inst：选了人声，这条线却像乐器（< 0.4），或者高低两头超出了 C2–E6——当成器乐领奏写，带上乐器名，放进 lead 位置（配器和鼓后面），尽量不挨着人声；
   *   unsure：选了人声，像人声程度在 0.4–0.5 之间、跨度超过两个八度（混进了别的声部）、或者音域和选的男 / 女声对不上
   *          ——音域、最高音都不写进描述词（挨着人声会被当成歌手的音域），只在完整描述里交代；
   *   none：没选人声或选了纯音乐——照常写“主旋律”。
   * why：inst / wide / unsingable / unsure / type
   */
  function lineRole(F, opts) {
    var M = F.mel, v = opts && opts.vocal;
    var chosen = v === 'female' || v === 'male' || v === 'duet';
    var r = { chosen: chosen, kind: 'none', why: null, vt: null, sane: false, singable: false, vl: 0 };
    if (!M) return r;
    r.vl = M.vocalLike || 0;
    r.sane = spanOf(M) <= SPAN_SANE;
    r.singable = r.sane && M.lo >= SING_LO && M.hi <= SING_HI;
    if (F.details && F.details.mixed) {
      r.kind = 'unsure'; r.why = 'mixed';
      return r;
    }
    if (!chosen) return r;
    r.vt = r.sane && v !== 'duet' ? voiceType(v, M) : null;
    if (r.vl < VOCAL_LIKE_MIN) { r.kind = 'inst'; r.why = 'inst'; }
    else if (!r.sane) { r.kind = 'unsure'; r.why = 'wide'; }
    else if (!r.singable) { r.kind = 'inst'; r.why = 'unsingable'; }
    else if (r.vl < VOCAL_LIKE_SURE) { r.kind = 'unsure'; r.why = 'unsure'; }
    else if (v !== 'duet' && !r.vt) { r.kind = 'unsure'; r.why = 'type'; }
    else r.kind = 'voice';
    return r;
  }

  // ---------- 段落小工具 ----------

  /** 段落里的和弦是一个站得住的循环：原样出现两次以上、占了段内一半以上的小节 */
  function steadySec(s) { return (s.chordRepeats || 0) >= 2 && (s.chordCover || 0) >= 0.5; }
  /** 这一段有鼓（和 listen 的分段同一个门槛） */
  function drumOn(s) { return s.drums >= 0.35; }
  /**
   * 鼓组真正从哪一段进来（和“主歌不带鼓”“鼓从第一段副歌才进来”、歌词框、编曲块同一个 drumOn 门槛）。
   * 制作人描述只按这个写“鼓几小节后进来”，不再默认“前奏一过鼓就进”：抒情歌常常两段主歌都不带鼓。
   * 返回 { index, en, zh, bars（之前一共几小节） }；没有鼓组、或者哪一段都没到门槛时是 null
   */
  function drumEntry(F) {
    if (!F.drums) return null;
    for (var i = 0, bars = 0; i < F.secs.length; bars += F.secs[i].bars || 0, i++) {
      if (drumOn(F.secs[i])) return { index: i, en: roleEn(F.secs[i].role, F.primary), zh: rz(F, F.secs[i].role), bars: bars };
    }
    return null;
  }
  function bandsOf(s) { return s.bands || { lo: 0, md: 0, hi: 0 }; }
  /** 段落的中文叫法：同一个名字出现不止一次就编号（副歌 2；interlude 和 other 都叫“间奏”，一起编号） */
  function secLabels(secs, primary) {
    var total = {}, seen = {}, nm = function (s) { return roleZhB(s.role, primary); };
    secs.forEach(function (s) { total[nm(s)] = (total[nm(s)] || 0) + 1; });
    return secs.map(function (s) {
      var k = nm(s);
      seen[k] = (seen[k] || 0) + 1;
      return k + (total[k] > 1 ? ' ' + seen[k] : '');
    });
  }
  /** 英文句子里的段落名：舞曲的副歌叫 drop、预副歌叫 build */
  function roleEn(role, primary) {
    var edm = !!primary && edmFamily(primary);
    if (role === 'chorus') return edm ? 'drop' : 'chorus';
    if (role === 'pre') return edm ? 'build' : 'pre-chorus';
    return ROLE_EN[role] || ROLE_EN.other;
  }
  /** 完整描述的中文里的段落名：舞曲用 Drop 主段 / Build 铺垫，和歌词框的译名一致 */
  function roleZhB(role, primary) { return (primary && edmFamily(primary) && ROLE_ZH_EDM[role]) || ROLE_ZH[role] || ROLE_ZH.other; }
  /** 解读块、一句话结论里的段落名：和完整描述、歌词框同一套（舞曲的副歌叫 Drop 主段、预副歌叫 Build 铺垫） */
  function rz(F, role) { return roleZhB(role, F.primary); }
  /** 句子里的“副歌”：舞曲叫 Drop（和 Style 的中文一致） */
  function hzOf(F) { return F.primary && edmFamily(F.primary) ? 'Drop' : '副歌'; }
  /** 通用的中文句子里的“副歌 / 预副歌”换成舞曲的叫法（Drop / Build） */
  function hookDrop(s) { return typeof s === 'string' ? s.replace(/预副歌/g, 'Build').replace(/副歌/g, 'Drop') : s; }
  /** 1 bar / 2 bars */
  function barsEn(n) { return n + (n === 1 ? ' bar' : ' bars'); }
  /** 英文的位置列表：1, 2, 3 and 4 */
  function andList(arr) { return arr.length <= 1 ? arr.join('') : arr.slice(0, -1).join(', ') + ' and ' + arr[arr.length - 1]; }
  function r2(x) { return Math.round(x * 100) / 100; }
  /**
   * MIDI 音高 → 音名（60 = C4），按这首歌的拼法。uni 为真用 ♯ / ♭（中文和完整描述），否则用 # / b（Suno 这类英文提示词）。
   * 传了 key 就按那个调拼（给界面、测试用）
   */
  function noteName(m, uni, key) {
    m = Math.round(m);
    var s = (key ? spellOf(key) : SPELL)[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
    return uni ? s : ascii(s);
  }

  // ---------- 曲风 ----------
  //
  // 每个曲风是一组带权重的条件，每个条件给 0–1 的分和一句中文依据（带数字）。
  // gate 是硬门槛：不满足，这个曲风的分直接乘上它。

  /** 速度条件：落在 b–c 满分，a、d 之外零分 */
  function bpmPart(w, F, a, b, c, d, label) {
    var v = F.bpm ? trap(F.bpm, a, b, c, d) : 0;
    return [w, v, n0(F.bpm) + ' BPM，在' + label + '的速度带里', F.bpm ? n0(F.bpm) + ' BPM 不在' + label + '常见的 ' + b + '–' + c + ' BPM' : '没有稳定的速度'];
  }
  /** 是 / 否条件 */
  function isPart(w, cond, yes, no) { return [w, cond ? 1 : 0, yes, no]; }
  /** 连续条件：x 从 a 到 b 线性给分 */
  function rampPart(w, x, a, b, yes, no) { return [w, ramp(x, a, b), yes, no]; }
  function lowPart(w, x, a, b, yes, no) { return [w, 1 - ramp(x, a, b), yes, no]; }
  /** 侧链泵感不够时的说法：不到 0.5 dB 就是没有，不报负数 */
  function pumpMiss(F) { return F.pump >= 0.5 ? '侧链泵感只有 ' + n1(F.pump) + ' dB' : '听不出侧链泵感'; }

  /** trap 的低频：808 式的低音，或者超低频占比高、持续度也高的长音（0–1） */
  function trapLow(F) { return Math.max(ramp(F.sub, 0.4, 0.6) * ramp(F.sustain, 0.5, 0.85), F.bass808 ? 1 : 0); }
  /** 人声交付方式的依据（一句话，带数字） */
  function deliveryWhy(D) {
    var a = D.rap >= 0.1 ? '声音类别模型在人声轨上听到“说唱”的平均概率 ' + n2(D.rap)
      : '声音类别模型在人声轨上听到“说话”的平均概率 ' + n2(D.speech) + '（' + D.over + '/' + D.windows + ' 个窗过线），“唱歌”只有 ' + n2(D.sing);
    var b = D.pitched === null ? '' : D.pitched >= 0.4 ? '；同时量得出稳定音高的音符占人声时长的 ' + pct(D.pitched) : '；量得出稳定音高的音符只占人声时长的 ' + pct(D.pitched);
    return a + b;
  }
  /** 类别模型听到的“悲伤 / 温柔”里占窗多的那一个 */
  function moodShare(F) {
    var s = F.cls.sad, t = F.cls.tender, m = s && t ? (s.share >= t.share ? s : t) : s || t;
    return m ? { share: m.share, over: m.over, windows: m.windows, zh: m === s ? '悲伤' : '温柔' } : null;
  }
  /** 实测漂移的范围 */
  function driftRange(F) { var D = F.tdrift; return D ? n0(D.lo) + '–' + n0(D.hi) + ' BPM' : ''; }
  /** 实测漂移从最慢到最快变了多少（比例）；没有漂移就是 0 */
  function driftArc(F) { var D = F.tdrift; return D && D.lo > 0 ? D.hi / D.lo - 1 : 0; }

  var GENRES = [
    {
      id: 'house', en: 'house', zh: '浩室（House）', family: 'edm', steady: 'grid',
      gate: function (F) { return F.fo ? 1 : 0; },
      parts: function (F) {
        return [
          isPart(2, true, '四踩，底鼓四拍都打'),
          bpmPart(1.5, F, 98, 112, 128, 134, '浩室'),
          isPart(1.5, F.offHats, '开镲落在反拍上', '开镲不在反拍上'),
          isPart(0.8, F.bb, '军鼓（或拍手）在 2、4 拍', '2、4 拍没有军鼓（或拍手）'),
          rampPart(0.7, F.pump, 1.5, 4, '侧链泵感 ' + n1(F.pump) + ' dB', pumpMiss(F))
        ];
      },
      refine: function (F) {
        if (F.seventh >= 0.3) return { en: 'deep house', zh: '深浩室（Deep House）', why: pct(F.seventh) + ' 的和弦带七音，是 deep house 的爵士色彩' };
        return null;
      }
    },
    {
      id: 'techno', en: 'techno', zh: '科技舞曲（Techno）', family: 'edm', steady: 'grid',
      // 四踩最好；鼓型读不清但打击乐多、超低频重、拍子稳，也可能是 techno（底鼓被噪声和打击乐埋住）
      gate: function (F) { return F.fo ? 1 : !F.drums ? 0 : !F.hasPattern && F.perc >= 0.45 && F.sub >= 0.45 && F.reliable ? 0.7 : 0.3; },
      parts: function (F) {
        return [
          bpmPart(2, F, 120, 126, 140, 150, '科技舞曲'),
          // 和弦在走的会被细分成 melodic techno：那时不再把“和弦在换”当成缺点说
          lowPart(1.5, F.chg, 0.2, 0.6, '和弦几乎不动（每小节换 ' + n2(F.chg) + ' 次）', F.chg >= 0.4 ? '' : '和弦一直在换（每小节 ' + n2(F.chg) + ' 次）'),
          rampPart(1, F.perc, 0.4, 0.6, '打击乐占能量的 ' + pct(F.perc), '打击乐只占 ' + pct(F.perc)),
          [1, ramp(F.sustain, 0.5, 0.8) * ramp(F.sub, 0.4, 0.6), '超低频占低频的 ' + pct(F.sub) + '，持续压着', '超低频不够持续'],
          isPart(0.5, F.mode === 'minor', '小调', '大调')
        ];
      },
      refine: function (F) {
        if (F.chg >= 0.4 && !F.atonal) return { en: 'melodic techno', zh: '旋律科技（Melodic Techno）', why: '和弦在走（每小节换 ' + n2(F.chg) + ' 次），不是纯律动的 techno' };
        return null;
      }
    },
    {
      id: 'trance', en: 'trance', zh: '迷幻舞曲（Trance）', family: 'edm', steady: 'grid',
      // 高速四踩加换和弦并不能区分 Trance 和有短句钩子的流行舞曲。
      gate: function (F) { return !F.fo ? 0 : F.details.dance.pop ? 0.65 : 1; },
      parts: function (F) {
        return [
          bpmPart(2, F, 124, 130, 142, 150, '迷幻舞曲'),
          rampPart(1.5, F.chg, 0.4, 1, '和弦一直在走（每小节换 ' + n2(F.chg) + ' 次）', '和弦换得不够勤（每小节 ' + n2(F.chg) + ' 次）'),
          isPart(0.8, F.mode === 'minor', '小调', '大调'),
          rampPart(0.8, F.pump, 1.5, 3.5, '侧链泵感 ' + n1(F.pump) + ' dB', pumpMiss(F)),
          isPart(0.8, F.roles.indexOf('breakdown') >= 0 || F.roles.indexOf('build') >= 0, '有抽空 / 铺垫段', '没有抽空段和铺垫段')
        ];
      },
      refine: function () { return null; }
    },
    {
      id: 'dancepop', en: 'dance-pop', zh: '舞曲流行（Dance-Pop）', family: 'edm', steady: 'grid',
      gate: function (F) { return F.fo || F.bb ? 1 : 0; },
      parts: function (F) {
        var form = F.roles.indexOf('verse') >= 0 && F.roles.indexOf('chorus') >= 0;
        var a = F.details.dance;
        // 对比来自抽掉底鼓与主句的重入。母带限幅后两段整体电平可能几乎一样。
        if (a.pop) return [
          bpmPart(1, F, 98, 112, 148, 160, '快速流行舞曲'),
          isPart(2, F.fo && F.bb, '四踩底鼓，2、4 拍有反拍重音'),
          isPart(2, form, '主歌和短小的主段轮换'),
          isPart(2, a.breaks.length >= 2, a.breaks.length + ' 次抽掉主鼓后接回四踩'),
          [1, F.details.loop.cover, F.details.loop.bars + ' 小节的和声循环贯穿多个段落'],
          isPart(1, a.returns.length > 0, '开头的电子短句在主段重现')
        ];
        return [
          bpmPart(2, F, 108, 116, 130, 136, '舞曲流行'),
          [1.2, F.fo ? 1 : 0.4, F.fo ? '有四踩的段落' : '', '没有四踩'],
          isPart(1.2, form, '主歌 / 副歌分得清', '分不出主歌和副歌'),
          [1, F.lift != null ? ramp(F.lift, 2, 6) : 0, F.lift != null ? '副歌比主歌响 ' + n1(F.lift) + ' dB' : '', F.lift != null ? '副歌只比主歌响 ' + n1(F.lift) + ' dB' : ''],
          rampPart(0.8, F.chg, 0.4, 0.9, '和弦在走（每小节换 ' + n2(F.chg) + ' 次）', '和弦换得少（每小节 ' + n2(F.chg) + ' 次）')
        ];
      },
      refine: function (F) {
        var a = F.details.dance;
        if (!a.edmPop) return null;
        return { en: '2010s-style dance-pop with EDM drops', zh: '带有 EDM Drop 的 2010 年代风格流行舞曲',
          why: '至少两次短句型电子主段重现，低频中超低频占 ' + pct(F.sub) + '，响度范围 ' + n1(F.lra) + ' LU。年代是制作风格类比，无法据此推断发行年份' };
      }
    },
    {
      // Trap 的几个标志都量得到：军鼓按半速落（快的数法里只在第 3 拍）、踩镲按细分铺着、底鼓切分、
      // 低音是 808 式的超低频（音区在超低频、每个音起音之后拖着往下掉）或者拖长的超低频长音；有人声轨时再看咬字是不是说唱式的
      id: 'trap', en: 'trap', zh: '陷阱说唱（Trap）', family: 'hiphop', steady: 'grid',
      gate: function (F) {
        var g = F.halved ? F.grid : F.bpm;
        // 记成半速只说明拍子的数法，没有鼓组就谈不上 trap
        if (!F.drums) return 0;
        var kit = (F.halved || F.ht) && g >= 120 && g <= 175 ? 1 : F.bb && F.bpm >= 65 && F.bpm <= 85 ? 0.5 : 0;
        // 半速的鼓慢歌和摇滚也有：低频既不是 808 式的、超低频也不重时，只凭鼓不叫 trap
        return kit * (trapLow(F) >= 0.5 ? 1 : 0.6);
      },
      parts: function (F) {
        var B = F.tbass, low = trapLow(F), fast = !F.halved && F.ht;
        var hats = F.hats >= 16 ? 1 : F.hats === 8 ? (fast ? 1 : 0.4) : 0;
        var P = [
          [2.5, low, F.bass808 ? '低音是 808 式的超低频（' + noteName(B.lo, 1) + '–' + noteName(B.hi, 1) + '，置信度 ' + n2(B.conf) + '）' : '超低频占低频的 ' + pct(F.sub) + '，持续度 ' + pct(F.sustain) + '：拖着的长音超低频',
            '没有 808 式的低音，也没有拖着的长音超低频（超低频 ' + pct(F.sub) + '，持续度 ' + pct(F.sustain) + '）'],
          [1.5, hats, F.hats >= 16 ? '踩镲铺满十六分' : '踩镲按八分铺着，军鼓只在第 3 拍：换成慢一半的数法就是十六分踩镲配 2、4 拍军鼓', F.hats === 8 ? '踩镲只到八分' : '踩镲不够密'],
          isPart(1, F.halved || F.ht || F.bb, F.halved ? '鼓机网格 ' + n0(F.grid) + ' BPM，按半速记成 ' + n0(F.bpm) + ' BPM' : F.ht ? n0(F.bpm) + ' BPM 的网格上军鼓只在第 3 拍：半速律动，听感约 ' + n0(F.bpm / 2) + ' BPM' : '军鼓在 2、4 拍'),
          rampPart(0.8, F.sync, 0.45, 0.7, '底鼓切分（' + pct(F.sync) + ' 落在拍头以外）', '底鼓切分少（' + pct(F.sync) + '）'),
          isPart(0.8, F.mode === 'minor', '小调', '大调'),
          rampPart(0.5, F.perc, 0.3, 0.5, '打击乐占能量的 ' + pct(F.perc), '打击乐只占 ' + pct(F.perc))
        ];
        // 人声的咬字像说话才加这一条（没有人声轨、或者是唱出来的都不扣分：trap 的伴奏上也有人唱）
        var D = F.delivery;
        if (D && (D.kind === 'sing-rap' || D.kind === 'rap' || D.kind === 'spoken')) P.push(isPart(0.8, true, deliveryWhy(D)));
        return P;
      },
      refine: function (F) {
        var D = F.delivery;
        if (!D || D.kind !== 'sing-rap') return null;
        var why = '人声的咬字像说话、同时有稳定的音高：是说唱式的吟唱';
        var soft = moodShare(F), up = Math.max(F.cls.happy ? F.cls.happy.share : 0, F.cls.exciting ? F.cls.exciting.share : 0);
        // 小调、类别模型在一半以上的窗里听到“悲伤 / 温柔”、几乎听不到“欢快 / 激昂”：按 emo trap 报
        if (F.mode === 'minor' && F.tonal && soft && soft.share >= 0.5 && up < 0.2) {
          return { en: 'emo trap', zh: 'Emo 陷阱说唱（Emo Trap）', why: why + '；小调，声音类别模型在 ' + soft.over + '/' + soft.windows + ' 个窗里听到“' + soft.zh + '”' };
        }
        return { en: 'melodic trap', zh: '旋律陷阱说唱（Melodic Trap）', why: why };
      }
    },
    {
      id: 'lofi', en: 'lo-fi hip hop', zh: 'Lo-fi 嘻哈', family: 'hiphop', steady: 'grid',
      gate: function (F) { return (F.bb || F.ht) && !F.fo ? 1 : 0; },
      parts: function (F) {
        return [
          bpmPart(2, F, 60, 68, 90, 96, 'Lo-fi 嘻哈'),
          lowPart(1.5, F.bright, -22, -14, '高频收着（' + brightStr(F) + '）', '高频不够暗（' + brightStr(F, true) + '）'),
          rampPart(1, F.seventh, 0.15, 0.4, pct(F.seventh) + ' 的和弦带七音', '七和弦只有 ' + pct(F.seventh)),
          lowPart(0.8, F.lufs, -12, -8, '母带不压（' + lufsStr(F.lufs) + ' LUFS）', '母带压得很响（' + lufsStr(F.lufs) + ' LUFS）'),
          [0.6, F.swing ? ramp(F.swing.pct, 52, 58) : 0, F.swing ? '摇摆 ' + F.swing.pct + '%' : '', '没有摇摆']
        ];
      },
      refine: function () { return null; }
    },
    {
      id: 'boombap', en: 'boom bap hip hop', zh: 'Boom Bap 嘻哈', family: 'hiphop', steady: 'grid',
      gate: function (F) { return F.bb && !F.fo ? 1 : 0; },
      parts: function (F) {
        return [
          bpmPart(2, F, 80, 86, 98, 104, 'Boom Bap 嘻哈'),
          [1.2, F.swing ? ramp(F.swing.pct, 52, 58) : 0, F.swing ? '摇摆 ' + F.swing.pct + '%' : '', '没有摇摆'],
          rampPart(1, F.perc, 0.4, 0.6, '打击乐占能量的 ' + pct(F.perc), '打击乐只占 ' + pct(F.perc)),
          rampPart(0.8, F.sync, 0.45, 0.7, '底鼓切分（' + pct(F.sync) + ' 落在拍头以外）', '底鼓切分少')
        ];
      },
      refine: function () { return null; }
    },
    {
      id: 'rnb', en: 'R&B', zh: '节奏布鲁斯（R&B）', family: 'hiphop', steady: 'grid',
      gate: function (F) { return F.bb && !F.fo ? 1 : 0; },
      parts: function (F) {
        return [
          bpmPart(2, F, 56, 62, 82, 95, '慢 R&B '),
          [1.2, trap(F.perc, 0.15, 0.25, 0.5, 0.65), '鼓不抢戏（打击乐占 ' + pct(F.perc) + '）', '打击乐占 ' + pct(F.perc) + '，不像 R&B 的鼓量'],
          rampPart(1, F.seventh, 0.15, 0.4, pct(F.seventh) + ' 的和弦带七音', '七和弦只有 ' + pct(F.seventh)),
          lowPart(0.8, F.lra, 6, 11, '段落之间起伏小（' + n1(F.lra) + ' LU），一直在一个状态里', '段落起伏 ' + n1(F.lra) + ' LU，太大'),
          rampPart(0.5, F.sub, 0.3, 0.55, '低频有超低频（' + pct(F.sub) + '）', '超低频少（' + pct(F.sub) + '）')
        ];
      },
      refine: function () { return null; }
    },
    {
      id: 'ballad', en: 'pop ballad', zh: '流行抒情（Pop Ballad）', family: 'pop', steady: 'band',
      gate: function (F) { return F.fo ? 0.2 : 1; },
      parts: function (F) {
        return [
          [2, F.bpm ? trap(F.bpm, 50, 58, 80, 100) : 0.6, F.bpm ? n0(F.bpm) + ' BPM，慢歌' : '没有稳定的快节拍', F.bpm ? n0(F.bpm) + ' BPM，对抒情歌来说偏快' : ''],
          lowPart(1.5, F.perc, 0.2, 0.4, '以持续音为主（打击乐只占 ' + pct(F.perc) + '）', '打击乐占 ' + pct(F.perc) + '，鼓太重'),
          rampPart(1, F.lra, 6, 11, '段落之间起伏大（' + n1(F.lra) + ' LU）', '段落起伏只有 ' + n1(F.lra) + ' LU'),
          lowPart(0.8, F.sub, 0.15, 0.35, (F.sub < 0.15 ? '几乎没有超低频（' : '超低频不多（') + pct(F.sub) + '）', '超低频占 ' + pct(F.sub)),
          [0.8, F.ht || F.bb ? 1 : 0.4, F.ht ? '鼓是半速的' : F.bb ? '军鼓在 2、4 拍' : '', '']
        ];
      },
      refine: function () { return null; }
    },
    {
      id: 'pop', en: 'pop', zh: '流行（Pop）', family: 'pop', steady: 'band',
      // 四踩加反拍开镲是俱乐部的鼓，不是流行歌的
      gate: function (F) { return (F.bb ? 1 : 0.3) * (F.fo && F.offHats ? 0.75 : 1); },
      parts: function (F) {
        var form = F.roles.indexOf('verse') >= 0 && F.roles.indexOf('chorus') >= 0;
        return [
          bpmPart(1.5, F, 70, 85, 125, 135, '流行'),
          isPart(1.5, form, '主歌 / 副歌分得清', '分不出主歌和副歌'),
          rampPart(1, F.chg, 0.5, 1, '和弦在走（每小节换 ' + n2(F.chg) + ' 次）', '和弦换得少（每小节 ' + n2(F.chg) + ' 次）'),
          [0.8, F.lift != null ? ramp(F.lift, 1.5, 5) : 0, F.lift != null ? '副歌比主歌响 ' + n1(F.lift) + ' dB' : '', F.lift != null ? '副歌只比主歌响 ' + n1(F.lift) + ' dB' : '']
        ];
      },
      refine: function () { return null; }
    },
    {
      id: 'dnb', en: 'drum and bass', zh: '鼓打贝斯（Drum & Bass）', family: 'edm', steady: 'grid',
      gate: function (F) { return F.bb && !F.fo ? 1 : 0; },
      parts: function (F) {
        return [
          bpmPart(2.5, F, 150, 164, 178, 186, '鼓打贝斯'),
          rampPart(1.2, F.sync, 0.55, 0.75, '底鼓切分（' + pct(F.sync) + ' 落在拍头以外）', '底鼓切分少'),
          [1, F.hats >= 16 ? 1 : 0.3, F.hats >= 16 ? '十六分音符的碎拍' : '', '踩镲不够碎'],
          rampPart(0.8, F.sub, 0.4, 0.6, '超低频占低频的 ' + pct(F.sub), '超低频只有 ' + pct(F.sub))
        ];
      },
      refine: function () { return null; }
    },
    {
      id: 'breakbeat', en: 'breakbeat', zh: '碎拍（Breakbeat）', family: 'edm', steady: 'grid',
      gate: function (F) { return F.bb && !F.fo ? 1 : 0; },
      parts: function (F) {
        return [
          bpmPart(2, F, 118, 126, 150, 158, '碎拍'),
          rampPart(1.5, F.sync, 0.6, 0.78, '底鼓切分（' + pct(F.sync) + ' 落在拍头以外）', '底鼓切分少（' + pct(F.sync) + '）'),
          [1, F.hats >= 16 ? 1 : 0.2, F.hats >= 16 ? '十六分音符的碎拍' : '', '踩镲不够碎'],
          rampPart(0.8, F.perc, 0.4, 0.55, '打击乐占能量的 ' + pct(F.perc), '打击乐只占 ' + pct(F.perc))
        ];
      },
      refine: function () { return null; }
    },
    {
      id: 'reggaeton', en: 'reggaeton', zh: '雷鬼动（Reggaeton）', family: 'latin', steady: 'grid',
      gate: function (F) { return F.dem ? 1 : 0; },
      parts: function (F) {
        return [
          isPart(2.5, true, 'dembow 节奏型：每拍一个底鼓，军鼓卡在 3+3+2 的位置'),
          bpmPart(2, F, 80, 88, 100, 108, '雷鬼动')
        ];
      },
      refine: function () { return null; }
    },
    {
      id: 'rock', en: 'rock', zh: '摇滚（Rock）', family: 'band', steady: 'band',
      // 没有鼓组的长音、钢琴、噪声不该落到摇滚
      gate: function (F) { return !F.drums || F.fo ? 0.2 : F.sub > 0.45 ? 0.4 : 1; },
      parts: function (F) {
        var P = [
          [1.5, F.bb ? 1 : (F.hasPattern || !F.drums) ? 0.3 : 0.6, F.bb ? '2、4 拍军鼓' : '鼓被中频盖住，图形读不清', ''],
          lowPart(1.5, F.lra, 3.5, 7, '从头到尾都很满（起伏只有 ' + n1(F.lra) + ' LU）', '段落起伏 ' + n1(F.lra) + ' LU，不够满'),
          [1.2, trap(F.perc, 0.25, 0.32, 0.48, 0.55), '持续音和打击乐各占一半（打击乐 ' + pct(F.perc) + '）', '打击乐占 ' + pct(F.perc)],
          lowPart(1, F.sub, 0.15, 0.35, '超低频很少（' + pct(F.sub) + '），低频在 60 Hz 以上', '超低频占 ' + pct(F.sub) + '，太深'),
          rampPart(0.8, F.onsetRate, 2.5, 4, '每秒 ' + n1(F.onsetRate) + ' 个起音，很密', '每秒只有 ' + n1(F.onsetRate) + ' 个起音'),
          bpmPart(0.6, F, 80, 95, 150, 175, '摇滚')
        ];
        // 听出了失真吉他才加这一条（没听出的不扣分：干净的电吉他这里认不出来）
        var dist = layer(F, 'distorted_guitar');
        if (dist && dist.sure) P.push(isPart(1.5, true, '听出失真电吉他（置信度 ' + n2(dist.conf) + '）'));
        return P;
      },
      refine: function (F) {
        var dist = layer(F, 'distorted_guitar');
        if (F.details.popRock) {
          var punk = F.details.punk;
          return {
            en: punk ? 'pop rock with pop-punk influences' : 'guitar-driven pop rock',
            zh: punk ? '带流行朋克色彩的流行摇滚' : '吉他主导的流行摇滚',
            why: '主副歌反复交替，和声每小节约换 ' + n2(F.chg) + ' 次，2、4 拍反拍与电吉他并存' +
              (punk ? '，' + n0(F.bpm) + ' BPM 下闷音和放响交替，带流行朋克的推进感' : '')
          };
        }
        if (dist && dist.sure && !F.details.riff) return { en: 'hard rock', zh: '硬摇滚（Hard Rock）', why: '失真电吉他撑满中频，置信度 ' + n2(dist.conf) + '：' + dist.why };
        return null;
      }
    },
    {
      // 金属：失真吉他是硬门槛，再看失真噪声多不多、母带响不响、和声是不是围着一两个和弦的 riff 转
      id: 'metal', en: 'metal', zh: '金属（Metal）', family: 'band', steady: 'band',
      gate: function (F) { var d = layer(F, 'distorted_guitar'); return d && d.sure && F.drums ? 1 : 0; },
      parts: function (F) {
        var dc = layerConf(F, 'distorted_guitar');
        return [
          rampPart(2, dc, 0.72, 0.85, '失真电吉他置信度 ' + n2(dc) + '，大半首都在', '失真吉他置信度只有 ' + n2(dc)),
          rampPart(1.2, F.flat, 0.07, 0.11, '频谱平坦度 ' + n2(F.flat) + '：失真噪声成分很多', '频谱平坦度只有 ' + n2(F.flat) + '，失真不够重'),
          rampPart(1, F.lufs, -13, -9.5, '母带很响（' + lufsStr(F.lufs) + ' LUFS）', '母带不够响（' + lufsStr(F.lufs) + ' LUFS）'),
          lowPart(0.8, F.chg, 0.15, 0.4, '和弦几乎不动（每小节换 ' + n2(F.chg) + ' 次），靠 riff 推进', '和弦在走（每小节换 ' + n2(F.chg) + ' 次），不像 riff 音乐'),
          rampPart(0.8, F.bright, -12, -8.5, '高频很冲（' + brightStr(F) + '）', '高频不够冲（' + brightStr(F, true) + '）')
        ];
      },
      refine: function () { return null; }
    },
    {
      id: 'cinematic', en: 'cinematic', zh: '电影配乐（Cinematic）', family: 'score',
      // 有鼓的歌只有实测到速度在漂才放开：速度读不准不是证据（那只是没读出来），一条拨弦循环也不是
      gate: function (F) { return F.pulseOnly ? 0.2 : F.drums && !F.drifting ? 0.4 : 1; },
      parts: function (F) {
        var P = [
          [1.5, F.drifting ? 1 : F.drums ? 0 : F.free ? 1 : 0.6,
            F.drifting ? '实测速度在漂（' + driftRange(F) + '）' : F.free && !F.drums ? '没有鼓，也读不到固定速度的网格（律动稳定度 ' + n2(F.f.pulse) + '）' : '没有固定的鼓型', '有固定的流行鼓型'],
          lowPart(1.5, F.perc, 0.15, 0.35, '以持续音为主（打击乐只占 ' + pct(F.perc) + '）', '打击乐占 ' + pct(F.perc)),
          rampPart(1, F.lra, 5, 10, '起伏 ' + n1(F.lra) + ' LU', '起伏只有 ' + n1(F.lra) + ' LU'),
          rampPart(0.8, F.chg, 0.4, 0.9, '和弦在走（每小节换 ' + n2(F.chg) + ' 次）', '和弦几乎不动')
        ];
        // 声音类别模型在一半以上的窗里听到古典音乐才加这一条（模型没跑、或者没听到都不扣分）
        var c = F.cls.classical;
        if (c && c.share >= 0.5) P.push(isPart(1.5, true, '声音类别模型在 ' + c.over + '/' + c.windows + ' 个窗里听到古典音乐'));
        return P;
      },
      refine: function (F) {
        var c = F.cls.classical;
        if (c && c.share >= 0.5 && !F.fo && !F.dem) return { en: 'orchestral classical', zh: '管弦古典（Orchestral Classical）', why: '类别模型听到的是古典音乐（平均概率 ' + n2(c.mean) + '），按管弦古典报，不按影视配乐报' };
        return null;
      }
    },
    {
      // 钢琴独奏：要听出钢琴（琴弦的非谐和），没有鼓组，低音区就是钢琴左手，也没有别的声部。
      // 排在新古典前面：同分时按“钢琴独奏”报，新古典作为第二曲风
      id: 'piano', en: 'solo piano', zh: '钢琴独奏（Solo Piano）', family: 'score',
      gate: function (F) { var p = layer(F, 'piano'); return !p || F.drums ? 0 : p.sure ? 1 : 0.6; },
      parts: function (F) {
        var p = layer(F, 'piano'), others = F.layers.filter(function (L) { return L.id !== 'piano'; });
        var B = F.d.instruments && F.d.instruments.bass;
        return [
          rampPart(2, p ? p.conf : 0, 0.5, 0.65, p ? '听出钢琴（置信度 ' + n2(p.conf) + '，琴弦的非谐和）' : '', '钢琴的证据不够'),
          isPart(1.2, !others.length, '没有听出钢琴以外的声部', '还有' + others.map(function (L) { return L.zh; }).join('、')),
          isPart(1, !F.tbass, B && B.kind === 'none' && B.conf >= LAYER_SURE ? '低音区的音和钢琴一样起音后衰减：是钢琴左手，没有单独的贝斯' : '低音区没有单独的贝斯', '低音区还有一条单独的贝斯'),
          lowPart(0.8, F.sub, 0.03, 0.1, '没有超低频（' + pct(F.sub) + '）', '有超低频（' + pct(F.sub) + '）'),
          rampPart(0.8, F.plr, 11, 15, '峰值比响度高 ' + plrStr(F.plr) + ' dB，琴的动态没压', '峰值只比响度高 ' + plrStr(F.plr) + ' dB，压过')
        ];
      },
      refine: function () { return null; }
    },
    {
      id: 'neoclassical', en: 'neoclassical', zh: '新古典（Neoclassical）', family: 'score',
      gate: function (F) { return F.drums ? 0 : 1; },
      parts: function (F) {
        return [
          [2, F.free ? 1 : 0.3, F.drifting ? '实测速度在漂（' + driftRange(F) + '）' : '读不到固定速度的网格（律动稳定度 ' + n2(F.f.pulse) + '）', '速度是稳的'],
          lowPart(1.5, F.sub, 0.02, 0.1, '完全没有超低频（' + pct(F.sub) + '），是原声乐器的低频', '有超低频（' + pct(F.sub) + '）'),
          rampPart(1.2, F.plr, 13, 17, '峰值比响度高 ' + plrStr(F.plr) + ' dB，没有压缩', '峰值只比响度高 ' + plrStr(F.plr) + ' dB，压过'),
          lowPart(1, F.lufs, -20, -14, '响度只有 ' + lufsStr(F.lufs) + ' LUFS，没按流行母带做', '响度 ' + lufsStr(F.lufs) + ' LUFS，按古典录音来说偏响'),
          lowPart(0.8, F.perc, 0.12, 0.25, '几乎全是持续音（打击乐 ' + pct(F.perc) + '）', '打击乐占 ' + pct(F.perc))
        ];
      },
      refine: function () { return null; }
    },
    {
      // 原声民谣：没有鼓组，也没有电子声部（铺底、确定的合成器领奏、超低频）、失真和确定的钢琴；
      // 跟着稳定的拍子在弹，动态自然、母带不压，高频偏暖，空间近（混响没被判成板式以上），和声以三和弦为主。
      // 吉他本身认不出来（扫弦时差在真实录音里分不开），所以这只是“像原声民谣”的判断，描述词里不写吉他
      id: 'folk', en: 'acoustic folk', zh: '原声民谣（Acoustic Folk）', family: 'band',
      gate: function (F) {
        var sl = layer(F, 'synth_lead'), pi = layer(F, 'piano');
        if (F.drums || F.noise || !F.bpm || layer(F, 'pad') || layer(F, 'distorted_guitar') || (pi && pi.sure) || (sl && sl.sure)) return 0;
        // 板式以上的长混响是配乐的空间，不是民谣贴耳的近场
        var rc = revClass(F), wet = rc === 'plate' || rc === 'hall' || rc === 'huge';
        return (F.free ? 0.5 : 1) * (wet ? 0.7 : 1);
      },
      parts: function (F) {
        var rc = revClass(F), wet = rc === 'plate' || rc === 'hall' || rc === 'huge';
        return [
          lowPart(1.5, F.sub, 0.08, 0.2, '几乎没有超低频（' + pct(F.sub) + '）', '超低频占 ' + pct(F.sub) + '，不像原声乐器'),
          rampPart(1, F.plr, 9, 12, '峰值比响度高 ' + plrStr(F.plr) + ' dB，动态自然', '峰值只比响度高 ' + plrStr(F.plr) + ' dB'),
          lowPart(0.8, F.lufs, -12, -9, '母带不压（' + lufsStr(F.lufs) + ' LUFS）', '母带压得很响（' + lufsStr(F.lufs) + ' LUFS）'),
          lowPart(0.8, F.bright, -16, -12, '高频偏暖（' + brightStr(F) + '）', '高频偏亮（' + brightStr(F, true) + '）'),
          [1, F.bpm ? trap(F.bpm, 60, 72, 130, 150) : 0, n0(F.bpm) + ' BPM，跟着稳定的拍子在弹', F.bpm ? n0(F.bpm) + ' BPM，对民谣来说偏快' : ''],
          isPart(0.8, !wet, '空间近，混响不长', wet ? '混响很长（约 ' + n1(F.space.reverb.rt) + ' 秒），更像配乐的空间' : ''),
          lowPart(0.6, F.seventh, 0.3, 0.45, '和声以三和弦为主（七音 ' + pct(F.seventh) + '）', pct(F.seventh) + ' 的和弦带七音，更偏爵士')
        ];
      },
      refine: function () { return null; }
    },
    {
      // Chillout：2、4 拍或半速的鼓（不是四踩），70–105 BPM，母带很轻、高频收着、七和弦有颜色、鼓不抢戏、超低频不重
      id: 'chillout', en: 'chillout', zh: '弛放（Chillout）', family: 'chill', steady: 'grid',
      gate: function (F) { return F.drums && (F.bb || F.ht) && !F.fo && !F.dem && !layer(F, 'distorted_guitar') ? 1 : 0; },
      parts: function (F) {
        return [
          bpmPart(1.5, F, 62, 75, 100, 112, 'Chillout'),
          lowPart(1.2, F.lufs, -17, -13, '母带很轻（' + lufsStr(F.lufs) + ' LUFS），没往响里做', '母带偏响（' + lufsStr(F.lufs) + ' LUFS）'),
          lowPart(1, F.bright, -15, -12, '高频收着（' + brightStr(F) + '）', '高频偏亮（' + brightStr(F, true) + '）'),
          rampPart(0.8, F.seventh, 0.12, 0.25, pct(F.seventh) + ' 的和弦带七音', '七和弦只有 ' + pct(F.seventh)),
          [0.8, trap(F.perc, 0.2, 0.28, 0.45, 0.55), '鼓不抢戏（打击乐占 ' + pct(F.perc) + '）', '打击乐占 ' + pct(F.perc)],
          lowPart(0.8, F.sub, 0.25, 0.45, '超低频不重（' + pct(F.sub) + '）', '超低频很重（' + pct(F.sub) + '）')
        ];
      },
      refine: function () { return null; }
    },
    {
      // 酒廊爵士：七和弦占三成以上是硬门槛；再看有没有一条器乐领奏、速度、摇摆、段落起伏小、旋律大跳多（像即兴）
      id: 'lounge', en: 'lounge jazz', zh: '酒廊爵士（Lounge Jazz）', family: 'jazz',
      gate: function (F) { return F.tonal && F.seventh >= 0.3 && !F.fo && !F.dem && !layer(F, 'distorted_guitar') ? 1 : 0; },
      parts: function (F) {
        var M = F.mel, inst = !!(M && M.vocalLike < 0.55 && M.steady >= 0.5);
        return [
          rampPart(2, F.seventh, 0.3, 0.42, pct(F.seventh) + ' 的和弦带七音：爵士和声', '七和弦只有 ' + pct(F.seventh)),
          [1, F.swing ? ramp(F.swing.pct, 52, 58) : 0, F.swing ? '摇摆 ' + F.swing.pct + '%' : '', '没有摇摆'],
          isPart(1, inst, M ? '主旋律像一件乐器在领奏（音高稳的长音占 ' + pct(M.steady) + '）' : '', '没有一条器乐领奏'),
          bpmPart(1, F, 60, 72, 115, 130, '酒廊爵士'),
          lowPart(0.6, F.lra, 4, 8, '段落之间起伏小（' + n1(F.lra) + ' LU）', '段落起伏 ' + n1(F.lra) + ' LU'),
          rampPart(0.6, M ? M.leap : 0, 0.3, 0.5, M ? '旋律大跳多（' + pct(M.leap) + ' 的音程在四度以上），像即兴' : '', '旋律大跳不多')
        ];
      },
      refine: function () { return null; }
    },
    {
      id: 'ambient', en: 'ambient', zh: '氛围音乐（Ambient）', family: 'score',
      gate: function (F) { return F.drums ? 0 : 1; },
      parts: function (F) {
        return [
          lowPart(2, F.perc, 0.1, 0.3, '以持续音为主（打击乐只占 ' + pct(F.perc) + '）', '打击乐占 ' + pct(F.perc)),
          lowPart(1.5, F.onsetRate, 1.2, 2.5, '每秒只有 ' + n1(F.onsetRate) + ' 个起音', '每秒 ' + n1(F.onsetRate) + ' 个起音，太密'),
          lowPart(1, F.chg, 0.25, 0.7, '和弦换得慢（每小节 ' + n2(F.chg) + ' 次）', '和弦换得勤（每小节 ' + n2(F.chg) + ' 次）'),
          [0.8, F.width != null ? ramp(F.width, 0.12, 0.3) : 0, F.width != null ? '声场宽（侧声道占 ' + pct(F.width) + '）' : '', '声场不宽']
        ];
      },
      refine: function () { return null; }
    },
    {
      // 整段几乎是宽频噪声：别硬塞进摇滚或新古典
      id: 'noise', en: 'noise', zh: '噪音（Noise）', family: 'score',
      gate: function (F) { return F.noise ? 1 : 0; },
      parts: function (F) {
        return [
          rampPart(2.5, F.flat, 0.25, 0.45, '频谱平坦度 ' + n2(F.flat) + '：整段接近宽频噪声', '频谱平坦度只有 ' + n2(F.flat)),
          lowPart(1, F.clarity, 0.45, 0.65, '听不出调（调性清晰度 ' + n2(F.clarity) + '）', '有一点调性（清晰度 ' + n2(F.clarity) + '）'),
          isPart(1, !F.drums, '没有成型的鼓', '有鼓组')
        ];
      },
      refine: function () { return null; }
    }
  ];

  /** 第二曲风：同一家族、分数够高、和第一名咬得很紧，才一起写进提示词 */
  function secondGenre(G) {
    var a = G[0], b = G[1];
    return b && b.score >= 0.75 && a.score - b.score <= 0.1 && b.family === a.family && b.en !== a.en ? b : null;
  }

  function scoreGenres(F) {
    var out = GENRES.map(function (g) {
      var gate = g.gate(F), parts = g.parts(F), num = 0, den = 0, why = [], miss = [];
      parts.forEach(function (p) {
        // 听不出调时“和弦换得勤不勤”“大调还是小调”都只是噪声，太轻量不出响度时峰值比和起伏也不作数：这一项按中性算，不写进理由
        var txt = (p[2] || '') + (p[3] || '');
        if ((F.atonal && /和弦|小调|大调/.test(txt)) || (F.quiet && /峰值|起伏/.test(txt))) { num += p[0] * 0.5; den += p[0]; return; }
        num += p[0] * p[1]; den += p[0];
        if (p[1] >= 0.5) { if (p[2]) why.push(p[2]); }
        else if (p[3]) miss.push(p[3]);
      });
      // 实测到速度在漂：按固定网格做出来的曲风（steady 'grid'：电子、嘻哈）打折，漂了四分之一以上再折一半；
      // 乐队和流行（steady 'band'）只在漂了四分之一以上时打折：那是写进曲子里的渐快渐慢，不是演奏时的浮动
      if (g.steady && F.drifting && gate > 0) {
        var arc = driftArc(F), cut = g.steady === 'grid' ? (arc >= 0.25 ? 0.5 : 0.8) : (arc >= 0.25 ? 0.6 : 1);
        if (cut < 1) { gate *= cut; miss.push('实测速度在漂（' + driftRange(F) + '），不是固定速度的制作'); }
      }
      var score = gate * (den ? num / den : 0);
      var ref = gate > 0 ? g.refine(F) : null;
      return { id: g.id, en: ref ? ref.en : g.en, zh: ref ? ref.zh : g.zh, family: g.family, score: score, gate: gate, why: ref ? why.concat([ref.why]) : why, miss: miss };
    });
    out.sort(function (a, b) { return b.score - a.score; });
    return out;
  }

  // ---------- 和声：罗马数字、简谱级数、常见进行的名字 ----------

  // 和弦名认哪种拼法都行（C♯ / D♭ / C# / Db），name 按这首歌的拼法重新写
  var CHORD_RE = /^([A-G])([♯♭#b]?)(m?)$/, LETTER = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  function parseChord(name) {
    var m = CHORD_RE.exec(name || '');
    if (!m) return null;
    var root = (LETTER[m[1]] + (m[2] === '♯' || m[2] === '#' ? 1 : m[2] ? 11 : 0)) % 12, minor = m[3] === 'm';
    return { root: root, minor: minor, name: SPELL[root] + (minor ? 'm' : '') };
  }
  /** 和弦名换成这首歌的拼法（认不出的原样留着） */
  function spellChord(c) { var p = parseChord(c); return p ? p.name : c; }

  var ROMAN = ['I', '♭II', 'II', '♭III', 'III', 'IV', '♯IV', 'V', '♭VI', 'VI', '♭VII', 'VII'];
  // 小调以自然小调为参照：III、VI、VII 不带降号
  var ROMAN_MINOR = ['I', '♭II', 'II', 'III', '♯III', 'IV', '♯IV', 'V', 'VI', '♯VI', 'VII', '♯VII'];
  function roman(c, key) {
    var i = (c.root - key.tonic + 12) % 12, r = (key.mode === 'minor' ? ROMAN_MINOR : ROMAN)[i];
    return c.minor ? r.toLowerCase() : r;
  }
  var DEG = { 0: '1', 2: '2', 4: '3', 5: '4', 7: '5', 9: '6', 11: '7', 1: '♭2', 3: '♭3', 6: '♯4', 8: '♭6', 10: '♭7' };
  /** 简谱级数：小调按它的关系大调来数（Am–F–C–G 在 C 大调里是 6m–4–1–5），小三和弦后面加 m */
  function degree(c, key) {
    var major = key.mode === 'major' ? key.tonic : (key.tonic + 3) % 12;
    return DEG[(c.root - major + 12) % 12] + (c.minor ? 'm' : '');
  }
  function degDigit(c, key) {
    var major = key.mode === 'major' ? key.tonic : (key.tonic + 3) % 12;
    return DEG[(c.root - major + 12) % 12];
  }
  // 名字只用核实过的叫法；级数后面的大小三和弦也要对得上（自然音阶里的默认属性）
  var NAMED = [
    { seq: ['1', '5', '6', '3', '4', '1', '4', '5'], name: '卡农进行' },
    { seq: ['4', '5', '3', '6', '2', '5', '1'], name: '4536251 进行' },
    { seq: ['4', '5', '3', '6'], name: '王道进行（4536）' },
    { seq: ['1', '6', '4', '5'], name: '1645 进行（50 年代进行）' },
    { seq: ['6', '4', '5', '1'], name: '小室进行（6451）' },
    { seq: ['1', '5', '6', '4'], name: '1564 进行' }
  ];
  var DIATONIC_MINOR = { '2': true, '3': true, '6': true };
  function isDiatonicQuality(c, key) {
    var dg = degDigit(c, key);
    if (dg === '7' || dg.length > 1) return false;
    return !!DIATONIC_MINOR[dg] === c.minor;
  }
  function nameProgression(cs, key) {
    if (cs.length < 3) return null;
    var digits = cs.map(function (c) { return degDigit(c, key); });
    var allDia = cs.every(function (c) { return isDiatonicQuality(c, key); });
    if (!allDia) return null;
    // 先找原样对上的，再找轮换：6451 本身就是 1645 的轮换，原样对上的名字优先
    for (var r = 0; r < 12; r++) {
      for (var i = 0; i < NAMED.length; i++) {
        var n = NAMED[i], L = n.seq.length;
        if (digits.length !== L || r >= L) continue;
        var ok = true;
        for (var j = 0; j < L; j++) if (digits[(j + r) % L] !== n.seq[j]) { ok = false; break; }
        if (ok) return r === 0 ? { name: n.name, exact: true } : { name: n.name, exact: false, from: digits[0] };
      }
    }
    // 2-5-1：在循环里连续出现
    for (var k = 0; k < digits.length; k++) {
      if (digits[k] === '2' && digits[(k + 1) % digits.length] === '5' && digits[(k + 2) % digits.length] === '1') return { name: '2-5-1', exact: false, part: true };
    }
    return null;
  }

  /** 一段的和弦循环：把小节展开成和弦序列，合并相邻重复，首尾相同也合并 */
  function progression(sec, key) {
    var flat = [];
    (sec.chords || []).forEach(function (bar) { bar.forEach(function (n) { if (n !== 'N' && flat[flat.length - 1] !== n) flat.push(n); }); });
    if (flat.length > 1 && flat[0] === flat[flat.length - 1]) flat.pop();
    // G–A–G–A 这种：整段是一个更短的循环重复出来的，只留一遍
    for (var L = 1; L <= flat.length / 2; L++) {
      if (flat.length % L) continue;
      var rep = true;
      for (var q = L; q < flat.length; q++) if (flat[q] !== flat[q % L]) { rep = false; break; }
      if (rep) { flat = flat.slice(0, L); break; }
    }
    var cs = flat.map(parseChord).filter(Boolean);
    if (!cs.length) return null;
    var name = nameProgression(cs, key);
    return {
      chords: cs.map(function (c) { return c.name; }),
      chordsEn: cs.map(function (c) { return ascii(c.name); }),
      roman: cs.map(function (c) { return roman(c, key); }),
      degrees: cs.map(function (c) { return degree(c, key); }),
      name: name,
      bars: (sec.chords || []).length,
      repeats: sec.chordRepeats || 0,
      cover: sec.chordCover || 0,
      steady: (sec.chordRepeats || 0) >= 2 && (sec.chordCover || 0) >= 0.5,
      // 在调里的和弦占几成（自然音阶 + 常见借用，见 fitsKey）：不到一半，调和和弦总有一头读错了
      inKey: cs.filter(function (c) { return fitsKey(c, key); }).length / cs.length
    };
  }
  // 和弦进行能当真写出来：一半以上的和弦在调里。否则级数读出来是 ♯vii–♯iii 这种，描述词、歌词框、一句话结论都不写
  var IN_KEY_MIN = 0.5;

  function nameText(nm) {
    if (!nm) return '';
    if (nm.part) return '里面有一个 2-5-1';
    var sp = /^[0-9]/.test(nm.name) ? ' ' : '';
    return nm.exact ? '就是' + sp + nm.name : '是' + sp + nm.name + '的轮换（从 ' + nm.from + ' 级起）';
  }

  // ---------- 标签 ----------

  function moodTags(F, primary) {
    // 能量（唤醒度）的四条线索里，速度和单位时间的音符事件是音乐本身动得快不快，最直接决定听感上的激动程度；
    // 整首的响度是母带的取向、有没有鼓是编制，它们能把一首在动的歌推高一档。
    // 但慢歌（≤ 80 BPM，速度这一项本来就是 0）起音又稀（两项加起来不到 0.5，约每秒 2.75 个以下）时，
    // 光靠母带压到 −8 LUFS、副歌进了鼓，不能把它说成“中等能量”：现代抒情歌的母带一样响，鼓也照样在副歌里进来，
    // 不加这一条，同一首慢歌换一版更响的母带，情绪就从“温柔”变成“昂扬”
    var motion = ramp(F.bpm || 80, 80, 128) + ramp(F.onsetRate, 1.5, 4);
    var energy = (F.drums ? 1 : 0) + ramp(F.lufs, -16, -8) + motion;
    var slowSparse = F.bpm > 0 && F.bpm <= 80 && motion < 0.5;
    var E = slowSparse ? 'low' : energy >= 2.6 ? 'high' : energy >= 1.5 ? 'mid' : 'low';
    var minor = F.mode === 'minor';
    var modeWhy = (minor ? '小调' : '大调') + '（' + keyZh(F.d.key) + '）';
    var eWhy = slowSparse
      ? n0(F.bpm) + ' BPM 的慢歌，每秒 ' + n1(F.onsetRate) + ' 个起音' + (F.drums ? '；鼓组和 ' + lufsStr(F.lufs) + ' LUFS 的母带让声音更满，不让它更快' : '')
      : (F.drums ? '有完整鼓组，' : '没有成型的鼓，') + lufsStr(F.lufs) + ' LUFS、' + (F.bpm ? n0(F.bpm) + ' BPM、' : '') + '每秒 ' + n1(F.onsetRate) + ' 个起音';
    var quiet = lufsStr(F.lufs) + ' LUFS、每秒 ' + n1(F.onsetRate) + ' 个起音';
    // “留白多”只给起音真的稀的歌：每秒 2 个起音以上的密集音型谈不上留白
    var sparse = F.onsetRate < 2 ? quiet + '，留白多' : quiet + '，能量收着';
    var T = [];
    function add(en, zh, why) { T.push({ en: en, zh: zh, why: why, group: 'mood', slot: 'mood', pri: T.length === 0 ? 80 : T.length === 1 ? 72 : 40, short: T.length < 2 }); }
    var beat = primary.family === 'hiphop' || primary.family === 'edm' || primary.family === 'latin' || primary.family === 'chill';
    // 大小调给出的“明暗”（昂扬、忧郁、欢腾……）只在三件事都成立时才算数：调够清晰（≥ 0.6）、和声在动、不是失真吉他墙。
    //   失真吉他很确定（金属、硬摇滚都以它为门槛）：power chord 只有根音和五音，大小调本来就读不准，按能量和音色说；
    //   和声几乎不动（平均每小节换不到 0.25 次，或主和弦占和弦时长九成以上）：一个和弦的 riff 或 drone，按能量说，并点出“催眠”
    var dist = layer(F, 'distorted_guitar'), heavy = !!(dist && dist.sure && !F.noise);
    var ts = F.d.key.tonicShare, still = F.tonal && !heavy && (F.chg < 0.25 || (isNum(ts) && ts > 0.9));
    var distWhy = heavy ? '失真电吉他撑满中频（置信度 ' + n2(dist.conf) + '），power chord 只有根音和五音，情绪不按大小调判断' : '';
    var stillWhy = still ? (F.chg < 0.25 ? '和弦平均每小节只换 ' + n2(F.chg) + ' 次' : '主和弦占和弦时长的 ' + pct(ts)) + '，一个和弦一直转' : '';
    if (primary.id === 'dancepop' && F.details.dance.pop) {
      add('driving', '节奏有推进感', n0(F.bpm) + ' BPM 四踩与反拍重音交替');
      if (F.details.dance.returns.length) add('playful', '轻巧俏皮', '高音区的方波短句从前奏带到 Drop，短促的起音和反复动机带来跳跃感');
    }
    else if (primary.id === 'rock' && F.details.popRock) {
      var buoyant = !minor && F.clarity >= 0.6 && F.bpm >= 110;
      add(buoyant ? 'upbeat' : 'driving', buoyant ? '轻快明朗' : '推进感强', modeWhy + '，2、4 拍反拍，' + eWhy);
      if (F.sync >= 0.55) add('bouncy', '有弹性', '底鼓有 ' + pct(F.sync) + ' 的起音能量落在正拍以外');
    }
    else if (heavy) {
      if (E === 'high') { add('aggressive', '凶猛', distWhy + '，高能量：' + eWhy); add('heavy', '厚重', distWhy + '，频谱平坦度 ' + n2(F.flat)); }
      else if (E === 'mid') { add('heavy', '厚重', distWhy + '，中等能量：' + eWhy); if (F.drums) add('driving', '推进感强', '每秒 ' + n1(F.onsetRate) + ' 个起音，鼓一直往前推'); else add('brooding', '压抑', distWhy + '，没有成型的鼓'); }
      else { add('brooding', '压抑', distWhy + '，能量低：' + eWhy); add('heavy', '厚重', distWhy + '，频谱平坦度 ' + n2(F.flat)); }
    }
    else if (still) {
      add('hypnotic', '催眠般反复', stillWhy + '：' + eWhy);
      if (E === 'high') add(F.drums ? 'driving' : 'intense', F.drums ? '推进感强' : '激烈', '每秒 ' + n1(F.onsetRate) + ' 个起音' + (F.drums ? '，鼓一直往前推' : '') + '，' + lufsStr(F.lufs) + ' LUFS');
      else if (E === 'mid') { if (F.drums) add('driving', '有推进感', '鼓组完整，每秒 ' + n1(F.onsetRate) + ' 个起音'); else add('flowing', '有流动感', '没有成型的鼓，每秒 ' + n1(F.onsetRate) + ' 个起音'); }
      else add('calm', '平静', quiet);
    }
    else if (!F.tonal || F.clarity < 0.6) {
      // 调性不清楚（或者根本没有音高），大小调靠不住：只按能量说
      var cw = (F.noise ? '整段接近宽频噪声（平坦度 ' + n2(F.flat) + '），听不出调' : F.atonal ? '几乎全是打击乐（占 ' + pct(F.perc) + '），听不出调' : '调性不够清晰（' + n2(F.clarity) + '），大小调靠不住') + '，只按能量判断：' + eWhy;
      if (E === 'high') { add('intense', '激烈', cw); add('driving', '推进感强', '每秒 ' + n1(F.onsetRate) + ' 个起音，一直往前推'); }
      else if (E === 'mid') {
        // 没有鼓就不说“推进”；“稳”只给起伏小、速度也稳的
        if (F.drums) add('driving', '有推进感', cw); else add('flowing', '有流动感', cw);
        if (F.flat >= 0.04) add('raw', '粗粝', '频谱里噪声、失真成分多（平坦度 ' + n2(F.flat) + '）');
        else if (F.lra <= 5 && !F.free) add('steady', '稳', '全曲响度起伏只有 ' + n1(F.lra) + ' LU，能量一直在一个水平');
        // 律动感来自鼓型和拍子的稳定，不靠大小调
        else if (beat && F.hasPattern) add('groovy', '有律动感', '鼓型每小节重复，律动稳定度 ' + n2(F.f.pulse));
      }
      else { add('calm', '平静', cw); add('understated', '克制', sparse); }
    }
    else if (minor && E === 'low') { add('melancholic', '忧郁', modeWhy + '，能量低：' + eWhy); add(beat ? 'moody' : 'introspective', beat ? '阴郁' : '内省', sparse); }
    else if (minor && E === 'mid') { add('moody', '阴郁', modeWhy + '，中等能量：' + eWhy); add('nocturnal', '夜色感', modeWhy + '，' + lufsStr(F.lufs) + ' LUFS 的克制能量'); }
    else if (minor && E === 'high') { add('dark', '暗黑', modeWhy + '，高能量：' + eWhy); add('driving', '推进感强', F.fo ? n0(F.bpm) + ' BPM 的四踩一直往前推' : '每秒 ' + n1(F.onsetRate) + ' 个起音，一直往前推'); }
    else if (!minor && E === 'low') {
      if (beat) { add('chill', '放松', modeWhy + '，能量低：' + eWhy); add('mellow', '柔和', modeWhy + '，峰值比响度高 ' + plrStr(F.plr) + ' dB，没压扁'); }
      else { add('tender', '温柔', modeWhy + '，能量低：' + eWhy); add('warm', '温暖', modeWhy + (F.bpm ? '，' + n0(F.bpm) + ' BPM' + (F.bpm <= 90 ? ' 的慢歌' : '，但能量收着') : '，能量收着') + '，' + quiet); }
    }
    else if (!minor && E === 'mid') {
      if (beat) { add('feel-good', '愉悦', modeWhy + '，中等能量：' + eWhy); add('groovy', '有律动感', '鼓型每小节重复，律动稳定度 ' + n2(F.f.pulse)); }
      else { add('uplifting', '昂扬', modeWhy + '，中等能量：' + eWhy); add('hopeful', '充满希望', modeWhy + (F.lift != null && F.lift >= 1 ? '，副歌比主歌响 ' + n1(F.lift) + ' dB，情绪往上走' : '，中等能量')); }
    }
    else { add('euphoric', '欢腾', modeWhy + '，高能量：' + eWhy); add('energetic', '活力四射', modeWhy + '，' + (F.drums ? '鼓组完整，' : '') + '每秒 ' + n1(F.onsetRate) + ' 个起音'); }
    // “爵士味”说的是曲风色彩，不只是和弦带七音：爵士 / 酒廊、R&B（soul）一路的歌，或者一半以上的和弦带七音才说。
    //   它和和声里的“七和弦色彩”是同一个读数（见 CONFLICT_RULES），说了它就不再写那一条，所以优先级排在那一条（44）前面
    if (F.seventh >= 0.3 && F.tonal && (primary.family === 'jazz' || primary.id === 'rnb' || F.seventh >= 0.5)) {
      add('jazzy', '爵士味', pct(F.seventh) + ' 的和弦带七音' + (F.seventh >= 0.5 ? '（一半以上）' : '，又是' + primary.zh.replace(/（.*$/, '') + '一路的歌'));
      T[T.length - 1].pri = Math.max(T[T.length - 1].pri, 46);
      // 它是量出来的和声色彩（带七音的和弦占多少），不是按大小调和能量推出来的情绪：归到和声那一类，位置仍在曲风前后
      T[T.length - 1].group = 'harmony';
    }
    // 能量低的歌（chill、mellow）不配“大合唱感”：那种抬升多半是前面的段落抽得太空
    if (F.lift != null && F.lift >= 5 && E !== 'low') add('anthemic', '大合唱感', (edmFamily(primary) ? 'Drop' : '副歌') + '比主歌响 ' + n1(F.lift) + ' dB');
    if (F.swing && F.swing.pct >= 56) add('laid-back', '松弛', '反拍拖后到 ' + F.swing.pct + '%');
    if (primary.id === 'lofi') add('nostalgic', '怀旧', brightStr(F) + '、峰值比响度高 ' + plrStr(F.plr) + ' dB，旧录音的质感');
    if (F.free && !F.drums && !F.atonal) add('contemplative', '沉思', '没有鼓，也读不到固定速度的网格（律动稳定度 ' + n2(F.f.pulse) + '）');
    return { tags: T, energy: E };
  }

  function snareLikely(F) {
    var p = F.tperc, e = p && p.evidence && p.evidence.clap;
    return !!(e && e.hits >= 8 && p.clap <= 0.2 && e.medBursts === 1);
  }

  function specificKick(F) {
    var p = F.p;
    return F.drums && F.bb && !F.fo && !F.dem && F.reliable && !F.free && !F.changing && p && p.kickHits &&
      p.kickHits.length === 2 && p.kickHits.some(function (i) { return i % 4; }) &&
      p.kickHits.every(function (i) { return p.grid.kick[i] >= 0.7; });
  }

  function rhythmTags(F, primary) {
    var T = [];
    // slot 决定它在 Style 里的位置（拍子的“感觉”紧跟 BPM，鼓的细节放在配器后面）；pri 是超长时谁先让位；short 是精简版的候选
    function add(en, zh, why, slot, pri, short) { T.push({ en: en, zh: zh, why: why, group: 'rhythm', slot: slot, pri: pri, short: !!short }); }
    var p = F.p;
    if (F.pulseOnly) {
      add('steady pulse', '拍点稳定', '律动稳定度 ' + n2(F.f.pulse) + '，鼓型暂时无法归类', 'tempo', 72, true);
      return T;
    }
    if (!F.drums) {
      // 噪声没有乐句可“推拉”：只说没有固定拍子
      if (F.free && !F.bpm) {
        if (F.noise) add('no fixed pulse', '没有固定拍子', '律动稳定度只有 ' + n2(F.f.pulse) + '，听不出拍子', 'tempo', 85, true);
        else add('no steady pulse', '没有稳定的拍子', '律动稳定度只有 ' + n2(F.f.pulse) + '，没有读出能跟住的拍子', 'tempo', 85, true);
      }
      else if (!F.free) add('beatless', '无鼓', '没有读出成型的鼓型，打击乐只占 ' + pct(F.perc), 'drums', 82, true);
      return T;
    }
    if (!F.hasPattern) {
      add('dense, pounding drums', '密集有力的鼓', '打击乐占能量的 ' + pct(F.perc) + '、每秒 ' + n1(F.onsetRate) + ' 个起音，但鼓型被别的声部盖住，读不出固定图形', 'drums', 78, true);
      if (F.pump >= 2.5) add('sidechain pumping', '侧链泵感', '中频在拍头被压下 ' + n1(F.pump) + ' dB，拍尾回来', 'drums', 56);
      return T;
    }
    if (F.dem) add('dembow rhythm', 'dembow 节奏型', '每拍一个底鼓，军鼓落在 3+3+2 的位置', 'drums', 80, true);
    else if (F.fo) add('four-on-the-floor kick', '四踩底鼓', '底鼓四拍都打：' + posList([0, 4, 8, 12]) + ' 拍的力度都在 ' + n2(Math.min(p.grid.kick[0], p.grid.kick[4], p.grid.kick[8], p.grid.kick[12])) + ' 以上', 'drums', 80, true);
    var sn = p.grid.snare, bar16 = sn.length >= 16;
    if (F.bb && !F.dem) {
      // 军鼓那一路分不出是军鼓还是拍手，不按曲风猜
      if (primary.id === 'trap') add('trap drums with snare on 2 and 4', 'trap 鼓（军鼓在 2、4 拍）', F.halved ? '按 ' + n0(F.bpm) + ' BPM 数；鼓机网格上是 ' + n0(F.grid) + ' BPM 的半速' : '军鼓在 2、4 拍', 'drums', 79, true);
      else if (snareLikely(F)) add('snare backbeat on 2 and 4', '军鼓落在第 2、4 拍', '2、4 拍突出，' + ((F.tperc.why && F.tperc.why.clap) || '鼓点以单次起音为主，拍手得分低'), 'drums', 79, true);
      else add('backbeat on 2 and 4', '2、4 拍军鼓（或拍手）', bar16 ? '军鼓那一路在 2、4 拍最响（' + n2((sn[4] + sn[12]) / 2) + '，第 1、3 拍 ' + n2((sn[0] + sn[8]) / 2) + '）' : '军鼓那一路在 2、4 拍最响', 'drums', 79, true);
    }
    if (F.ht && !F.bb) add('half-time groove', '半速律动', bar16 ? '军鼓最重的是第 3 拍（' + n2(sn[8]) + '），第 2、4 拍只有 ' + n2(sn[4]) + ' / ' + n2(sn[12]) : '军鼓最重的是第 3 拍', 'tempo', 76, true);
    if (F.offHats) add('offbeat open hi-hats', '反拍开镲', '踩镲在每拍后半拍最响', 'drums', 62, true);
    else if (F.hats === 16) add('16th-note hi-hats', '十六分音符踩镲', '踩镲铺满每个十六分', 'drums', 60, true);
    else if (F.hats === 8) add('8th-note hi-hats', '八分音符踩镲', '踩镲走八分', 'drums', 60, true);
    if (specificKick(F)) add('syncopated kick on ' + p.kickHits.map(posName).join(' and '), '切分底鼓落在 ' + posList(p.kickHits),
      '底鼓网格的强击位置为 ' + posList(p.kickHits) + '，按十六分音符计，& 表示后半拍', 'drums', 54);
    else if (F.sync >= 0.65 && !F.fo && !F.dem) add('syncopated kicks', '切分底鼓', pct(F.sync) + ' 的底鼓落在拍头以外', 'drums', 48);
    if (F.swing && F.swing.pct >= 54) {
      var lv = F.swing.level === 16 ? '16th' : '8th', lvz = F.swing.level === 16 ? '十六分音符' : '八分音符';
      var feel = F.swing.pct >= 64 ? 'shuffle' : 'swing';
      add('swung ' + lv + ' notes (~' + F.swing.pct + '% ' + feel + ')', lvz + '摇摆约 ' + F.swing.pct + '%' + (feel === 'shuffle' ? '（接近三连音的 shuffle）' : ''),
        '反拍的' + lvz + '落在 ' + F.swing.pct + '% 处（50% 是完全平直）', 'tempo', 66);
    } else if (F.swing && F.swing.pct <= 52) {
      // 反拍位置和局部速度的变化分别描述
      if (F.slightDrift) add('straight, unswung feel', '平直不摇摆的律动', '反拍正好落在 ' + F.swing.pct + '% 处，没有摇摆', 'tempo', 34);
      else add('straight groove', '平直律动', '反拍正好落在 ' + F.swing.pct + '% 处，没有摇摆', 'tempo', 34);
    }
    if (F.pump >= 2.5) add('sidechain pumping', '侧链泵感', '中频在拍头被压下 ' + n1(F.pump) + ' dB，拍尾回来', 'drums', 56);
    return T.concat(drumChangeTags(F, primary));
  }

  /** 主歌和副歌的第一段（都要有鼓、读得出鼓型） */
  function verseChorus(F) {
    var pick = function (role) { return F.secs.filter(function (s) { return s.role === role && s.pattern && drumOn(s); })[0] || null; };
    return { v: pick('verse'), c: pick('chorus') };
  }
  function hookWord(primary) { return edmFamily(primary) ? 'drop' : 'chorus'; }

  /** 主歌和副歌的鼓不是一套：把差别写成描述词 */
  function drumChangeTags(F, primary) {
    var T = [];
    if (!F.drums || !F.hasPattern || F.loop) return T;
    var vc = verseChorus(F), v = vc.v, c = vc.c;
    if (!v || !c) return T;
    var vp = v.pattern, cp = c.pattern, hw = hookWord(primary), hz = hw === 'drop' ? 'Drop' : '副歌';
    function add(en, zh, why, pri) { T.push({ en: en, zh: zh, why: why, group: 'rhythm', slot: 'drums', pri: pri }); }
    // dembow 每拍也有底鼓：不当成“换成四踩”
    if (cp.fourOnFloor && !vp.fourOnFloor && !cp.dembow && !vp.dembow) add('sparser kick in the verses', '主歌底鼓更稀', '主歌的底鼓' + kickText(vp.kickHits) + '，' + hz + '四拍都打', 40);
    if (hatDivOf(cp) > hatDivOf(vp) && DIV_ZH[hatDivOf(vp)] && DIV_ZH[hatDivOf(cp)]) add('hi-hats double up in the ' + hw, hz + '踩镲加密', '踩镲从主歌的' + DIV_ZH[hatDivOf(vp)] + '加密到' + hz + '的' + DIV_ZH[hatDivOf(cp)], 38);
    var htTo = !vp.halfTime || vp.backbeat || cp.halfTime ? null : cp.backbeat ? ['a 2-and-4 backbeat', '回到 2、4 拍'] : cp.dembow ? ['dembow', '换成 dembow'] : cp.fourOnFloor ? ['four-on-the-floor', '换成四踩'] : null;
    if (htTo) add('half-time verses', '主歌是半速鼓', '主歌的军鼓最重在第 3 拍，' + hz + htTo[1], 38);
    return T;
  }

  /** 拍号和速度的稳定程度 */
  function tempoFeelTags(F) {
    var T = [];
    function add(en, zh, why, pri, short) { T.push({ en: en, zh: zh, why: why, group: 'tempo', slot: 'tempo', pri: pri, short: !!short }); }
    // 3/4 只在拍子稳的时候说：自由速度的歌，小节线本身就是猜的
    if (F.meter === 4 && F.bpm && F.reliable && F.hasPattern && !F.free && !F.changing) add('4/4 time', '4/4 拍', '四拍成组，鼓型按 16 格划分', 50);
    if (F.meter === 3 && F.bpm && !F.free) add('3/4 time', '3/4 拍', '强拍每 3 拍回来一次：按 3 拍一小节对得最齐', 84, true);
    // 每 16 拍的局部速度在 0.12%–1% 之间浮动：语料里程序化的电子乐都在 0.08% 以下，现场乐队在 0.13% 以上
    if (F.slightDrift) add('slight tempo drift', '细微速度浮动', '每 16 拍算一次局部速度，波动 ' + n2(F.drift * 100) + '%', 30);
    return T;
  }

  /** 150 Hz 以下的宽度：和“低频”那一块用同一套分档 */
  function lowWidth(w) { return w < 0.02 ? '低频收在正中间' : w < 0.1 ? '低频基本收在中间' : '低频也是开的（150 Hz 以下侧声道 ' + pct(w) + '）'; }
  /** 声场宽在哪一段：按三个频段量到的数说，不套“高频开、低频收”的固定句子 */
  function widthWhere(F) {
    if (F.wLow == null) return '';
    var top = F.wHi >= F.wMid && F.wHi >= F.wLow ? '高频' : F.wMid >= F.wLow ? '中频' : '低频';
    if (top === '低频') return '最宽的反而是低频（150 Hz 以下侧声道 ' + pct(F.wLow) + '），低频没有收在中间';
    return top + '最宽，' + lowWidth(F.wLow);
  }

  function soundTags(F, primary) {
    var T = [];
    // 低频的类型（贝斯 / 超低频）归到“配器”这一组，其余是“音色与制作”
    function add(en, zh, why, slot, pri, short, group) { T.push({ en: en, zh: zh, why: why, group: group || (slot === 'instrument' ? 'instrument' : 'sound'), slot: slot, pri: pri, short: !!short }); }
    // 低频是配器的一部分（贝斯 / 超低频），放在配器的位置上。
    // 超低频：只说量到的长短和多少，不按曲风猜是不是 808；整段是噪声时，低频也只是噪声的一部分
    // 低频的量（d.low）和贝斯的类型（timbre）合成一句，见 bassTag
    var bt = bassTag(F);
    if (bt) add(bt[0], bt[1], bt[2], 'instrument', 56, true);
    if (!F.noise) {
      // 超低频有一定分量、却是一下一下的：跟着底鼓和贝斯的起音走
      if (F.drums && F.sub >= 0.25 && F.sustain <= 0.35) add('short, punchy low-end hits', '短促有力的低频', '超低频占低频的 ' + pct(F.sub) + '，持续度只有 ' + pct(F.sustain) + '：低频一下一下地跟着起音走', 'instrument', 34);
    }
    // 母带：只看峰值比响度。整体调小了的压缩母带也是压缩过的；太轻量不出响度的不写
    if (!F.quiet) {
      if (F.lufs >= -9 && F.plr <= 10) {
        if (F.plr < 7) add('loud, heavily compressed master', '压得很死的响亮母带', lufsStr(F.lufs) + ' LUFS，峰值只比响度高 ' + plrStr(F.plr) + ' dB：瞬态被压平了', 'mix', 48, true);
        else add('loud modern master', '响亮的现代母带', lufsStr(F.lufs) + ' LUFS，峰值只比响度高 ' + plrStr(F.plr) + ' dB', 'mix', 48, true);
      }
      else if (F.plr >= 14) {
        // 段落之间起伏很小（满到尾）时不说“dynamic”，免得和“音墙”打架
        if (F.lra > 4) add('dynamic, uncompressed mix', '不压缩的大动态混音', '峰值比响度高 ' + plrStr(F.plr) + ' dB（' + lufsStr(F.lufs) + ' LUFS），全曲起伏 ' + n1(F.lra) + ' LU', 'mix', 48, true);
        else add('open transients', '瞬态没被压扁', '峰值比响度高 ' + plrStr(F.plr) + ' dB，但全曲起伏只有 ' + n1(F.lra) + ' LU：段落之间是满的，瞬态没压', 'mix', 46, true);
      }
    }
    if (F.bright <= -20) add('warm, rolled-off highs', '高频收敛的温暖音色', brightStr(F), 'mix', 46, true);
    else if (F.bright >= -11) add('bright, airy top end', '明亮通透', brightStr(F, true), 'mix', 46, true);
    var hiWide = F.wHi != null && F.wHi >= 0.25;
    var wide = hiWide || (F.width != null && F.width >= 0.2);
    if (wide) {
      add('wide stereo image', '宽阔的立体声场', (hiWide ? '2.5 kHz 以上侧声道占 ' + pct(F.wHi) + '（全频段 ' + pct(F.width || 0) + '）' :
        '全频段侧声道占 ' + pct(F.width) + (F.wLow != null ? '（150 Hz 以下 ' + pct(F.wLow) + '，150 Hz–2.5 kHz ' + pct(F.wMid) + '，2.5 kHz 以上 ' + pct(F.wHi) + '）' : '')) +
        (F.wLow != null ? '，' + widthWhere(F) : ''), 'mix', 44, true);
    }
    else if (F.width != null && F.width < 0.03 && (F.wHi == null || F.wHi < 0.08)) add('narrow, mono-focused mix', '集中在中间的窄声场', '侧声道只占 ' + pct(F.width), 'mix', 40, true);
    if (F.perc >= 0.6) add('punchy percussive mix', '打击感强的混音', '打击乐成分占能量的 ' + pct(F.perc), 'mix', 42, true);
    else if (F.perc <= 0.2) {
      // 持续音为主。“饱满的铺底”得真有铺底的声部（timbre 报出了 Pad）；钢琴独奏的持续音是琴音的余响；都不是就只说持续音为主
      var padL = layer(F, 'pad'), sus = '打击乐成分只占 ' + pct(F.perc) + '，其余都是持续音';
      if (padL) add('lush sustained textures', '饱满绵长的铺底质感', sus + '；Pad 置信度 ' + n2(padL.conf), 'mix', 42, true);
      else if (soloPiano(F)) add('sustain-pedal resonance', '延音踏板的余响', '钢琴独奏（钢琴置信度 ' + n2(layer(F, 'piano').conf) + '），' + sus + '：琴音之间余音不断，像一直踩着延音踏板', 'mix', 42, true);
      else add('mostly sustained tones', '以持续音为主的质感', sus + '；没有听出 Pad 这类铺底声部，不说“铺底”', 'mix', 38, true);
    }
    if (F.flat >= 0.09) add('gritty, noisy texture', '颗粒 / 噪声质感', '频谱平坦度 ' + n2(F.flat) + '：噪声和失真成分多', 'mix', 40);
    if (F.lra >= 10) add('big dynamic contrast', '段落动态反差大', '全曲起伏 ' + n1(F.lra) + ' LU', 'mix', 32);
    else if (F.lra <= 4 && F.drums && F.perc < 0.5) add('dense wall-of-sound mix', '音墙式的密集混音', '全曲起伏只有 ' + n1(F.lra) + ' LU，从头满到尾', 'mix', 40);
    // 低频在整首里的分量（150 Hz 以下占全频能量）：语料里俱乐部低音的歌在 85% 以上，原声和人声为主的歌在 20% 以下
    if (F.lowShare != null && !F.noise) {
      if (F.lowShare >= 0.85) add('bass-heavy mix', '低频很重的混音', '150 Hz 以下占全频能量的 ' + pct(F.lowShare), 'mix', 30);
      else if (F.lowShare <= 0.2 && !F.atonal) add('light low end', '低频很轻', '150 Hz 以下只占全频能量的 ' + pct(F.lowShare) + '，能量在中频', 'mix', 30);
    }
    // 低频的声像：收在正中是常规做法，只在有鼓、有超低频时提；开得很宽是少见的特点
    if (F.wLow != null && !F.noise) {
      if (F.wLow < 0.02 && F.drums && F.sub >= 0.1) add('mono low end', '低频收在正中', '150 Hz 以下侧声道只占 ' + pct(F.wLow), 'mix', 14);
      else if (F.wLow >= 0.15) add('stereo-wide low end', '低频也铺得很开', '150 Hz 以下侧声道占 ' + pct(F.wLow), 'mix', 24);
    }
    // 听出了主旋律就按旋律的音来数五声（melodyTags 里），没有才按整首的音高能量
    if (F.penta >= 0.58 && !F.atonal && !(F.mel && F.mel.scale)) add('pentatonic melody', '五声音阶旋律', pct(F.penta) + ' 的音高能量落在五声音阶上', 'melody', 50, false, 'melody');
    return T;
  }

  /**
   * 低频的那一条描述词：d.low 量到的超低频分量（多少、长短）和 timbre 听出的贝斯类型合成一句。
   * 贝斯类型要置信度 ≥ 0.65 才写；“拨弦感”只在有鼓组的歌里写（没有鼓时低音区常是键盘、手风琴、大提琴的左手，衰减的包络分不开）；
   * 超低频是持续的长音、贝斯却读成拨弦式：两个测量打架，只留 d.low 的那句
   */
  function bassTag(F) {
    if (F.noise) return null;
    var low = F.sub >= 0.5 && F.sustain >= 0.6 ? 'sus' : F.sub >= 0.45 ? 'deep' : F.sub <= 0.12 && F.drums ? 'tight' : null;
    var B = F.tbass, kind = B && B.conf >= LAYER_SURE && !(B.kind === 'plucked' && !F.drums) ? B.kind : null;
    // 808 式的低音（音区、超低频占比、衰减都量过，见 timbre）：直接按它报，不再按“拨弦感 / 超低频”拆开说
    var is808 = !!(kind && F.bass808);
    if (kind === 'plucked' && low === 'sus' && !is808) kind = null;
    var lowWhy = low === 'sus' ? '60 Hz 以下占低频能量的 ' + pct(F.sub) + '，持续度 ' + pct(F.sustain) : low === 'deep' ? '60 Hz 以下占低频能量的 ' + pct(F.sub) : low === 'tight' ? '超低频只占 ' + pct(F.sub) + '，低频集中在 60–250 Hz' : '';
    var bWhy = kind ? respell(B.why) + '（贝斯类型置信度 ' + n2(B.conf) + '）' : '';
    var why = [lowWhy, bWhy].filter(Boolean).join('；');
    if (is808) return [B.en, B.zh, bWhy];
    if (kind === 'sub' && B.glide >= 0.3) return ['gliding sub bass', '带滑音的超低频贝斯', why];
    var W = {
      sus: { synth: ['deep sustained synth bass', '持续的合成器超低频'], _: ['deep sustained sub bass', '持续的超低频'] },
      deep: { plucked: ['deep plucky bass', '深沉的拨弦感贝斯'], synth: ['deep synth bass', '深沉的合成器贝斯'], _: ['deep sub bass', '深沉的超低频'] },
      tight: { plucked: ['tight, plucky mid-bass', '紧实的拨弦感中低频贝斯'], synth: ['tight synth bass', '紧实的合成器贝斯'], _: ['tight mid-bass', '紧实的中低频贝斯'] },
      none: { plucked: ['plucky bass', '拨弦感的贝斯'], synth: ['synth bass', '合成器贝斯'] }
    }[low || 'none'];
    var w = W[kind] || W._;
    return w ? [w[0], w[1], why] : null;
  }

  /**
   * 每类段落的主旋律：中位音高（按小节数 × 有旋律的比例加权）和最高音；这一类段落几乎没有旋律就是 null。
   * bars：算进来的段落一共多少小节（窗口太短，中位就是几个音凑出来的）
   */
  function roleLead(F, role) {
    var num = 0, den = 0, hi = null, lo = null, bars = 0;
    F.secs.forEach(function (s) {
      var L = s.arr && s.arr.lead;
      if (s.role !== role || !L || !isNum(L.median) || !(L.voiced >= 0.1)) return;
      var w = Math.max(1, s.bars || 1) * L.voiced;
      bars += Math.max(1, s.bars || 1);
      num += L.median * w; den += w;
      if (isNum(L.hi)) hi = hi == null ? L.hi : Math.max(hi, L.hi);
      if (isNum(L.lo)) lo = lo == null ? L.lo : Math.min(lo, L.lo);
    });
    return den ? { median: num / den, hi: hi, lo: lo, bars: bars } : null;
  }

  /** 主旋律的几个读数换成中文依据（描述词、完整描述、旋律块共用） */
  function melWhy(M) {
    var v = M.vibrato || {};
    return {
      range: '主旋律稳健音域 ' + noteName(M.lo, 1) + '–' + noteName(M.hi, 1) + '（按时值取 5% 和 95% 分位，跨 ' + M.span + ' 个半音），中位 ' + noteName(M.median, 1),
      vib: '0.3 秒以上的长音里 ' + pct(v.share || 0) + ' 带颤音' + (v.rate ? '，约 ' + n1(v.rate) + ' Hz、上下 ' + n0(v.extent || 0) + ' 音分' : ''),
      glide: pct(M.glide) + ' 的换音是滑过去的（不是跳过去的）',
      steady: pct(M.steady) + ' 的长音音高抖动不到 8 音分'
    };
  }

  /** 钢琴独奏：钢琴很确定、是唯一报出来的家族，没有鼓、也没有单独的贝斯（低音区是钢琴左手） */
  function soloPiano(F) {
    var piano = layer(F, 'piano');
    return !!(piano && piano.sure && F.layers.length === 1 && !F.drums && !F.tbass);
  }
  /**
   * 选了人声、量到的旋律却是乐器时，Style 里怎么叫这条线：报出了合成器主音就用它的名字（timbre 的合成器主音本来就是从这条线认的，
   * 这时把音域并进那一条，不再单写一遍；合成器主音只是含糊地报出来（“音高很平的领奏线”）时补上“器乐”，免得挨着人声被读成歌手那条线）；
   * 钢琴独奏时是钢琴的旋律；否则就叫“器乐领奏线”
   */
  function leadNoun(F) {
    var sl = layer(F, 'synth_lead'), n;
    if (sl) n = { en: sl.en.replace(/^(.+ )?lead line$/, function (m, pre) { return (pre || '') + 'instrumental lead line'; }), zh: sl.zh.replace(/领奏线$/, '器乐领奏线'), layer: sl };
    else if (soloPiano(F)) n = { en: 'piano melody', zh: '钢琴旋律', layer: null };
    else n = { en: 'instrumental lead line', zh: '器乐领奏线', layer: null };
    // 同一份 Style 里第二次起的叫法：两个词的名字（synth lead、piano melody）照用；长的（instrumental lead line、
    // steady-pitched instrumental lead line）只在第一条里写全，后面说“这条领奏线”，不一连重复三遍
    n.short = n.en.split(' ').length <= 2 ? { en: n.en, zh: n.zh } : { en: 'the lead line', zh: '这条领奏线' };
    return n;
  }

  /**
   * 旋律与人声。这条线和人声的关系按 lineRole：
   *   voice：音域（带声部名）和唱法（颤音、滑音）算到人声头上，紧跟在人声后面；
   *   inst：用户选了人声，这条线却是乐器——叫它的乐器名字，连同它的音域、最高音、音程和乐句一起放到 lead 那一格（配器和鼓后面），
   *         尽量不挨着“female vocals”，免得被当成歌手的音域；
   *   unsure：音域、最高音都不写；像人声但男女对不上时唱法照写；
   *   none：没选人声，只说“主旋律”在哪个音区。
   * 跨度超过两个八度（混进了别的声部）时只有中位可信：音程、乐句、节奏、音阶、动机、颤音这些也都不写
   */
  function melodyTags(F, opts, primary) {
    var M = F.mel, T = [];
    if (!M || F.details.mixed) return T;
    var R = F.line || lineRole(F, opts);
    function add(en, zh, why, pri, slot, short, lead) { var t = { en: en, zh: zh, why: why, group: 'melody', slot: slot, pri: pri, short: !!short }; if (lead) t.lead = true; T.push(t); }
    var sane = R.sane, reg = register(M.median);
    var v = M.vibrato || {}, vl = R.vl;
    var hw = hookWord(primary), hz = hw === 'drop' ? 'Drop' : '副歌';
    var inst = R.kind === 'inst', noun = inst ? leadNoun(F) : null, sn = noun ? noun.short : null;
    // 副歌冲到全曲最高音：最高的长音落在副歌，并且比主歌最高音还高 2 个半音以上。
    // 最高音要在稳健音域上方 3 个半音以内（再高多半是泛音或别的声部）；算到人声头上时还得唱得到。
    // 音域没算到人声头上（unsure）时也不写：一个具体的音名挨着人声，会被当成歌手要唱到的音
    var vL = roleLead(F, 'verse'), cL = roleLead(F, 'chorus');
    var pk = M.peak, pkSec = pk && F.secs[pk.section];
    var soar = !!(sane && F.bpm && pk && pkSec && pkSec.role === 'chorus' && vL && vL.hi != null && pk.midi >= vL.hi + 2 && pk.midi <= M.hi + 3 && R.kind !== 'unsure' && (R.kind !== 'voice' || pk.midi <= SING_HI));
    // 印出来的音域上沿：稳健音域是按时值取的 95% 分位，副歌里最高的长音可能比它还高 1–3 个半音。
    // 写了“冲到”某音，音域就写到那个音，不让“（B2–A4）……冲到 B4”看起来自相矛盾；
    // 写到那个音就装不进声部的音域时，不写“冲到”，音域照旧
    var top = soar && pk.midi > M.hi ? pk.midi : M.hi;
    if (soar && R.kind === 'voice' && R.vt && top > R.vt.hi + VOICE_TOL) { soar = false; top = M.hi; }
    var W = melWhy(M), rangeEn = noteName(M.lo) + '–' + noteName(top), rangeZh = noteName(M.lo, 1) + '–' + noteName(top, 1);
    if (top > M.hi) W.range += '；上沿写到' + hz + '里最高的长音 ' + noteName(top, 1) + '（比 95% 分位高 ' + (top - M.hi) + ' 个半音）';
    // 选了人声、这条线是乐器：它的所有特征都跟着它放在配器那一格
    var slotOf = function (s) { return inst ? 'lead' : s; };
    var vocalZh = R.chosen ? VOCALS[opts.vocal].zh : '';
    var instWhy = inst ? '；你选了' + vocalZh + '，但这条线' + (R.why === 'inst' ? '更像乐器（像人声程度 ' + n2(vl) + '）' : '的高低两头超出了人声能唱到的 C2–E6') + '，当成器乐领奏写，不算到人声头上' : '';
    if (R.kind === 'voice') {
      if (R.vt) add(R.vt.en + ' range ' + rangeEn, R.vt.zh + '音域 ' + rangeZh,
        W.range + '：中位加上音域读成' + R.vt.zh + '，整个音域落在' + R.vt.zh + '的 ' + voiceSpan(R.vt, 1) + ' 里（上下放宽 2 个半音；只读音区，男女是你选的）', 70, 'vocal', true);
      else add('melody range ' + rangeEn, '旋律音域 ' + rangeZh, W.range + '：男女对唱混在一条线里，只报整体音域', 66, 'vocal');
    } else if (inst) {
      var nw = noun.layer ? '；' + noun.en + ' 的依据：置信度 ' + n2(noun.layer.conf) + '，' + noun.layer.why : '';
      if (sane) add(noun.en + ' in the ' + reg.en + ' register (' + rangeEn + ')', noun.zh + '在' + reg.zh + '（' + rangeZh + '）', W.range + instWhy + nw, 60, 'lead', false, true);
      else add(noun.en + ' centred on ' + noteName(M.median), noun.zh + '围绕 ' + noteName(M.median, 1), W.range + '；跨度超过两个八度，多半混进了别的声部，只报中位' + instWhy + nw, 50, 'lead', false, true);
    } else if (R.kind === 'none') {
      if (sane) add('lead melody in the ' + reg.en + ' register (' + rangeEn + ')', '主旋律在' + reg.zh + '（' + rangeZh + '）', W.range, 62, 'melody', true);
      else add('lead melody centred on ' + noteName(M.median), '主旋律围绕 ' + noteName(M.median, 1), W.range + '；跨度超过两个八度，多半混进了别的声部，只报中位', 50, 'melody');
    }
    // 唱法 / 奏法（颤音、滑音）：读数来自混了别的声部的线时不写
    if (sane) {
      // 当成人声（或者像人声、只是男女对不上）：算到人声的唱法上。“明显的颤音”要够常见（≥ 18% 的长音）也够宽（上下 ≥ 30 音分）
      if (R.kind === 'voice' || R.why === 'type') {
        if (v.share >= 0.18 && v.extent >= 30) add('expressive vibrato', '明显的颤音', W.vib, 52, 'vocal');
        else if (v.share >= 0.1) add('light vibrato', '轻微的颤音', W.vib, 40, 'vocal');
        else if (v.share < 0.05 && M.steady >= 0.5) add('straight-toned delivery', '直声几乎不加颤音', W.vib + '，' + W.steady, 40, 'vocal');
        if (M.glide >= 0.35) add('smooth slides between notes', '音与音之间常有滑音', W.glide, 46, 'vocal');
      } else if (R.kind === 'none' || inst) {
        // 器乐领奏线的名字在音域那一条里写全了，这几条用短的叫法（synth lead / 这条领奏线），不一连重复
        var ln = inst ? sn.en : 'lead line', lz = inst ? sn.zh : '主旋律';
        if (v.share >= 0.18 && v.extent >= 15 && M.glide >= 0.3) add(ln + ' with vibrato and slides', lz + '带颤音和滑音', W.vib + '；' + W.glide, 44, slotOf('melody'), false, inst);
        else if (v.share >= 0.18 && v.extent >= 15) add(ln + ' with vibrato', lz + '带颤音', W.vib, 40, slotOf('melody'), false, inst);
        else if (M.glide >= 0.35) add(inst ? ln + ' glides between notes' : 'gliding ' + ln, lz + '多滑音', W.glide, 40, slotOf('melody'), false, inst);
        else if (v.share >= 0.1) add(ln + ' with light vibrato', lz + '带一点颤音', W.vib, 34, slotOf('melody'), false, inst);
      }
    }
    if (!sane) return T;
    if (soar) {
      var pkWhy = time(pk.t) + ' ' + hz + '里的最高长音是 ' + noteName(pk.midi, 1) + '，主歌最高只到 ' + noteName(vL.hi, 1);
      if (inst) add(sn.en + ' soars to ' + noteName(pk.midi) + ' in the ' + hw, sn.zh + '在' + hz + '冲到 ' + noteName(pk.midi, 1), pkWhy, 48, 'lead', false, true);
      else add(hw + ' melody soars to ' + noteName(pk.midi), hz + '旋律冲到 ' + noteName(pk.midi, 1), pkWhy, 48, R.kind === 'voice' ? 'vocal' : 'melody');
    }
    // 主歌压低、副歌抬高：两类段落的中位音高差 3 个半音以上。
    // 这条线像人声的程度说不准（0.4–0.5，可能是乐器）时不写：挨着人声的“副歌抬高一个八度”会被当成要歌手这么唱。
    // 像人声、只是音域和选的男 / 女声对不上（why 'type'）时照写：这是相对的高低，不是具体的音
    var maybeInst = R.kind === 'unsure' && R.why !== 'type';
    if (F.bpm && vL && cL && cL.median - vL.median >= 3 && !maybeInst) {
      var up = cL.median - vL.median, upWhy = '主歌旋律中位 ' + noteName(vL.median, 1) + '，' + hz + ' ' + noteName(cL.median, 1) + '（高 ' + n0(up) + ' 个半音）';
      if (inst) add(up >= 11 ? sn.en + ' jumps up an octave in the ' + hw : sn.en + ' climbs higher in the ' + hw, up >= 11 ? sn.zh + '在' + hz + '整体抬高一个八度' : sn.zh + '主歌压低、' + hz + '抬高', upWhy, 46, 'lead', false, true);
      else add(up >= 11 ? hw + ' melody jumps up an octave' : 'low verses, higher ' + hw + ' melody', up >= 11 ? hz + '旋律整体抬高一个八度' : '主歌压低、' + hz + '旋律抬高', upWhy, 46, R.kind === 'voice' ? 'vocal' : 'melody');
    }
    // 音程：级进为主 / 大跳多
    if (M.stepwise >= 0.62) add('mostly stepwise melody', '旋律以级进为主', pct(M.stepwise) + ' 的相邻音程在全音以内', 42, slotOf('melody'), false, inst);
    else if (M.leap >= 0.45 && M.stepwise <= 0.35) add('leaping melody with wide intervals', '大跳多的旋律', pct(M.leap) + ' 的相邻音程在四度以上（常见的最大跳进 ' + M.bigLeap + ' 个半音），级进只占 ' + pct(M.stepwise), 42, slotOf('melody'), false, inst);
    // 节奏：落在拍外多、还常抢拍是切分；几乎都落在拍上是“踩着拍子唱 / 奏”；随机落点大约 75% 在拍外，所以门槛要高
    // 拍子是自由的（rubato）或没有拍子：“拍上 / 拍外”无从谈起
    if (M.offbeat != null && F.bpm && !F.free && !F.changing) {
      if (M.offbeat >= 0.65 && M.anticip >= 0.15) add('syncopated phrasing', '切分的乐句', pct(M.offbeat) + ' 的音落在反拍或十六分的 e / a 上，' + pct(M.anticip) + ' 提前半拍或一个十六分抢进来', 44, slotOf('melody'), false, inst);
      else if (M.anticip >= 0.3) add('phrases pushed ahead of the beat', '乐句常抢在拍前', pct(M.anticip) + ' 的音提前半拍或一个十六分抢进来', 40, slotOf('melody'), false, inst);
      else if (M.offbeat <= 0.35) add('on-the-beat phrasing', '踩在拍上的乐句', '只有 ' + pct(M.offbeat) + ' 的音落在拍外', 30, slotOf('melody'), false, inst);
    }
    var phr = '乐句中位 ' + n1(M.phrase) + ' 秒' + (M.phraseBars ? '（约 ' + n1(M.phraseBars) + ' 小节）' : '');
    // 乐句长短按小节算（同样 2.8 秒，63 BPM 下还不到一小节）：有拍子时，中位 ≥ 1.5 小节并且 ≥ 2.5 秒才是长线条，≤ 0.5 小节并且 ≤ 1 秒才是短促；
    // 没有拍子（或中途换速度）才只看秒数：≥ 3 秒长、≤ 0.9 秒短
    var phB = F.bpm && !F.changing && isNum(M.phraseBars) && M.phraseBars > 0 ? M.phraseBars : null;
    var longPh = phB != null ? phB >= 1.5 && M.phrase >= 2.5 : M.phrase >= 3, shortPh = phB != null ? phB <= 0.5 && M.phrase > 0 && M.phrase <= 1 : M.phrase > 0 && M.phrase <= 0.9;
    if (longPh) add('long flowing phrases', '长线条的乐句', phr, 34, slotOf('melody'), false, inst);
    else if (shortPh) add('short, punchy phrases', '短促的乐句', phr, 34, slotOf('melody'), false, inst);
    if (M.density >= 3) add('busy, rhythmic melody', '音符密集的旋律', '有旋律的时间里每秒 ' + n1(M.density) + ' 个音', 36, slotOf('melody'), false, inst);
    else if (M.density > 0 && M.density <= 1.4) add('sparse melody with long held notes', '音少、长音多的旋律', '有旋律的时间里每秒只有 ' + n1(M.density) + ' 个音', 36, slotOf('melody'), false, inst);
    if (M.repeat >= 0.3) add('repeating melodic motif', '反复出现的旋律动机', pct(M.repeat) + ' 的乐句在别处以同样的音程和节奏再出现', 38, slotOf('melody'), false, inst);
    var sc = M.scale;
    // 音阶：随便一条调内旋律大约 70% 落在五声上，所以 90% 以上才算五声旋律
    if (sc && sc.penta >= 0.9 && F.tonal) add('pentatonic melody', '五声音阶旋律', '主旋律 ' + pct(sc.penta) + ' 的时值落在五声音阶上', 50, slotOf('melody'), false, inst);
    if (sc && sc.blue >= 0.15 && F.tonal && F.mode === 'major') add('blue-note colour in the melody', '旋律里有布鲁斯音', '主旋律 ' + pct(sc.blue) + ' 的时值落在大调的 ♭3、♭5、♭7 上', 36, slotOf('melody'), false, inst);
    return T;
  }

  /** 某个乐器家族只在副歌里出现：按段落里的活跃小节占比（section.arr.act）看；整首都在或说不清就不加 */
  function layerWhere(F, id, primary) {
    var none = { en: '', zh: '', why: '' };
    var secs = F.secs.filter(function (s) { return s.arr && s.arr.act && isNum(s.arr.act[id]) && s.role !== 'intro' && s.role !== 'outro'; });
    if (secs.length < 3) return none;
    var on = secs.filter(function (s) { return s.arr.act[id] >= 0.5; });
    var rolesOn = uniq(on.map(function (s) { return s.role; })), rolesOff = uniq(secs.filter(function (s) { return s.arr.act[id] < 0.5; }).map(function (s) { return s.role; }));
    if (rolesOn.length === 1 && rolesOn[0] === 'chorus' && rolesOff.indexOf('chorus') < 0 && rolesOff.length) {
      var hw = hookWord(primary), hz = hw === 'drop' ? 'Drop' : '副歌';
      return { en: hw === 'drop' ? ' in the drops' : ' in the choruses', zh: hz + '里的', why: '；只在' + hz + '里活跃（' + on.length + ' 段' + hz + '里一半以上的小节都在），' + rolesOff.map(function (r) { return rz(F, r); }).join('、') + '里没有' };
    }
    return none;
  }

  /** 配器：timbre 报出来的乐器家族（置信度 ≥ 0.65 直说，0.45–0.65 含糊地说），按置信度排 */
  function instrumentTags(F, primary) {
    var T = [];
    function add(en, zh, why, pri, short) { T.push({ en: en, zh: zh, why: why, group: 'instrument', slot: 'instrument', pri: pri, short: !!short }); }
    var piano = layer(F, 'piano');
    if (soloPiano(F)) {
      // 曲风已经是“钢琴独奏”就不再重复一遍
      if (primary.id !== 'piano') add('solo piano', '钢琴独奏', '置信度 ' + n2(piano.conf) + '：' + piano.why + '；没有听出别的声部，低音区是钢琴左手', 68, true);
      return T;
    }
    // 选了人声、主旋律是合成器主音：它的音域已经并进旋律那一条（melodyTags），这里不再单写一遍
    var merged = F.mel && F.line && F.line.kind === 'inst' && leadNoun(F).layer ? leadNoun(F).layer.id : null;
    F.layers.forEach(function (x, i) {
      if (x.id === merged || (x.id === 'distorted_guitar' && F.details.riff)) return;
      var where = layerWhere(F, x.id, primary);
      add(x.en + where.en, where.zh + x.zh, '置信度 ' + n2(x.conf) + (x.sure ? '' : '，不算高，用含糊的说法') + '：' + x.why + where.why, x.sure ? 66 - 2 * i : 48 - i, x.sure && i === 0);
    });
    var B = F.tbass;
    if (B && B.walking >= 0.5) add('walking bass line', '行走低音', pct(B.walking) + ' 的拍子上低音按级进走动', 40);
    else if (B && B.pedal) add('pedal-point bass', '持续低音', '和弦在换，低音一直按着同一个音', 30);
    return T;
  }

  /** 打击乐细节：拍手、滚奏、段落开头的镲、段落之间的加花（timbre 的测量；没有鼓组就一条都没有） */
  function percTags(F) {
    var T = [], P = F.tperc;
    if (!P || !F.drums) return T;
    function add(en, zh, why, pri) { T.push({ en: en, zh: zh, why: why, group: 'rhythm', slot: 'drums', pri: pri }); }
    var why = P.why || {}, ps = P.perSection || [];
    var nCrash = ps.filter(function (s) { return s.crashIn; }).length, nFill = ps.filter(function (s) { return s.fillOut; }).length;
    // 拍手：检测器要很肯定才说（≥ 0.7），否则仍按“军鼓（或拍手）”说
    if (P.clap >= 0.7 && F.bb) add('handclaps on the backbeat', '2、4 拍上是拍手', why.clap || '', 46);
    if (P.rolls) add('rapid hi-hat rolls', '比十六分更密的踩镲滚奏', why.rolls || '', 44);
    if (P.fills >= 0.5 && nFill >= 2) add('drum fills into new sections', '段落之间有鼓加花', why.fills || '', 32);
    if (P.crash >= 0.5 && nCrash >= 2) add('crash cymbals mark new sections', '新段落开头一记镲', why.crash || '', 30);
    return T;
  }

  /** 空间与效果：混响（space 下了结论才写）、跟速度同步的延迟、lo-fi 截顶、黑胶噼啪、底噪 */
  var REVERB_WORD = {
    dry: ['dry, upfront mix', '干声贴耳的混音'], room: ['short room reverb', '短的房间混响'], plate: ['medium-length reverb', '中等长度的混响'],
    hall: ['long hall reverb', '大厅式的长混响'], huge: ['huge cavernous reverb', '超大空间的混响']
  };
  /**
   * 混响类型的说法（描述词、完整描述、空间块共用）。
   * lowerBound：尾巴只露出一部分就被下一个音盖住，读到的衰减时间只是下限。这时“短”“中等”都不能说（真实混响可能更长），
   * 描述词里不写混响，完整描述和空间块只说“至少有多长”；下限本身已经是大厅级（hall / huge）时，“长混响”照样成立
   */
  var REVERB_LB = {
    room: ['at least a room-length reverb, possibly longer', '至少有房间混响那么长，可能更长'],
    plate: ['at least a plate-length reverb, possibly longer', '至少有板式混响那么长，可能更长']
  };
  function reverbWords(R) {
    if (!R || !R.class || !REVERB_WORD[R.class]) return null;
    var floor = !!R.lowerBound && !!REVERB_LB[R.class];
    return { style: floor ? null : REVERB_WORD[R.class], floor: floor ? REVERB_LB[R.class] : null };
  }
  function echoName(beats) {
    var names = [[0.25, '16th-note delay', '十六分音符的延迟'], [1 / 3, 'triplet delay', '三连音的延迟'], [0.5, '8th-note delay', '八分音符的延迟'], [0.75, 'dotted-8th delay', '附点八分音符的延迟'],
      [1, 'quarter-note delay', '四分音符的延迟'], [1.5, 'dotted-quarter delay', '附点四分音符的延迟']];
    for (var i = 0; i < names.length; i++) if (Math.abs(beats - names[i][0]) < 0.04) return names[i];
    return [beats, 'tempo-synced delay', '跟速度同步的延迟'];
  }
  function spaceTags(F) {
    var T = [], S = F.space;
    if (!S) return T;
    function add(en, zh, why, pri) { T.push({ en: en, zh: zh, why: why, group: 'space', slot: 'mix', pri: pri }); }
    var R = S.reverb, rw = reverbWords(R);
    if (rw && rw.style) add(rw.style[0], rw.style[1], R.why, 45);
    if (S.echo && S.echo.beats > 0) { var e = echoName(S.echo.beats); add(e[1], e[2], S.echo.why || '回声和原声相隔 ' + n2(S.echo.beats) + ' 拍', 40); }
    // 声像的分工：和声（持续音为主的瞬间）铺得很开，鼓（打击乐为主的瞬间的高频）收在中间
    var Wd = S.width;
    if (Wd && F.drums && isNum(Wd.harm) && isNum(Wd.perc) && Wd.harm >= 0.2 && Wd.perc <= 0.06) {
      add('wide stereo chords, centred drums', '鼓居中的宽和声', '持续音为主的瞬间侧声道占 ' + pct(Wd.harm) + '，打击乐为主的瞬间 4 kHz 以上侧声道只占 ' + pct(Wd.perc), 36);
    }
    var N = S.noise;
    if (N && !F.noise) {
      if (N.lofi) add('lo-fi, band-limited top end', '高频被截掉的 lo-fi 质感', N.why, 44);
      if (N.crackle) add('vinyl crackle', '黑胶噼啪声', N.why, 42);
      // 安静处 4 kHz 以上的底子不到全曲中位电平以下 48 dB：底噪听得见
      if (isNum(N.hiss) && N.hiss >= -48) add('audible background hiss', '听得见的底噪', N.why, 30);
    }
    return T;
  }

  // ---------- 段落 → Suno 歌词框的结构标签 ----------

  /** 收尾的分类（space 从电平包络量的）：fade / ringout / cold / loop；太轻量不出来或没有量到就是 null。Style 的收尾词和歌词框最后一段共用 */
  function endingKind(F) {
    var E = F.space && F.space.ending;
    if (F.quiet || !E) return null;
    return E.kind === 'fade' || E.kind === 'ringout' || E.kind === 'cold' || E.kind === 'loop' ? E.kind : null;
  }

  function edmFamily(primary) { return primary.family === 'edm'; }

  /** 把细碎的段落合成适合写进歌词框的骨架：相邻同名合并，3 小节以下的并进前一段（前奏除外：短片段里前奏后面那一段要留着） */
  function skeleton(F) {
    var out = [];
    F.secs.forEach(function (s) {
      var last = out[out.length - 1];
      var tiny = s.bars < 3 && s.role !== 'intro' && s.role !== 'outro';
      var bd = bandsOf(s);
      var newPattern = last && last.role === 'chorus' && s.role === 'chorus' && producer.addedKicks(last, s).length;
      if (last && !newPattern && (last.role === s.role || (tiny && last.role !== 'intro'))) {
        last.bars += s.bars; last.end = s.end;
        last.loudSum += s.loud * s.bars; last.drumSum += s.drums * s.bars; last.loSum += bd.lo * s.bars; last.hiSum += bd.hi * s.bars;
        // 段内的走势按并进来的最后一段算（往下掉的尾巴在最后）
        if (s.role === last.role) last.slopeEnd = s.slope;
        // 鼓型只从同名段落借：并进来的碎段不代表这一段
        if (!last.pattern && s.pattern && last.role === s.role) last.pattern = s.pattern;
        last.raws.push(s);
        return;
      }
      out.push({ role: s.role, start: s.start, end: s.end, bars: s.bars, loudSum: s.loud * s.bars, drumSum: s.drums * s.bars, loSum: bd.lo * s.bars, hiSum: bd.hi * s.bars,
        pattern: s.pattern, letter: s.letter, slope: s.slope, slopeEnd: s.slope, src: s, raws: [s] });
    });
    out.forEach(function (s) { var b = Math.max(1, s.bars); s.loud = s.loudSum / b; s.drums = s.drumSum / b; s.lo = s.loSum / b; s.hi = s.hiSum / b; s.lead = mergeLead(s.raws); });
    return out;
  }

  /** 几段合成一段时的主旋律：中位按小节数 × 有旋律的比例加权，最高 / 最低取两头；有旋律的比例按小节数平均 */
  function mergeLead(raws) {
    var num = 0, den = 0, vs = 0, bars = 0, hi = null, lo = null;
    raws.forEach(function (s) {
      var L = s.arr && s.arr.lead, b = Math.max(1, s.bars || 1);
      bars += b;
      if (!L) return;
      vs += (L.voiced || 0) * b;
      if (!isNum(L.median) || !(L.voiced >= 0.1)) return;
      num += L.median * b * L.voiced; den += b * L.voiced;
      if (isNum(L.hi)) hi = hi == null ? L.hi : Math.max(hi, L.hi);
      if (isNum(L.lo)) lo = lo == null ? L.lo : Math.min(lo, L.lo);
    });
    return { voiced: bars ? vs / bars : 0, median: den ? num / den : null, hi: hi, lo: lo };
  }

  // 歌词框里的乐器短名（确定 / 含糊）
  var LYRIC_LAYER = {
    piano: [['piano', '钢琴'], ['struck keys', '击弦键盘']], distorted_guitar: [['distorted guitars', '失真吉他'], ['distorted mids', '失真的中频']],
    pad: [['pads', 'Pad'], ['sustained chords', '持续和声']], synth_lead: [['synth lead', '合成器主音'], ['steady lead', '稳定的主音']]
  };

  function sectionTag(role, edm) {
    return {
      intro: 'Intro', verse: 'Verse', pre: edm ? 'Build' : 'Pre-Chorus', build: 'Build', chorus: edm ? 'Drop' : 'Chorus',
      bridge: 'Bridge', breakdown: 'Breakdown', interlude: 'Interlude', outro: 'Outro', loop: 'Instrumental', other: 'Interlude'
    }[role] || 'Interlude';
  }

  /** 鼓型的英文 / 中文短名（dembow 每拍也有底鼓，要先认 dembow） */
  function patWord(p) {
    if (p.dembow) return ['dembow beat', 'dembow'];
    if (p.fourOnFloor) return ['four-on-the-floor', '四踩'];
    if (p.halfTime && !p.backbeat) return ['half-time drums', '半速鼓'];
    if (p.backbeat) return ['backbeat drums', '2、4 拍军鼓'];
    return null;
  }

  /**
   * 歌词框里一段的说明（英文 ≤ 约 90 字符，中文同步）：鼓的状态和变化、低频进出、比上一段响多少、段内走势、和弦。
   * 每一项都来自这一段自己的测量；整首没有鼓时一个鼓字都不写
   */
  function sectionDesc(s, prev, next, F, last) {
    var items = [];
    function add(en, zh, pri) { items.push({ en: en, zh: zh, pri: pri, i: items.length }); }
    var p = F.drums && F.hasPattern ? s.pattern : null;
    if (F.drums) {
      if (s.drums < 0.35) add(prev && prev.drums >= 0.6 ? 'drums drop out' : 'no drums', prev && prev.drums >= 0.6 ? '鼓撤掉' : '无鼓', 9);
      else {
        if (prev && prev.drums < 0.35) add('drums enter', '鼓进来', 8);
        var pw = p ? patWord(p) : null;
        if (pw) add(pw[0], pw[1], 7);
        if (p && prev && prev.pattern && hatDivOf(p) > hatDivOf(prev.pattern) && hatDivOf(p) >= 16) add('16th hi-hats', '踩镲加密到十六分', 5);
      }
    }
    var dance = F.details.dance, ctx = F.details.context;
    if (dance.opening && !prev && s.role === 'intro') add('8-bit-style synth hook', '8-bit 风格合成器短句', 9);
    if (dance.returns.some(function (drop) { return drop.start >= s.start && drop.start < s.end; })) {
      add('opening synth hook returns', '开场合成器动机重现', 9);
    }
    if (ctx && ctx.fast && ctx.fast.time >= s.start && ctx.fast.time < s.end) add('clipped repeated notes', '密集的同音短句', 8);
    if (ctx && ctx.singalong && ctx.singalong.time >= s.start && ctx.singalong.time < s.end) add('wide repeating refrain', '声场拉宽，主句反复', 8);
    if (last && F.details.exposed) add('exposed final line', '末句突出', 8);
    // 35–150 Hz 比全曲中位低 15 dB 以上：这一段基本没有低频
    if (!F.noise && s.lo != null) {
      if (s.lo <= -15) add(prev && prev.lo > -6 ? 'low end drops out' : 'no low end', prev && prev.lo > -6 ? '低频撤掉' : '无低频', 6);
      else if (prev && prev.lo <= -15 && s.lo > -6) add('low end enters', '低频进来', 6);
    }
    if (prev && !F.quiet) {
      var dl = s.loud - prev.loud;
      if (dl >= 3) add('energy lifts (+' + n0(dl) + ' dB)', '比上一段响 ' + n0(dl) + ' dB', 8);
      else if (dl <= -3) add('pulls back (−' + n0(-dl) + ' dB)', '比上一段轻 ' + n0(-dl) + ' dB', 8);
    }
    if (!F.quiet) {
      if (s.slope >= 3 && next) add('rising into the next section', '一路往上推', 6);
    }
    if (s.role === 'chorus' && prev && prev.role === 'chorus' && F.drums && F.reliable) {
      var extra = producer.addedKicks(prev, s);
      if (extra.length) add('extra kick on ' + posList(extra).replace(/、/g, ', '), '在 ' + posList(extra) + ' 加底鼓', 9);
    }
    if (s.role === 'chorus' && s.loud >= 0.5 && !F.quiet) add('full energy', '满能量', 4);
    // 什么进来、什么撤掉：只说 timbre 报出来（置信度 ≥ 0.45）的家族，按段内活跃小节占比和上一段比
    if (prev && F.layers.length) {
      var actOf = function (sk, id) { var a = 0, b = 0; sk.raws.forEach(function (r) { var v = r.arr && r.arr.act && r.arr.act[id]; if (isNum(v)) { a += v * Math.max(1, r.bars || 1); b += Math.max(1, r.bars || 1); } }); return b ? a / b : null; };
      F.layers.forEach(function (L) {
        var now = actOf(s, L.id), was = actOf(prev, L.id);
        if (now == null || was == null) return;
        var w = LYRIC_LAYER[L.id] ? LYRIC_LAYER[L.id][L.sure ? 0 : 1] : [L.en, L.zh];
        if (now >= 0.5 && was < 0.2) add(w[0] + ' ' + (/s$/.test(w[0]) ? 'enter' : 'enters'), w[1] + '进来', 7);
        else if (now < 0.2 && was >= 0.5) add(w[0] + ' ' + (/s$/.test(w[0]) ? 'drop out' : 'drops out'), w[1] + '撤掉', 6);
      });
    }
    // 主旋律的音区和上一段比：中位高 / 低 3 个半音以上才说，说这一段的最高 / 最低音
    var ld = s.lead, pl = prev && prev.lead;
    // 整首的音域跨度不合理（混进了别的声部）时，段落里的读数也不可信，不写。
    // 选了人声、这条线却不算人声（lineRole 不是 voice）：歌词框里的音名会被当成歌手要唱的音——
    // 是乐器就叫“lead line”，说不准就只说往上 / 往下，不写音名
    var LR = F.line || { kind: 'none' }, lw = LR.kind === 'inst' || LR.kind === 'unsure' ? ['lead line', '领奏线'] : ['melody', '旋律'];
    if (F.mel && F.mel.span <= SPAN_SANE && ld && ld.voiced >= 0.25 && isNum(ld.median)) {
      if (pl && pl.voiced >= 0.25 && isNum(pl.median)) {
        // 往上：说这一段的最高音（离中位一个五度以内才算这条旋律自己的）；往下：说中位
        var top = isNum(ld.hi) && ld.hi - ld.median <= 7 ? ld.hi : ld.median;
        if (LR.kind === 'unsure') {
          if (ld.median - pl.median >= 3) add('melody climbs higher', '旋律往上走', 6);
          else if (pl.median - ld.median >= 3) add('melody drops lower', '旋律往下走', 5);
        }
        else if (ld.median - pl.median >= 3) add(lw[0] + ' climbs to ' + noteName(top), lw[1] + '升到 ' + noteName(top, 1), 6);
        else if (pl.median - ld.median >= 3) add(lw[0] + ' drops to ' + noteName(ld.median), lw[1] + '降到 ' + noteName(ld.median, 1), 5);
      } else if (prev && pl && pl.voiced < 0.1) add(lw[0] + ' enters', lw[1] + '进来', 4);
    }
    // 段落开头的镲、段尾的加花 / 上扬音效 / 骤停（接下一段）
    var lastRaw = s.raws[s.raws.length - 1], A0 = s.raws[0].arr;
    if (F.drums && A0 && A0.crashIn && prev) add('crash on the downbeat', '开头一记镲', 2);
    var nx = next ? sectionTag(next.role, edmFamily(F.primary || {})).toLowerCase() : '';
    var LA = lastRaw.arr;
    if (next && LA) {
      if (LA.riserOut) add('riser into the ' + nx, '上扬音效接下一段', 5);
      else if (LA.gapOut >= 0.3) add('stops dead before the ' + nx, '下一段前突然停住', 5);
      else if (LA.fillOut && F.drums && s.drums >= 0.35) add('drum fill into the ' + nx, '加花接下一段', 4);
    }
    // 和弦：调可信、这一段的和弦是站得住的循环、并且一半以上在调里（和 Style 的和弦进行同一个门槛）才写名字
    if (!F.details.loop && F.tonal && F.bpm && s.src && steadySec(s.src)) {
      var pr = progression(s.src, s.src.key || F.d.key);
      if (pr && pr.chords.length >= 2 && pr.chords.length <= 4 && pr.inKey >= IN_KEY_MIN) add(pr.chordsEn.join('–'), '和弦 ' + pr.chords.join('–'), 3);
    }
    // 最后一段怎么收（排在这一段的最后）：和 Style 的收尾词用同一个分类（space 量的淡出 / 余音 / 硬切），量不到才看段内走势
    if (last && !F.quiet && !(s.slope >= 3 && next)) {
      var ek = endingKind(F), down = s.slopeEnd <= -10;
      if (ek === 'fade') add('fades out', '淡出', 6);
      else if (ek === 'ringout' && F.space.ending.shortTail) add('brief trailing decay', '短余响收尾', 8);
      else if (ek === 'ringout' && F.space.ending.fastStop) add('sharp stop with a short tail', '齐收后留短余响', 9);
      else if (ek === 'ringout') add(down ? 'dies down, last notes ring out' : 'last notes ring out', down ? '渐弱，尾音自然收掉' : '尾音自然收掉', 6);
      else if (ek === 'cold') add('stops cold', '干脆收住', 6);
      else if (!ek && down) add('fades away', '渐弱消失', 6);
    }
    // 超过约 90 字符就按优先级拿掉整项
    var keep = items.slice();
    while (keep.length > 1 && keep.map(function (x) { return x.en; }).join(', ').length > 90) {
      var worst = 0;
      keep.forEach(function (x, i) { if (x.pri <= keep[worst].pri) worst = i; });
      keep.splice(worst, 1);
    }
    return { en: keep.map(function (x) { return x.en; }).join(', '), zh: keep.map(function (x) { return x.zh; }).join('，') };
  }

  function structure(F, primary) {
    var edm = edmFamily(primary);
    var sk = skeleton(F);
    var list = [];
    var loop = F.loop || (sk.length === 1 && sk[0].role === 'loop');
    // 没有能跟住的拍子：小节是假的，主歌副歌也就无从分起，只写一个 [Instrumental]
    var free = !F.bpm && !loop;
    if (loop) {
      list.push({ tag: 'Instrumental', desc: 'one continuous loop', descZh: '整首一个循环', zh: '整首一个循环', start: 0, end: F.f.duration, bars: sk.length ? sk[0].bars : 0, role: 'loop' });
    } else if (free) {
      list.push({ tag: 'Instrumental', desc: 'free-flowing, no fixed beat', descZh: '自由段落，没有固定拍子', zh: '自由段落', start: 0, end: F.f.duration, bars: 0 });
    } else {
      sk.forEach(function (s, i) {
        var tag = sectionTag(s.role, edm);
        var desc = sectionDesc(s, sk[i - 1], sk[i + 1], F, i === sk.length - 1);
        // 中文按英文标签来：[Interlude] 只有“间奏”一个叫法
        list.push({ tag: tag, desc: desc.en, descZh: desc.zh, zh: TAG_ZH[tag] || '间奏', start: s.start, end: s.end, bars: s.bars, role: s.role });
      });
    }
    // 同一个标签出现不止一次就编号：[Verse 1]、[Chorus 2]（只有标签的那一版不编号）
    var total = {}, seen = {};
    list.forEach(function (x) { total[x.tag] = (total[x.tag] || 0) + 1; });
    list.forEach(function (x) { seen[x.tag] = (seen[x.tag] || 0) + 1; x.n = total[x.tag] > 1 ? seen[x.tag] : 0; x.label = x.tag + (x.n ? ' ' + x.n : ''); });
    var bare = list.map(function (x) { return '[' + x.tag + ']'; });
    bare.push('[End]');
    return { list: list, bare: bare.join('\n'), rich: richLyrics(list), loop: loop, free: free };
  }
  /** 带段落说明的歌词框：[Verse 1: 人声提示, 这一段量到的说明] */
  function richLyrics(list) {
    return list.map(function (x) {
      var d = [x.vocal, x.desc].filter(Boolean).join(', ');
      return '[' + x.label + (d ? ': ' + d : '') + ']';
    }).concat(['[End]']).join('\n');
  }
  /** 人声画像里分得出段落的选择（段落差异、和声出现的段落）写进歌词框对应段落的标签；纯器乐的结构（一个循环 / 自由段落）不写 */
  function applyVocalHints(struct, H) {
    if (!struct || struct.loop || struct.free) return;
    var part = { verse: 'verse', pre: 'pre', build: 'pre', chorus: 'chorus', bridge: 'bridge', outro: 'outro' }, any = false;
    struct.list.forEach(function (x) {
      var h = H[part[x.role]];
      if (!h) return;
      x.vocal = h.en; x.vocalZh = h.zh; any = true;
    });
    if (any) struct.rich = richLyrics(struct.list);
  }

  // ---------- 拼提示词 ----------

  var VOCALS = {
    female: { en: 'female vocals', zh: '女声' },
    male: { en: 'male vocals', zh: '男声' },
    duet: { en: 'male and female duet vocals', zh: '男女对唱' },
    instrumental: { en: 'instrumental', zh: '纯音乐' }
  };

  function joinWithin(parts, limit) {
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var next = out.concat([parts[i]]).join(', ');
      if (next.length > limit) continue;
      out.push(parts[i]);
    }
    return out.join(', ');
  }

  /** 一位小数的 BPM（整数时也带 .0：速度块里要看得出读到了小数点后一位） */
  function bpm1(x) { return n1(x); }
  /**
   * 速度的结论怎么说。描述词、一句话概括、完整描述、速度块都从这一份里取，口径一致：
   *   fixed   全曲固定：一个数
   *   drift   实测到漂移：走向、起止和范围一起写；平均值 / 中位数只作摘要，不单独出现
   *   change  中途换了一个速度：两个数
   *   unclear 读不准：约 N BPM，标明把握不大——不写成自由速度（rubato），那是拿一个好听的词盖住低置信
   * en / zh 是描述词，sentEn / sentZh 是放进句子里的说法，quick 是一句话概括里的说法
   */
  function tempoWords(F) {
    var t = F.d.tempo, k = F.tempoKind, ch = F.changing, D = F.tdrift, st = t.stability || {};
    if (k === 'none') return null;
    if (k === 'change') {
      return {
        kind: k, en: 'tempo shift from ' + n0(ch[0]) + ' to ' + n0(ch[1]) + ' BPM', zh: '速度从 ' + n0(ch[0]) + ' 变到 ' + n0(ch[1]) + ' BPM',
        why: '按 20 秒一窗分别数拍：前面约 ' + n0(ch[0]) + ' BPM，后面约 ' + n0(ch[1]) + ' BPM',
        sentEn: 'a tempo shift from ' + n0(ch[0]) + ' to ' + n0(ch[1]) + ' BPM', sentZh: '速度从 ' + n0(ch[0]) + ' 变到 ' + n0(ch[1]) + ' BPM', quick: '速度从 ' + n0(ch[0]) + ' 变到 ' + n0(ch[1]) + ' BPM'
      };
    }
    if (k === 'drift') {
      var lo = n0(D.lo), hi = n0(D.hi), a = n0(D.from), b = n0(D.to);
      var sum = '每 ' + n0(st.winSec || 10) + ' 秒一窗分别读局部速度，每一窗里拍子都清楚，速度却连着变：开头约 ' + a + ' BPM、结尾约 ' + b + ' BPM，范围 ' + lo + '–' + hi + ' BPM' +
        '（中位 ' + n0(D.median) + '、平均 ' + n0(D.mean) + '，只是摘要）。这是实测到的速度变化，不是律动感的变化';
      if (D.shape === 'accelerando' || D.shape === 'ritardando') {
        var up = D.shape === 'accelerando';
        return {
          kind: k, en: D.shape + ' from ' + a + ' to ' + b + ' BPM', zh: (up ? '渐快（' : '渐慢（') + a + ' → ' + b + ' BPM）', why: sum,
          sentEn: (up ? 'an accelerando from ' : 'a ritardando from ') + a + ' to ' + b + ' BPM (measured range ' + lo + '–' + hi + ' BPM)',
          sentZh: (up ? '渐快，从 ' : '渐慢，从 ') + a + ' 到 ' + b + ' BPM（实测范围 ' + lo + '–' + hi + ' BPM）', quick: '速度' + (up ? '渐快（' : '渐慢（') + a + ' → ' + b + ' BPM）'
        };
      }
      return {
        kind: k, en: 'rubato, tempo ranging from ' + lo + ' to ' + hi + ' BPM', zh: '速度在漂（' + lo + '–' + hi + ' BPM）', why: sum,
        sentEn: 'a drifting, rubato tempo between ' + lo + ' and ' + hi + ' BPM (median ' + n0(D.median) + ')', sentZh: '速度在 ' + lo + '–' + hi + ' BPM 之间漂（中位 ' + n0(D.median) + '）',
        quick: '速度在漂（' + lo + '–' + hi + ' BPM）'
      };
    }
    if (k === 'unclear') {
      return {
        kind: k, en: 'around ' + n0(F.bpm) + ' BPM', zh: '约 ' + n0(F.bpm) + ' BPM（把握不大）',
        why: '速度读不准' + (isNum(t.confidence) ? '（置信度 ' + n2(t.confidence) + '）' : '') + '：律动稳定度 ' + n2(F.f.pulse) + '，拍子不够清楚，也没有实测到速度在漂，所以不写成自由速度；这个数只是最可能的一个',
        sentEn: 'roughly ' + n0(F.bpm) + ' BPM (tempo read with low confidence)', sentZh: '大约 ' + n0(F.bpm) + ' BPM（速度读不准）', quick: '约 ' + n0(F.bpm) + ' BPM（速度把握不大）'
      };
    }
    var basis = st.basis === 'grid' && isNum(st.residualMs) ? '全曲固定：音头对得上一张固定间隔的网格（离最近格线的距离中位数 ' + n0(st.residualMs) + ' 毫秒）'
      : isNum(t.drift) ? '全曲固定：每 16 拍算一次局部速度，前后只差 ' + n2(t.drift * 100) + '%' : '跟拍得到的速度';
    return {
      kind: k, en: n0(F.bpm) + ' BPM', zh: n0(F.bpm) + ' BPM', why: F.halved ? '网格是 ' + n0(F.grid) + ' BPM，按半速记；' + basis : basis,
      sentEn: n0(F.bpm) + ' BPM in ' + F.meter + '/4', sentZh: n0(F.bpm) + ' BPM，' + F.meter + '/4 拍', quick: n0(F.bpm) + ' BPM'
    };
  }
  function tempoTag(F) {
    var w = tempoWords(F);
    return w ? { en: w.en, zh: w.zh, why: w.why } : null;
  }

  /** 主和弦是怎么胜出关系调的：占比够高才说“一直围着它转”，否则照实说偏向它、从它起或落在它上 */
  function tonicHow(k) {
    var tn = SPELL[k.tonic] + (k.mode === 'minor' ? 'm' : '');
    var share = k.tonicShare != null ? '占和弦时长的 ' + pct(k.tonicShare) : '';
    // 按“循环从哪个和弦起”定下来的：照实说它是循环的头。这时它占的时间可以还不如关系调的主和弦，不能说“和弦更偏向它”
    if (k.decidedBy === 'loopStart') return '和弦循环是从 ' + tn + ' 起的' + (share ? '（' + tn + ' ' + share + '）' : '');
    if (k.tonicShare >= 0.3) return '和弦一直围着 ' + tn + ' 转（' + share + '）';
    var ends = k.startsOn && k.endsOn ? '开头和结尾都是它' : k.endsOn ? '最后落在它上面' : k.startsOn ? '开头就是它' : '';
    var note = [share, ends].filter(Boolean).join('，');
    return '和弦更偏向 ' + tn + (note ? '（' + note + '）' : '');
  }

  /** 调的主和弦名（按这首歌的拼法） */
  function tonicChord(k) { return SPELL[k.tonic] + (k.mode === 'minor' ? 'm' : ''); }
  var DECIDED_ZH = { loopStart: '按和弦循环从哪个和弦起来定', chordShare: '按哪个主和弦占的时间长来定', profile: '按整首的音高分布来定', chordFit: '按哪个调解释得了认出来的和弦来定' };
  /**
   * 关系大小调里为什么定成这一个：把 listen 给的逐条依据（key.basis）写成句子。
   * 每条后面写明它支持哪一边；分不出高下的照实写“两边都说得通”
   */
  function keyBasisLines(key) {
    var B = key.basis || [], out = [];
    if (!key.alt) return out;
    // 逐条依据比的都是关系大小调（同一套音的另一个主音）。备选调通常就是它；按和弦改过调时备选是音高分布原来指的那个调，关系调另算
    var alt = { tonic: (key.tonic + (key.mode === 'minor' ? 3 : 9)) % 12, mode: key.mode === 'minor' ? 'major' : 'minor' };
    var self = keyZh(key), rel = keyZh(alt);
    function side(f) { return f === 'self' ? '支持 ' + self : f === 'rel' ? '支持 ' + rel : '两边都说得通'; }
    B.forEach(function (b) {
      if (b.id === 'chordFit') {
        out.push('只看整首的音高分布像 ' + respell(b.profileName) + '，但这个调里的和弦只占认出来的和弦时长的 ' + pct(b.profileFit) + '；占时最长的和弦是 ' + respell(b.chord) + '（' + pct(b.share) + '），把它当主和弦，' + pct(b.fit) + ' 的和弦时长都在调内（小调里和声小调的属和弦也算）：支持 ' + self);
        return;
      }
      if (b.id === 'loopStart' && b.chord) out.push('和弦循环' + (b.half ? '（每半小节一个和弦）' : '') + '从 ' + b.chord + ' 起' + (b.aligned != null ? '（段落起点和踩镲进出的小节里，' + pct(b.aligned) + ' 正好落在循环的头上）' : '') + '：' + side(b.favors));
      else if (b.id === 'bassStart' && b.order && b.order.length) out.push('低音的走向 ' + b.order.join('–') + ' 从 ' + b.note + ' 起：' + side(b.favors));
      else if (b.id === 'chordShare' && isNum(b.self) && isNum(b.rel)) out.push(tonicChord(key) + ' 占和弦时长的 ' + pct(b.self) + '，' + tonicChord(alt) + ' 占 ' + pct(b.rel) + (b.favors ? '' : '，差不到 1.3 倍') + '：' + side(b.favors));
      else if (b.id === 'ends') {
        var e = [];
        if (b.startsOn) e.push('开头是 ' + tonicChord(key)); if (b.endsOn) e.push('结尾落在 ' + tonicChord(key));
        if (b.relStartsOn) e.push('开头是 ' + tonicChord(alt)); if (b.relEndsOn) e.push('结尾落在 ' + tonicChord(alt));
        if (e.length) out.push('全曲' + e.join('、') + '：' + side(b.favors));
      }
      else if (b.id === 'profile' && key.profile) out.push('只看整首的音高分布像 ' + keyZh(key.profile) + '：' + side(b.favors));
      else if (b.id === 'vocalCentre' && b.note) out.push('人声唱得最多的音是 ' + respell(b.note) + '（占 ' + pct(b.share) + '）' + (b.shared ? '，两个主和弦里都有这个音' : '') + '：' + side(b.favors));
    });
    return out;
  }
  /** 备选调和定调依据（一段话）；没有备选调就是空串 */
  function keyBasisText(key) {
    var lines = keyBasisLines(key);
    if (!key.alt || !lines.length) return '';
    var altHow = key.alt.relation === 'profile' ? '只看整首的音高分布时指向它' : '和它用同一套音的关系' + (key.alt.mode === 'minor' ? '小' : '大') + '调';
    return '备选调是 ' + keyZh(key.alt) + '（' + altHow + '）。定成 ' + keyZh(key) + ' 的依据：' + lines.join('；') + '。' +
      (DECIDED_ZH[key.decidedBy] ? '最后' + DECIDED_ZH[key.decidedBy] + '。' : '');
  }

  function keyTag(F) {
    var k = F.d.key;
    if (!F.tonal) return null; // 调性不清楚、或者根本没有音高，就不写，免得把生成工具带偏
    return {
      en: ascii(keyEn(k)), zh: keyZh(k), why: '调性清晰度 ' + n2(k.clarity) + (k.switched ? '；' + tonicHow(k) + '，读成关系' + (k.mode === 'minor' ? '小' : '大') + '调' : '') +
        (k.alt && DECIDED_ZH[k.decidedBy] ? '；备选 ' + keyZh(k.alt) + '，' + DECIDED_ZH[k.decidedBy] : '')
    };
  }

  /** 速度、调这两条结论在证据表里的整句、测量值和证据时间（evidence.build 用） */
  function coreClaims(F) {
    var t = F.d.tempo, k = F.tempoKind, D = F.tdrift, st = t.stability || {}, out = { tempo: null, key: null };
    var cands = (t.candidates || []).slice(0, 6).map(function (c) { return bpm1(c.bpm) + ' → ' + n2(c.score) + (c.supported ? '' : '（无网格支撑）'); }).join('，');
    var feel = k === 'fixed' && t.feel && t.feel.kind === 'half-time' && t.other ? t.other : null;
    if (k === 'fixed') {
      // 照慢的记、快的数法（半速律动）同样说得通时，快的那个速度
      var alt2 = !feel && !t.halved && t.other && t.other.reading === 'half-time' && isNum(t.other.bpm) ? t.other.bpm : 0;
      out.tempo = {
        en: 'Fixed tempo: ' + bpm1(t.bpm) + ' BPM for the whole track' + (feel ? ', with a half-time feel (the same grid counted at ' + bpm1(feel.bpm) + ' BPM)' : t.halved ? ' (drum grid ' + bpm1(t.gridBpm) + ' BPM, counted at half)' : alt2 ? ' (the same grid counted at ' + bpm1(alt2) + ' BPM reads as half-time)' : '') + '.',
        zh: '全曲固定在 ' + bpm1(t.bpm) + ' BPM' + (feel ? '，半速律动（同一张网格按 ' + bpm1(feel.bpm) + ' BPM 数也成立）' : t.halved ? '（鼓机网格 ' + bpm1(t.gridBpm) + ' BPM，按半速记）' : alt2 ? '（同一张网格按 ' + bpm1(alt2) + ' BPM 数是半速律动，也成立）' : '') + '。',
        evidence: [], confidence: isNum(t.confidence) ? Math.max(0.5, Math.min(0.95, t.confidence)) : 0.9,
        measures: { bpm: r2(t.bpm), stability: '全曲固定', altBpm: feel ? feel.bpm : t.halved ? r2(t.gridBpm) : alt2 ? r2(alt2) : '—', gridResidualMs: isNum(st.residualMs) ? st.residualMs : '—', windowCvPct: isNum(st.windowCv) ? r2(st.windowCv * 100) : '—', candidates: cands || '—' }
      };
    } else if (k === 'drift') {
      var up = D.shape === 'accelerando', sh = up ? 'accelerando' : D.shape === 'ritardando' ? 'ritardando' : 'drifting back and forth', shZ = up ? '渐快' : D.shape === 'ritardando' ? '渐慢' : '来回浮动';
      out.tempo = {
        en: 'Measured tempo drift (' + sh + '): about ' + bpm1(D.from) + ' BPM at the start, ' + bpm1(D.to) + ' BPM at the end, range ' + bpm1(D.lo) + '–' + bpm1(D.hi) + ' BPM (median ' + bpm1(D.median) + ', mean ' + bpm1(D.mean) + ').',
        zh: '实测速度在变（' + shZ + '）：开头约 ' + bpm1(D.from) + ' BPM，结尾约 ' + bpm1(D.to) + ' BPM，范围 ' + bpm1(D.lo) + '–' + bpm1(D.hi) + ' BPM（中位 ' + bpm1(D.median) + '、平均 ' + bpm1(D.mean) + '，只是摘要）。',
        evidence: (D.sections || []).filter(function (x) { return isNum(x.bpm) && F.secs[x.index]; }).map(function (x) { return { t0: F.secs[x.index].start, t1: F.secs[x.index].end, zh: rz(F, F.secs[x.index].role) + '：中位 ' + bpm1(x.bpm) + ' BPM（' + bpm1(x.lo) + '–' + bpm1(x.hi) + '）' }; }),
        confidence: isNum(t.confidence) ? Math.max(0.5, Math.min(0.85, t.confidence)) : 0.7,
        measures: { stability: '实测漂移（' + shZ + '）', fromBpm: D.from, toBpm: D.to, lowBpm: D.lo, highBpm: D.hi, medianBpm: D.median, meanBpm: D.mean, candidates: cands || '—' }
      };
    } else if (k === 'unclear') {
      out.tempo = {
        en: 'Tempo read with low confidence: about ' + n0(t.bpm) + ' BPM. No tempo drift was measured, so it is not described as rubato.',
        zh: '速度读不准：约 ' + n0(t.bpm) + ' BPM。没有实测到速度在变，所以不写成自由速度。',
        evidence: [], confidence: 0.5, measures: { bpm: r2(t.bpm), stability: '读不准', pulseStability: r2(F.f.pulse), candidates: cands || '—' }
      };
    } else if (k === 'change') {
      out.tempo = {
        en: 'The tempo changes mid-song: about ' + n0(F.changing[0]) + ' BPM, then about ' + n0(F.changing[1]) + ' BPM.', zh: '中途换了速度：先约 ' + n0(F.changing[0]) + ' BPM，后约 ' + n0(F.changing[1]) + ' BPM。',
        evidence: [], confidence: 0.5, measures: { stability: '中途换速度', firstBpm: F.changing[0], secondBpm: F.changing[1] }
      };
    }
    var key = F.d.key;
    if (F.tonal && key && key.alt && (key.basis || []).length) {
      var lines = keyBasisLines(key), by = { loopStart: 'where the chord loop starts', chordShare: 'which tonic chord is held longer', profile: 'the overall pitch distribution' }[key.decidedBy];
      var cf = key.alt.relation === 'profile' ? (key.basis || []).filter(function (b) { return b.id === 'chordFit'; })[0] : null;
      out.key = cf ? {
        en: cap(keyEn(key)) + '; the pitch distribution alone points to ' + keyEn(key.alt) + ', but chords from that key cover only ' + pct(cf.profileFit) + ' of the chord time, while ' + pct(cf.fit) + ' fits ' + keyEn(key) + ' (most-used chord ' + ascii(respell(cf.chord)) + ', ' + pct(cf.share) + ').',
        zh: keyZh(key) + '；只看音高分布是 ' + keyZh(key.alt) + '，但那个调里的和弦只占和弦时长的 ' + pct(cf.profileFit) + '，按 ' + keyZh(key) + ' 则有 ' + pct(cf.fit) + ' 在调内（占时最长的和弦是 ' + respell(cf.chord) + '，' + pct(cf.share) + '）。'
      } : {
        en: cap(keyEn(key)) + '; the relative ' + keyEn(key.alt) + ' shares the same notes and is the alternative reading' + (by ? ', decided by ' + by : '') + '.',
        zh: keyZh(key) + '；备选是同一套音的 ' + keyZh(key.alt) + (DECIDED_ZH[key.decidedBy] ? '，' + DECIDED_ZH[key.decidedBy] : '') + '。'
      };
      Object.assign(out.key, {
        detail: '调性清晰度 ' + n2(key.clarity) + '；' + lines.join('；'), measures: { clarity: r2(key.clarity), alternative: keyZh(key.alt), decidedBy: DECIDED_ZH[key.decidedBy] || '—' }
      });
    }
    return out;
  }

  /** 转调的段落：listen 给转到别的调的段落标了 section.key */
  function modulations(F) {
    if (!F.tonal) return [];
    return F.secs.filter(function (s) { return s.key && s.key.name && s.key.name !== F.d.key.name; });
  }
  function modText(F, mods) {
    var runs = [];
    mods.forEach(function (s) {
      var last = runs[runs.length - 1];
      if (last && last.key === keyZh(s.key) && Math.abs(last.end - s.start) < 0.5) last.end = s.end;
      else runs.push({ key: keyZh(s.key), start: s.start, end: s.end });
    });
    return runs.map(function (r) { return time(r.start) + '–' + time(r.end) + ' 在 ' + r.key; }).join('，') + '，其余部分在 ' + keyZh(F.d.key);
  }

  /**
   * 每类段落一条和弦走向（和“和声”那一块是同一份）：每类段落取第一段，转了调的段落按它自己的调数级数。
   * 调性不清晰时只留和弦名，不标级数
   */
  function roleProgs(F) {
    var key = F.d.key, hedged = key.clarity < 0.5, seen = {}, out = [];
    if (F.atonal) return out;
    ['loop', 'chorus', 'verse', 'pre', 'bridge'].forEach(function (role) {
      F.secs.forEach(function (s, i) {
        if (s.role !== role || seen[role]) return;
        var own = s.key && s.key.name !== key.name ? s.key : null;
        var pr = progression(s, own || key);
        if (!pr || pr.chords.length < 2) return;
        seen[role] = true;
        pr.role = role;
        pr.key = own;
        pr.secIndex = i;
        if (hedged) { pr.roman = pr.chords.map(function () { return ''; }); pr.degrees = pr.roman.slice(); pr.name = null; pr.hedged = true; }
        out.push(pr);
      });
    });
    return out;
  }

  /** 和弦在不在调里：自然音阶里的三和弦，加上流行里最常见的借用（大调的 ♭VII / ♭VI / ♭III / iv，小调的大三 V） */
  function fitsKey(c, key) {
    if (!c) return false;
    if (isDiatonicQuality(c, key)) return true;
    var i = (c.root - key.tonic + 12) % 12;
    if (key.mode === 'minor') return i === 7 && !c.minor;
    return (!c.minor && (i === 10 || i === 8 || i === 3)) || (c.minor && i === 5);
  }

  /** 和弦节奏：在主段的循环里数，一小节几个和弦 */
  function harmonicRhythm(sec) {
    var bars = (sec.chords || []).map(function (b) { return b.filter(function (c) { return c !== 'N'; }); }).filter(function (b) { return b.length; });
    var n = bars.length;
    if (n < 2) return null;
    var two = bars.filter(function (b) { return b.length >= 2 && b[0] !== b[1]; }).length, changes = two;
    for (var i = 0; i < n; i++) if (bars[i][bars[i].length - 1] !== bars[(i + 1) % n][0]) changes++;
    return { bars: n, two: two / n, perBar: changes / n, text: bars.map(function (b) { return b.map(spellChord).join(' '); }).join(' | ') };
  }

  /** 桥段的和弦是不是新的：桥段和拿来比的主歌 / 副歌都得是站得住的循环，调也得可信，才比 */
  function bridgeNovelty(F, br) {
    if (!br || F.atonal || F.d.key.clarity < 0.5 || !steadySec(br)) return null;
    var chordsOf = function (s) { return uniq([].concat.apply([], s.chords || []).filter(function (c) { return c !== 'N'; }).map(spellChord)); };
    var home = {}, roles = [];
    F.secs.forEach(function (s) {
      if ((s.role !== 'verse' && s.role !== 'chorus') || !steadySec(s)) return;
      if (roles.indexOf(s.role) < 0) roles.push(s.role);
      chordsOf(s).forEach(function (c) { home[c] = 1; });
    });
    var brCh = chordsOf(br);
    if (!roles.length || !brCh.length) return null;
    roles.sort(function (a, b) { return a === 'verse' ? -1 : b === 'verse' ? 1 : 0; });
    return {
      chords: brCh, fresh: brCh.filter(function (c) { return !home[c]; }),
      label: roles.map(function (r) { return rz(F, r); }).join('、'),
      labelEn: roles.map(function (r) { return roleEn(r, F.primary); }).join(' or ')
    };
  }

  /** 调与和声：主段和主歌的和弦进行、和弦节奏、七和弦的颜色、转调。只在调可信、有小节网格时写 */
  function harmonyTags(F, struct, primary) {
    var T = [];
    function add(en, zh, why, pri, short) { T.push({ en: en, zh: zh, why: why, group: 'form', slot: 'harmony', pri: pri, short: !!short }); }
    function keyChange(T) {
      var mods = modulations(F);
      if (mods.length) {
        var mk = mods[0].key, k0 = F.d.key, up = (mk.tonic - k0.tonic + 12) % 12;
        var step = mk.mode === k0.mode ? { 1: ['up a half step', '升半音'], 2: ['up a whole step', '升一个全音'], 11: ['down a half step', '降半音'], 10: ['down a whole step', '降一个全音'] }[up] : null;
        // 转调只落在最后一遍副歌（后面最多跟一个尾奏）：这是流行歌常见的“最后一遍升调”
        var after = F.secs.slice(F.secs.indexOf(mods[0]));
        var finalOnly = mods.every(function (s) { return s.role === 'chorus'; }) && after.every(function (s) { return s.role === 'chorus' || s.role === 'outro'; }) &&
          F.secs.slice(0, F.secs.indexOf(mods[0])).some(function (s) { return s.role === 'chorus'; });
        add('key change ' + (step ? step[0] + ' ' : '') + 'to ' + ascii(keyEn(mk)) + (finalOnly ? ' in the final ' + hookWord(primary) : ''),
          (finalOnly ? '最后一遍' + (hookWord(primary) === 'drop' ? 'Drop' : '副歌') : '中途') + '转调' + (step ? step[1] : '') + '到 ' + mk.name, modText(F, mods), 60);
      }
      return T;
    }
    // 级数要有可信的调做参照，也要有小节网格才数得出循环；转调排在和声这一组的最后
    if (!F.tonal || !F.bpm) return keyChange(T);
    if (F.details.loop) {
      var text = producer.loopText(F.details.loop);
      add(text.en, text.zh, text.why, 75, true);
      T[0].detail = 'cycle';
      if (text.bassEn) {
        add(text.bassEn, text.bassZh, text.why + '，逐位置比对低音谱峰', 61);
        T[1].detail = 'bassLine';
      }
      return T;
    }
    // 一半以上的和弦不在调里，级数读出来是 ♯vii–♯iii 这种：调和和弦总有一头读错了，不往描述词里写
    var progs = roleProgs(F).filter(function (pr) { return pr.steady && !pr.hedged && pr.inKey >= IN_KEY_MIN; });
    var byRole = {};
    progs.forEach(function (pr) { byRole[pr.role] = pr; });
    var main = byRole.loop || byRole.chorus || byRole.verse;
    var hw = hookWord(primary), hz = hw === 'drop' ? 'Drop' : '副歌';
    var word = { loop: 'looping', chorus: hw, verse: 'verse', pre: edmFamily(primary) ? 'build' : 'pre-chorus', bridge: 'bridge' };
    var wordZh = { loop: '循环', chorus: hz, verse: '主歌', pre: edmFamily(primary) ? 'Build' : '预副歌', bridge: '桥段' };
    var where = function (role) { return role === 'loop' ? '整首' : wordZh[role] || ROLE_ZH[role]; };
    function progWhy(pr) { return where(pr.role) + '里 ' + pr.chords.join('–') + ' 原样循环 ' + pr.repeats + ' 次' + (pr.key ? '（按这一段的 ' + keyZh(pr.key) + ' 数）' : ''); }
    var v = byRole.verse && main !== byRole.verse ? byRole.verse : null;
    var same = v && v.roman.join('–') === main.roman.join('–');
    if (main) {
      var en = main.role === 'loop' ? 'looping ' + ascii(main.roman.join('–')) + ' progression' : ascii(main.roman.join('–')) + ' ' + (same ? 'progression in verse and ' + hw : word[main.role] + ' progression');
      add(en, (same ? '主歌和' + hz : wordZh[main.role]) + ' ' + main.degrees.join('-') + ' 进行', progWhy(main) + (same ? '，主歌也是这一组' : ''), 74, true);
    }
    if (v && !same) add(ascii(v.roman.join('–')) + ' verse progression', '主歌 ' + v.degrees.join('-') + ' 进行', progWhy(v), 46);
    // 桥段换到主歌、副歌里没有的和弦：只在比得过的时候说
    var br = byRole.bridge, nov = br ? bridgeNovelty(F, F.secs[br.secIndex]) : null;
    if (br && nov && nov.fresh.length) add('bridge moves to ' + ascii(br.roman.join('–')), '桥段换到 ' + br.degrees.join('-'), time(F.secs[br.secIndex].start) + ' 的桥段是 ' + nov.chords.join('–') + '，其中 ' + nov.fresh.join('、') + ' 在' + nov.label + '里没出现过', 30);
    // 和弦节奏：先看主段循环里一小节几个和弦；没有站得住的循环时只报两头的极端值
    // 速度自由（rubato）时小节线是估出来的，“一小节换几次”不作数
    var hr = main && !F.free ? harmonicRhythm(F.secs[main.secIndex]) : null;
    // 一小节一换：4 小节里换 4 次（循环回头那一下也算）；一到两小节一换：换 3 次左右；两小节以上一换：最多换一半
    var hrWhy = hr ? where(main.role) + '的 ' + hr.bars + ' 小节循环换了 ' + n0(hr.perBar * hr.bars) + ' 次和弦（' + hr.text + '）' : '';
    // 一小节两个和弦要占到四分之三的小节才这么说；一半到四分之三是“一到两个”
    var twoWhy = hr ? where(main.role) + '的 ' + hr.bars + ' 小节循环里 ' + pct(hr.two) + ' 的小节有两个和弦（' + hr.text + '）' : '';
    if (hr && hr.two >= 0.75) add('two chords per bar', '一小节两个和弦', twoWhy, 34);
    else if (hr && hr.two >= 0.5) add('one or two chords per bar', '一小节一到两个和弦', twoWhy, 34);
    else if (hr && hr.perBar >= 0.85) add('a new chord every bar', '一小节一换和弦', hrWhy, 34);
    else if (hr && hr.perBar >= 0.55) add('chords change every bar or two', '一到两小节换一次和弦', hrWhy, 30);
    else if (hr && hr.perBar <= 0.5 && hr.bars >= 4) add('slow harmonic rhythm', '和弦换得慢', hrWhy, 34);
    else if (!main && F.chg < 0.25) add('static one-chord harmony', '几乎不动的和声', '和弦平均每小节只换 ' + n2(F.chg) + ' 次', 34);
    // 和弦的颜色：七音多是有颜色的和声；几乎没有七音、又有清楚的进行，就是直给的三和弦
    if (F.seventh >= 0.3) add('seventh-chord colour', '七和弦色彩', pct(F.seventh) + ' 的和弦带七音', 44);
    else if (F.seventh <= 0.08 && main) add('plain triads', '纯三和弦', '七音只占 ' + pct(F.seventh) + '，和声是干净的三和弦', 24);
    return keyChange(T);
  }

  /** 编曲：前奏、鼓什么时候进来、副歌的抬升、抽空、铺垫、最后一遍副歌、结尾。只写量得到的 */
  function arrangeTags(F, struct, primary) {
    var T = [];
    function add(en, zh, why, pri, group) { T.push({ en: en, zh: zh, why: why, group: group || 'arrange', slot: 'arrange', pri: pri }); }
    var secs = F.secs, n = secs.length, hw = hookWord(primary), hz = hw === 'drop' ? 'Drop' : '副歌';
    var S = F.space, E = S && S.ending, I = S && S.intro, first = secs[0], last = secs[n - 1];
    // 开头和结尾的样子（space 从电平包络量的，不依赖小节网格）：淡入、低通滤过的开头、一上来就是正歌；淡出、余音、硬切
    var endTag = null;
    if (E && !F.quiet) {
      if (E.kind === 'fade') endTag = E.sec >= 8 ? ['long fade-out ending', '长长的淡出收尾'] : ['fade-out ending', '淡出收尾'];
      else if (E.kind === 'ringout' && E.shortTail) endTag = ['short decay on the final note', '末音留短余响'];
      else if (E.kind === 'ringout' && E.fastStop) endTag = ['sharp stop with a short decay tail', '齐收后留短余响'];
      else if (E.kind === 'ringout') endTag = ['final notes ring out', '尾音自然收掉'];
      else if (E.kind === 'cold') endTag = ['abrupt cold ending', '干脆的硬收尾'];
    }
    // 收尾那一条排在编曲的最后：每个出口都经过 done()
    function done() { if (endTag) add(endTag[0], endTag[1], E.why || '', 28); return T; }
    var opensHook = !struct.loop && !struct.free && first && first.role === 'chorus' && F.lift != null && n >= 2 && F.bpm;
    if (I && !F.quiet) {
      if (I.kind === 'fadein') add('fade-in intro', '淡入的开头', I.why || '', 34);
      else if (I.kind === 'filtered') add('low-pass filtered intro', '被低通滤过的前奏', I.why || '', 36);
      else if (I.kind === 'cold' && first && first.role !== 'intro' && !opensHook) add('starts straight in, no intro', '没有前奏直接开始', I.why || '', 30);
    }
    // 只有真的是一个循环才说“单一循环”：短片段里只剩一段，不等于循环
    if (struct.loop) { add('hypnotic single-loop arrangement', '单一循环的编排', '整首没有换段', 70, 'form'); return done(); }
    if (struct.free || n < 2 || !F.bpm) return done();
    if (first.role === 'intro') {
      var noDrums = first.drums < 0.35 && F.drums, noLow = bandsOf(first).lo <= -15 && !F.noise;
      var lowWhy = '35–150 Hz 比全曲中位低 ' + n0(-bandsOf(first).lo) + ' dB';
      if (noDrums && noLow) add('intro without drums or bass', '不带鼓和低频的前奏', time(first.start) + ' 起 ' + first.bars + ' 小节没有鼓，' + lowWhy, 42);
      else if (noDrums) add('drumless intro', '无鼓前奏', time(first.start) + ' 起 ' + first.bars + ' 小节没有鼓', 42);
      else if (noLow) add('intro without bass', '不带低频的前奏', time(first.start) + ' 起 ' + first.bars + ' 小节，' + lowWhy, 30);
    } else if (first.role === 'chorus' && F.lift != null) {
      add('opens on the ' + hw, '一开场就是' + hz, time(0) + ' 起就是' + hz + '（' + first.bars + ' 小节），之后才进主歌', 24);
    }
    // 鼓很晚才进来：前面至少两段没有鼓。“有没有鼓”和歌词框、编曲块用同一个 drumOn（鼓活跃度 ≥ 0.35），三处说法不会打架；
    // 前面这几段的 35–150 Hz 也都比全曲中位低 15 dB 以上、这一段回到 −6 dB 以内（和“不带低频的前奏”同一套门槛）：低频也是这时才进来
    if (F.drums) {
      var fi = -1;
      for (var i = 0; i < n; i++) if (drumOn(secs[i])) { fi = i; break; }
      if (fi >= 2) {
        var before = secs.slice(0, fi), lowIn = !F.noise && before.every(function (s) { return bandsOf(s).lo <= -15; }) && bandsOf(secs[fi]).lo > -6;
        var maxD = Math.max.apply(null, before.map(function (s) { return s.drums; }));
        add((lowIn ? 'drums and bass enter' : 'drums enter') + ' at the first ' + (secs[fi].role === 'chorus' ? hw : secs[fi].role === 'verse' ? 'verse' : 'full section'),
          '鼓' + (lowIn ? '和低频' : '') + '从第一段' + (secs[fi].role === 'chorus' ? hz : rz(F, secs[fi].role)) + '才进来',
          time(secs[fi].start) + ' 之前的 ' + fi + ' 段都没有鼓（鼓活跃度最高 ' + n2(maxD) + '，不到 0.35）' +
          (lowIn ? '，35–150 Hz 也都比全曲中位低 ' + n0(-Math.max.apply(null, before.map(function (s) { return bandsOf(s).lo; }))) + ' dB 以上；这一段回到 ' + signed(bandsOf(secs[fi]).lo) + ' dB' : ''), 38);
      }
      // 主歌全都不带鼓、鼓只在副歌里：这是编排上的大特征
      var vs = secs.filter(function (s) { return s.role === 'verse'; }), cs = secs.filter(function (s) { return s.role === 'chorus'; });
      if (vs.length && cs.some(drumOn) && vs.every(function (s) { return !drumOn(s); })) {
        add('drumless verses', '主歌不带鼓', vs.length + ' 段主歌的鼓活跃度都在 ' + n2(Math.max.apply(null, vs.map(function (s) { return s.drums; }))) + ' 以下，鼓只在' + hz + '里', 44);
      }
    }
    // 舞曲里这一段叫 Drop：和同一份 Style 里的“hi-hats double up in the drop”“ends on a full drop”用同一个叫法
    if (F.lift != null && F.lift >= 4) add(hw === 'drop' ? 'hard-hitting drop' : 'big chorus lift', hz + '大幅抬升', hz + '比主歌响 ' + n1(F.lift) + ' dB', 52);
    // 推向副歌的铺垫：紧挨在副歌前面、段内响度一路抬 3 dB 以上
    var bi = -1;
    for (var j = 0; j + 1 < n && bi < 0; j++) if (secs[j + 1].role === 'chorus' && secs[j].role !== 'chorus' && secs[j].role !== 'intro' && secs[j].slope >= 3) bi = j;
    if (bi >= 0) add('rising build into the ' + hw, '推向' + hz + '的蓄力', time(secs[bi].start) + ' 的' + rz(F, secs[bi].role) + '段内响度一路抬 ' + n1(secs[bi].slope) + ' dB，紧接着进' + hz, 40);
    var br = secs.filter(function (s) { return s.role === 'bridge' || s.role === 'breakdown'; })[0];
    // 和“无鼓前奏”一样：整首本来就没有鼓，谈不上把鼓抽掉
    if (br && br.drums < 0.35 && F.drums && F.details.dance.breaks.length < 2) add('stripped-back ' + (br.role === 'bridge' ? 'bridge' : 'breakdown'), br.role === 'bridge' ? '抽掉鼓的桥段' : '抽掉鼓的段落', time(br.start) + ' 的' + rz(F, br.role) + '鼓几乎全撤', 46);
    var ch = secs.filter(function (s) { return s.role === 'chorus'; });
    if (ch.length >= 2 && !F.quiet) {
      var dl = ch[ch.length - 1].loud - ch[0].loud;
      if (dl >= 1.5) add('bigger final ' + hw, '最后一遍' + hz + '更响', '最后一遍' + hz + '（' + time(ch[ch.length - 1].start) + '）比第一遍响 ' + n1(dl) + ' dB', 36);
    }
    // 推向副歌的上扬音效（space 量到的：段落交界前一到几小节，高频噪声一路往上抬）；进副歌前的骤停
    var sp = S || {}, intoHook = function (k) { var t = secs[k]; return t && t.role === 'chorus'; };
    var rs = (sp.risers || []).filter(function (r) { return intoHook(r.section) && r.section > 0; });
    if (rs.length) {
      var rWhy = rs.slice(0, 3).map(function (r) { return time(r.t0) + ' 起 ' + r.bars + ' 小节高频一路抬 ' + n0(r.rise) + ' dB，接着进' + hz; }).join('；');
      // 舞曲里上扬音效比“响度一路抬”更具体，排在它前面；别的曲风两者说的是一回事，留响度那条
      add(edmFamily(primary) ? 'risers into the drop' : 'rising swells into the ' + hw, edmFamily(primary) ? '进 Drop 前的上扬音效' : '进' + hz + '前的上扬铺垫', rWhy, edmFamily(primary) ? 42 : 38);
    }
    var gs = (sp.gaps || []).filter(function (g) { return intoHook(g.before) && g.before > 0; });
    if (gs.length) add('dramatic stop before the ' + hw, '进' + hz + '前突然停一下', gs.slice(0, 2).map(function (g) { return time(g.t) + ' 整体电平骤降 ' + n0(g.depth) + ' dB、停了 ' + n2(g.dur) + ' 秒，接着进' + hz; }).join('；'), 36);
    if (!F.quiet) {
      // space 量到了收尾方式就用它的；量不到才看最后一段的段内走势
      if (!endTag && last.role !== 'chorus' && last.slope <= -10 && last.bars >= 2) add('ending that fades away', '渐弱收尾', '最后 ' + last.bars + ' 小节的' + rz(F, last.role) + '段内响度往下掉了 ' + n1(-last.slope) + ' dB', 26);
      else if (!(E && E.kind === 'fade') && last.role === 'chorus' && F.drums && last.drums >= 0.6 && last.loud >= -1 && last.slope > -3) {
        // 满编副歌上硬切：并成一条，不再单独说“硬收尾”
        var cold = endTag && E.kind === 'cold';
        if (cold) endTag = null;
        add('ends on a full ' + hw, '在满编的' + hz + '上结束', '最后一段就是' + hz + '（' + time(last.start) + ' 起 ' + last.bars + ' 小节），没有尾奏' + (cold ? '；' + E.why : ''), 26);
      }
    }
    return done();
  }

  // ---------- 拼 Style：排序、矛盾检查、按优先级控长度 ----------

  // Style 的顺序：曲风 → 速度与律动感 → 调与和声 → 情绪 → 人声 / 旋律 → 配器（低频）→ 鼓 → 编曲 → 混音
  // lead：选了人声、主旋律却是乐器时的器乐领奏线，排在鼓后面，不紧挨着人声（免得它的音域被读成歌手的）
  var SLOTS = ['genre', 'tempo', 'harmony', 'mood', 'vocal', 'melody', 'instrument', 'drums', 'lead', 'arrange', 'mix'];
  function orderItems(items) {
    return items.map(function (x, i) { return { x: x, i: i }; }).sort(function (a, b) {
      var sa = SLOTS.indexOf(a.x.slot), sb = SLOTS.indexOf(b.x.slot);
      return (sa < 0 ? 99 : sa) - (sb < 0 ? 99 : sb) || a.i - b.i;
    }).map(function (o) { return o.x; });
  }
  // ---------- 人声画像的条目在 Style 里怎么排、怎么取舍 ----------

  /** 人声那一格里的先后：男声 / 女声 → 画像的核心特质（语言、声部、唱法、质地、气声、发声、情绪）→ 画像的其余各项 → 别的人声结论 */
  function vocalOrder(items) {
    var rank = function (x) { return x.profile ? (x.profile.core ? 1 + x.profile.rank / 100 : 2) : x.user || x.fid === 'vocal.type' || x.fid === 'vocal.none' ? 0 : 3; };
    var at = [], vs = [];
    items.forEach(function (x, i) { if (x.slot === 'vocal') { at.push(i); vs.push({ x: x, i: i }); } });
    vs.sort(function (a, b) { return rank(a.x) - rank(b.x) || a.i - b.i; });
    var out = items.slice();
    at.forEach(function (pos, k) { out[pos] = vs[k].x; });
    return out;
  }
  /** 画像的条目按这个平台的字符预算取舍（核心特质先留，其余按优先级；见 vocalprofile.js 的 BUDGET）。别的条目不动 */
  function profileBudget(items, limit) {
    var ps = items.filter(function (x) { return x.profile; });
    if (!ps.length) return items;
    var keep = vocalprofile.pick(ps.map(function (x) { return { en: x.en, pri: x.pri, core: x.profile.core, user: x.profile.user, ref: x }; }), limit).map(function (o) { return o.ref; });
    return items.filter(function (x) { return !x.profile || keep.indexOf(x) >= 0; });
  }
  /**
   * 核心特质要落在 Style 的前 limit 个字符里（Suno 读得最重的是开头）。
   * 前面的词太长、把它们挤到后面时：把排在它们前面的词（主曲风、BPM、调不动）按优先级从低到高挪到人声那一格后面，直到装得下；
   * 都挪完还装不下，就从排在最后的那条核心特质起不再强求。本来就装得下的，顺序一个字不动
   */
  function hoistCore(items, limit) {
    var core = function (x) { return x.slot === 'vocal' && x.profile && x.profile.core; };
    if (!items.some(core)) return items;
    var out = items.slice(), moved = [], late = [];
    for (var guard = 0; guard < 120; guard++) {
      var last = -1;
      out.forEach(function (x, i) { if (core(x) && late.indexOf(x) < 0) last = i; });
      if (last < 0 || out.slice(0, last + 1).map(function (x) { return x.en; }).join(', ').length <= limit) break;
      var worst = -1;
      for (var i = 1; i < last; i++) {
        var x = out[i];
        if (x.slot === 'vocal' || x.isTempo || x.isKey) continue;
        if (worst < 0 || (x.pri || 0) <= (out[worst].pri || 0)) worst = i;
      }
      if (worst >= 0) moved.push(out.splice(worst, 1)[0]);
      else late.push(out[last]);
    }
    if (!moved.length) return out;
    moved.sort(function (a, b) { return items.indexOf(a) - items.indexOf(b); });
    var end = -1;
    out.forEach(function (x, i) { if (x.slot === 'vocal') end = i; });
    return out.slice(0, end + 1).concat(moved, out.slice(end + 1));
  }

  /** 超过上限就拿掉优先级最低的一整条（同分拿后面的），从不在词中间截断 */
  function fit(items, limit) {
    var keep = items.slice();
    while (keep.length > 1 && keep.map(function (x) { return x.en; }).join(', ').length > limit) {
      var worst = 0;
      keep.forEach(function (x, i) { if ((x.pri || 0) <= (keep[worst].pri || 0)) worst = i; });
      keep.splice(worst, 1);
    }
    return keep;
  }

  // 两条放在一起会自相矛盾（或者把同一件事说两遍）的描述词
  var DRUM_WORDS = /\b(drums?|kicks?|snares?|hi-hats?|backbeat|four-on-the-floor|dembow|half-time|sidechain|swung|syncopated kicks?|cymbals?|handclaps?)\b|beatless intro|stripped-back/i;
  // 声部名 + 音域（选了人声才有）
  var VOICE_RANGE = /^(alto|mezzo|soprano|bass|baritone|tenor|high tenor) range\b/;
  var CONFLICT_RULES = [
    [/^beatless$/, DRUM_WORDS, '整首没有鼓，却又写了鼓'],
    [/\bdry\b/i, /\b(reverb|hall|plate|cavernous)\b/i, '干声和大混响'],
    [/loud modern master|heavily compressed/, /uncompressed|breathing|open transients/, '压满的母带和大动态'],
    [/wide stereo|stereo-wide image|wider stereo/, /narrow, mono-focused/, '宽声场和窄声场'],
    [/rolled-off highs|muffled/, /bright, airy|brighter/, '高频又暗又亮'],
    [/quantized/, /swung|shuffle|\bswing\b|tempo drift|^rubato|free tempo|no fixed pulse|no steady pulse|tempo shift|^accelerando|^ritardando/, '量化的网格和自由 / 摇摆 / 速度浮动'],
    [/lush sustained textures|sustain-pedal resonance|mostly sustained tones/, /punchy percussive mix/, '持续音为主和打击为主'],
    [/sustained (sub|synth) bass/, /tight|short, punchy low-end|plucky/, '长音超低频和短促的低频'],
    [/sub bass|bass-heavy|^deep .*bass/, /light low end/, '低频很重又很轻'],
    [/^rubato|free tempo|no fixed pulse|no steady pulse/, /tempo drift|3\/4 time/, '自由速度和固定拍子'],
    [/single-loop/, /chorus lift|drop lift|hard-hitting drop|stripped-back|key change|drums (and bass )?enter|rising build|bigger final|opens on|explosive|final (chorus|drop)|risers? into|rising swells|dramatic stop|in the (chorus|drop)s\b|soars to|jumps up an octave|climbs higher in the|low verses|new sections/, '单一循环却又写了段落变化'],
    [/mono low end/, /stereo-wide low end/, '低频又收在中间又铺得很开'],
    [/fades away|fade-out/, /ends on a full|ring out|cold ending/, '收尾只能是一种：渐弱、余音、硬切三选一'],
    [/ring out/, /cold ending/, '收尾只能是一种：渐弱、余音、硬切三选一'],
    [/starts straight in/, /intro\b|opens on/, '没有前奏又写了前奏'],
    [/rising build into/, /rising swells into|risers into/, '同一件事说两遍'],
    [/wide stereo chords/, /narrow, mono-focused/, '宽声场和窄声场'],
    [/lo-fi, band-limited/, /bright, airy|brighter/, '截掉高频的 lo-fi 和明亮通透'],
    [/mostly stepwise/, /leaping melody|wide intervals/, '级进为主和大跳多'],
    [/syncopated phrasing|pushed ahead of the beat/, /on-the-beat phrasing/, '切分和踩在拍上'],
    [/long flowing phrases/, /short, punchy phrases/, '长乐句和短乐句'],
    [/busy, rhythmic melody/, /sparse melody/, '旋律又密又疏'],
    [/vibrato/, /straight-toned/, '颤音和直声'],
    [VOICE_RANGE, VOICE_RANGE, '两个声部名'],
    [/^solo piano$/, /\b(drums?|kicks?|snares?|hi-hats?|backbeat|four-on-the-floor|synth|pads?|guitars?|bass)\b|chordal bed/, '钢琴独奏又写了别的声部'],
    [/big chorus lift|hard-hitting drop/, /explosive (chorus|drop) lift/, '同一件事说两遍'],
    [/static one-chord harmony/, /progression|chord every bar|chords per bar|every bar or two/, '和声不动又在走'],
    [/narrow, mono-focused/, /mono low end/, '同一件事说两遍'],
    [/drumless verses/, /in the verses|half-time verses|drums (and bass )?enter at the first (verse|full)/, '主歌没有鼓又写了主歌的鼓'],
    [/plain triads/, /seventh-chord|jazzy/, '三和弦和七和弦'],
    [/^jazzy$/, /seventh-chord colour/, '同一个七音读数说两遍'],
    [/dense wall-of-sound/, /big dynamic contrast/, '音墙和大动态反差'],
    [/^calm$|^chill$|^tender$|^mellow$/, /^intense$|^euphoric$|^anthemic$|^aggressive$/, '情绪一静一闹']
  ];

  /**
   * 矛盾检查：给一串描述词，返回互相打架的每一对 {a, b, why}。
   * ctx（可选）是这首歌的事实：{drums: 有没有鼓组, sections: [{role, drums}]}，用来抓“说抽掉鼓、那一段其实有鼓”这类和测量对不上的词（这时 b 为 null）
   */
  function conflicts(phrases, ctx) {
    var out = [];
    for (var i = 0; i < phrases.length; i++) {
      for (var j = i + 1; j < phrases.length; j++) {
        var a = phrases[i], b = phrases[j];
        for (var r = 0; r < CONFLICT_RULES.length; r++) {
          var R = CONFLICT_RULES[r];
          if ((R[0].test(a) && R[1].test(b)) || (R[0].test(b) && R[1].test(a))) { out.push({ a: a, b: b, why: R[2] }); break; }
        }
      }
    }
    if (ctx) {
      var secs = ctx.sections || [];
      phrases.forEach(function (ph) {
        if (ctx.drums === false && DRUM_WORDS.test(ph)) out.push({ a: ph, b: null, why: '整首没有鼓组' });
        var m = /stripped-back (bridge|breakdown)/.exec(ph);
        if (m) {
          var br = secs.filter(function (s) { return s.role === 'bridge' || s.role === 'breakdown'; })[0];
          if (!br || br.drums >= 0.35) out.push({ a: ph, b: null, why: '那一段其实有鼓' });
        }
        if (/^(beatless intro|drumless intro|intro without drums)/.test(ph) && !(secs[0] && secs[0].role === 'intro' && secs[0].drums < 0.35)) out.push({ a: ph, b: null, why: '前奏其实有鼓' });
        if (/^drums enter/.test(ph) && !secs.some(function (s) { return s.drums >= 0.35; })) out.push({ a: ph, b: null, why: '没有哪一段有鼓' });
        // 乐器：只能写 timbre 报出来（置信度 ≥ 0.45）的家族；贝斯类型要 ≥ 0.65
        if (Array.isArray(ctx.layers)) {
          LAYER_WORDS.forEach(function (lw) { if (lw[1].test(ph) && ctx.layers.indexOf(lw[0]) < 0) out.push({ a: ph, b: null, why: '没有听出' + lw[2] }); });
          var bk = ctx.bass && ctx.bass.conf >= LAYER_SURE ? ctx.bass.kind : null;
          if (/plucky/.test(ph) && bk !== 'plucked') out.push({ a: ph, b: null, why: '贝斯没有读成拨弦式' });
          if (/synth bass/.test(ph) && bk !== 'synth') out.push({ a: ph, b: null, why: '贝斯没有读成合成器' });
        }
        // 音域、声部、旋律走向：得量到了主旋律
        if (ctx.melody === false && (VOICE_RANGE.test(ph) || /melody|phrasing|phrases|vibrato|slides|straight-toned|delivery|motif/.test(ph))) out.push({ a: ph, b: null, why: '没有量到主旋律' });
      });
    }
    return out;
  }

  // 乐器家族的说法（确定的和含糊的都算）→ timbre 的家族 id
  var LAYER_WORDS = [
    ['piano', /\bpiano\b|struck keys|sustain-pedal/, '钢琴'], ['distorted_guitar', /distorted|saturated/, '失真吉他'],
    ['pad', /\bpads?\b|chordal bed/, 'Pad'], ['synth_lead', /synth lead|steady-pitched lead/, '合成器主音']
  ];

  /** 去掉矛盾：每一对里留优先级高的那条（和测量对不上的直接拿掉） */
  function resolve(items, ctx) {
    var keep = items.slice();
    for (var guard = 0; guard < 50; guard++) {
      var c = conflicts(keep.map(function (x) { return x.en; }), ctx)[0];
      if (!c) break;
      var ia = -1, ib = -1;
      keep.forEach(function (x, i) { if (x.en === c.a) ia = i; if (x.en === c.b) ib = i; });
      var drop = ib < 0 ? ia : (keep[ia].pri || 0) < (keep[ib].pri || 0) ? ia : ib;
      keep.splice(drop, 1);
    }
    return keep;
  }

  /**
   * 升华版：按量到的短板加 1–4 条（每条都有原曲的数字做理由），其余和完整版一样。一条都不适用就是 null
   */
  function elevateChanges(F, G, struct) {
    var primary = G[0], fam = primary.family, C = [];
    function add(en, zh, why, slot) { C.push({ en: en, zh: zh, why: why, group: 'elevate', slot: slot, pri: 200 }); }
    if (F.quiet) return C;
    var hw = hookWord(primary), hz = hw === 'drop' ? 'Drop' : '副歌', form = !struct.loop && !struct.free;
    var popish = fam === 'pop' || fam === 'band' || primary.id === 'rnb';
    var ch = F.secs.filter(function (s) { return s.role === 'chorus'; });
    // 主歌、副歌真是两样东西：副歌至少出现两次、也有主歌，并且副歌和重复出现的 hook 重合（按小节数加权 ≥ 0.4）。
    // 否则“副歌”只是段落轮换里的一个标签，它和主歌差 0.4 dB 是噪声，谈不上“副歌没炸开”
    var chBars = 0, chHook = 0;
    ch.forEach(function (s) { var b = Math.max(1, s.bars || 1); chBars += b; chHook += (s.hook || 0) * b; });
    chHook = chBars ? chHook / chBars : 0;
    var realChorus = form && ch.length >= 2 && F.secs.some(function (s) { return s.role === 'verse'; }) && chHook >= 0.4;
    // 独奏钢琴、新古典、氛围、电影配乐、原声民谣、酒廊爵士、弛放：本来就不靠副歌“炸开”，不建议
    var liftFits = fam !== 'score' && fam !== 'chill' && fam !== 'jazz' && primary.id !== 'folk';
    // 副歌几乎没比主歌响：要爆发力
    if (realChorus && liftFits && F.lift != null && F.lift < 2) add('explosive ' + hw + ' lift', hz + '更有爆发力', '原曲' + hz + (F.lift < 0 ? '反而比主歌轻 ' + n1(-F.lift) : '只比主歌响 ' + n1(F.lift)) + ' dB（' + hz + '出现 ' + ch.length + ' 次，和重复的 hook 重合 ' + pct(chHook) + '），这里写得更有爆发力', 'arrange');
    // 没有转调、最后一遍副歌也没更响：最后一遍升一个全音是流行、流行抒情、摇滚的常用手法，只给这几种曲风
    var keyFits = primary.id === 'pop' || primary.id === 'ballad' || primary.id === 'rock';
    if (realChorus && keyFits && F.tonal && !modulations(F).length) {
      var dl = ch[ch.length - 1].loud - ch[0].loud;
      if (dl < 1) add('final ' + hw + ' lifted a whole step', '最后一遍' + hz + '升一个全音', '原曲没有转调，最后一遍' + hz + (dl < 0 ? '反而比第一遍轻 ' + n1(-dl) : '只比第一遍响 ' + n1(dl)) + ' dB，这里让它升一个全音再推一次', 'harmony');
    }
    // 不是舞曲却压得很死：留出动态
    if (F.plr < 7 && fam !== 'edm' && fam !== 'hiphop') add('more dynamic, breathing mix', '更有呼吸感的动态', '原曲峰值只比响度高 ' + plrStr(F.plr) + ' dB，压得很满，这里留出动态', 'mix');
    // 流行和舞曲的声场几乎是单声道：打开
    if (F.width != null && F.width < 0.05 && (F.wHi == null || F.wHi < 0.1) && (fam === 'pop' || fam === 'edm')) add('wider stereo image', '更宽的立体声场', '原曲侧声道只占 ' + (F.width < 0.005 ? '不到 1%' : pct(F.width)) + '，这里把声场打开', 'mix');
    // 旋律：音域窄（不到 9 个半音）就放宽；副歌旋律没比主歌高就抬上去（主歌、副歌都有旋律时）。
    // 这条线和选的人声是什么关系按 lineRole（和描述词同一个判断）：
    //   人声 / 没选人声：照常说“副歌旋律”，挨着人声；
    //   乐器：选了人声、量到的却是乐器——改的是这条器乐领奏线，叫它的名字、放进 lead 那一格，不挨着人声（免得被当成让歌手唱高）；
    //   说不准是人声还是乐器（像人声 0.4–0.5、跨度不合理）：不知道是谁的线，不建议；像人声、只是男女音域对不上时照常建议（说的是相对高低）
    var M = F.mel, R = F.line || lineRole(F, {});
    var inst = R.kind === 'inst', sn = inst ? leadNoun(F).short : null;
    var melOk = M && form && !(R.kind === 'unsure' && R.why !== 'type');
    var mSlot = inst ? 'lead' : 'melody', whose = '的' + (inst ? sn.zh.replace(/^这条/, '') : '旋律');
    if (melOk && M.span < 9) add(inst ? sn.en + ' with a wider range in the ' + hw : 'wider melodic range in the ' + hw, inst ? hz + '里' + sn.zh + '的音域更宽' : hz + '旋律音域更宽',
      '原曲' + (inst ? '器乐领奏线' : '主旋律') + '只跨 ' + M.span + ' 个半音（' + noteName(M.lo, 1) + '–' + noteName(M.hi, 1) + '），这里让' + hz + whose + '放开', mSlot);
    var vL = melOk ? roleLead(F, 'verse') : null, cL = melOk ? roleLead(F, 'chorus') : null;
    var cm = cL && Math.round(cL.median), vm = vL && Math.round(vL.median);
    // 主歌、副歌的旋律都要各有 8 小节以上：4 小节的主歌里那几个音的中位说明不了“副歌没抬上去”
    var LIFT_BARS = 8;
    if (vL && cL && vL.bars >= LIFT_BARS && cL.bars >= LIFT_BARS && cm <= vm && M.span <= SPAN_SANE && (popish || fam === 'edm')) {
      add(inst ? sn.en + ' lifted above the verse in the ' + hw : hw + ' melody lifted above the verse', inst ? sn.zh + '在' + hz + '比主歌更高' : hz + '旋律比主歌更高',
        '原曲' + hz + whose + '中位 ' + noteName(cm, 1) + '，' + (cm < vm ? '反而比主歌的 ' + noteName(vm, 1) + ' 低' : '和主歌一样高') + '（主歌 ' + vL.bars + ' 小节、' + hz + ' ' + cL.bars + ' 小节有旋律），这里把' + hz + whose + '抬上去', mSlot);
    }
    // 抒情、民谣、配乐几乎是干声：给一点空间
    if (revClass(F) === 'dry' && (primary.id === 'ballad' || primary.id === 'folk' || fam === 'score')) add('more spacious reverb', '更有空间感的混响', '原曲声音停下后的衰减只有约 ' + n2(F.space.reverb.rt) + ' 秒，几乎是干声，这里加一点空间', 'mix');
    return C.slice(0, 4);
  }

  /** 矛盾检查要对照的事实：有没有鼓、每一段的鼓、报出来的乐器家族、贝斯类型、有没有主旋律 */
  function factCtx(F) {
    return { drums: F.drums, sections: F.secs, layers: F.layers.map(function (L) { return L.id; }), bass: F.tbass ? { kind: F.tbass.kind, conf: F.tbass.conf } : null, melody: !!F.mel };
  }

  function buildPrompts(F, G, items, struct, opts) {
    var primary = G[0];
    var ctx = factCtx(F);
    // 分轨分析给出的结论也是事实来源：人声轨上量到了人声、声音类别模型在伴奏轨上听出了钢琴 / 铺底 / 失真吉他，
    // 就不能再按“整曲上没听出”把这些词当成矛盾拿掉
    items.forEach(function (it) {
      if (!it.fid) return;
      if (/^(vocal|profile)\./.test(it.fid)) ctx.melody = true;
      if (it.fid === 'inst.piano' && ctx.layers.indexOf('piano') < 0) ctx.layers.push('piano');
      if (it.fid === 'inst.synthesizer' && /\bpad\b/.test(it.en) && ctx.layers.indexOf('pad') < 0) ctx.layers.push('pad');
      if (it.fid === 'inst.guitar' && /distorted/.test(it.en) && ctx.layers.indexOf('distorted_guitar') < 0) ctx.layers.push('distorted_guitar');
    });
    var vocal = opts.vocal && VOCALS[opts.vocal] ? VOCALS[opts.vocal] : null;
    // 人声画像的条目：先排好先后，再按各平台的预算取舍；核心特质要落在完整版的前 200 个字符里
    var B = vocalprofile.BUDGET;
    var style = hoistCore(fit(profileBudget(vocalOrder(resolve(orderItems(items), ctx)), B.sunoFull), 1000), 200);
    var short = fit(profileBudget(style.filter(function (x) { return x.short; }), B.sunoShort), 200);
    var en = function (x) { return x.en; }, zhOf = function (x) { return x.zh; };
    var tTag = items.filter(function (x) { return x.isTempo; })[0] || null, kTag = items.filter(function (x) { return x.isKey; })[0] || null;

    // 升华版：改动的几条优先级最高，和它们打架的原词让位
    var changes = elevateChanges(F, G, struct), elevate = null;
    if (changes.length) {
      var up = hoistCore(fit(resolve(orderItems(style.concat(changes)), ctx), 1000), 200);
      changes = changes.filter(function (c) { return up.indexOf(c) >= 0; });
      if (changes.length) elevate = { en: up.map(en).join(', '), zh: up.map(zhOf).join('，'), changes: changes.map(function (c) { return { en: c.en, zh: c.zh, why: c.why }; }), items: up };
    }

    var udio = udioText(F, G, struct, profileBudget(style, B.udio), vocal, opts);
    var dur = time(F.f.duration);
    var by = function (slot) { return style.filter(function (x) { return x.slot === slot; }); };
    var moods = by('mood'), m1 = moods[0] || null;
    // Musicful：[曲风 / 情绪] + [速度] + [配器：低频、鼓] + [人声] + [时长]
    // 配器：乐器家族和贝斯（最多 3 条）、鼓型（2 条）、制作（2 条）；人声后面跟量到的声部音域
    // 选了人声、主旋律是合成器主音：它的名字并进了领奏线那一条（带音域），这里只取名字
    var ln = F.mel && F.line && F.line.kind === 'inst' ? leadNoun(F) : null;
    var lead = ln && ln.layer && style.some(function (x) { return x.lead; }) ? [{ en: ln.en, zh: ln.zh }] : [];
    var inst = lead.concat(by('instrument').filter(function (x) { return !x.lead; })).slice(0, 3).concat(style.filter(function (x) { return x.slot === 'drums' && x.short; }).slice(0, 2), by('mix').slice(0, 2));
    // 人声：你选的那一个，后面跟人声画像（按 Musicful 的预算取，核心特质在前）和人声轨上量到的头两条
    var vsl = opts.vocal === 'instrumental' ? [] : profileBudget(by('vocal'), B.musicful);
    var measured = 0, vrs = vsl.filter(function (x) { return x.profile || (!x.user && x.short && measured++ < 2); });
    var mf = [cap((m1 ? m1.en + ' ' : '') + primary.en)].concat(tTag ? [tTag.en] : [], inst.map(en), vocal ? [vocal.en] : [], vrs.map(en), [dur]);
    var mfZh = [(m1 ? m1.zh.replace(/的$/, '') + '的' : '') + primary.zh.replace(/（.*$/, '')].concat(tTag ? [tTag.zh] : [], inst.map(zhOf), vocal ? [vocal.zh] : [], vrs.map(zhOf), ['时长 ' + dur]);

    return {
      suno: { full: style.map(en).join(', '), short: short.map(en).join(', '), zh: style.map(zhOf).join('，'), shortZh: short.map(zhOf).join('，'), exclude: opts.vocal === 'instrumental' ? 'vocals, singing, rap' : '' },
      udio: udio,
      musicful: { en: joinWithin(mf, 350), zh: mfZh.join('，') },
      lyrics: { bare: struct.bare, rich: struct.rich },
      elevate: elevate,
      tempoTag: tTag ? { en: tTag.en, zh: tTag.zh, why: tTag.why } : null, keyTag: kTag ? { en: kTag.en, zh: kTag.zh, why: kTag.why } : null, vocal: vocal,
      _style: style
    };
  }

  /** 超过 1100 字符就按优先级从 Style 的副本里拿掉一整条再写（曲风、速度、调、人声这几条不动） */
  function udioText(F, G, struct, style, vocal, opts) {
    var keep = style.slice(), out = udioWrite(F, G, struct, keep, vocal, opts);
    for (var guard = 0; out.en.length > 1100 && guard < 60; guard++) {
      var worst = -1;
      keep.forEach(function (x, i) { if (x.slot === 'genre' || x.isTempo || x.isKey || (x.user && !x.profile)) return; if (worst < 0 || (x.pri || 0) <= (keep[worst].pri || 0)) worst = i; });
      if (worst < 0) break;
      keep.splice(worst, 1);
      out = udioWrite(F, G, struct, keep, vocal, opts);
    }
    return out;
  }

  /** Udio / 通用的自然语言描述：开头一句定调，然后律动、和声、人声与旋律、配器、结构、编曲、制作，每一句都只复述 Style 里量到的词 */
  function udioWrite(F, G, struct, style, vocal, opts) {
    var primary = G[0];
    var by = function (slot) { return style.filter(function (x) { return x.slot === slot; }); };
    var tTag = style.filter(function (x) { return x.isTempo; })[0], kTag = style.filter(function (x) { return x.isKey; })[0];
    var moods = by('mood'), m1 = moods[0] ? moods[0].en : '', m2 = moods[1] ? moods[1].en : '';
    var meter = style.find(function (x) { return x.en === '3/4 time' || x.en === '4/4 time'; });
    var track = primary.en.indexOf(' with ') >= 0 ? primary.en.replace(' with ', ' track with ') : primary.en + ' track';
    var en = [], zh = [];
    en.push(cap(article(m1 || primary.en) + ' ' + (m1 ? m1 + (m2 ? ', ' + m2 + ' ' : ' ') : '') + track +
      (tTag ? (F.free ? ', ' + tTag.en : ' at ' + tTag.en) : '') + (meter ? ' in ' + meter.en : '') + (kTag ? (meter ? ', in ' : ' in ') + kTag.en : '') + '.'));
    zh.push('一首' + (moods[0] ? moods[0].zh + (moods[1] ? '、' + moods[1].zh : '') + '的' : '') + primary.zh.replace(/（.*$/, '') + (tTag ? '，' + tTag.zh : '') + (meter ? '，' + meter.zh : '') + (kTag ? '，' + kTag.zh : '') + '。');
    var groove = grooveSentence(F, primary);
    en.push(groove.en); zh.push(groove.zh);
    function list(items, labelEn, labelZh, sep) {
      if (!items.length) return;
      en.push(labelEn + items.map(function (x) { return x.en; }).join(', ') + '.');
      zh.push(labelZh + items.map(function (x) { return x.zh; }).join(sep || '，') + '。');
    }
    // 律动那句已经说过的鼓型、踩镲、摇摆、泵感不再重复
    var said = /^(dembow rhythm|four-on-the-floor kick|trap drums|(?:snare )?backbeat on 2 and 4|syncopated kick on |half-time groove|offbeat open hi-hats|16th-note hi-hats|8th-note hi-hats|sidechain pumping|swung |dense, pounding drums|beatless|rubato, free tempo|no fixed pulse|no steady pulse|3\/4 time)/;
    list(by('tempo').concat(by('drums')).filter(function (x) { return !x.isTempo && x !== meter && !said.test(x.en); }), 'Rhythm details: ', '律动细节：');
    list(by('harmony').filter(function (x) { return !x.isKey; }), 'Harmony: ', '和声：');
    // 人声：用户选的那一个，后面跟量到的音域和唱法（Style 里人声那一格的其余几条）
    var sung = by('vocal').filter(function (x) { return !x.user || x.profile; });
    if (vocal) {
      if (opts.vocal === 'instrumental') { en.push('No vocals.'); zh.push('不要人声。'); }
      else { en.push(cap(vocal.en) + (sung.length ? ', ' + sung.map(function (x) { return x.en; }).join(', ') : '') + '.'); zh.push(vocal.zh + (sung.length ? '，' + sung.map(function (x) { return x.zh; }).join('，') : '') + '。'); }
    } else if (sung.length) {
      // 没有手动选人声：人声轨上量到的结论照样写
      en.push('Vocals: ' + sung.map(function (x) { return x.en; }).join(', ') + '.'); zh.push('人声：' + sung.map(function (x) { return x.zh; }).join('，') + '。');
    }
    list(by('melody'), 'Melody: ', '旋律：');
    list(by('instrument').filter(function (x) { return !x.lead; }), 'Instruments: ', '配器：');
    // 选了人声、主旋律却是乐器：单独一句，写明是器乐领奏，不和人声混在一起
    list(by('lead'), 'Instrumental lead line (not the vocal): ', '器乐领奏（不是人声）：');
    var form = formSentence(F, struct);
    if (form) { en.push(form.en); zh.push(form.zh); }
    if (!struct.loop) list(by('arrange'), 'Arrangement: ', '编曲：');
    // 制作那一句用顿号串：音色词自己不带顿号
    list(by('mix'), 'Production: ', '制作上：', '、');
    var dur = time(F.f.duration);
    en.push('About ' + dur + ' long.'); zh.push('时长约 ' + dur + '。');
    return { en: en.join(' '), zh: zh.join('') };
  }

  function grooveSentence(F, primary) {
    if (F.pulseOnly) return { en: 'The pulse is steady, though the exact drum pattern is unclear.', zh: '拍点稳定，具体鼓型尚难确定。' };
    if (!F.drums) {
      if (F.noise) return { en: 'No drum kit; a wash of broadband noise with no clear pitch.', zh: '没有鼓组，整段是一片听不出音高的宽频噪声。' };
      if (F.drifting) return { en: 'No drum kit; the measured tempo moves between ' + n0(F.tdrift.lo) + ' and ' + n0(F.tdrift.hi) + ' BPM.', zh: '没有鼓组，实测速度在 ' + n0(F.tdrift.lo) + '–' + n0(F.tdrift.hi) + ' BPM 之间变。' };
      return F.free
        ? { en: 'No drum kit and no steady pulse to lock to.', zh: '没有鼓组，也没有读到稳定的拍子。' }
        : { en: 'No steady drum pattern; the motion comes from sustained harmony.', zh: '没有固定的鼓型，推进靠持续的和声。' };
    }
    if (!F.hasPattern) return { en: 'Dense, driving drums carry the track, with the pattern buried under the other parts.', zh: '鼓很密、一直在推，但图形被其他声部盖住了。' };
    var en = [], zh = [];
    if (F.dem) { en.push('a dembow beat'); zh.push('dembow 节奏'); }
    else if (F.fo) { en.push('a four-on-the-floor kick'); zh.push('四踩底鼓'); }
    if (specificKick(F)) {
      en.push('a syncopated kick on ' + F.p.kickHits.map(posName).join(' and '));
      zh.push('底鼓落在 ' + posList(F.p.kickHits));
    }
    if (F.bb && !F.dem) {
      // 这里的速度已经按军鼓落在 2、4 拍来记了（trap 记成半速之后也是），不能再说 half-time
      if (primary.id === 'trap') { en.push('trap snares on 2 and 4'); zh.push('2、4 拍的 trap 军鼓'); }
      else if (snareLikely(F)) { en.push('a snare backbeat on 2 and 4'); zh.push('军鼓落在第 2、4 拍'); }
      else { en.push('a backbeat on 2 and 4'); zh.push('2、4 拍军鼓（或拍手）'); }
    } else if (F.ht) { en.push('a half-time snare on beat 3'); zh.push('第 3 拍的半速军鼓'); }
    if (F.offHats) { en.push('offbeat open hi-hats'); zh.push('反拍开镲'); }
    else if (F.hats === 16) { en.push('busy 16th-note hi-hats'); zh.push('铺满的十六分踩镲'); }
    else if (F.hats === 8) { en.push('8th-note hi-hats'); zh.push('八分踩镲'); }
    if (F.swing && F.swing.pct >= 54) { en.push('a ' + F.swing.pct + '% swing'); zh.push(F.swing.pct + '% 的摇摆'); }
    if (F.pump >= 2.5) { en.push('sidechain pumping'); zh.push('侧链泵感'); }
    if (!en.length) return { en: 'The drums keep a steady, uncluttered pulse.', zh: '鼓保持稳定、不花哨的脉冲。' };
    var last = en.pop(), lastZh = zh.pop();
    return {
      en: 'The groove rides ' + (en.length ? en.join(', ') + ' and ' + last : last) + '.',
      // 用逗号分项：“2、4 拍”自己带顿号
      zh: '律动是' + (zh.length ? zh.join('，') + '，再加' + lastZh : lastZh) + '。'
    };
  }

  function formSentence(F, struct) {
    var L = struct.list;
    if (!L.length) return null;
    if (struct.loop) return { en: 'One hypnotic loop from start to finish, with no section changes.', zh: '从头到尾是同一个循环，不换段。' };
    if (struct.free) return { en: 'No fixed beat, so no verse or chorus grid; it unfolds freely.', zh: '没有固定拍子，不分主歌副歌，按乐句自由展开。' };
    var names = L.map(function (x) { return x.tag.toLowerCase(); });
    var hookWord = names.indexOf('drop') >= 0 ? 'drop' : 'chorus', hookZh = hookWord === 'drop' ? 'Drop' : '副歌';
    var en = 'Structure: ' + names.join(' → ');
    var zh = '结构：' + L.map(function (x) { return x.zh; }).join(' → ');
    if (F.lift != null && F.lift >= 2) { en += ', with the ' + hookWord + ' about ' + n0(F.lift) + ' dB louder than the verse'; zh += '，' + hookZh + '比主歌响约 ' + n0(F.lift) + ' dB'; }
    return { en: en + '.', zh: zh + '。' };
  }

  // ---------- 完整描述（复刻用）：七段，每一句都是量到的事实 ----------

  var BRIEF_LABELS = {
    overview: ['Overview:', '概览：'], groove: ['Groove & drums:', '律动与鼓：'], harmony: ['Harmony:', '和声：'],
    melody: ['Melody & vocal:', '旋律与人声：'], instruments: ['Instrumentation:', '配器：'], arrangement: ['Arrangement:', '编曲：'], mix: ['Mix & production:', '混音与制作：']
  };

  function briefOverview(F, G, struct, style) {
    var primary = G[0], second = secondGenre(G), dur = time(F.f.duration);
    var moods = style.filter(function (x) { return x.slot === 'mood'; });
    var t = F.d.tempo, ch = F.changing, key = F.d.key;
    var tw = tempoWords(F);
    var tempoEn = tw ? tw.sentEn : 'no steady beat', tempoZh = tw ? tw.sentZh : '没有固定拍子';
    var kEn = F.tonal ? keyEn(key) : F.atonal ? 'no clear key' : 'an unclear key (reads as ' + keyEn(key) + ', clarity ' + n2(key.clarity) + ')';
    var kZh = F.tonal ? keyZh(key) : F.atonal ? '听不出调' : '调不清楚（读成 ' + keyZh(key) + '，清晰度 ' + n2(key.clarity) + '）';
    var L = struct.list;
    var formEn = struct.loop ? 'one continuous loop' + (L[0] && L[0].bars ? ' (' + L[0].bars + ' bars)' : '') : struct.free ? 'free-flowing, no bar grid' :
      L.map(function (x, i) { return x.label.toLowerCase() + ' (' + x.bars + (i ? ')' : ' bars)'); }).join(' → ');
    var formZh = struct.loop ? '整首一个循环' + (L[0] && L[0].bars ? '（' + L[0].bars + ' 小节）' : '') : struct.free ? '自由段落，没有小节网格' :
      L.map(function (x) { return x.zh + (x.n ? ' ' + x.n : '') + '（' + x.bars + ' 小节）'; }).join(' → ');
    var en = cap(primary.en) + (second ? ' with ' + second.en + ' traits' : '') + ' at ' + tempoEn + ', ' + kEn + ', about ' + dur + ' long.' +
      (moods.length ? ' Colour: ' + moods.map(function (x) { return x.en; }).join(', ') + '.' : '') + ' Form: ' + formEn + '.';
    var zh = primary.zh + (second ? '，也带' + second.zh.replace(/（.*$/, '') + '的特征' : '') + '，' + tempoZh + '，' + kZh + '，时长约 ' + dur + '。' +
      (moods.length ? '色彩：' + moods.map(function (x) { return x.zh; }).join('、') + '。' : '') + '结构：' + formZh + '。';
    return { en: en, zh: zh };
  }

  function briefGroove(F, res, primary) {
    if (F.pulseOnly) return grooveSentence(F, primary);
    var d = res.d, p = F.p, en = [], zh = [];
    var hw = hookWord(primary), hz = hw === 'drop' ? 'Drop' : '副歌';
    if (!F.drums) {
      if (F.noise) return { en: 'No drum kit and no clear pulse: a wash of broadband noise (flatness ' + n2(F.flat) + ').', zh: '没有鼓组，也听不出拍子：整段是一片宽频噪声（平坦度 ' + n2(F.flat) + '）。' };
      if (F.drifting) return { en: 'No drum kit; the measured tempo moves between ' + n0(F.tdrift.lo) + ' and ' + n0(F.tdrift.hi) + ' BPM.', zh: '没有鼓组，实测速度在 ' + n0(F.tdrift.lo) + '–' + n0(F.tdrift.hi) + ' BPM 之间变。' };
      if (F.free) return { en: 'No drum kit and no steady pulse readable (pulse stability ' + n2(F.f.pulse) + ').', zh: '没有鼓组，也没有读到稳定的拍子（律动稳定度 ' + n2(F.f.pulse) + '）。' };
      return { en: 'No drum pattern (only ' + pct(F.perc) + ' of the energy is percussive); the motion comes from sustained harmony' + (F.meter === 3 ? ' in 3/4' : '') + '.', zh: '没有成型的鼓（打击乐只占能量的 ' + pct(F.perc) + '），推进靠持续的和声' + (F.meter === 3 ? '，3/4 拍' : '') + '。' };
    }
    if (!F.hasPattern || !p) {
      en.push('Dense drums (' + pct(F.perc) + ' of the energy is percussive, ' + n1(F.onsetRate) + ' onsets per second) with no fixed pattern readable: the kit is buried under other parts or keeps changing.');
      zh.push('鼓很密（打击乐占能量的 ' + pct(F.perc) + '，每秒 ' + n1(F.onsetRate) + ' 个起音），但读不出固定图形：要么被别的声部盖住，要么一直在变。');
    } else {
      var w = drumWords(p);
      var pn = p.dembow ? ['a dembow pattern — ', 'dembow 节奏——'] : p.fourOnFloor && p.backbeat ? ['four-on-the-floor with a 2-and-4 backbeat — ', '四踩 + 2、4 拍军鼓——'] : p.fourOnFloor ? ['four-on-the-floor — ', '四踩——'] : p.halfTime && !p.backbeat ? ['a half-time pattern — ', '半速鼓型——'] : ['', ''];
      en.push('Main pattern (' + (d.loop ? 'whole track' : 'fullest sections') + ', stacked bar by bar): ' + pn[0] + w.en.kick + '; ' + w.en.snare + '; ' + w.en.hat + '.');
      zh.push('主段的鼓型（' + (d.loop ? '整首' : '鼓最满的段落') + '逐小节叠加）：' + pn[1] + w.kick + '，' + w.snare + '，踩镲' + w.hat + '。');
      if (F.sync >= 0.5 && !F.fo && !F.dem) { en.push(pct(F.sync) + ' of the kick energy lands off the beat.'); zh.push(pct(F.sync) + ' 的底鼓落在拍头以外。'); }
    }
    // 拍子的感觉：反拍位置与局部速度波动
    var feelEn = [], feelZh = [];
    if (F.swing) {
      var lvE = F.swing.level === 16 ? '16th' : '8th', lvZ = F.swing.level === 16 ? '十六分音符' : '八分音符';
      if (F.swing.pct >= 54) { feelEn.push('off-beat ' + lvE + 's land at ' + F.swing.pct + '% of the beat (swung)'); feelZh.push('反拍的' + lvZ + '落在 ' + F.swing.pct + '% 处，是摇摆的'); }
      else if (F.swing.pct <= 52) { feelEn.push('off-beat ' + lvE + 's land at ' + F.swing.pct + '% (dead straight)'); feelZh.push('反拍的' + lvZ + '落在 ' + F.swing.pct + '% 处，完全平直'); }
    }
    if (F.drift != null && F.bpm && !F.free && !F.changing) {
      if (F.slightDrift) { feelEn.push('slight tempo drift (' + n2(F.drift * 100) + '% per 16 beats)'); feelZh.push('每 16 拍的速度有 ' + n2(F.drift * 100) + '% 的波动'); }
      else if (F.drift < 0.0012) { feelEn.push('steady tempo (drift ' + n2(F.drift * 100) + '%)'); feelZh.push('速度稳定（波动 ' + n2(F.drift * 100) + '%）'); }
    }
    if (F.ht && !F.bb) { feelEn.push('a half-time feel with the snare on beat 3'); feelZh.push('半速的感觉，军鼓落在第 3 拍'); }
    if (F.halved) { feelEn.push('counted at ' + n0(F.bpm) + ' BPM over a ' + n0(F.grid) + ' BPM drum grid'); feelZh.push('按 ' + n0(F.bpm) + ' BPM 数，鼓机网格是 ' + n0(F.grid) + ' BPM'); }
    if (feelEn.length) { en.push('Feel: ' + feelEn.join('; ') + '.'); zh.push('律动感：' + feelZh.join('；') + '。'); }
    // 主歌和副歌的鼓的差别
    var vc = verseChorus(F);
    if (F.hasPattern && vc.v && vc.c && !F.loop) {
      var vp = vc.v.pattern, cp = vc.c.pattern, de = [], dz = [];
      if (cp.fourOnFloor && !vp.fourOnFloor && !cp.dembow && !vp.dembow) { de.push('the verse kick plays only ' + andList(vp.kickHits.map(posName)) + ' and the ' + hw + ' goes four-on-the-floor'); dz.push('主歌的底鼓' + kickText(vp.kickHits) + '，' + hz + '换成四踩'); }
      var htTo = !vp.halfTime || vp.backbeat || cp.halfTime ? null : cp.backbeat ? ['a 2-and-4 backbeat', '回到 2、4 拍'] : cp.dembow ? ['dembow', '换成 dembow'] : cp.fourOnFloor ? ['four-on-the-floor', '换成四踩'] : null;
      if (htTo) { de.push('half-time verses open up to ' + htTo[0] + ' in the ' + hw); dz.push('主歌是半速鼓，' + hz + htTo[1]); }
      else if (cp.dembow && !vp.dembow) { de.push('the ' + hw + ' switches to dembow'); dz.push(hz + '换成 dembow'); }
      if (hatDivOf(cp) > hatDivOf(vp) && DIV_ZH[hatDivOf(vp)] && DIV_ZH[hatDivOf(cp)]) { de.push('hi-hats go from ' + hatDivOf(vp) + 'ths to ' + hatDivOf(cp) + 'ths'); dz.push('踩镲从' + DIV_ZH[hatDivOf(vp)] + '加密到' + DIV_ZH[hatDivOf(cp)]); }
      if (de.length) { en.push('Verse vs ' + hw + ': ' + de.join('; ') + '.'); zh.push('主歌和' + hz + '：' + dz.join('；') + '。'); }
    }
    var out = F.secs.filter(function (s) { return !drumOn(s) && s.bars >= 2; });
    if (out.length && !d.loop && F.bpm) {
      en.push('Drums are out at ' + out.map(function (s) { return time(s.start) + ' (' + roleEn(s.role, primary) + ', ' + barsEn(s.bars) + ')'; }).join(', ') + '.');
      zh.push('鼓撤掉的地方：' + out.map(function (s) { return time(s.start) + ' 的' + roleZhB(s.role, primary) + '（' + s.bars + ' 小节）'; }).join('、') + '。');
    }
    if (F.pump >= 2.5) { en.push('Sidechain pumping: the mids duck ' + n1(F.pump) + ' dB after each kick and swell back.'); zh.push('侧链泵感：中频在每个底鼓之后被压下 ' + n1(F.pump) + ' dB，再涌回来。'); }
    return { en: en.join(' '), zh: zh.join('') };
  }

  // 跨段按小节聚合的估计与“段内逐字重复”不是同一读数。采用前者时不再让后者覆盖它。
  function cycleProgression(F) {
    var loop = F.details.loop, key = F.d.key;
    var cs = loop.chords.map(function (s) { return parseChord(s.split('/')[0]); });
    return Object.assign({}, loop, { steady: true, role: 'loop', inKey: 1,
      roman: cs.map(function (c, i) {
        var bass = parseChord(loop.chords[i].split('/')[1]);
        var extra = bass ? ((bass.root - c.root + 12) % 12 === 7 ? '⁶₄' : '⁶') : '';
        return roman(c, key) + extra;
      }),
      degrees: cs.map(function (c, i) {
        var bass = parseChord(loop.chords[i].split('/')[1]);
        return degree(c, key) + (bass ? '/' + degree(bass, key) : '');
      })
    });
  }

  function briefHarmony(F, res, primary) {
    var key = res.d.key;
    if (F.atonal) return { en: 'No clear pitch (' + (F.noise ? 'broadband noise, flatness ' + n2(F.flat) : pct(F.perc) + ' of the energy is percussive') + '): key and chords are not reported.', zh: '听不出音高（' + (F.noise ? '宽频噪声，平坦度 ' + n2(F.flat) : '打击乐占能量的 ' + pct(F.perc)) + '）：调和和弦都不报。' };
    var hedged = key.clarity < 0.5, en = [], zh = [];
    if (hedged) { en.push('The key reads as ' + keyEn(key) + ' but clarity is low (' + n2(key.clarity) + '), so treat it as a guess; chords are given by name only.'); zh.push('调读成 ' + keyZh(key) + '，但清晰度只有 ' + n2(key.clarity) + '，只当参考；和弦只写名字。'); }
    else { en.push('Key: ' + keyEn(key) + ' (clarity ' + n2(key.clarity) + ').'); zh.push('调：' + keyZh(key) + '（清晰度 ' + n2(key.clarity) + '）。'); }
    var loop = F.details.loop;
    if (loop) {
      var txt = producer.loopText(loop);
      en.push('Estimated across ' + loop.repeats + ' cycles (' + pct(loop.cover) + ' coverage): ' + uniNotes(txt.en) +
        (txt.bassEn ? ', ' + uniNotes(txt.bassEn) : '') + '.');
      zh.push('跨段估计为 ' + txt.zh + (txt.bassZh ? '，' + txt.bassZh : '') + '。' + txt.why + '。');
    }
    var progs = F.bpm && !loop ? roleProgs(F) : [], steady = progs.filter(function (pr) { return pr.steady; });
    var edm = edmFamily(primary);
    var word = function (role) { return role === 'chorus' ? hookWord(primary) : role === 'pre' ? (edm ? 'build' : 'pre-chorus') : role === 'loop' ? 'main loop' : role; };
    var wordZh = function (role) { return edm && ROLE_ZH_EDM[role] ? ROLE_ZH_EDM[role] : role === 'loop' ? '整首的循环' : ROLE_ZH[role]; };
    steady.forEach(function (pr) {
      var out = !pr.hedged && pr.inKey < 0.5, kn = pr.key || key;
      en.push(cap(word(pr.role)) + ': ' + pr.chords.join('–') + (pr.hedged ? '' : ' (' + (pr.key ? 'in ' + keyEn(pr.key) + ': ' : '') + pr.roman.join('–') + ')') + ', looped ' + pr.repeats + ' times in the section' +
        (out ? '; most of these chords sit outside ' + keyEn(kn) + ', so either the key or the chord reading is off here' : '') + '.');
      zh.push(wordZh(pr.role) + '：' + pr.chords.join('–') + (pr.hedged ? '' : '（' + (pr.key ? '按 ' + keyZh(pr.key) + ' 数，' : '') + '简谱级数 ' + pr.degrees.join('-') + '）') + (pr.name && !pr.hedged ? '，' + nameText(pr.name).replace(/（[^）]*）/g, '') : '') + '，段内原样循环 ' + pr.repeats + ' 次' +
        (out ? '；这几个和弦大多不在 ' + keyZh(kn) + ' 里，调和和弦总有一头读偏了' : '') + '。');
    });
    var loose = progs.filter(function (pr) { return !pr.steady; });
    if (loose.length) { en.push('No steady loop in the ' + andList(loose.map(function (pr) { return word(pr.role); })) + '.'); zh.push(loose.map(function (pr) { return wordZh(pr.role); }).join('、') + '没有稳定的和弦循环。'); }
    var br = F.secs.filter(function (s) { return s.role === 'bridge'; })[0], nov = br ? bridgeNovelty(F, br) : null;
    if (!loop && nov && nov.fresh.length) { en.push('The bridge (' + time(br.start) + ') brings in ' + nov.fresh.join(', ') + ', chords absent from the ' + nov.labelEn + '.'); zh.push(time(br.start) + ' 的桥段带进 ' + nov.fresh.join('、') + '，' + nov.label + '里都没有。'); }
    var main = steady.filter(function (pr) { return pr.role === 'loop' || pr.role === 'chorus'; })[0] || steady[0];
    var hr = main ? harmonicRhythm(F.secs[main.secIndex]) : null;
    if (F.bpm) {
      var rate = hr ? n1(hr.perBar) : n2(F.chg);
      var where = hr ? ' in the ' + (main.role === 'loop' ? 'main loop' : word(main.role) + ' loop') : ' overall';
      en.push('The harmony changes ' + (Number(rate) === 1 ? 'once' : 'about ' + rate + ' times') + ' per bar' + where + '. ' +
        pct(F.seventh) + ' of chords carry a seventh' + (hedged ? ' (template-matched, rough)' : '') + '.');
      zh.push('和弦节奏：' + (hr ? (main.role === 'loop' ? '整首的循环' : wordZh(main.role) + '的循环') + '里每小节约换 ' + n1(hr.perBar) + ' 次' : '全曲平均每小节换 ' + n2(F.chg) + ' 次') + '；' + pct(F.seventh) + ' 的和弦带七音' + (hedged ? '（按模板硬对，只当参考）' : '') + '。');
    }
    var mods = modulations(F);
    if (mods.length) { en.push('Key change: ' + mods.map(function (s) { return time(s.start) + ' in ' + keyEn(s.key); }).join(', ') + '.'); zh.push('转调：' + modText(F, mods) + '。'); }
    if (Math.abs(res.d.tuning) >= 15) { en.push('Overall pitch sits ' + (res.d.tuning > 0 ? '+' : '−') + n0(Math.abs(res.d.tuning)) + ' cents off A=440.'); zh.push('整体音高偏离 A=440 ' + (res.d.tuning > 0 ? '+' : '−') + n0(Math.abs(res.d.tuning)) + ' 音分。'); }
    return { en: en.join(' '), zh: zh.join('') };
  }

  /**
   * 旋律与人声：人声只写你选的那一个；量到的主旋律写音域、音区、音程、节奏、乐句、唱法 / 奏法、音阶、各类段落的音区。
   * 选了人声并且这条旋律能当成人声（melodyTags 同一个规则）才把音域说成人声的
   */
  /**
   * 第 i 个原始段落的名字，带编号，和歌词框、编曲块一致（verse 2 / 主歌 2；舞曲的副歌叫 drop / Drop 主段）。
   * 没有结构表（循环、没有拍子）时只给段落类型
   */
  function secNameOf(F, struct, i) {
    var s = F.secs[i], L = struct && !struct.loop && !struct.free && struct.list ? struct.list : null, k = -1;
    if (!s) return null;
    if (L) L.forEach(function (x, j) { if (x.role && s.start >= x.start - 0.05 && s.start < x.end - 0.05) k = j; });
    if (k < 0) return { en: roleEn(s.role, F.primary), zh: rz(F, s.role) };
    return { en: L[k].label.toLowerCase(), zh: L[k].zh + (L[k].n ? ' ' + L[k].n : '') };
  }
  /**
   * 最高的长音落在哪：一般写“1:04（drop 1）”。离它所在段落的结尾不到 1.5 秒时，整秒的时间会和下一段的开头印成同一个数
   * （“1:44 主歌”紧挨着“1:44 桥段”），这时写成“主歌 2 末尾（1:43.6，紧接着进桥段）”
   */
  function peakWhere(F, struct, pk) {
    var i = pk.section, s = F.secs[i], nm = secNameOf(F, struct, i);
    if (!s || !nm) return { en: ' at ' + time(pk.t), zh: time(pk.t) + ' ' };
    var next = F.secs[i + 1], nx = next ? secNameOf(F, struct, i + 1) : null;
    if (next && s.end - pk.t < 1.5) return { en: ' at the end of ' + nm.en + ' (' + timeTenth(pk.t) + ', right before the ' + nx.en + ' at ' + timeTenth(next.start) + ')', zh: nm.zh + '末尾（' + timeTenth(pk.t) + '，紧接着 ' + timeTenth(next.start) + ' 进' + nx.zh + '）' };
    return { en: ' at ' + time(pk.t) + ' (' + nm.en + ')', zh: time(pk.t) + ' ' + nm.zh + '里' };
  }
  /**
   * 分段的上沿是每段自己按时值取的 95% 分位，可能高过全曲的 95% 分位（几段的高音放到整首里占不到 5%）。
   * 高过了就照实说一句，免得“整个音域落在女中音里”后面紧跟一个高出去的上沿
   */
  function edgeNote(F, M, rl, voiceRead) {
    var over = rl.filter(function (x) { return x.L.hi != null && x.L.hi > M.hi; });
    if (!over.length) return null;
    return {
      en: 'Section edges are each section’s own 95th percentile: ' + andList(over.map(function (x) { return 'the ' + x.r[1] + '’s ' + noteName(x.L.hi, 1); })) + (over.length > 1 ? ' lie' : ' lies') + ' above the whole-song 95th percentile (' + noteName(M.hi, 1) + '), so those top notes take under 5% of the song’s melody time' + (voiceRead ? ' and the voice type is read from the whole-song range' : '') + '.',
      zh: '分段的上沿是各段自己的 95% 分位：' + over.map(function (x) { return x.r[2] + '的 ' + noteName(x.L.hi, 1); }).join('、') + ' 高过全曲的 95% 分位 ' + noteName(M.hi, 1) + '，这些高音放到整首里占不到 5% 的旋律时值' + (voiceRead ? '，声部按全曲的音域读' : '') + '。'
    };
  }

  function briefMelody(F, vocal, opts, primary, struct) {
    var en = [], zh = [];
    var M = F.mel;
    if (vocal) {
      if (opts.vocal === 'instrumental') { en.push('Instrumental, no vocals (your choice).'); zh.push('纯音乐，不要人声（你选的）。'); }
      else { en.push(cap(vocal.en) + ' (your choice; who sings is not measured).'); zh.push(vocal.zh + '（你选的，谁在唱不在测量范围里）。'); }
    }
    if (F.details.mixed) {
      en.push('Different parts take the lead in different sections. A single range would combine multiple lines.');
      zh.push('各段的前景旋律来自不同声部，整曲的音高跨度无法代表单一声部。');
      return { en: en.join(' '), zh: zh.join('') };
    }
    if (!M) {
      if (F.penta >= 0.58 && !F.atonal) { en.push(pct(F.penta) + ' of the pitch energy sits on a pentatonic scale.'); zh.push(pct(F.penta) + ' 的音高能量落在五声音阶上。'); }
      if (F.details.phrasing) { en.push('The full pitch range is unreliable. Section comparisons use sustained harmonics near the centre of the mix.'); zh.push('全曲音域不够可靠，段落之间只比较中置谐波片段。'); }
      else if (F.d.melody && !F.atonal) { en.push('No steady lead line was found (it sounds in under a fifth of the track or keeps jumping between parts), so range and phrasing are not reported.'); zh.push('没有找到一条稳定的主旋律（有旋律的时间不到五分之一，或者一直在几个声部之间跳），音域和乐句都不报。'); }
      return en.length ? { en: en.join(' '), zh: zh.join('') } : null;
    }
    var R = F.line || lineRole(F, opts), sane = R.sane, reg = register(M.median), vl = R.vl, vt = R.vt;
    var asVoice = R.kind === 'voice';
    var who = asVoice ? 'The sung line' : 'The lead melody', whoZh = asVoice ? '人声这条线' : '主旋律';
    en.push(who + ' spans ' + noteName(M.lo, 1) + '–' + noteName(M.hi, 1) + ' (5th–95th percentile by duration, ' + M.span + ' semitones), centred on ' + noteName(M.median, 1) + ': the ' + reg.en + ' register' +
      (sane ? '' : '; a span over two octaves means other parts leak into the reading, so only the centre is reliable') + '.');
    zh.push(whoZh + '的稳健音域 ' + noteName(M.lo, 1) + '–' + noteName(M.hi, 1) + '（按时值取 5% 和 95% 分位，跨 ' + M.span + ' 个半音），中位 ' + noteName(M.median, 1) + '，在' + reg.zh +
      (sane ? '' : '；跨度超过两个八度，读数里混进了别的声部，只有中位可信') + '。');
    var voiceEn = vocal ? vocal.en.replace(/ vocals$/, '') : '';
    if (asVoice && vt) {
      en.push('For the ' + voiceEn + ' voice you chose, the centre and the range together read as ' + article(vt.en) + ' ' + vt.en + ': the whole range fits within ' + article(vt.en) + ' ' + vt.en + '’s ' + voiceSpan(vt, 1) + ' (give or take 2 semitones; register only).');
      zh.push('按你选的' + vocal.zh + '，中位加上音域读成' + vt.zh + '：整个音域落在' + vt.zh + '的 ' + voiceSpan(vt, 1) + ' 里（上下放宽 2 个半音；只读音区）。');
    } else if (asVoice) {
      en.push('For the male and female duet you chose, both voices share this one line, so only the combined range is given, not each part.');
      zh.push('你选了男女对唱：两个声部混在一条线里，只报整体音域，不分声部。');
    } else if (R.kind === 'inst') {
      var instEn = R.why === 'inst' ? 'it behaves like an instrument (voice-likeness ' + n2(vl) + ')' : 'its range ' + noteName(M.lo, 1) + '–' + noteName(M.hi, 1) + ' goes beyond the C2–E6 a voice can sing';
      var instZh = R.why === 'inst' ? '它更像乐器（像人声程度 ' + n2(vl) + '）' : '它的音域 ' + noteName(M.lo, 1) + '–' + noteName(M.hi, 1) + ' 超出了人声能唱到的 C2–E6';
      en.push('It is not treated as your singer: ' + instEn + ', so the Style names it as an instrumental lead, apart from the vocal.');
      zh.push('这条旋律没有当成你选的人声：' + instZh + '，所以描述词里把它当器乐领奏写，和人声分开。');
    } else if (R.kind === 'unsure') {
      var uEn = R.why === 'wide' ? 'the reading spans ' + M.span + ' semitones, more than two octaves, so other parts leak into it' :
        R.why === 'unsure' ? 'its voice-likeness (' + n2(vl) + ') sits between a voice and an instrument' :
        'the line is voice-like (' + n2(vl) + ') and its delivery is kept, but its range ' + noteName(M.lo, 1) + '–' + noteName(M.hi, 1) + ' (centre ' + noteName(M.median, 1) + ') does not fit a ' + voiceEn + ' voice';
      var uZh = R.why === 'wide' ? '读数跨 ' + M.span + ' 个半音，超过两个八度，混进了别的声部' :
        R.why === 'unsure' ? '像人声程度 ' + n2(vl) + '，介于人声和乐器之间' :
        '这条线像人声（' + n2(vl) + '），唱法照写，但音域 ' + noteName(M.lo, 1) + '–' + noteName(M.hi, 1) + '（中位 ' + noteName(M.median, 1) + '）和' + vocal.zh + '对不上';
      en.push('Its range is not given as your singer’s: ' + uEn + '; the Style leaves out its range, voice type and highest note.');
      zh.push('这条线的音域没有算到你选的人声头上：' + uZh + '；描述词里不写它的音域、声部和最高音。');
    }
    if (!sane) {
      // 只有中位可信：音程、节奏、乐句、音阶、颤音这些读数来自同一条混了别的声部的线，不写
      en.push('Intervals, rhythm, phrasing, scale and vibrato readings come from the same mixed line, so they are left out.');
      zh.push('音程、节奏、乐句、音阶和颤音的读数来自同一条混了别的声部的线，不写。');
      return { en: en.join(' '), zh: zh.join('') };
    }
    var hw = hookWord(primary), hz = hw === 'drop' ? 'Drop' : '副歌';
    var roles = [['verse', 'verse', ROLE_ZH.verse], ['pre', roleEn('pre', primary), edmFamily(primary) ? 'Build' : ROLE_ZH.pre], ['chorus', hw, hz], ['bridge', 'bridge', ROLE_ZH.bridge]];
    var rl = roles.map(function (r) { return { r: r, L: F.bpm ? roleLead(F, r[0]) : null }; }).filter(function (x) { return x.L; });
    if (rl.length >= 2) {
      en.push('By section: ' + rl.map(function (x) { return x.r[1] + ' centred on ' + noteName(x.L.median, 1) + (x.L.hi != null ? ' (upper edge ' + noteName(x.L.hi, 1) + ')' : ''); }).join(', ') + '.');
      zh.push('分段看：' + rl.map(function (x) { return x.r[2] + '中位 ' + noteName(x.L.median, 1) + (x.L.hi != null ? '，上沿 ' + noteName(x.L.hi, 1) : ''); }).join('；') + '。');
      var eg = edgeNote(F, M, rl, asVoice && !!vt);
      if (eg) { en.push(eg.en); zh.push(eg.zh); }
    }
    if (M.peak && isNum(M.peak.midi) && M.peak.midi <= M.hi + 3) {
      var pw = peakWhere(F, struct, M.peak);
      en.push('Highest held note: ' + noteName(M.peak.midi, 1) + pw.en + '.');
      zh.push('最高的长音是' + pw.zh + '的 ' + noteName(M.peak.midi, 1) + '。');
    }
    en.push('Intervals: ' + pct(M.stepwise) + ' stepwise (a whole step or less), ' + pct(M.leap) + ' leaps of a fourth or more' + (M.bigLeap ? ' (typical big leap ' + M.bigLeap + ' semitones)' : '') + '.');
    zh.push('音程：' + pct(M.stepwise) + ' 是全音以内的级进，' + pct(M.leap) + ' 是四度以上的跳进' + (M.bigLeap ? '（常见的大跳 ' + M.bigLeap + ' 个半音）' : '') + '。');
    if (M.offbeat != null && F.bpm && !F.free && !F.changing) {
      en.push('Rhythm: ' + pct(M.offbeat) + ' of notes start off the beat, ' + pct(M.anticip || 0) + ' anticipate it by an 8th or 16th; ' + n1(M.density) + ' notes per second while it sounds; median phrase ' + n1(M.phrase) + ' s' + (M.phraseBars ? ' (about ' + n1(M.phraseBars) + ' bars)' : '') + '.');
      zh.push('节奏：' + pct(M.offbeat) + ' 的音不在拍头上起，' + pct(M.anticip || 0) + ' 提前半拍或一个十六分抢进来；有旋律时每秒 ' + n1(M.density) + ' 个音；乐句中位 ' + n1(M.phrase) + ' 秒' + (M.phraseBars ? '（约 ' + n1(M.phraseBars) + ' 小节）' : '') + '。');
    } else {
      en.push(n1(M.density) + ' notes per second while it sounds; median phrase ' + n1(M.phrase) + ' s.'); zh.push('有旋律时每秒 ' + n1(M.density) + ' 个音，乐句中位 ' + n1(M.phrase) + ' 秒。');
    }
    var v = M.vibrato || {}, sungish = asVoice || R.why === 'type';
    en.push((sungish ? 'Delivery' : 'Playing') + ': vibrato on ' + pct(v.share || 0) + ' of held notes' + (v.rate ? ' (' + n1(v.rate) + ' Hz, ±' + n0(v.extent || 0) + ' cents)' : '') + ', ' + pct(M.glide) + ' of note changes glide, ' + pct(M.steady) + ' of held notes stay within 8 cents.');
    zh.push((sungish ? '唱法' : '奏法') + '：' + pct(v.share || 0) + ' 的长音带颤音' + (v.rate ? '（' + n1(v.rate) + ' Hz，上下 ' + n0(v.extent || 0) + ' 音分）' : '') + '，' + pct(M.glide) + ' 的换音是滑过去的，' + pct(M.steady) + ' 的长音音高抖动不到 8 音分。');
    var sc = M.scale;
    if (sc && F.tonal) {
      en.push('Scale: ' + pct(sc.inKey) + ' of the melody sits in ' + keyEn(F.d.key) + ', ' + pct(sc.penta) + ' on its pentatonic notes' + (sc.blue >= 0.05 && F.mode === 'major' ? ', ' + pct(sc.blue) + ' on blue notes (♭3, ♭5, ♭7)' : '') + '.');
      zh.push('音阶：' + pct(sc.inKey) + ' 的时值在 ' + keyZh(F.d.key) + ' 里，' + pct(sc.penta) + ' 落在五声音阶上' + (sc.blue >= 0.05 && F.mode === 'major' ? '，' + pct(sc.blue) + ' 落在 ♭3、♭5、♭7 这几个布鲁斯音上' : '') + '。');
    }
    if (M.repeat >= 0.15) { en.push(pct(M.repeat) + ' of phrases come back elsewhere with the same intervals and rhythm.'); zh.push(pct(M.repeat) + ' 的乐句在别处以同样的音程和节奏再出现。'); }
    if (asVoice) { en.push('Voice-likeness of the line: ' + n2(vl) + ' (vibrato, slides, phrase length and register).'); zh.push('这条线像人声的程度：' + n2(vl) + '（看颤音、滑音、乐句长度和音区）。'); }
    return { en: en.join(' '), zh: zh.join('') };
  }

  /** 乐器家族的英文依据（timbre 的 evidence 里的数；中文依据直接用 why） */
  function layerEvidenceEn(L) {
    var e = L.evidence || {};
    if (L.id === 'piano' && e.notes) return pct(e.stretched || 0) + ' of ' + e.notes + ' struck notes show stretched, string-like partials (median B ' + n2(e.medianB || 0) + '×10⁻⁴)';
    if (L.id === 'distorted_guitar' && e.mutedRiff) return e.mutedBars + ' bars of muted attacks contrast with ' + e.openBars + ' bars of sustained chords';
    if (L.id === 'distorted_guitar' && e.share != null) return pct(e.share) + ' of bars have a noise-filled 400 Hz–3 kHz band (flatness ' + n2(e.flatness || 0) + ') and a speaker-like drop above 8 kHz (' + n0(e.cliffDb || 0) + ' dB)';
    if (L.id === 'pad' && e.share != null) return pct(e.share) + ' of bars hold three or more pitch classes from start to end without decaying';
    if (L.id === 'synth_lead' && e.steady != null) return pct(e.steady) + ' of held lead notes stay within 8 cents, vibrato on ' + pct(e.vibrato || 0) + ', ' + pct(e.sustained || 0) + ' of long notes barely decay';
    return 'confidence ' + n2(L.conf);
  }
  var BASS_KIND_EN = { sub: 'a near-sine sub bass', synth: 'a harmonically rich, sustained synth bass', plucked: 'a plucked bass whose notes decay quickly' };
  var BASS_KIND_ZH = { sub: '接近正弦波的超低频贝斯', synth: '泛音丰富、音头之后撑得住的合成器贝斯', plucked: '起音后很快衰减的拨弦式贝斯' };
  // 808 式的低音单独一个说法（timbre 在 kind 之外另给 style）
  function bassKindEn(B) { return B.style === '808' ? 'an 808-style bass: pitched down in the sub register, each note decaying after its attack' : BASS_KIND_EN[B.kind]; }
  function bassKindZh(B) { return B.style === '808' ? '808 式的贝斯：音区在超低频，每个音起音之后拖着往下掉' : BASS_KIND_ZH[B.kind]; }

  function briefInstruments(F) {
    if (F.noise) return null;
    var en = [], zh = [], chip = F.details.dance.chip;
    if (chip) {
      en.push('Bright, staccato 8-bit-style synth with prominent odd harmonics (confidence ' + n2(chip.conf) + ').');
      zh.push('听感接近 8-bit 风格的方波合成音。' + chip.why + '。');
    }
    if (F.layers.length) {
      en.push('Instrument families heard (inferred from acoustic evidence; can be wrong): ' + F.layers.map(function (L) { return L.en + ' (confidence ' + n2(L.conf) + ': ' + layerEvidenceEn(L) + ')'; }).join('; ') + '.');
      zh.push('听出的乐器家族（从声学特征推断，可能不对）：' + F.layers.map(function (L) { return L.zh + '（置信度 ' + n2(L.conf) + '：' + L.why.replace(/[（）]/g, function (c) { return c === '（' ? '，' : ''; }) + '）'; }).join('；') + '。');
    } else if (F.measured.instruments && !chip && !F.stemInstruments) {
      en.push('No instrument family was identified with enough confidence (piano, distorted guitar, pads and synth lead are checked; acoustic guitar, strings, brass and the like are not), so none is named.');
      zh.push('没有哪个乐器家族的把握够高（只检查钢琴、失真吉他、Pad、合成器主音；原声吉他、弦乐、铜管这些不在检查范围里），所以一个都不写。');
    }
    var bassEn = F.atonal ? 'low end' : F.drums ? 'bass' : 'low register', bassZh = F.atonal ? '低频' : F.drums ? '贝斯' : '低音';
    en.push('Low end: sub below 60 Hz is ' + pct(F.sub) + ' of the 20–250 Hz band' + (F.sub >= 0.1 ? ', sustain ' + pct(F.sustain) : '') + ' — ' +
      (F.sub >= 0.5 ? (F.sustain >= 0.6 ? 'a deep, long-held sub' : F.sustain <= 0.35 ? 'deep but short, punchy sub hits' : 'a deep sub') : F.sub >= 0.25 ? 'sub and pitched ' + bassEn + ' share the low end' : 'the ' + bassEn + ' lives in the pitched 60–250 Hz range') + '.');
    zh.push('低频：60 Hz 以下占 20–250 Hz 的 ' + pct(F.sub) + (F.sub >= 0.1 ? '，持续度 ' + pct(F.sustain) : '') + '——' +
      (F.sub >= 0.5 ? (F.sustain >= 0.6 ? '深而长的超低频' : F.sustain <= 0.35 ? '深、但一下一下的短促超低频' : '深沉的超低频') : F.sub >= 0.25 ? '超低频和' + bassZh + '各占一块' : bassZh + '在 60–250 Hz 能听出音高的那一段') + '。');
    var B = F.tbass;
    if (B && isNum(B.lo) && isNum(B.hi)) {
      var e = B.evidence || {}, kindOk = B.conf >= LAYER_SURE && !(B.kind === 'plucked' && !F.drums);
      en.push('Bass line: notes ' + noteName(B.lo, 1) + '–' + noteName(B.hi, 1) + (isNum(e.hr) ? ', harmonics 2–6 ' + (e.hr >= 0 ? n1(e.hr) + ' dB above' : n1(-e.hr) + ' dB below') + ' the fundamental' : '') + (isNum(e.decay) ? ', held notes fall ' + n1(Math.abs(e.decay)) + ' dB per second' : '') +
        (kindOk && bassKindEn(B) ? ': ' + bassKindEn(B) + ' (confidence ' + n2(B.conf) + ')' : ' (type not certain enough to name)') +
        (B.roots != null ? '; it sits on the chord root ' + pct(B.roots) + ' of the time' : '') + (B.glide >= 0.3 ? '; ' + pct(B.glide) + ' of wide moves glide' : '') + '.');
      zh.push('低音线：' + noteName(B.lo, 1) + '–' + noteName(B.hi, 1) + (isNum(e.hr) ? '，2–6 次谐波比基频' + (e.hr >= 0 ? '高 ' + n1(e.hr) : '低 ' + n1(-e.hr)) + ' dB' : '') + (isNum(e.decay) ? '，长音每秒掉 ' + n1(Math.abs(e.decay)) + ' dB' : '') +
        (kindOk && bassKindZh(B) ? '：' + bassKindZh(B) + '（置信度 ' + n2(B.conf) + '）' : '（类型把握不够，不下结论）') +
        (B.roots != null ? '；' + pct(B.roots) + ' 的时间落在和弦根音上' : '') + (B.glide >= 0.3 ? '；' + pct(B.glide) + ' 的大跨度换音是滑过去的' : '') + '。');
    }
    if (F.lowShare != null) { en.push('Everything below 150 Hz is ' + pct(F.lowShare) + ' of the full-band energy.'); zh.push('150 Hz 以下占全频能量的 ' + pct(F.lowShare) + '。'); }
    var P = F.tperc;
    if (P) {
      var pe = [], pz = [], ps = P.perSection || [];
      if (P.clap >= 0.7 && F.bb) { pe.push('handclaps on the backbeat (handclap score ' + n2(P.clap) + ')'); pz.push('2、4 拍上是拍手（拍手得分 ' + n2(P.clap) + '）'); }
      else if (F.bb && P.clap != null) { pe.push('the 2-and-4 hit is a single attack, more like a snare than handclaps (handclap score ' + n2(P.clap) + ')'); pz.push('2、4 拍那一下是单次起音，更像军鼓（拍手得分 ' + n2(P.clap) + '）'); }
      if (P.rolls) { pe.push('hi-hat rolls faster than 16ths'); pz.push('比十六分更密的踩镲滚奏'); }
      var nc = ps.filter(function (x) { return x.crashIn; }).length, nf = ps.filter(function (x) { return x.fillOut; }).length;
      if (nc) { pe.push('a crash at the start of ' + nc + ' of ' + ps.length + ' sections'); pz.push(ps.length + ' 段里有 ' + nc + ' 段开头一记镲'); }
      if (nf) { pe.push('drum fills leading out of ' + nf + ' section' + (nf > 1 ? 's' : '')); pz.push(nf + ' 段结尾有鼓加花'); }
      if (pe.length) { en.push('Percussion details: ' + pe.join('; ') + '.'); zh.push('打击乐细节：' + pz.join('；') + '。'); }
    }
    en.push('Texture: ' + pct(F.perc) + ' of the energy is percussive, the rest sustained tones' + (F.flat >= 0.09 ? '; noticeable noise or distortion (flatness ' + n2(F.flat) + ')' : '') + '.');
    zh.push('质感：打击乐成分占能量的 ' + pct(F.perc) + '，其余是持续音' + (F.flat >= 0.09 ? '；噪声、失真成分不少（平坦度 ' + n2(F.flat) + '）' : '') + '。');
    return { en: en.join(' '), zh: zh.join('') };
  }

  function briefArrangement(F, struct, primary) {
    var L = struct.list, en = [], zh = [];
    if (struct.loop) return { en: 'One continuous loop with no section changes; nothing enters or leaves.', zh: '从头到尾一个循环，不换段，也没有声部进出。' };
    if (struct.free) {
      var secs = F.secs;
      return {
        en: 'No bar grid; sections follow timbre and loudness: ' + secs.map(function (s, i) { var dl = i ? s.loud - secs[i - 1].loud : 0; return time(s.start) + ' ' + roleEn(s.role, primary) + (i && Math.abs(dl) >= 1 ? ' (' + (dl > 0 ? '+' : '−') + n1(Math.abs(dl)) + ' dB)' : ''); }).join(' → ') + '.',
        zh: '没有小节网格，段落按音色和响度切：' + secs.map(function (s, i) { var dl = i ? s.loud - secs[i - 1].loud : 0; return time(s.start) + ' ' + roleZhB(s.role, primary) + (i && Math.abs(dl) >= 1 ? '（' + (dl > 0 ? '响 ' : '轻 ') + n1(Math.abs(dl)) + ' dB）' : ''); }).join(' → ') + '。'
      };
    }
    // 歌词框里的提示是 Suno 写法（C#、Ab），完整描述统一成 ♯ / ♭
    en.push(L.map(function (x) { return time(x.start) + ' ' + x.label.toLowerCase() + ', ' + barsEn(x.bars) + (x.desc ? ': ' + uniNotes(x.desc) : ''); }).join(' → ') + '.');
    zh.push(L.map(function (x) { return time(x.start) + ' ' + x.zh + (x.n ? ' ' + x.n : '') + '（' + x.bars + ' 小节' + (x.descZh ? '：' + x.descZh : '') + '）'; }).join(' → ') + '。');
    var hw = hookWord(primary), hz = hw === 'drop' ? 'Drop' : '副歌';
    if (F.lift != null) { en.push('The ' + hw + ' is ' + n1(Math.abs(F.lift)) + ' dB ' + (F.lift >= 0 ? 'louder' : 'quieter') + ' than the verse on average.'); zh.push(hz + '平均比主歌' + (F.lift >= 0 ? '响 ' : '轻 ') + n1(Math.abs(F.lift)) + ' dB。'); }
    var ch = F.secs.filter(function (s) { return s.role === 'chorus'; });
    if (ch.length >= 2 && !F.quiet) { var dl = ch[ch.length - 1].loud - ch[0].loud; if (Math.abs(dl) >= 1) { en.push('The last ' + hw + ' is ' + n1(Math.abs(dl)) + ' dB ' + (dl > 0 ? 'louder' : 'quieter') + ' than the first.'); zh.push('最后一遍' + hz + '比第一遍' + (dl > 0 ? '响 ' : '轻 ') + n1(Math.abs(dl)) + ' dB。'); } }
    var lm = layerMap(F, hw);
    if (lm) { en.push(lm.en); zh.push(lm.zh); }
    var se = spaceEdges(F, hw);
    if (se) { en.push(se.en); zh.push(se.zh); }
    return { en: en.join(' '), zh: zh.join('') };
  }

  /** 每个乐器家族在哪些段落里（按 section.arr.act ≥ 0.5）：整首都在就说整首，否则点出缺席的段落 */
  function layerMap(F, hw) {
    var secs = F.secs.filter(function (s) { return s.arr && s.arr.act; });
    if (!F.layers.length || secs.length < 2) return null;
    var en = [], zh = [];
    F.layers.forEach(function (L) {
      var on = secs.filter(function (s) { return isNum(s.arr.act[L.id]) && s.arr.act[L.id] >= 0.5; });
      var off = secs.filter(function (s) { return on.indexOf(s) < 0; });
      var nm = function (s) { return time(s.start) + ' ' + roleEn(s.role, F.primary); }, nz = function (s) { return time(s.start) + ' 的' + roleZhB(s.role, F.primary); };
      if (!on.length) return;
      if (!off.length) { en.push(L.en + ' in every section'); zh.push(L.zh + '每一段都在'); }
      else if (off.length <= 3) { en.push(L.en + ' in ' + on.length + ' of ' + secs.length + ' sections, absent at ' + andList(off.map(nm))); zh.push(L.zh + '在 ' + secs.length + ' 段里占 ' + on.length + ' 段，' + off.map(nz).join('、') + '没有'); }
      // 出现的段落不多：全列出来；多于 4 段：列前 3 段，再说还有几段
      else if (on.length <= 4) { en.push(L.en + ' only at ' + andList(on.map(nm))); zh.push(L.zh + '只在 ' + on.map(nz).join('、') + '出现'); }
      else { en.push(L.en + ' only at ' + on.slice(0, 3).map(nm).join(', ') + ' and ' + (on.length - 3) + ' more'); zh.push(L.zh + '只在 ' + on.slice(0, 3).map(nz).join('、') + '等 ' + on.length + ' 段出现'); }
    });
    return en.length ? { en: 'Layers: ' + en.join('; ') + '.', zh: '各声部在哪里：' + zh.join('；') + '。' } : null;
  }

  /** 开头、结尾和段落交界的处理（space 量到的：淡入淡出、余音、上扬音效、骤停），带时间点 */
  function spaceEdges(F, hw) {
    var S = F.space;
    if (!S || F.quiet) return null;
    var en = [], zh = [], I = S.intro, E = S.ending, secs = F.secs;
    var IN = { cold: ['starts at full level right away', '一上来就是正常电平，没有铺垫'], fadein: ['fades in', '是淡入的'], filtered: ['opens low-pass filtered, with the top end held back', '被低通滤过，高频压着'],
      sparse: ['opens with a thinner arrangement than the rest', '的编配比后面空'], full: ['opens with the full arrangement', '就是满编'] };
    if (I && IN[I.kind]) { en.push('the track ' + IN[I.kind][0]); zh.push('开头' + IN[I.kind][1]); }
    var rs = (S.risers || []).filter(function (r) { return secs[r.section]; });
    if (rs.length) {
      en.push('rising noise swells at ' + rs.slice(0, 4).map(function (r) { return time(r.t0) + ' (' + barsEn(r.bars) + ', +' + n0(r.rise) + ' dB into the ' + roleEn(secs[r.section].role, F.primary) + ')'; }).join(', '));
      zh.push('上扬音效：' + rs.slice(0, 4).map(function (r) { return time(r.t0) + ' 起 ' + r.bars + ' 小节抬 ' + n0(r.rise) + ' dB，接' + (secs[r.section] ? (secs[r.section].role === 'chorus' ? (hw === 'drop' ? 'Drop' : '副歌') : rz(F, secs[r.section].role)) : '下一段'); }).join('、'));
    }
    var gs = S.gaps || [];
    if (gs.length) {
      en.push('sudden stops at ' + gs.slice(0, 4).map(function (g) { return time(g.t) + ' (' + n2(g.dur) + ' s, −' + n0(g.depth) + ' dB)'; }).join(', '));
      zh.push('骤停：' + gs.slice(0, 4).map(function (g) { return time(g.t) + ' 停 ' + n2(g.dur) + ' 秒、电平掉 ' + n0(g.depth) + ' dB'; }).join('、'));
    }
    var EN = { fade: ['fades out over the last ' + (E && E.sec != null ? n1(E.sec) : '?') + ' s', '最后 ' + (E && E.sec != null ? n1(E.sec) : '?') + ' 秒淡出'], ringout: ['ends on a last hit left to ring for ' + (E && E.sec != null ? n1(E.sec) : '?') + ' s', '最后一下之后让余音响了 ' + (E && E.sec != null ? n1(E.sec) : '?') + ' 秒'],
      cold: ['stops dead at the end', '最后干脆地停住'], loop: ['ends mid-loop, as if it would keep going', '结尾停在循环中间，像还会继续'] };
    if (E && E.fastStop) EN.ringout = ['stops sharply with a ' + n1(E.sec) + ' s tail', '齐收后留下 ' + n1(E.sec) + ' 秒余响'];
    if (E && E.shortTail) EN.ringout = ['leaves a short tail after the final note', '最后一个音后留下短余响'];
    if (E && EN[E.kind]) { en.push('it ' + EN[E.kind][0]); zh.push('结尾' + EN[E.kind][1]); }
    return en.length ? { en: cap(en.join('; ')) + '.', zh: zh.join('；') + '。' } : null;
  }

  /** 分声部声场里“瞬态那一份”的中文叫法：有鼓组是打击乐，没有鼓组就是各声部的起音 */
  function percWidthZh(F) { return (F.drums ? '打击乐' : '起音瞬态') + '为主的瞬间 4 kHz 以上侧声道占 '; }

  function briefMix(F, res) {
    var f = res.f, d = res.d, en = [], zh = [];
    if (F.quiet) { en.push('Too quiet to measure integrated loudness.'); zh.push('文件太轻，量不出整合响度。'); }
    else {
      var kind = f.lufs >= -9 && f.plr <= 10 ? (f.plr < 7 ? ['a loud, heavily compressed master', '压得很死的响亮母带'] : ['a loud modern master', '响亮的现代母带']) : f.plr >= 14 ? ['plenty of untouched dynamics', '动态留得很足'] : f.lufs >= -14 ? ['streaming-level loudness', '流媒体常见的响度'] : ['a quiet master', '母带没往响里做'];
      en.push(lufsStr(f.lufs) + ' LUFS integrated, peak-to-loudness ratio ' + plrStr(f.plr) + ' dB, loudness range ' + n1(f.lra) + ' LU: ' + kind[0] + '.');
      zh.push('整合响度 ' + lufsStr(f.lufs) + ' LUFS，峰值比响度高 ' + plrStr(f.plr) + ' dB，全曲起伏 ' + n1(f.lra) + ' LU：' + kind[1] + '。');
    }
    var oct = d.texture.octave, hz = d.texture.octaveHz;
    if (oct && oct.length && hz) {
      var top = hz[oct.indexOf(Math.max.apply(null, oct))], topS = top >= 1000 ? top / 1000 + ' kHz' : top + ' Hz';
      // 只写量到的数：“暗、暖 / 亮、通透”这类放在哪首歌上都说得通的词不再跟在后面
      en.push('Tone: the spectrum peaks around ' + topS + '; above 2 kHz sits ' + n1(Math.abs(F.bright)) + ' dB ' + (F.bright >= 0 ? 'above' : 'below') + ' the lows and mids.');
      zh.push('音色：倍频程能量最大在 ' + topS + ' 一带；' + brightStr(F) + '。');
    }
    if (F.width != null) {
      var bands = d.width ? ' (below 150 Hz ' + pct(d.width.low) + ', 150 Hz–2.5 kHz ' + pct(d.width.mid) + ', above 2.5 kHz ' + pct(d.width.high) + ')' : '';
      var bandsZh = d.width ? '（150 Hz 以下 ' + pct(d.width.low) + '，150 Hz–2.5 kHz ' + pct(d.width.mid) + '，2.5 kHz 以上 ' + pct(d.width.high) + '）' : '';
      en.push('Stereo: ' + pct(F.width) + ' side energy overall' + bands + '.');
      zh.push('声场：侧声道占 ' + pct(F.width) + bandsZh + '。');
    }
    if (F.pump >= 1.5 && F.pump < 2.5) { en.push('A light ' + n1(F.pump) + ' dB mid-range dip after the kick: a touch of sidechain, not a signature pump.'); zh.push('底鼓之后中频有 ' + n1(F.pump) + ' dB 的轻微下沉：有一点侧链，但不是标志性的泵感。'); }
    var S = F.space;
    if (S) {
      var R = S.reverb, W = S.width, N = S.noise;
      var RCLS = { dry: ['almost dry', '几乎是干声'], room: ['a short room', '短的房间混响'], plate: ['a plate-length reverb', '板式长度的混响'], hall: ['a long hall', '大厅式的长混响'], huge: ['a huge, cavernous space', '超大空间'] };
      if (R && isNum(R.rt)) {
        var rw = reverbWords(R);
        if (rw && rw.floor) {
          // 读数只是下限：不说“短”，只说至少有多长
          en.push('Space: free decays after notes stop read about ' + n2(R.rt) + ' s to fall 60 dB, but each tail is only partly visible before the next note, so that is a lower bound — ' + rw.floor[0] + (isNum(R.tailDb) ? '; the tail sits about ' + n0(-R.tailDb) + ' dB under the dry sound' : '') + '.');
          zh.push('空间：声音停下后的自由衰减掉 60 dB 读到约 ' + n2(R.rt) + ' 秒，但尾巴只露出一部分就被下一个音盖住，这只是下限——' + rw.floor[1] + (isNum(R.tailDb) ? '；尾巴比原声低约 ' + n0(-R.tailDb) + ' dB' : '') + '。');
        } else if (R.class && RCLS[R.class]) {
          en.push('Space: free decays after notes stop fall 60 dB in about ' + n2(R.rt) + ' s — ' + RCLS[R.class][0] + (isNum(R.tailDb) ? '; the tail sits about ' + n0(-R.tailDb) + ' dB under the dry sound' : '') + (R.lowerBound ? ' (only partly visible before the next note, so the true reverb may be longer still)' : '') + '.');
          zh.push('空间：声音停下后的自由衰减掉 60 dB 约 ' + n2(R.rt) + ' 秒——' + RCLS[R.class][1] + (isNum(R.tailDb) ? '；尾巴比原声低约 ' + n0(-R.tailDb) + ' dB' : '') + (R.lowerBound ? '（尾巴只露出一部分就被下一个音盖住，真实混响可能还要长）' : '') + '。');
        } else {
          en.push('Space: free decays read about ' + n2(R.rt) + ' s to fall 60 dB, but not consistently enough (confidence ' + n2(R.conf || 0) + ') to name a reverb type.');
          zh.push('空间：自由衰减掉 60 dB 读到约 ' + n2(R.rt) + ' 秒，但读数不够一致（把握 ' + n2(R.conf || 0) + '），不下混响类型的结论。');
        }
      }
      if (S.echo && S.echo.beats > 0) { var ec = echoName(S.echo.beats); en.push('A tempo-synced echo repeats ' + n2(S.echo.beats) + ' beats later (' + ec[1] + ').'); zh.push('有跟速度同步的回声，隔 ' + n2(S.echo.beats) + ' 拍再出现一次（' + ec[2] + '）。'); }
      if (W && (isNum(W.harm) || isNum(W.perc))) {
        var we = [], wz = [];
        if (isNum(W.harm)) { we.push('sustained parts ' + pct(W.harm) + ' side'); wz.push('持续音为主的瞬间侧声道占 ' + pct(W.harm)); }
        // 没有鼓组时“打击乐为主的瞬间”其实是各声部的起音（钢琴的击弦、拨弦）：不叫它鼓
        if (isNum(W.perc)) { we.push((F.drums ? 'drum highs ' : 'attack transients above 4 kHz ') + pct(W.perc) + ' side'); wz.push(percWidthZh(F) + pct(W.perc)); }
        en.push('Width by part: ' + we.join(', ') + '.'); zh.push('分声部的声场：' + wz.join('，') + '。');
      }
      if (N) {
        if (N.lofi) { en.push('Lo-fi top end: the spectrum is cut off around ' + (N.cutoffHz ? n1(N.cutoffHz / 1000) + ' kHz' : 'the top') + '.'); zh.push('lo-fi 的顶端：频谱在 ' + (N.cutoffHz ? n1(N.cutoffHz / 1000) + ' kHz' : '高处') + ' 一带被截掉。'); }
        else if (N.cutoffHz) { en.push('The top end rolls off steeply above about ' + n1(N.cutoffHz / 1000) + ' kHz (' + n0(N.topDrop || 0) + ' dB over the next octave).'); zh.push('顶端在约 ' + n1(N.cutoffHz / 1000) + ' kHz 以上陡降（再高一个八度掉 ' + n0(N.topDrop || 0) + ' dB）。'); }
        if (N.crackle) { en.push('Vinyl-style crackle is audible.'); zh.push('听得见黑胶式的噼啪声。'); }
        if (isNum(N.hiss)) { en.push('In the quiet passages a steady hiss above 4 kHz sits ' + n0(-N.hiss) + ' dB below the song’s median level' + (N.hiss >= -48 ? ' (audible)' : ' (very low)') + '.'); zh.push('安静处 4 kHz 以上有一层稳定的底噪，比全曲中位电平低 ' + n0(-N.hiss) + ' dB' + (N.hiss >= -48 ? '，听得见' : '，很低') + '。'); }
      }
    }
    return { en: en.join(' '), zh: zh.join('') };
  }

  function buildBrief(F, G, struct, style, res, opts, vocal, E) {
    var primary = G[0], parts = [];
    // 人声、配器、和声进行跟着证据数据走（和制作人描述、Style 是同一份结论），其余几段是整曲上的测量
    var EP = E ? evidence.briefParts(E) : {};
    var plus = function (a, b) { return !b ? a : !a || !a.en ? b : { en: a.en + ' ' + b.en, zh: a.zh + b.zh }; };
    F.stemInstruments = !!EP.hasInstruments;
    function push(id, x) {
      if (!x || !x.en) return;
      parts.push({ id: id, en: BRIEF_LABELS[id][0] + ' ' + x.en, zh: zhSpace(BRIEF_LABELS[id][1] + x.zh) });
    }
    push('overview', briefOverview(F, G, struct, style));
    push('groove', briefGroove(F, res, primary));
    push('harmony', plus(briefHarmony(F, res, primary), EP.harmony));
    var m = EP.melody ? { en: '', zh: '' } : briefMelody(F, vocal, opts, primary, struct) || { en: '', zh: '' };
    // 分轨模式下画像的各项已经在上面那几句结论里了（带着来源）；整曲模式下只有你选的，在这里交代
    var custom = EP.melody ? [] : style.filter(function (x) { return x.profile; });
    var read = style.filter(function (x) { return x.detail && x.group === 'melody'; });
    if (custom.length) {
      m.en += ' Confirmed by listener: ' + custom.map(function (x) { return x.en; }).join(', ') + '.';
      m.zh += '听者确认了' + custom.map(function (x) { return x.zh; }).join('、') + '。';
    }
    read.forEach(function (x) { m.en += ' ' + cap(x.en) + '.'; m.zh += x.zh + '。' + x.why + '。'; });
    if (EP.melody) m = { en: EP.melody.en + m.en, zh: EP.melody.zh + m.zh };
    push('melody', m);
    push('instruments', plus(EP.instruments, briefInstruments(F)));
    push('arrangement', briefArrangement(F, struct, primary));
    push('mix', plus(briefMix(F, res), EP.space));
    return { en: parts.map(function (x) { return x.en; }).join('\n\n'), zh: parts.map(function (x) { return x.zh; }).join('\n\n'), parts: parts };
  }

  /** 给人声选择器的一句提示：只从量到的主旋律来；没有主旋律的测量就是 null */
  function vocalHint(F) {
    if (F.details.mixed) return '前景旋律在不同声部之间切换，整首的音域不能用来判定歌手声部。';
    var m = F.mel;
    if (!m) return null;
    // 和描述词同一个判断（lineRole）：还没选人声，就按“选了人声、不分男女”看这条线是人声、说不准还是乐器。
    // 门槛（像人声 0.4 / 0.5、跨度 26 个半音、C2–E6）都是 lineRole 那一套，提示和选完以后的描述词不会打架
    var R = lineRole(F, { vocal: 'duet' });
    // 跨度超过两个八度：音域读数混进了别的声部，只给中位；颤音、滑音、音高稳不稳也来自这条混在一起的线，不说
    var bits = R.sane ? ['主旋律 ' + noteName(m.lo, 1) + '–' + noteName(m.hi, 1), '中位 ' + noteName(m.median, 1)] : ['主旋律中位 ' + noteName(m.median, 1) + '（音域读数混进了别的声部）'];
    var v = m.vibrato || {}, deliv = [];
    if (R.sane) {
      if (v.share >= 0.25 && v.rate) deliv.push('带 ' + n1(v.rate) + ' Hz 颤音');
      if (m.glide >= 0.3) deliv.push('滑音多');
      if (m.steady >= 0.6) deliv.push('音高很稳');
    }
    if (deliv.length) bits.push(deliv.join('、'));
    var verdict = R.kind === 'voice' ? '像人声（男女我分不出，你来选）' : R.kind === 'unsure' ? '可能是人声，也可能是乐器（你来选）' : '更像乐器在走旋律（有人声的话你来选）';
    return zhSpace(bits.join('，') + '：' + verdict);
  }

  // ---------- 中文解读 ----------

  // 候选速度和主值的关系怎么说（relation 是 listen 给的）
  var REL_ZH = {
    primary: '选定', double: '同一张网格的倍速数法', half: '同一张网格的半速数法', x4: '同一张网格的四倍速数法', 'x1/4': '同一张网格的四分之一速数法',
    'x3/2': '主值的 3/2，把另一层细分当成了拍', 'x2/3': '主值的 2/3，把另一层细分当成了拍', 'x4/3': '主值的 4/3，把另一层细分当成了拍', 'x3/4': '主值的 3/4，把另一层细分当成了拍',
    x3: '主值的 3 倍', 'x1/3': '主值的 1/3', other: '和主值不成简单比例'
  };
  /** 候选速度表（给界面画表，也给正文用）。验证分 0–1；没有网格支撑的候选不能当选 */
  function tempoCandidates(t) {
    return (t.candidates || []).map(function (c) {
      return {
        bpm: c.bpm, relation: c.relation, relationZh: REL_ZH[c.relation] || REL_ZH.other, chosen: !!c.chosen, supported: !!c.supported, score: c.score,
        grid: c.grid, accent: c.accent, lanes: c.lanes || null, loopBeats: c.loop ? c.loop.beats : null, loopFit: c.loop ? c.loop.fit : null,
        ioiBeats: c.ioi ? c.ioi.beats : null, ioiFit: c.ioi ? c.ioi.fit : null, estimate: !!c.estimate
      };
    });
  }
  /** 一条候选怎么写成一句话 */
  function candidateText(c) {
    var tail = c.chosen ? '选定' : (c.supported ? '' : '没有网格支撑，不能当选；') + c.relationZh;
    return bpm1(c.bpm) + ' BPM 验证分 ' + n2(c.score) + '（' + tail + (c.estimate && !c.chosen ? '；只看“隔多久重复一次”的老办法给的就是这个数' : '') + '）';
  }

  function tempoBlock(F, res) {
    var t = res.d.tempo, f = res.f, body = [], stats = [];
    if (!t.bpm) {
      return { id: 'tempo', title: '速度与律动', lead: '没有能跟住的拍子', body: ['律动稳定度只有 ' + n2(f.pulse) + '（满分 1）：这首歌没有一个能让人跟着点头的固定拍子，速度和拍号都不写进提示词。'], stats: [['律动稳定度', n2(f.pulse)]] };
    }
    var drift = t.drift, ch = F.changing, k = F.tempoKind, st = t.stability || {}, D = F.tdrift, G = t.grid || null;
    var cands = k === 'change' ? [] : tempoCandidates(t), prim = cands.filter(function (c) { return c.chosen; })[0] || null;
    var feel = k === 'fixed' && t.feel && t.feel.kind === 'half-time' ? t.feel : null;
    var shapeZh = D ? (D.shape === 'accelerando' ? '渐快' : D.shape === 'ritardando' ? '渐慢' : '来回浮动') : '';
    var lead = k === 'change' ? '速度从 ' + n0(ch[0]) + ' 变到 ' + n0(ch[1]) + ' BPM'
      : k === 'drift' ? '速度实测在变：' + shapeZh + '，' + n0(D.from) + ' → ' + n0(D.to) + ' BPM（范围 ' + n0(D.lo) + '–' + n0(D.hi) + '）'
      : k === 'unclear' ? '约 ' + n0(t.bpm) + ' BPM，把握不大'
      : bpm1(t.bpm) + ' BPM，全曲固定，' + res.d.meter + '/4' + (feel ? '（半速律动，听感约 ' + n0(feel.bpm) + ' BPM）' : '');
    var driftOut = null;
    if (k === 'change') {
      body.push('这首歌中途换了速度：按 20 秒一窗分别数拍，前面约 ' + n0(ch[0]) + ' BPM，后面约 ' + n0(ch[1]) + ' BPM。前后两段的速度都写入提示词。' +
        '鼓型图和段落按 ' + n0(t.bpm) + ' BPM 的网格数，和这个网格对不上的那一段不报鼓型。');
    } else if (k === 'drift') {
      // 实测漂移：范围、起止、各段的中位数一起给；平均值只作摘要
      body.push('实测到速度在变（是速度本身，不是律动感）：每 ' + n0(st.winSec || 10) + ' 秒一窗分别读局部速度，' + (isNum(st.clearShare) ? pct(st.clearShare) + ' 的窗里拍子都清楚，' : '') +
        '速度却连着变——开头约 ' + bpm1(D.from) + ' BPM，结尾约 ' + bpm1(D.to) + ' BPM（' + shapeZh + '），范围 ' + bpm1(D.lo) + '–' + bpm1(D.hi) + ' BPM（全曲各窗读数的 5%–95% 分位，个别极端的窗不算）。' +
        '中位 ' + bpm1(D.median) + '、平均 ' + bpm1(D.mean) + ' BPM 只是摘要，不能代表整首歌，以范围和下面各段的数为准。');
      var rows = (D.sections || []).map(function (x) {
        var sec = F.secs[x.index];
        return sec && isNum(x.bpm) ? { index: x.index, label: rz(F, sec.role), t0: sec.start, t1: sec.end, bpm: x.bpm, lo: x.lo, hi: x.hi } : null;
      }).filter(Boolean);
      if (rows.length) body.push('各段的局部速度（中位数，括号里是这一段的范围）：' + rows.map(function (r) { return time(r.t0) + ' ' + r.label + ' ' + bpm1(r.bpm) + '（' + bpm1(r.lo) + '–' + bpm1(r.hi) + '）'; }).join('、') + '。');
      body.push('鼓型、小节数和和弦走向是跟着这条速度曲线数出来的；速度不固定，拍号和“每小节换几次和弦”不作数。');
      driftOut = { shape: D.shape, from: D.from, to: D.to, lo: D.lo, hi: D.hi, median: D.median, mean: D.mean, sections: rows, curve: D.curve || [] };
    } else if (k === 'unclear') {
      body.push('速度读不准' + (isNum(t.confidence) ? '（置信度 ' + n2(t.confidence) + '）' : '') + '：律动稳定度 ' + n2(f.pulse) + '，每 16 拍算一次局部速度，前后差 ' + (drift != null ? n1(drift * 100) + '%' : '很多') +
        '。拍子不够清楚，也没有实测到速度在连着变，所以不写成自由速度（rubato）。≈' + n0(t.bpm) + ' BPM 只是最可能的一个数，拍号也不作数。');
    } else {
      // 固定速度：靠哪条证据说它固定。局部速度的方差不说明录制或量化方式
      // 三个稳定性读数各说各的：离格线的距离（网格对齐残差）、各窗局部速度的变异系数、逐拍跟出来的拍间隔的波动和范围
      var beatTxt = drift == null ? '' : '逐拍跟出来的拍点，每 16 拍算一次局部速度，' + (st.beatRange && isNum(st.beatRange[0]) && isNum(st.beatRange[1]) ? '落在 ' + bpm1(st.beatRange[0]) + '–' + bpm1(st.beatRange[1]) + ' BPM 之间，' : '') +
        '变异系数 ' + (drift < 0.01 ? n2(drift * 100) : n1(drift * 100)) + '%';
      var fix = st.basis === 'grid' && isNum(st.residualMs)
        ? '把全曲的音头和一张固定间隔的网格比：音头离最近一条格线的距离中位数只有 ' + n0(st.residualMs) + ' 毫秒' + (isNum(st.windowCv) ? '；每 ' + n0(st.winSec || 10) + ' 秒一窗分别读局部速度，各窗之间只差 ' + n2(st.windowCv * 100) + '%（变异系数）' : '') +
          (beatTxt ? '；' + beatTxt : '') + '。'
        : drift == null ? '' : '每 16 拍算一次局部速度，' + (drift < 0.0012 ? '前后只差 ' + n2(drift * 100) + '%，拍点很稳。' : drift <= 0.01 ? '有 ' + n2(drift * 100) + '% 的细微浮动。' : '波动 ' + n1(drift * 100) + '%。');
      body.push('全曲固定在 ' + bpm1(t.bpm) + ' BPM，' + res.d.meter + '/4 拍。' + fix + (F.secs.length > 1 ? '段落之间变的是律动感和鼓的密度（见“鼓型”和“段落”），不是速度，所以不报分段 BPM。' : ''));
    }
    // 同一张网格的两种数法
    // 记慢的：估计值在快的那一层、按规则减了半（halved），或者估计值本来就在慢的那一层、快的数法同样说得通（other 是半速读法）
    var slowAlt = !t.halved && !feel && t.other && t.other.reading === 'half-time' && isNum(t.other.bpm);
    if (t.halved || slowAlt) {
      var fastBpm = t.halved ? t.gridBpm : t.other.bpm, Cs = t.count, miss = [];
      if (Cs && Cs.primary === 'slow') {
        if (!Cs.hatsFast) miss.push('踩镲在快的数法里不到八分那么密');
        if (isNum(Cs.chordRate) && Cs.chordRate < 0.75) miss.push('只有 ' + pct(Cs.chordRate) + ' 的快小节换了和弦');
        if ((isNum(Cs.subShare) && Cs.subShare < 0.25) || (isNum(Cs.sustain) && Cs.sustain < 0.5)) miss.push('低频里没有 808 那样拖长的超低频' + (isNum(Cs.subShare) ? '（超低频占 ' + pct(Cs.subShare) + '）' : ''));
      }
      body.push('同一张网格有两种数法，说的是同一个律动：按 ' + n0(fastBpm) + ' BPM 数，军鼓每小节只在第 3 拍（半速律动）；按 ' + n0(t.bpm) + ' BPM 数，军鼓在 2、4 拍。' +
        '这里按慢的记成 ' + n0(t.bpm) + ' BPM' + (miss.length ? '：记快的要踩镲、和声、低音三样都指着快的那一层，这一首' + miss.join('、') : '') + '。' +
        (F.primary.id === 'trap' ? 'trap 也常被写成 ' + n0(fastBpm) + ' BPM 的半速（half-time），两种写法说的是同一个律动；这里统一按 ' + n0(t.bpm) + ' BPM 数，鼓型图和描述词才对得上。'
          : '提示词里写 ' + n0(t.bpm) + ' BPM，生成工具才不会把它做成一首快歌；想要快拍子上的半速感，就写 ' + n0(fastBpm) + ' BPM 加 half-time。'));
    } else if (feel && t.other && F.drums) {
      var C = t.count, whyFast = [];
      if (C && C.primary === 'fast') {
        if (C.hatDiv === 16) whyFast.push('踩镲在快的数法里已经是十六分');
        else if (C.hatsFast) whyFast.push('踩镲在快的数法里是' + (DIV_ZH[C.hatDiv] || '八分') + '音符');
        if (isNum(C.chordRate) && C.chordRate >= 0.75) whyFast.push(pct(C.chordRate) + ' 的快小节都换了和弦（和弦是一个快小节一换）');
        if (isNum(C.subShare) && C.subShare >= 0.25) whyFast.push('低频里超低频占 ' + pct(C.subShare));
      }
      body.push('同一张网格有两种数法，说的是同一个律动：按 ' + bpm1(t.bpm) + ' BPM 数，军鼓只在第 3 拍（半速律动）；按 ' + bpm1(t.other.bpm) + ' BPM 数，军鼓在 2、4 拍。' +
        '这里按 ' + n0(t.bpm) + ' BPM 记' + (whyFast.length ? '，因为' + whyFast.join('、') : '') + '；想让生成工具按慢的感觉做，就写 ' + n0(t.other.bpm) + ' BPM。');
    }
    // 候选和验证分
    if (cands.length > 1) {
      var est = cands.filter(function (c) { return c.estimate && !c.chosen && !c.supported; })[0];
      body.push((k === 'drift' ? '数拍的候选和验证分（速度在变，下面的 BPM 是按全曲中位速度折算的，只用来比较哪一层脉冲算一拍；' : '候选速度和验证分（') +
        '0–1：音头对固定网格的对齐度、强拍重音、' + (F.drums ? '底鼓 / 军鼓 / 踩镲' : '低频 / 中频 / 高频三路起音') + '各自的对齐度、和弦循环是不是整数小节、有音高的音头间隔是不是整数拍，五样加权）：' +
        cands.slice(0, 6).map(candidateText).join('；') + '。' +
        (est ? '老办法给的 ' + bpm1(est.bpm) + ' BPM 在网格上对不齐，所以改用对得上网格的 ' + bpm1(t.bpm) + ' BPM。' : ''));
      if (prim && G && k === 'fixed') {
        var ev = [];
        if (isNum(prim.grid) && isNum(G.floor)) ev.push('全曲音头对这张网格的对齐度 ' + n2(prim.grid) + '（和网格无关时约 ' + n2(G.floor) + '）');
        // 没有鼓组的歌里，这三路只是低频、中频、高频的起音，不叫底鼓军鼓
        if (prim.lanes) ev.push(F.drums ? '底鼓 ' + n2(prim.lanes.kick) + '、军鼓 ' + n2(prim.lanes.snare) + '、踩镲 ' + n2(prim.lanes.hat)
          : '低频起音 ' + n2(prim.lanes.kick) + '、中频 ' + n2(prim.lanes.snare) + '、高频 ' + n2(prim.lanes.hat));
        if (isNum(G.loopSec) && isNum(prim.loopBeats) && prim.loopFit >= 0.5) ev.push('和弦循环 ' + n2(G.loopSec) + ' 秒 = ' + n1(prim.loopBeats) + ' 拍');
        if (isNum(G.pitchedSec) && isNum(prim.ioiBeats) && prim.ioiFit >= 0.5) ev.push('有音高的音头每 ' + n2(G.pitchedSec) + ' 秒一个 = ' + (Math.abs(prim.ioiBeats - 1) < 0.05 ? '每拍一个（四分音符）' : Math.abs(prim.ioiBeats - 0.5) < 0.03 ? '每半拍一个（八分音符）' : n2(prim.ioiBeats) + ' 拍'));
        if (ev.length) body.push('选定值的证据：' + ev.join('；') + '。');
      }
    }
    if (t.source === 'listen' && f.bpm > 0 && Math.abs(f.bpm - t.gridBpm) / t.gridBpm > 0.03) {
      var r = t.gridBpm / f.bpm;
      var rel = Math.abs(r - 1.5) < 0.06 ? '3:2' : Math.abs(r - 2 / 3) < 0.04 ? '2:3' : Math.abs(r - 2) < 0.08 ? '2:1' : Math.abs(r - 0.5) < 0.03 ? '1:2' : null;
      // 速度本身在变（或中途换速度、读不准）时，不说哪个数“站得住”
      if (ch) body.push('“只选一首”的评级报的是 ≈' + n0(f.bpm) + ' BPM，那是给整首的一个数；这首歌中途换了速度，以上面分开数的两个速度为准。');
      else if (F.drifting) body.push('“只选一首”的评级报的是 ≈' + n0(f.bpm) + ' BPM，那是给整首的一个数；这首歌的速度实测在变，以上面的范围和各段的数为准。');
      else if (F.free) body.push('“只选一首”的评级报的是 ≈' + n0(f.bpm) + ' BPM；这首歌的速度读不准，两个数都只是大致范围。');
      else body.push('“只选一首”的评级报的是 ≈' + n0(f.bpm) + ' BPM。' + (rel ? '两个数是 ' + rel + ' 的关系：' : '') +
        '细听这边用' + (F.drums ? '底鼓' : '低频') + '加重的起音重新数了一遍，并且验证每一拍能不能干净地一分为二落在八分音符上，' + n0(t.gridBpm) + ' BPM 的网格站得住' +
        (t.halved ? '（按半速记成 ' + n0(t.bpm) + ' BPM）' : '') + '。');
    } else if (t.source === 'grid' && f.bpm > 0 && Math.abs(f.bpm - t.gridBpm) / t.gridBpm > 0.03) {
      body.push('“只选一首”的评级用的还是它自己的估计（≈' + n0(f.bpm) + ' BPM），没有做网格验证；以这里的 ' + bpm1(t.bpm) + ' BPM 为准。');
    }
    if (res.d.swing && res.d.swing.pct && F.drums) {
      var s = res.d.swing, lv = s.level === 16 ? '十六分音符' : '八分音符';
      var desc = s.pct <= 52 ? '完全平直，没有摇摆' : s.pct <= 57 ? '轻微的摇摆（MPC 上 54–57% 这一档）' : s.pct <= 62 ? '明显的摇摆（MPC 58–62% 这一档，松而不晃）' : s.pct <= 70 ? '接近三连音的 shuffle（66% 是标准三连音）' : '很重的 shuffle';
      body.push('把每一拍叠起来看，反拍的' + lv + '落在拍子的 ' + s.pct + '% 处' + (s.clear ? '' : '（峰不太明显，仅供参考）') + '：' + desc + '。');
      stats.push(['摇摆', lv + ' ' + s.pct + '%']);
    }
    stats.unshift(['速度', k === 'change' ? n0(ch[0]) + ' → ' + n0(ch[1]) + ' BPM' : k === 'drift' ? n0(D.lo) + '–' + n0(D.hi) + ' BPM' : k === 'unclear' ? '≈' + n0(t.bpm) + ' BPM' : bpm1(t.bpm) + ' BPM']);
    var kindZh = { fixed: '全曲固定', drift: '实测漂移（' + shapeZh + '）', change: '中途换速度', unclear: '读不准' }[k];
    stats.splice(1, 0, ['稳定性', kindZh]);
    if (isNum(t.confidence) && k !== 'change') stats.splice(2, 0, ['置信度', n2(t.confidence)]);
    if (!F.free) stats.push(['拍号', res.d.meter + '/4']);
    if (feel && t.other && !t.halved) stats.push(['另一种数法', bpm1(t.other.bpm) + ' BPM（军鼓在 2、4 拍）']);
    else if (t.halved) stats.push(['另一种数法', bpm1(t.gridBpm) + ' BPM（军鼓只在第 3 拍）']);
    if (k === 'fixed' && isNum(st.residualMs)) stats.push(['离格线', n0(st.residualMs) + ' 毫秒']);
    if (k === 'fixed' && isNum(st.windowCv)) stats.push(['各窗速度的变异系数', n2(st.windowCv * 100) + '%']);
    if (drift != null && k === 'fixed') stats.push(['拍间隔的变异系数', (drift < 0.01 ? n2(drift * 100) : n1(drift * 100)) + '%']);
    if (k === 'drift') stats.push(['中位 / 平均', bpm1(D.median) + ' / ' + bpm1(D.mean) + ' BPM']);
    return { id: 'tempo', title: '速度与律动', lead: lead, body: body, stats: stats, candidates: cands, kind: k, drift: driftOut };
  }

  function drumWords(p) {
    function onKick(x) { return p.kickHits.indexOf(x) >= 0; }
    // 底鼓的低频会漏进军鼓频段：和底鼓重合的位置，军鼓要够响才算；反拍型的 2、4 拍一定算。
    // 军鼓全落在底鼓上、又不是 2、4 拍型的，读到的就是底鼓本身（只有底鼓的鼓也会这样），一个都不算
    var off = p.snareHits.filter(function (x) { return !onKick(x); });
    var s = p.snareHits.filter(function (x) { return !onKick(x) || (p.grid.snare[x] >= 0.8 && (p.backbeat || off.length)); });
    if (p.backbeat) s = uniq(s.concat([4, 12])).sort(function (a, b) { return a - b; });
    var heavy3 = p.halfTime && !p.backbeat && s.length > 1 && s.indexOf(8) >= 0;
    var quartersOnKick = [0, 4, 8, 12].every(onKick) && !off.length && !p.backbeat;
    var k = p.kickHits.length ? '底鼓落在 ' + posList(p.kickHits) : '底鼓没有固定落点';
    var snare = (s.length ? '军鼓 / 拍手落在 ' + posList(s) : '军鼓 / 拍手没有固定落点') + (heavy3 ? '（第 3 拍最重）' : '');
    var hat = hatDivOf(p) === 16 ? (offHatsOf(p) ? '铺满十六分，每拍的 & 最响（反拍开镲）' : '铺满十六分') : hatDivOf(p) === 8 ? (offHatsOf(p) ? '只在反拍（每拍的 &）' : '走八分') :
      hatDivOf(p) === 4 ? (quartersOnKick ? '只在四分上，和底鼓重合（可能只是底鼓漏进了踩镲的频段）' : '只打四分') : '几乎没有';
    var names = function (arr) { return andList(arr.map(posName)); };
    var en = {
      kick: p.kickHits.length ? 'kick on ' + names(p.kickHits) : 'no fixed kick positions',
      snare: s.length ? 'snare (or a similar backbeat hit) on ' + names(s) + (heavy3 ? ' (beat 3 heaviest)' : '') : 'no fixed snare positions',
      hat: hatDivOf(p) === 16 ? (offHatsOf(p) ? 'hi-hats on every 16th, accenting the off-beat &' : 'hi-hats on every 16th') : hatDivOf(p) === 8 ? (offHatsOf(p) ? 'hi-hats only on the off-beat &' : '8th-note hi-hats') :
        hatDivOf(p) === 4 ? (quartersOnKick ? 'quarter-note hits that coincide with the kick' : 'quarter-note hi-hats') : 'almost no hi-hats'
    };
    return { kick: k, snare: snare, hat: hat, en: en };
  }

  /** 底鼓落点的说法：全在拍头上就说“第 1、3 拍” */
  function kickText(hits) {
    if (!hits.length) return '只有零散的几下';
    if (hits.every(function (x) { return x % 4 === 0; })) return '只打第 ' + hits.map(function (x) { return x / 4 + 1; }).join('、') + ' 拍';
    return '只落在 ' + posList(hits);
  }

  function patternName(p) {
    if (!p) return '没有成型的鼓';
    if (p.dembow) return 'dembow';
    if (p.fourOnFloor && p.backbeat) return '四踩 + 2、4 拍军鼓';
    if (p.fourOnFloor) return '四踩';
    if (p.backbeat) return '2、4 拍军鼓';
    if (p.halfTime) return '半速（军鼓在第 3 拍）';
    return '鼓型不规整';
  }

  function drumsBlock(F, res) {
    var d = res.d, p = F.p, body = [], stats = [];
    if (F.pulseOnly) return { id: 'drums', title: '鼓型', lead: '拍点稳定，鼓型待确认',
      body: ['打击乐占能量的 ' + pct(F.perc) + '。各路起音没有形成可靠的鼓型分类，保留速度读数。'],
      stats: [['律动稳定度', n2(F.f.pulse)]], grid: null, summary: '具体鼓型尚难确定' };
    if (!F.drums || !p) {
      // 没有鼓组就不给鼓型图：图上零星的格子只会让人以为有鼓
      // summary 和别的分支一样取正文里的原句（这一支不给鼓型图，读屏说明用不上，但保持同一个约定）
      var noneTxt = '底鼓、军鼓、踩镲三路都没有在固定位置上反复出现';
      return { id: 'drums', title: '鼓型', lead: '没有成型的鼓', body: ['逐小节叠起来看，' + noneTxt + (F.drifting ? '，速度也在变' : F.free ? '，拍子也读不稳' : '') + '。这首歌的推进不靠鼓。'], stats: [['打击乐占比', pct(F.perc)]], grid: F.drums && p ? p.grid : null, summary: noneTxt };
    }
    if (!F.hasPattern) {
      // summary 是正文里原样的那半句：鼓型图的读屏说明和正文一字不差
      var looseTxt = '底鼓、军鼓、踩镲都没有落在一个固定的图形上';
      return {
        id: 'drums', title: '鼓型', lead: '鼓在，但图形读不清',
        body: ['打击乐成分占能量的 ' + pct(F.perc) + '，每秒 ' + n1(F.onsetRate) + ' 个起音，拍子也稳（律动稳定度 ' + n2(F.f.pulse) + '）——鼓肯定在。但逐小节叠起来，' + looseTxt + '：' +
          '要么是失真吉他、铺底把军鼓的频段盖住了，要么鼓本身就是不断变化的碎拍。下面的鼓型图只当参考，提示词里不写具体鼓型。'],
        stats: [['打击乐占比', pct(F.perc)], ['起音密度', n1(F.onsetRate) + ' 个/秒']], grid: p.grid, steps: p.grid.kick.length,
        summary: looseTxt
      };
    }
    var w = drumWords(p);
    var lead = patternName(p) + (DIV_ZH[hatDivOf(p)] ? '，踩镲' + (offHatsOf(p) ? '在反拍' : DIV_ZH[hatDivOf(p)]) : '');
    // summary：正文里那句鼓的落点原样给鼓型图当读屏说明
    var summary = w.kick + '，' + w.snare + '，踩镲' + w.hat;
    var hz = hzOf(F);
    body.push('主段的鼓型（' + (d.loop ? '整首' : hz + ' / 鼓最满的段落') + '逐小节叠加）：' + summary + '。（数字是第几拍，& 是后半拍，e / a 是前后两个十六分。）');
    // 段落之间的鼓型变化
    var bySec = {};
    F.secs.forEach(function (s) { if (s.pattern && !bySec[s.role]) bySec[s.role] = s; });
    var v = bySec.verse, c = bySec.chorus;
    if (v && c && v.pattern && c.pattern) {
      var diff = [];
      // 比的是第一段读得出鼓型的主歌和副歌：说清楚是哪两段（“段落与能量”里的抬升是所有主歌、副歌的平均，两个数可能不一样）
      var pair = '主歌（' + time(v.start) + ' 起）和' + hz + '（' + time(c.start) + ' 起）';
      // dembow 每拍也有底鼓，不算“改成四踩”
      if (c.pattern.fourOnFloor && !v.pattern.fourOnFloor && !c.pattern.dembow && !v.pattern.dembow) diff.push('主歌的底鼓' + kickText(v.pattern.kickHits) + '，' + hz + '改成四踩');
      if (c.pattern.dembow && !v.pattern.dembow) diff.push(hz + '换成 dembow');
      if (hatDivOf(c.pattern) > hatDivOf(v.pattern) && DIV_ZH[hatDivOf(v.pattern)] && DIV_ZH[hatDivOf(c.pattern)]) diff.push('踩镲从' + DIV_ZH[hatDivOf(v.pattern)] + '加密到' + DIV_ZH[hatDivOf(c.pattern)]);
      if (c.pattern.backbeat && !v.pattern.backbeat) diff.push('军鼓回到 2、4 拍');
      var dd = c.drums - v.drums, dl = c.loud - v.loud;
      // 这两段的响度差和全曲平均的抬升（F.lift，段落与能量里那个数）差了 2 dB 以上：两个数都说，交代差在哪
      var avg = F.lift != null && Math.abs(F.lift - dl) >= 2 ? '；按所有主歌和' + hz + '平均，' + hz + '比主歌' + (F.lift >= 0 ? '响 ' : '轻 ') + n1(Math.abs(F.lift)) + ' dB' +
        (F.lift > dl ? '，差在别的几段主歌更轻（没有鼓或编制更空）' : '，差在别的几段' + hz + '更轻') : '';
      if (diff.length) body.push(pair + '的鼓不是一套：' + diff.join('，') + '。' + hz + '的推进' + (dd >= 0.3 ? '主要靠鼓——鼓的密度是主歌的 ' + n1(c.drums / Math.max(0.05, v.drums)) + ' 倍' : '有一半是鼓给的') + (avg ? avg : '') + '。');
      else if (Math.abs(dd) < 0.2) body.push(pair + '用的是同一套鼓型' + (dl >= 1 ? '，这两段的抬升来自鼓以外的东西（响 ' + n1(dl) + ' dB）' : '，这两段的响度也差不多（相差 ' + n1(Math.abs(dl)) + ' dB）') + avg + '。');
    }
    var noDrum = F.secs.filter(function (s) { return s.drums < 0.35 && s.bars >= 2; });
    if (noDrum.length && !d.loop) {
      body.push('鼓撤掉的地方：' + noDrum.map(function (s) { return time(s.start) + ' 的' + rz(F, s.role) + '（' + s.bars + ' 小节）'; }).join('、') + '。');
    }
    if (F.pump >= 2.5) body.push('中频（300 Hz–3 kHz）在底鼓那一拍的拍头之后被压下去 ' + n1(F.pump) + ' dB，到拍尾再回来：这是侧链压缩的泵感，跟着底鼓一起呼吸。');
    else if (F.pump >= 1.5) body.push('中频在拍头之后有 ' + n1(F.pump) + ' dB 的轻微下沉，有一点侧链，但不是标志性的泵感。');
    if (d.tempo.halved) body.push('鼓型图按 ' + n0(d.tempo.bpm) + ' BPM 数拍画：每一格是一个十六分音符。');
    stats.push(['鼓型', patternName(p)]);
    stats.push(['踩镲', DIV_ZH[hatDivOf(p)] ? (offHatsOf(p) ? '反拍' : DIV_ZH[hatDivOf(p)]) : '无']);
    stats.push(['底鼓切分', pct(p.syncopation)]);
    if (F.pump >= 1.5) stats.push(['泵感', n1(F.pump) + ' dB']);
    return { id: 'drums', title: '鼓型', lead: lead, body: body, stats: stats, grid: p.grid, steps: p.grid.kick.length, summary: summary };
  }

  /** 循环里“同一个状态”的是哪几样：听不出调或没读出和弦就不说和弦，没有鼓就不说鼓型 */
  function loopParts(F) {
    var parts = [];
    var chords = !F.atonal && F.secs.some(function (s) { return [].concat.apply([], s.chords || []).some(function (c) { return c !== 'N'; }); });
    if (chords) parts.push('和弦');
    if (F.drums) parts.push('鼓型');
    parts.push('响度');
    return parts.length === 1 ? '响度一直' : parts.join('、');
  }

  function formBlock(F, res, struct) {
    var d = res.d, f = res.f, body = [], stats = [];
    var secs = F.secs;
    var cover = f.hook ? pct(f.hook.coverage) : '—';
    if (struct.loop) {
      var bars = F.bpm && secs.length ? secs[0].bars : 0;
      return {
        id: 'form', title: '段落与能量', lead: (bars ? bars + ' 小节' : '整首') + '同一个循环',
        body: [F.bpm ? '从头到尾没有换段：' + loopParts(F) + '都在同一个状态里（hook 覆盖全曲的 ' + cover + '）。这是功能性的循环音乐——给生成工具的结构标签就只写一个 [Instrumental]，别让它自作主张加' + hzOf(F) + '。' :
          '从头到尾没有换段，音色和响度一直在同一个状态里（hook 覆盖全曲的 ' + cover + '）。没有拍子，也就不按小节数；给生成工具的结构标签只写一个 [Instrumental]。'],
        stats: [['时长', time(f.duration)]].concat(bars ? [['小节', String(bars)]] : [])
      };
    }
    if (secs.length <= 1) {
      // 只切出一段，不等于“一个循环”：多半是片段太短，或者段落边界没找到
      var one = secs[0];
      return {
        id: 'form', title: '段落与能量', lead: '只切出一段',
        body: ['整首只切出一段' + (one && F.bpm ? '（' + rz(F, one.role) + ' ' + one.bars + ' 小节）' : '') + '：没找到明确的段落边界（hook 覆盖全曲的 ' + cover + '）。片段太短，或者段落之间的变化太小，都会这样。'],
        stats: [['时长', time(f.duration)]].concat(one && F.bpm ? [['小节', String(one.bars)]] : [])
      };
    }
    if (struct.free) {
      // 没有拍子：小节数是假的，只报时间点和响度变化
      return {
        id: 'form', title: '段落与能量', lead: secs.length + ' 段，没有小节可数',
        body: ['没有能跟住的拍子，小节数不出来；下面的段落只按音色和响度的变化切，名字只当参考：' +
          secs.map(function (s, i) { var dl = i ? s.loud - secs[i - 1].loud : 0; return time(s.start) + ' ' + rz(F, s.role) + (i && Math.abs(dl) >= 1 ? '（比前一段' + (dl > 0 ? '响 ' : '轻 ') + n1(Math.abs(dl)) + ' dB）' : ''); }).join(' → ') + '。',
          '歌词框里只写一个 [Instrumental]，不硬套主歌副歌。'],
        stats: [['时长', time(f.duration)], ['段落', secs.length + ' 段'], ['响度起伏', n1(f.lra) + ' LU']]
      };
    }
    // 段落名和完整描述、歌词框一套：舞曲的副歌叫 Drop 主段（界面上的能量图跟着这里的叫法走）
    var hz = hzOf(F);
    var line = secs.map(function (s) { return time(s.start) + ' ' + rz(F, s.role) + ' ' + s.bars + ' 小节'; }).join(' → ');
    body.push(line + '。');
    var ch = secs.filter(function (s) { return s.role === 'chorus'; }), vs = secs.filter(function (s) { return s.role === 'verse'; });
    if (ch.length) {
      var first = ch[0];
      body.push('第一次' + hz + '在 ' + time(first.start) + ' 进来' + (vs.length && F.lift != null ? (F.lift < 0 ? '，反而比主歌轻 ' + n1(-F.lift) + ' dB' : '，比主歌响 ' + n1(F.lift) + ' dB') : '') +
        (ch.length > 1 ? '，全曲一共出现 ' + ch.length + ' 次' : '') + '。' +
        (ch.length > 1 && ch[ch.length - 1].loud - first.loud >= 1 ? '最后一次比第一次还响 ' + n1(ch[ch.length - 1].loud - first.loud) + ' dB。' : ''));
    }
    var br = secs.filter(function (s) { return s.role === 'bridge'; })[0];
    if (br) {
      // 桥段的和弦是不是“新的”：桥段和拿来比的段落都是站得住的循环、调也可信，才比；比的对象按真的有的段落说
      var nov = bridgeNovelty(F, br);
      var back = secs.slice(secs.indexOf(br) + 1).some(function (s) { return s.role === 'chorus'; }) ? '，再把最后的' + hz + '推回来' : '';
      var brHead = time(br.start) + ' 的桥段 ' + br.bars + ' 小节' + (br.drums < 0.35 && F.drums ? '，鼓几乎全撤' : '');
      var brLoud = Math.abs(br.loud) >= 2 ? '：它比全曲平均' + (br.loud < 0 ? '轻 ' : '响 ') + n1(Math.abs(br.loud)) + ' dB' : '';
      if (!nov) body.push(brHead + (brLoud ? brLoud.replace(/^：/, '，') : '') + '。');
      else if (nov.fresh.length === nov.chords.length) body.push(brHead + '，和声换到 ' + nov.chords.join('–') + '：' + nov.label + '里都没出现过的和弦，用来制造离家感' + back + '。');
      else if (nov.fresh.length) body.push(brHead + '，和弦是 ' + nov.chords.join('–') + '，其中 ' + nov.fresh.join('、') + ' 在' + nov.label + '里没出现过，用来制造离家感' + back + '。');
      else body.push(brHead + '，用的还是' + nov.label + '里的和弦（' + nov.chords.join('–') + '），变化不在和声上' + brLoud + '。');
    }
    // 预副歌 / 铺垫：响度真的往上推了（≥ 1 dB）才说“蓄力”
    var builds = secs.filter(function (s) { return s.role === 'build' || s.role === 'pre'; });
    var up = builds.filter(function (s) { return s.slope >= 1; }), level = builds.filter(function (s) { return !(s.slope >= 1); });
    if (up.length) body.push(up.map(function (s) { return time(s.start) + ' 的' + rz(F, s.role) + '响度一路抬 ' + n1(s.slope) + ' dB'; }).join('；') + '，是给下一段蓄力的。');
    // 段内往下走了 1 dB 以上就照实说“往下走”，不说“基本持平”
    if (level.length) body.push(level.map(function (s) {
      var next = secs[secs.indexOf(s) + 1], jump = next ? next.loud - s.loud : 0;
      return time(s.start) + ' 的' + rz(F, s.role) + ' ' + s.bars + ' 小节，' + (s.slope <= -1 ? '段内响度反而往下走了 ' + n1(-s.slope) + ' dB' : '响度基本持平') + (jump >= 2 ? '，下一段一进来就响 ' + n1(jump) + ' dB' : '');
    }).join('；') + '。');
    var bk = secs.filter(function (s) { return s.role === 'breakdown' || s.role === 'interlude'; });
    if (bk.length) body.push(bk.map(function (s) { return time(s.start) + ' 的' + rz(F, s.role) + '（' + s.bars + ' 小节，比全曲平均' + (s.loud < 0 ? '轻 ' + n1(-s.loud) : '响 ' + n1(s.loud)) + ' dB）'; }).join('、') + '是全曲的呼吸口。');
    var mods = modulations(F);
    if (mods.length) body.push('中途转调：' + modText(F, mods) + '。');
    stats.push(['时长', time(f.duration)]);
    stats.push(['段落', secs.length + ' 段']);
    if (F.lift != null) stats.push([hz + '抬升', signed(F.lift) + ' dB']);
    stats.push(['响度起伏', n1(f.lra) + ' LU']);
    return { id: 'form', title: '段落与能量', lead: secs.length + ' 段' + (F.lift != null && F.lift >= 1 ? '，' + hz + '比主歌响 ' + n1(F.lift) + ' dB' : ''), body: body, stats: stats };
  }

  /**
   * 编曲：逐段的时间线（鼓的进出和鼓型、响度、低 / 中 / 高三个频段、打击乐占比、和弦），
   * 外加一张“段落 × 声部”的格子图：每一行一样东西，每一格 0–1 是它在这一段里有多满
   */
  /**
   * 编曲块的段落名跟歌词框的编号走：结构表把相邻的同名段（和很短的碎段）并成一段，
   * 这里每个原始段落仍然单独一列，并进去的后几段叫“桥段 1 续”
   */
  function gridLabels(F, struct) {
    var L = struct && !struct.loop && !struct.free && struct.list && struct.list.length ? struct.list : null;
    if (!L) return secLabels(F.secs, F.primary);
    var used = {};
    return F.secs.map(function (s) {
      var k = -1;
      L.forEach(function (x, i) { if (x.role && s.start >= x.start - 0.05 && s.start < x.end - 0.05) k = i; });
      if (k < 0) return rz(F, s.role);
      // 编号按歌词框的英文标签数（other 和 interlude 都叫 Interlude），中文名也跟着标签走；舞曲的副歌叫 Drop 主段，和其他解读块、完整描述一致
      var base = (L[k].role === 'other' ? L[k].zh : rz(F, L[k].role)) + (L[k].n ? ' ' + L[k].n : '');
      if (used[k]) return base + ' 续';
      used[k] = true;
      return base;
    });
  }

  /** 证据数据里的段落名：中文和编曲块的列名同一套，英文按歌词框的标签（续段沿用同一个名字，靠时间区间区分） */
  function gridNames(F, struct) {
    var zh = gridLabels(F, struct);
    var L = struct && !struct.loop && !struct.free && struct.list && struct.list.length ? struct.list : null;
    if (!L) return null;
    return F.secs.map(function (s, i) {
      var k = -1;
      L.forEach(function (x, j) { if (x.role && s.start >= x.start - 0.05 && s.start < x.end - 0.05) k = j; });
      var en = k < 0 ? roleEn(s.role, F.primary) : String(L[k].tag).toLowerCase() + (L[k].n ? ' ' + L[k].n : '');
      return { zh: zh[i], en: en, the: (/\d$/.test(en) ? '' : 'the ') + en };
    });
  }

  function arrangementBlock(F, res, struct) {
    var secs = F.secs, labels = gridLabels(F, struct), body = [], stats = [];
    // 相对全曲中位数的 dB → 0–1：−24 dB 以下算空，0 dB（中位）是 0.8，+6 dB 以上满格
    var lvl = function (db) { return r2(clamp((db + 24) / 30, 0, 1)); };
    var grid = { sections: secs.map(function (s, i) { return { label: labels[i], start: r2(s.start), end: r2(s.end), role: s.role }; }), rows: [] };
    if (!secs.length) return { id: 'arrangement', title: '编曲', lead: '没有切出段落', body: ['没有切出段落，编曲的时间线无从谈起。'], stats: [], grid: grid };
    if (!F.quiet) grid.rows.push({ id: 'loud', zh: '响度', unit: 'dB', raw: secs.map(function (s) { return r2(s.loud); }), cells: secs.map(function (s) { return lvl(s.loud); }) });
    if (F.drums) grid.rows.push({ id: 'drums', zh: '鼓', unit: '', raw: secs.map(function (s) { return r2(s.drums); }), cells: secs.map(function (s) { return r2(clamp(s.drums, 0, 1)); }) });
    if (!F.quiet && !F.noise) {
      [['low', '低频', 'lo'], ['mid', '中频', 'md'], ['high', '高频', 'hi']].forEach(function (b) {
        grid.rows.push({ id: b[0], zh: b[1], unit: 'dB', raw: secs.map(function (s) { return r2(bandsOf(s)[b[2]]); }), cells: secs.map(function (s) { return lvl(bandsOf(s)[b[2]]); }) });
      });
    }
    if (secs.some(function (s) { return s.perc != null; })) grid.rows.push({ id: 'perc', zh: '打击乐占比', unit: '%', raw: secs.map(function (s) { return r2(s.perc || 0); }), cells: secs.map(function (s) { return r2(clamp(s.perc || 0, 0, 1)); }) });
    // 乐器家族（报出来的才画）：这一段里它活跃的小节占比；主旋律：这一段里有旋律的时间占比
    if (secs.some(function (s) { return s.arr && s.arr.act; })) {
      F.layers.forEach(function (L) {
        var v = secs.map(function (s) { var a = s.arr && s.arr.act && s.arr.act[L.id]; return isNum(a) ? r2(clamp(a, 0, 1)) : 0; });
        grid.rows.push({ id: L.id, zh: LYRIC_LAYER[L.id] ? LYRIC_LAYER[L.id][L.sure ? 0 : 1][1] : L.zh, unit: '%', raw: v, cells: v });
      });
    }
    if (F.mel && secs.some(function (s) { return s.arr && s.arr.lead; })) {
      var mv = secs.map(function (s) { var L = s.arr && s.arr.lead; return L && isNum(L.voiced) ? r2(clamp(L.voiced, 0, 1)) : 0; });
      grid.rows.push({ id: 'melody', zh: '主旋律', unit: '%', raw: mv, cells: mv });
    }

    var bars = F.bpm && !struct.free;
    var chordsOk = F.bpm && !F.atonal && !F.details.loop;
    secs.forEach(function (s, i) {
      var prev = secs[i - 1], parts = [], bd = bandsOf(s), pb = prev ? bandsOf(prev) : null;
      if (F.drums) {
        if (!drumOn(s)) parts.push(prev && drumOn(prev) ? '鼓撤掉' : '没有鼓');
        else {
          var pn = F.hasPattern && s.pattern ? patternName(s.pattern) + (DIV_ZH[hatDivOf(s.pattern)] ? '，踩镲' + (offHatsOf(s.pattern) ? '在反拍' : DIV_ZH[hatDivOf(s.pattern)]) : '') : '鼓在';
          parts.push((prev && !drumOn(prev) ? '鼓进来：' : '') + pn);
        }
      }
      if (!F.quiet) {
        var dl = prev ? s.loud - prev.loud : 0;
        parts.push('响度 ' + signed(s.loud) + ' dB' + (prev && Math.abs(dl) >= 3 ? '（比上一段' + (dl > 0 ? '响 ' : '轻 ') + n1(Math.abs(dl)) + ' dB）' : ''));
        if (s.slope >= 3) parts.push('段内一路抬 ' + n1(s.slope) + ' dB');
        else if (s.slope <= -6) parts.push('段内往下掉 ' + n1(-s.slope) + ' dB');
      }
      if (!F.quiet && !F.noise) {
        if (bd.lo <= -15) parts.push(prev && pb.lo > -6 ? '低频撤掉' : '几乎没有低频');
        else if (prev && pb.lo <= -15 && bd.lo > -6) parts.push('低频进来');
        if (prev && bd.hi - pb.hi >= 6) parts.push('高频亮了 ' + n1(bd.hi - pb.hi) + ' dB');
        else if (prev && bd.hi - pb.hi <= -6) parts.push('高频暗了 ' + n1(pb.hi - bd.hi) + ' dB');
      }
      if (s.perc != null && Math.abs(s.perc - F.perc) >= 0.15) parts.push('打击乐占 ' + pct(s.perc));
      if (chordsOk && steadySec(s)) {
        var pr = progression(s, s.key || F.d.key);
        if (pr && pr.chords.length >= 2) parts.push('和弦 ' + pr.chords.join('–') + (!F.tonal ? '（调不清楚，只当参考）' : pr.inKey < IN_KEY_MIN ? '（大多不在调里，只当参考）' : ''));
      }
      if (s.key && F.tonal && s.key.name !== F.d.key.name) parts.push('在 ' + keyZh(s.key));
      body.push(time(s.start) + ' ' + labels[i] + (bars ? '（' + s.bars + ' 小节）' : '') + '：' + (parts.length ? parts.join('，') : '和前一段差不多') + '。');
    });

    // 一句话：鼓什么时候进来、哪段最满、哪里抽掉
    var leadBits = [];
    var fi = -1;
    if (F.drums) for (var i = 0; i < secs.length; i++) if (drumOn(secs[i])) { fi = i; break; }
    if (fi > 0) leadBits.push('鼓在 ' + time(secs[fi].start) + ' 进来');
    var loudest = null, quietest = null;
    if (!F.quiet && secs.length > 1) {
      secs.forEach(function (s, i) { if (!loudest || s.loud > secs[loudest.i].loud) loudest = { i: i }; });
      // 最轻的那段不算前奏和尾奏：开头结尾本来就轻
      secs.forEach(function (s, i) { if (s.role === 'intro' || s.role === 'outro') return; if (!quietest || s.loud < secs[quietest.i].loud) quietest = { i: i }; });
      leadBits.push(time(secs[loudest.i].start) + ' 的' + labels[loudest.i] + '最响');
    }
    var drops = F.drums ? secs.filter(function (s, i) { return i > 0 && i < secs.length - 1 && !drumOn(s) && drumOn(secs[i - 1]); }) : [];
    if (drops.length) leadBits.push(drops.slice(0, 2).map(function (s) { return time(s.start) + ' 的' + labels[secs.indexOf(s)]; }).join('、') + (drops.length > 2 ? '等 ' + drops.length + ' 处' : '') + '抽掉鼓');
    var lead = struct.loop ? '整首一个循环，编制不变' : leadBits.length ? leadBits.join('，') : secs.length + ' 段';
    if (struct.loop) body.unshift('从头到尾没有换段，编制也没有变：下面这一段就是全部。');
    else if (struct.free) body.unshift('没有能跟住的拍子，段落只按音色和响度的变化切，时间点照实写，小节数不报。');
    stats.push(['段落', secs.length + ' 段']);
    if (F.drums) stats.push(['有鼓的段落', secs.filter(drumOn).length + ' / ' + secs.length]);
    if (loudest) stats.push(['最响', labels[loudest.i] + ' ' + signed(secs[loudest.i].loud) + ' dB']);
    if (quietest && quietest.i !== loudest.i) stats.push(['最轻', labels[quietest.i] + ' ' + signed(secs[quietest.i].loud) + ' dB']);
    return { id: 'arrangement', title: '编曲', lead: lead, body: body, stats: stats, grid: grid };
  }

  function lowBlock(F, res) {
    var d = res.d, oct = d.texture.octave, body = [], stats = [];
    var subPct = pct(F.sub);
    if (F.noise) {
      // 宽频噪声在低频也有一份能量，那不是贝斯
      return { id: 'low', title: '低频', lead: '低频也是噪声的一部分', body: ['整段接近宽频噪声：低频（20–250 Hz）里 60 Hz 以下占 ' + subPct + '，这只是噪声落在低频的那一份，不是贝斯，也谈不上长音短音。'], stats: [['超低频占比', subPct]] };
    }
    // 几乎全是打击乐（听不出音高）时，低频里没有能叫“贝斯线”的东西，只说低频
    var bass = F.atonal ? '低频' : F.drums ? '贝斯' : '低音';
    var pitched = F.atonal ? '60–250 Hz 这一段' : '能听出音高的' + bass + '音区';
    var lead = F.sub >= 0.5 ? '低频靠 60 Hz 以下的超低频撑着' : F.sub >= 0.25 ? (F.atonal ? '超低频和 60 Hz 以上的低频各占一块' : '超低频和' + bass + '各占一块') : F.drums && !F.atonal ? '贝斯在 60–250 Hz 唱主角' : '低频集中在 60–250 Hz';
    body.push('低频（20–250 Hz）里，60 Hz 以下的超低频占 ' + subPct + '。' +
      (F.sub >= 0.5 ? '这种低频在手机外放上几乎听不见，在耳机和大音箱上是胸口的压迫感。' : F.sub >= 0.25 ? '超低频有，但主力在 60 Hz 以上，小音箱上也能听到' + (F.atonal ? '低频的起伏' : bass + '线') + '。' :
        F.sub >= 0.1 ? '超低频很少，低频的能量集中在' + pitched + '。' :
          (F.sub >= 0.05 ? '超低频很少' : '超低频几乎没有') + '，低频的能量集中在' + pitched + '；这么少的超低频，长音短音也就不报了。'));
    // 超低频的“持续度”是它自己跟自己比：几乎没有超低频时，这个数只是底噪，不报
    if (F.sub >= 0.1) {
      body.push(F.sustain >= 0.6 ? '超低频的持续度 ' + pct(F.sustain) + '：长音多，低频是拖着的长音' + (F.drums ? '，不是一下一下的短促底鼓。' : '。') :
        F.sustain <= 0.35 ? '超低频的持续度只有 ' + pct(F.sustain) + '：低频是一下一下的，跟着' + (F.atonal ? '底鼓' : F.drums ? '底鼓和贝斯' : '低音声部') + '的起音走，中间是空的。' :
          '超低频的持续度 ' + pct(F.sustain) + '：长音和短音都有。');
    }
    if (F.wLow != null) body.push(F.wLow < 0.02 ? '150 Hz 以下几乎是单声道（侧声道 ' + pct(F.wLow) + '），低频收在正中间，这是俱乐部和流媒体都安全的做法。' :
      F.wLow < 0.1 ? '150 Hz 以下侧声道只占 ' + pct(F.wLow) + '，低频基本收在中间，单声道外放上损失很小。' :
        '150 Hz 以下侧声道占 ' + pct(F.wLow) + '，低频是开的，在单声道外放上会丢掉一些。');
    stats.push(['超低频占比', subPct]);
    if (F.sub >= 0.1) stats.push(['持续度', pct(F.sustain)]);
    if (oct) stats.push(['63 Hz 比 125 Hz', signed(oct[0] - oct[1]) + ' dB']);
    return { id: 'low', title: '低频', lead: lead, body: body, stats: stats };
  }

  function harmonyBlock(F, res) {
    var d = res.d, key = d.key, body = [], stats = [], progs = [];
    if (F.atonal) {
      // 没有音高可听：调、和弦、七音、调律一个都不报
      return {
        id: 'harmony', title: '和声', lead: '听不出调',
        body: [(F.noise ? '频谱平坦度 ' + n2(F.flat) + '，整段接近宽频噪声' : '打击乐成分占能量的 ' + pct(F.perc) + '，几乎没有能听出音高的声部') + '：调、和弦、和弦进行都读不出来，这里不报，提示词里也不写。'],
        stats: [['调性清晰度', n2(key.clarity)]], progressions: []
      };
    }
    // 调性不清晰：调只当参考，和弦只写名字，不标级数（级数要有可信的调做参照）
    var hedged = key.clarity < 0.5;
    var lead = keyZh(key) + (hedged ? '（只当参考）' : '');
    var kz = '调是 ' + keyZh(key) + '，调性清晰度 ' + n2(key.clarity) + '。' + (hedged ? '清晰度偏低：音高分布不集中（失真、噪声或者频繁转调），这个调只当参考，提示词里不写；下面的和弦只写名字，不标级数。' : '');
    if (key.switched) kz += '整首的音高分布更像它的关系' + (key.mode === 'minor' ? '大调' : '小调') + '（' + keyZh(key.profile) + '），但' + tonicHow(key) + '，所以读成 ' + keyZh(key) + '。';
    if (key.context) {
      var ctx = key.context;
      kz += '仅按音高分布会读成 ' + keyZh(key.profile) + '。结合重复进行后，调内三和弦覆盖从 ' +
        pct(ctx.previousFit) + ' 升到 ' + pct(ctx.chordFit) + '，调内低音从 ' + pct(ctx.previousBassFit) + ' 升到 ' + pct(ctx.bassFit) + '。';
    }
    body.push(kz);
    // 关系大小调：备选调和逐条依据
    var basisTxt = hedged ? '' : keyBasisText(key);
    if (basisTxt) body.push(basisTxt);
    // 每类段落一条和弦走向；转了调的段落按它自己的调数级数
    progs = F.details.loop ? [] : roleProgs(F).map(function (pr) { var o = Object.assign({}, pr); delete o.secIndex; return o; });
    var unsteady = progs.filter(function (pr) { return !pr.steady; });
    progs = progs.filter(function (pr) { return pr.steady; });
    progs.forEach(function (pr) {
      var who = rz(F, pr.role);
      var txt = who + '：' + pr.chords.join(' – ') + (pr.hedged ? '' : '（' + (pr.key ? '这一段在 ' + keyZh(pr.key) + '，按它数：' : '') + pr.roman.join('–') + '，简谱级数 ' + pr.degrees.join('-') + '）');
      if (pr.name) txt += '，' + nameText(pr.name);
      txt += '。这一段里原样循环了 ' + pr.repeats + ' 次。';
      // 一半以上的和弦不在调里：照实报，但说清楚这组级数靠不住（描述词、歌词框、一句话结论都不写它）
      if (!pr.hedged && pr.inKey < IN_KEY_MIN) txt += '但这几个和弦大多不在 ' + keyZh(pr.key || key) + ' 里（在调里的只占 ' + pct(pr.inKey) + '），调和和弦总有一头读偏了：上面的级数只当参考，描述词和歌词框里都不写这一组。';
      body.push(txt);
    });
    if (F.details.loop) {
      var text = producer.loopText(F.details.loop), cycle = cycleProgression(F);
      progs.push(cycle);
      body.push('跨段估计的和声骨架为 ' + text.zh + '（' + cycle.roman.join('–') + '）' + (text.bassZh ? '，' + text.bassZh : '') +
        '。' + text.why + '。这是按相同小节位置归纳的骨架，局部可能有变奏。');
    }
    if (unsteady.length) {
      body.push(unsteady.map(function (pr) { return rz(F, pr.role); }).join('、') + '的和弦没有找到稳定的循环' +
        (F.seventh >= 0.3 ? '（七和弦、九和弦这类带颜色的和声，三和弦模板对不太准）' : '（和弦可能跟着旋律在变，或者被别的声部盖住）') + '，我不硬报。');
    }
    if (!F.bpm) body.push('没有能跟住的拍子，和弦循环没法按小节数，这里不报和弦走向。');
    var mods = modulations(F);
    if (mods.length) body.push('中途转调：' + modText(F, mods) + '。');
    var sure = progs.filter(function (pr) { return pr.inKey >= IN_KEY_MIN; });
    if (sure.length && !hedged) lead += '，' + rz(F, sure[0].role) + ' ' + sure[0].degrees.join('-');
    var chg = F.bpm ? '和弦平均每小节换 ' + n2(F.chg) + ' 次' : '';
    if (hedged) body.push('七音占 ' + pct(F.seventh) + (chg ? '，' + chg : '') + '。调不清楚，和弦是按模板硬对的，这些数只当参考。');
    else body.push((F.seventh >= 0.3 ? pct(F.seventh) + ' 的和弦带七音，和声是有颜色的，不是干净的三和弦。' : F.seventh >= 0.15 ? pct(F.seventh) + ' 的和弦带七音，偶尔有一点颜色。' : '几乎全是三和弦（七音只占 ' + pct(F.seventh) + '），和声直给。') +
      (chg ? chg + (F.chg < 0.35 ? '，几乎不动，旋律和律动在扛。' : F.chg > 1.2 ? '，和声节奏很快。' : '。') : ''));
    if (Math.abs(d.tuning) >= 15) body.push('整体音高偏离标准音高 ' + (d.tuning > 0 ? '+' : '−') + n0(Math.abs(d.tuning)) + ' 音分：可能是 A=' + n0(440 * Math.pow(2, d.tuning / 1200)) + ' Hz 的调律，或者录完整体变过速' + (hedged ? '（调性不清晰，这个数只当参考）' : '') + '。');
    if (F.penta >= 0.58) body.push(pct(F.penta) + ' 的音高能量落在五声音阶上。');
    stats.push(['调', keyZh(key) + (hedged ? '（参考）' : '')]);
    if (basisTxt) stats.push(['备选调', keyZh(key.alt)]);
    stats.push(['七和弦', pct(F.seventh)]);
    if (F.bpm) stats.push(['每小节换和弦', n2(F.chg)]);
    if (Math.abs(d.tuning) >= 15) stats.push(['调律偏差', (d.tuning > 0 ? '+' : '−') + n0(Math.abs(d.tuning)) + ' 音分']);
    return { id: 'harmony', title: '和声', lead: lead, body: body, stats: stats, progressions: progs };
  }

  function soundBlock(F, res) {
    var f = res.f, d = res.d, body = [], stats = [];
    var lead = (F.quiet ? '太轻，量不出响度' : lufsStr(f.lufs) + ' LUFS') + '，' + (F.bright <= -20 ? '高频收着' : F.bright >= -11 ? '高频很亮' : '高频适中');
    if (F.quiet) body.push('整个文件太轻（低于 −70 LUFS），量不出整合响度，峰值比响度、全曲起伏这些数也就不作数。');
    // 响度低不等于没压：峰值比响度也小（8 dB 以下）、又有鼓或密集的起音，才是压过之后整体调小的。
    // 没有鼓、起音又稀的长音，峰值本来就不比平均高多少，说明不了压没压
    else {
      var sustained = !F.drums && F.onsetRate < 2;
      body.push('整合响度 ' + lufsStr(f.lufs) + ' LUFS，峰值比响度高 ' + plrStr(f.plr) + ' dB，全曲起伏 ' + n1(f.lra) + ' LU。' +
        (f.lufs >= -9 ? '这是压得很满的现代流行母带。' : f.lufs >= -14 ? '响度在流媒体的常见区间。' : f.plr >= 12 ? '母带没有往响里做，动态留着。' :
          F.noise ? '噪声本身的峰值就不比平均高多少，这个峰值比说明不了压没压。' :
            sustained ? '整体响度不高，峰值比也不大：没有鼓、起音又稀的长音本来就是这样，说明不了压没压。' :
              f.plr < 8 ? '整体响度不高，但峰值只比响度高 ' + plrStr(f.plr) + ' dB：是压过之后整体调小的。' :
                '整体响度不高，峰值比响度高 ' + plrStr(f.plr) + ' dB：可能轻压过，也可能本来就收着弹，单凭这个数分不出来。'));
    }
    var oct = d.texture.octave, hz = d.texture.octaveHz;
    if (oct && oct.length) {
      var mx = Math.max.apply(null, oct), top = hz[oct.indexOf(mx)];
      var hi4 = oct[6], mid1 = oct[4];
      body.push('倍频程能量最大的是 ' + (top >= 1000 ? top / 1000 + ' kHz' : top + ' Hz') + ' 一带；4 kHz 比 1 kHz ' + (hi4 >= mid1 ? '高 ' : '低 ') + n1(Math.abs(hi4 - mid1)) + ' dB，' + brightStr(F) + (F.bright <= -20 ? '——高频是收着的。' : F.bright >= -11 ? '——高频靠前。' : '。'));
    }
    if (F.width != null) {
      // 宽在哪一段按三个频段的数说：低频是开的就不说“低频收在中间”
      var wide = (F.wHi != null && F.wHi >= 0.25) || F.width >= 0.2;
      body.push('声场：侧声道占 ' + pct(F.width) + (d.width ? '（150 Hz 以下 ' + pct(d.width.low) + '，150 Hz–2.5 kHz ' + pct(d.width.mid) + '，2.5 kHz 以上 ' + pct(d.width.high) + '）' : '') + '。' +
        (F.width < 0.03 && (F.wHi == null || F.wHi < 0.08) ? '几乎是单声道，所有东西都挤在中间。' : !wide ? '宽度适中。' : !d.width ? '声场很宽。' :
          F.wHi >= 0.25 && F.wHi >= F.wMid && F.wLow < 0.02 ? '高频铺得很开，低频收在中间，是标准的宽声场做法。' : '声场偏宽：' + widthWhere(F) + '。'));
    }
    body.push('打击乐成分占能量的 ' + pct(F.perc) + '，' + (F.perc >= 0.6 ? '这是一首靠瞬态说话的歌。' : F.perc <= 0.2 ? (layer(F, 'pad') ? '绝大部分是长音和铺底。' : soloPiano(F) ? '绝大部分是琴音和它的余响。' : '绝大部分是长音。') : '长音和瞬态大致平衡。') +
      (F.flat >= 0.09 ? '频谱平坦度 ' + n2(F.flat) + '，噪声、失真或白噪扫频的成分不少。' : ''));
    stats.push(['整合响度', lufsStr(f.lufs) + ' LUFS']);
    if (!F.quiet) stats.push(['峰值响度比', plrStr(f.plr) + ' dB']);
    if (d.width) stats.push(['高频宽度', pct(d.width.high)]);
    else if (F.width != null) stats.push(['声场宽度', pct(F.width)]);
    stats.push(['打击乐占比', pct(F.perc)]);
    return { id: 'sound', title: '音色与混音', lead: lead, body: body, stats: stats, octave: oct ? { db: oct, hz: hz } : null };
  }

  /** 旋律与人声：主旋律的音域、音区、各段落的音区、音程、节奏、颤音滑音、音阶；人声只说你选的，量到的只读音区 */
  function melodyBlock(F, res, struct, opts) {
    var m = res.d.melody;
    if (m === undefined || m === null) return null;
    var title = '旋律与人声', M = F.mel, body = [], stats = [];
    if (F.details.mixed || (!M && F.details.phrasing)) {
      var tags = producer.sectionTags(F, opts, posName).filter(function (x) { return x.group === 'melody'; });
      return { id: 'melody', title: title, lead: '按段落比较主线', body: [F.details.mixed ? '前景旋律在不同声部间切换。只比较分段音型，不以整首音域判定声部。' : '全曲音域不够稳定。按段落比较中置谐波的相对变化，乐器也可能混入。'].concat(tags.map(function (t) { return t.zh + '。' + t.why + '。'; })),
        stats: [['有旋律的时间', pct(m.voiced || 0)]], range: null };
    }
    if (!M) {
      var why = F.atonal ? '几乎听不出音高（' + (F.noise ? '整段是宽频噪声' : '打击乐占能量的 ' + pct(F.perc)) + '）' : '有旋律的时间只占 ' + pct(m.voiced || 0) + '，或者一直在几个声部之间跳';
      body.push('没有找到一条稳定的主旋律：' + why + '。音域、音区、乐句都不报，描述词里也不写旋律。' + (opts.vocal && opts.vocal !== 'instrumental' ? '人声标签用的是你选的' + VOCALS[opts.vocal].zh + '。' : ''));
      return { id: 'melody', title: title, lead: '没有稳定的主旋律', body: body, stats: [['有旋律的时间', pct(m.voiced || 0)]], range: null };
    }
    var R = F.line || lineRole(F, opts), sane = R.sane, reg = register(M.median), vl = R.vl, W = melWhy(M), vt = R.vt;
    var asVoice = R.kind === 'voice', vz = R.chosen ? VOCALS[opts.vocal].zh : '';
    var lead = sane ? '主旋律 ' + noteName(M.lo, 1) + '–' + noteName(M.hi, 1) + '，中位 ' + noteName(M.median, 1) + '（' + reg.zh + '）' : '主旋律围绕 ' + noteName(M.median, 1) + '（' + reg.zh + '）';
    body.push('按时值取 5% 和 95% 分位，主旋律从 ' + noteName(M.lo, 1) + ' 到 ' + noteName(M.hi, 1) + '，跨 ' + M.span + ' 个半音，中位 ' + noteName(M.median, 1) + '，落在' + reg.zh +
      '（音区只按中位音高分：' + registerRule() + '，不分男女）。' +
      (sane ? '' : '跨度超过两个八度，一个人唱不了、一件乐器也很少这样走，多半混进了别的声部或八度读错：只有中位可信，音域、声部、音程、乐句都不写进描述词。'));
    var typeRule = voiceRule();
    if (asVoice && vt) body.push('你选了' + vz + '：中位加上音域读成' + vt.zh + '，音域 ' + noteName(M.lo, 1) + '–' + noteName(M.hi, 1) + ' 落在' + vt.zh + '的 ' + voiceSpan(vt, 1) + ' 里（上下放宽 2 个半音）。这只是音区，不是音色。' + typeRule);
    else if (asVoice) body.push('你选了男女对唱：两个声部混在一条线里，只报整体音域，不分声部。');
    else if (R.kind === 'inst') body.push('你选了' + vz + '，但这条旋律' + (R.why === 'inst' ? '不像人声（像人声程度 ' + n2(vl) + '，音高太稳、几乎没有颤音和滑音）' : '的高低两头超出了人声能唱到的 C2–E6') + '，描述词里把它当器乐领奏写，带上乐器名，排在配器和鼓后面，尽量不挨着人声，免得被当成歌手的音域。');
    else if (R.kind === 'unsure') body.push('你选了' + vz + '，' + (R.why === 'wide' ? '但这条线的读数混进了别的声部' : R.why === 'unsure' ? '但这条线像人声的程度只有 ' + n2(vl) + '，介于人声和乐器之间' : '这条线也像人声（' + n2(vl) + '），但音域 ' + noteName(M.lo, 1) + '–' + noteName(M.hi, 1) + ' 和' + vz + '的哪个声部都对不上') + '：描述词里不写它的音域、声部和最高音' + (R.why === 'type' ? '，唱法照写。' + typeRule : '。'));
    else {
      // 和人声提示（vocalHint）同一个判断：按“选了人声、不分男女”过一遍 lineRole，门槛不再另起一套
      var guess = lineRole(F, { vocal: 'duet' }).kind;
      var verdict = guess === 'voice' ? '像人声' : guess === 'unsure' ? '可能是人声，也可能是乐器' : '更像乐器';
      body.push('像人声的程度 ' + n2(vl) + '（看颤音、滑音、乐句长度和音区）：' + verdict + '。男声还是女声听不出，人声请在上面自己选；没选之前描述词只说“主旋律”。');
    }
    if (!sane) body.push('下面这些读数来自同一条混了别的声部的线，只作参考，不写进描述词。');
    var hw = hookWord(F.primary), hz = hw === 'drop' ? 'Drop' : '副歌';
    var vL = F.bpm ? roleLead(F, 'verse') : null, cL = F.bpm ? roleLead(F, 'chorus') : null;
    if (vL && cL && sane) {
      var up = cL.median - vL.median;
      body.push('主歌旋律中位 ' + noteName(vL.median, 1) + (vL.hi != null ? '、上沿 ' + noteName(vL.hi, 1) : '') + '；' + hz + '中位 ' + noteName(cL.median, 1) + (cL.hi != null ? '、上沿 ' + noteName(cL.hi, 1) : '') + '。' +
        (up >= 11 ? hz + '整体抬高了一个八度左右。' : up >= 3 ? hz + '比主歌高 ' + n0(up) + ' 个半音，是“主歌压低、' + hz + '抬高”的写法。' : up <= -3 ? hz + '反而比主歌低 ' + n0(-up) + ' 个半音。' : '两段在同一个音区，' + hz + '的推进不靠音高。'));
      var eg = edgeNote(F, M, [{ r: ['verse', 'verse', '主歌'], L: vL }, { r: ['chorus', hw, hz], L: cL }], asVoice && !!vt);
      if (eg) body.push(eg.zh);
    }
    if (M.peak && isNum(M.peak.midi) && sane && M.peak.midi <= M.hi + 3) body.push('最高的长音是' + peakWhere(F, struct, M.peak).zh + '的 ' + noteName(M.peak.midi, 1) + '。');
    body.push('音程：' + pct(M.stepwise) + ' 是全音以内的级进，' + pct(M.leap) + ' 是四度以上的跳进' + (M.bigLeap ? '（常见的大跳 ' + M.bigLeap + ' 个半音）' : '') + '——' +
      (M.stepwise >= 0.62 ? '以级进为主，好唱、顺。' : M.leap >= 0.45 && M.stepwise <= 0.35 ? '大跳多，旋律线起伏大。' : '级进和跳进都有。'));
    if (M.offbeat != null && F.bpm && !F.free && !F.changing) {
      body.push('节奏：' + pct(M.offbeat) + ' 的音不在拍头上起，' + pct(M.anticip || 0) + ' 提前半拍或一个十六分抢进来' +
        (M.offbeat >= 0.65 && M.anticip >= 0.15 ? '——切分很多。' : M.anticip >= 0.3 ? '——常常抢拍。' : M.offbeat <= 0.35 ? '——基本踩在拍上。' : '。') +
        '有旋律时每秒 ' + n1(M.density) + ' 个音，乐句中位 ' + n1(M.phrase) + ' 秒' + (M.phraseBars ? '（约 ' + n1(M.phraseBars) + ' 小节）' : '') + '。');
    } else body.push('有旋律时每秒 ' + n1(M.density) + ' 个音，乐句中位 ' + n1(M.phrase) + ' 秒。拍子' + (F.bpm ? '是自由的' : '跟不住') + '，音落在拍上还是拍外不报。');
    var CZ = { arch: '先升后降（拱形）', valley: '先降后升', rising: '往上走', falling: '往下走' };
    if (CZ[M.contour]) body.push('把所有乐句叠起来看，平均走向是' + CZ[M.contour] + '：这只是平均，单个乐句可能不一样。');
    body.push((asVoice || R.why === 'type' ? '唱法' : '奏法') + '：' + W.vib + '；' + W.glide + '；' + W.steady + '。');
    var sc = M.scale;
    if (sc && F.tonal) body.push('音阶：' + pct(sc.inKey) + ' 的时值在 ' + keyZh(F.d.key) + ' 里，' + pct(sc.penta) + ' 落在五声音阶上（随便一条调内旋律大约七成落在五声上，九成以上才算五声旋律）' + (sc.blue >= 0.05 && F.mode === 'major' ? '，' + pct(sc.blue) + ' 落在 ♭3、♭5、♭7 上' : '') + '。');
    if (M.repeat >= 0.15) body.push(pct(M.repeat) + ' 的乐句在别处以同样的音程和节奏再出现：有一个反复出现的旋律动机。');
    stats.push(['音域', sane ? noteName(M.lo, 1) + '–' + noteName(M.hi, 1) : '读数混了别的声部']);
    stats.push(['中位', noteName(M.median, 1)]);
    stats.push(['音区', reg.zh]);
    stats.push(['级进', pct(M.stepwise)]);
    stats.push(['颤音', pct((M.vibrato || {}).share || 0)]);
    stats.push(['像人声', n2(vl)]);
    var labels = gridLabels(F, struct);
    // notes：这首歌的音名拼法（C 到 B 十二个，带 ♯ 或 ♭），音域图的刻度照它写，和文字里的音名一致
    var range = sane ? {
      lo: M.lo, hi: M.hi, notes: SPELL.slice(), flat: SPELL === FLAT,
      sections: F.secs.map(function (s, i) {
        var L = s.arr && s.arr.lead, ok = L && L.voiced >= 0.1 && isNum(L.lo) && isNum(L.hi);
        return { label: labels[i], lo: ok ? L.lo : null, hi: ok ? L.hi : null, median: ok && isNum(L.median) ? L.median : null };
      })
    } : null;
    return { id: 'melody', title: title, lead: lead, body: body, stats: stats, range: range };
  }

  /** 配器：timbre 报出来的乐器家族（带置信度和依据）、贝斯类型、打击乐细节，再说清楚哪些没检查 */
  function instrumentsBlock(F, res) {
    var I = res.d.instruments;
    if (!I) return null;
    var body = [], stats = [];
    var weak = (I.layers || []).filter(function (L) { return L && L.conf > 0.2 && L.conf < LAYER_SOFT; });
    if (F.noise) {
      return { id: 'instruments', title: '配器', lead: '整段是噪声，认不出乐器', body: ['整段接近宽频噪声，乐器家族、贝斯类型都无从谈起，描述词里一个乐器都不写。'], stats: [] };
    }
    F.layers.forEach(function (L) {
      body.push(L.zh + '（置信度 ' + n2(L.conf) + (L.sure ? '' : '，不算高，描述词里用含糊的说法') + '）：' + L.why + '。');
    });
    if (weak.length) body.push('还有' + weak.map(function (L) { return (L.zh || L.id) + '（' + n2(L.conf) + '）'; }).join('、') + '的迹象，但置信度不到 0.45，不写进描述词。');
    // 合成器主音是从主旋律的音高稳定度、颤音认的：那条线混进了别的声部，这一条也不算数（features 里已经拿掉）
    var mixedLead = mixedLine(res.d.melody) ? (I.layers || []).filter(function (L) { return L && L.id === 'synth_lead' && L.conf >= LAYER_SOFT; })[0] : null;
    if (mixedLead) body.push(((mixedLead.conf >= LAYER_SURE ? mixedLead.zh : mixedLead.zhSoft) || mixedLead.zh || mixedLead.id) + '（置信度 ' + n2(mixedLead.conf) + '）是按主旋律的音高稳定度和颤音认的，但量到的主旋律跨 ' + spanOf(res.d.melody) + ' 个半音，混进了别的声部，这几个读数不可信，所以不写进描述词。');
    var B = I.bass, kindOk = B && B.kind !== 'none' && B.conf >= LAYER_SURE && !(B.kind === 'plucked' && !F.drums);
    if (B && B.kind && B.kind !== 'none') {
      body.push('低音线：' + respell(B.why) + '（置信度 ' + n2(B.conf) + '）。' +
        (kindOk ? '' : B.kind === 'plucked' && !F.drums && B.conf >= LAYER_SURE ? '没有鼓组时低音区常是键盘、手风琴或大提琴的左手，衰减的包络分不开，“拨弦感”不写进描述词。' : '置信度不到 0.65，贝斯类型不写进描述词。') +
        (B.roots != null ? pct(B.roots) + ' 的时间落在和弦根音上' + (B.walking >= 0.5 ? '，' + pct(B.walking) + ' 的拍子上按级进走动，是行走低音' : B.pedal ? '，和弦在换、低音一直按着同一个音' : '') + '。' : ''));
    } else if (B && B.why) body.push('低音线：' + respell(B.why) + '。');
    var P = I.perc;
    if (P && F.drums) {
      var w = P.why || {}, ps = P.perSection || [];
      // 拍手那一条决定了描述词说“拍手”还是“军鼓（或拍手）”，总是交代；滚奏、镲、加花只在量到时说
      if (w.clap) body.push((P.clap >= 0.7 ? '拍手：' : '2、4 拍那一下是拍手还是军鼓：') + w.clap + '。');
      if (P.rolls && w.rolls) body.push('踩镲滚奏：' + w.rolls + '。');
      if (ps.some(function (x) { return x.crashIn; }) && w.crash) body.push('段落开头的镲：' + w.crash + '。');
      if (ps.some(function (x) { return x.fillOut; }) && w.fills) body.push('段落之间的加花：' + w.fills + '。');
    }
    body.push('只检查钢琴、失真吉他、Pad、合成器主音这四类，再加贝斯类型和几种打击乐细节；原声吉他、电钢、弦乐、铜管、木管、萨克斯这些家族认不出，就不写。乐器是从起音、衰减、泛音推断的，可能认错。');
    var lead = F.layers.length || kindOk ? F.layers.map(function (L) { return L.zh; }).concat(kindOk ? [B.zh] : []).join('、') : '没有认出有把握的乐器家族';
    var chip = F.details.dance.chip;
    if (chip) {
      lead = (F.layers.length || kindOk ? lead + '、' : '') + '8-bit 风格的方波合成音';
      body.unshift(chip.why + '。8-bit 描述的是听感，无法确认音源的实际位深。');
    }
    stats.push(['乐器家族', F.layers.length + (chip && !layer(F, 'synth_lead') ? 1 : 0) + ' 类']);
    if (B && B.kind && B.kind !== 'none') stats.push(['贝斯', kindOk ? B.zh : '类型不确定']);
    if (P && F.drums && P.clap != null) stats.push(['拍手得分', n2(P.clap)]);
    return { id: 'instruments', title: '配器', lead: lead, body: body, stats: stats };
  }

  /** 空间与效果：混响、回声、分声部的声场、底噪和 lo-fi、开头和结尾、上扬音效和骤停 */
  function spaceBlockOf(F, res) {
    var S = res.d.space;
    if (!S) return null;
    var body = [], stats = [], leadBits = [];
    var RZ = { dry: '几乎是干声', room: '短的房间混响', plate: '板式长度的混响', hall: '大厅式的长混响', huge: '超大空间的混响' };
    var R = S.reverb, rw = reverbWords(R);
    if (R) {
      if (R.why) body.push('混响：' + R.why + '。');
      // 读数只是下限时不说“短的”，只说至少有多长
      var revZh = rw && rw.floor ? '至少是' + { room: '房间级', plate: '板式长度' }[R.class] + '的混响' : R.class && RZ[R.class] ? RZ[R.class] : null;
      leadBits.push(revZh || '混响类型不下结论');
      if (isNum(R.rt)) stats.push(['混响衰减', (rw && rw.floor ? '≥ ' : '') + n2(R.rt) + ' 秒']);
      stats.push(['混响类型', revZh || '不下结论']);
    }
    if (S.echo && S.echo.beats > 0) { var ec = echoName(S.echo.beats); body.push('回声：' + (S.echo.why || '隔 ' + n2(S.echo.beats) + ' 拍再出现一次') + '——' + ec[2] + '。'); leadBits.push(ec[2]); }
    var W = S.width;
    if (W && (isNum(W.harm) || isNum(W.perc))) {
      body.push('分声部的声场：' + [isNum(W.harm) ? '持续音为主的瞬间侧声道占 ' + pct(W.harm) : '', isNum(W.perc) ? percWidthZh(F) + pct(W.perc) : ''].filter(Boolean).join('，') +
        (isNum(W.harm) && isNum(W.perc) && W.harm >= 0.2 && W.perc <= 0.06 ? '：和声铺开、鼓收在中间。' : '。'));
    }
    var N = S.noise;
    if (N && !F.noise) {
      if (N.why) body.push('底噪和顶端：' + N.why + '。');
      if (N.lofi) leadBits.push('lo-fi 截顶');
      if (isNum(N.hiss)) stats.push(['底噪', '中位电平下 ' + n0(-N.hiss) + ' dB']);
    }
    var I = S.intro, E = S.ending;
    if (I && I.why) body.push('开头：' + I.why + '。');
    if (E && E.why) body.push('结尾：' + E.why + '。');
    var EZ = { fade: '淡出收尾', ringout: '让余音收尾', cold: '硬收尾', loop: '停在循环中间' };
    if (E && E.fastStop) EZ.ringout = '齐收后留短余响';
    if (E && E.shortTail) EZ.ringout = '末音后留短余响';
    if (E && EZ[E.kind]) { leadBits.push(EZ[E.kind]); stats.push(['结尾', EZ[E.kind] + (E.kind === 'fade' || E.kind === 'ringout' ? ' ' + n1(E.shortTail ? E.tailSec : E.sec) + ' 秒' : '')]); }
    var secs = F.secs, rs = S.risers || [], gs = S.gaps || [];
    var secName = function (k) { var x = secs[k]; return x ? (x.role === 'chorus' ? hzOf(F) : rz(F, x.role)) : '下一段'; };
    if (rs.length) body.push('上扬音效：' + rs.map(function (r) { return time(r.t0) + ' 起 ' + r.bars + ' 小节，高频一路抬 ' + n0(r.rise) + ' dB，接' + secName(r.section); }).join('；') + '。');
    if (gs.length) body.push('骤停：' + gs.map(function (g) { return time(g.t) + ' 整体电平骤降 ' + n0(g.depth) + ' dB、停 ' + n2(g.dur) + ' 秒，接' + secName(g.before); }).join('；') + '。');
    if (rs.length) stats.push(['上扬音效', rs.length + ' 处']);
    if (gs.length) stats.push(['骤停', gs.length + ' 处']);
    if (!rs.length && !gs.length && !F.quiet) body.push('段落交界没有量到上扬音效或骤停。');
    return { id: 'space', title: '空间与效果', lead: leadBits.length ? leadBits.join('，') : '没有量到明显的空间处理', body: body, stats: stats };
  }

  function genreBlock(F, G) {
    var p = G[0], body = [];
    body.push('我把它归到' + p.zh + '。依据：' + (p.why.length ? p.why.join('；') : '没有强烈指向任何一种曲风，这是最接近的') + '。');
    // 噪声不是一种歌：别的曲风的“也像”在这里没有意义
    var alts = p.id === 'noise' ? [] : G.slice(1).filter(function (g) { return g.score >= 0.35; }).slice(0, 2);
    alts.forEach(function (g) {
      body.push('它也有一点' + g.zh + '的样子：' + (g.why.slice(0, 2).join('；') || '部分条件吻合') + (g.miss.length ? '。但' + g.miss.slice(0, 2).join('；') + '。' : '。'));
    });
    var conf = p.score >= 0.7 ? '高' : p.score >= 0.5 ? '中' : '低';
    if (conf === '低') body.push('这首歌的测量没有强烈指向任何一种标准曲风，上面的判断把握不大，写提示词时可以换成你自己认定的曲风，其余描述词照用。');
    return { id: 'genre', title: '曲风判断', lead: p.zh, body: body, stats: [['把握', conf + '（' + Math.round(p.score * 100) + ' 分）']].concat(alts.map(function (g) { return ['也像', g.zh]; })) };
  }

  function limitsBlock(F, res, opts) {
    var body = [];
    var m = res.d;
    var measured = ['速度、拍号、鼓型', '调与和弦', '段落和能量'];
    if (m.melody) measured.push('主旋律（音域、音区、音程、节奏、颤音和滑音）');
    if (m.instruments) measured.push('几类乐器家族、贝斯类型和几种打击乐细节（从声学特征推断，可能认错）');
    if (m.space) measured.push('混响长短、底噪、开头结尾的处理、上扬音效和骤停');
    body.push('量得到的：' + measured.join('；') + '。');
    body.push('听不出的：唱的什么词、什么语言；谁在唱、男声还是女声（人声提示只读音区）；乐器的具体型号、品牌、采样，以及原声吉他、弦乐、铜管这些没检查的家族；用了哪些插件和效果器。这些都不会自动填入。人声、语言和听感细节可在上方确认。');
    var hedges = [];
    if (F.changing) hedges.push('速度（中途从 ' + n0(F.changing[0]) + ' 变到 ' + n0(F.changing[1]) + ' BPM）');
    else if (!res.d.tempo.reliable) hedges.push('速度（律动稳定度 ' + n2(res.f.pulse) + '）');
    if (F.atonal) hedges.push('调（几乎没有能听出音高的声部）');
    else if (res.d.key.clarity < 0.6) hedges.push('调（清晰度 ' + n2(res.d.key.clarity) + '）');
    var steady = F.secs.some(function (s) { return (s.chordRepeats || 0) >= 2 && (s.chordCover || 0) >= 0.5; });
    if (!F.atonal && !steady && !F.details.loop) hedges.push('和弦走向（' + (F.bpm ? '没有找到稳定循环的和弦' : '没有拍子网格可数') + '）');
    if (F.mel && F.mel.span > SPAN_SANE) hedges.push('主旋律的音域（跨 ' + F.mel.span + ' 个半音，混进了别的声部）');
    var soft = F.layers.filter(function (L) { return !L.sure; });
    if (soft.length) hedges.push('乐器家族（' + soft.map(function (L) { return L.zh; }).join('、') + '的置信度不到 0.65）');
    if (m.space && m.space.reverb && !m.space.reverb.class) hedges.push('混响类型（衰减读数不够一致）');
    else if (m.space && reverbWords(m.space.reverb) && reverbWords(m.space.reverb).floor) hedges.push('混响长短（尾巴总被下一个音盖住，只读到下限）');
    if (hedges.length) body.push('这首歌里把握不大的：' + hedges.join('、') + '。');
    body.push('这些都是从音频里估出来的，生成工具也只把 BPM、调和这些描述当作大致方向。音频只在你的浏览器里分析，没有上传到任何地方。');
    return { id: 'limits', title: '听不出的', lead: '歌词、谁在唱、乐器型号不在测量范围里', body: body, stats: [] };
  }

  function quickTake(F, G, res, struct) {
    var p = G[0], d = res.d, parts = [], ch = F.changing;
    // 不在字里硬塞空格：中英文之间的空格交给 zhSpace
    var tw = tempoWords(F), tempo = tw ? tw.quick : '没有固定拍子';
    // 调只在提示词也写它的时候才说（清晰度够、并且有音高）
    if (F.details.dance.edmPop && p.id === 'dancepop') parts.push(p.zh + '，' + tempo + '，' + keyZh(d.key) + '。');
    else parts.push('一首' + tempo + '的' + (F.tonal ? keyZh(d.key) : '') + p.zh.replace(/（.*$/, '') + '。');
    parts.push(grooveSentence(F, p).zh);
    if (F.details.dance.returns.length) parts.push('前奏的 8-bit 风格合成器短句在' + hzOf(F) + '重现。');
    if (F.lift != null && F.lift >= 2) {
      var v = F.secs.filter(function (s) { return s.role === 'verse' && s.pattern; })[0], c = F.secs.filter(function (s) { return s.role === 'chorus' && s.pattern; })[0];
      var qh = hzOf(F);
      parts.push(qh + '比主歌响 ' + n1(F.lift) + ' dB' + (F.drums && v && c && c.pattern.fourOnFloor && !v.pattern.fourOnFloor && !c.pattern.dembow && !v.pattern.dembow ? '，' + qh + '的底鼓换成了四踩' : '') + '。');
    } else if (struct.loop) parts.push('从头到尾一个循环，不换段。');
    var mods = modulations(F);
    if (mods.length) parts.push('中途转调：' + modText(F, mods) + '。');
    // 一句话结论只说站得住的和弦进行：调不清楚时只写名字；一半以上不在调里的那组不写
    var h = F.bpm ? harmonyBlock(F, res).progressions.filter(function (pr) { return pr.hedged || pr.inKey >= IN_KEY_MIN; })[0] : null;
    if (F.details.loop) parts.push('跨段和声骨架是 ' + F.details.loop.chords.join('–') + '。');
    else if (h && h.steady) {
      if (h.hedged) parts.push(rz(F, h.role) + '和弦 ' + h.chords.join('–') + '。');
      else {
        // 进行的名字本身带括号（王道进行（4536）），这里只留名字，免得括号套括号
        var notes = [h.key ? '按 ' + keyZh(h.key) + ' 数' : '', h.name && !h.name.part ? h.name.name.replace(/（.*）$/, '') + (h.name.exact ? '' : '的轮换') : ''].filter(Boolean);
        parts.push(rz(F, h.role) + '和弦 ' + h.degrees.join('-') + (notes.length ? '（' + notes.join('，') + '）' : '') + '。');
      }
    }
    return parts.join('');
  }

  // ---------- 中英文之间留空格（和页面其他文案一致） ----------

  function zhSpace(str) {
    if (typeof str !== 'string') return str;
    return str.replace(/([\u4e00-\u9fa5])([A-Za-z0-9≈♯♭])/g, '$1 $2').replace(/([A-Za-z0-9%♯♭])([\u4e00-\u9fa5])/g, '$1 $2')
      .replace(/([，。；：、！？）])[ \t]+/g, '$1').replace(/[ \t]+([，。；：、！？（])/g, '$1')
      .replace(/([\u4e00-\u9fa5])[ \t]+(?=[\u4e00-\u9fa5])/g, '$1');
  }
  function spaceBlock(b) {
    b.lead = zhSpace(b.lead);
    b.body = b.body.map(zhSpace);
    b.stats = b.stats.map(function (st) { return [zhSpace(st[0]), zhSpace(st[1])]; });
    return b;
  }

  // ---------- 主入口 ----------

  /**
   * @param {{f:object, d:object}} res listen.deepListen 的结果
   * @param {{vocal?: 'female'|'male'|'duet'|'instrumental', voiceProfile?: Object}} [opts] 人声由用户确认。
   *   voiceProfile：你在人声画像里的选择 {项目 id: 取值}，项目和取值见 VOICE_PROFILE（vocalprofile.js 的 SCHEMA）；没动过的项目按自动测量。
   *   旧版的 voiceDetails（五个单选）仍然认，会换算成画像里的对应项。
   */
  function write(res, opts) {
    // 音名、和弦名、调名在这一首歌里只用一套拼法（按调号选升号或降号），写完还原
    SPELL = spellOf(res && res.d && res.d.key);
    try { return writeSpelled(res, opts); } finally { SPELL = NOTE; }
  }
  function writeSpelled(res, opts) {
    opts = opts || {};
    // 不认识的人声选项（空串、'none'、拼错的值）一律当作“不写人声”
    if (opts.vocal && !Object.prototype.hasOwnProperty.call(VOCALS, opts.vocal)) { opts = Object.assign({}, opts); delete opts.vocal; }
    var F = features(res);
    var G = scoreGenres(F);
    var primary = G[0];
    F.primary = primary;
    // 曲风依据是各曲风各自写的（主歌 / 副歌分得清、副歌比主歌响…）：主曲风定成舞曲以后，全篇都把副歌叫 Drop，依据里也跟着改
    if (edmFamily(primary)) G.forEach(function (g) { g.why = g.why.map(hookDrop); g.miss = g.miss.map(hookDrop); });
    // 量到的主旋律和选的人声是什么关系：描述词、歌词框、完整描述、旋律块都按这一个判断
    F.line = lineRole(F, opts);
    var mood = moodTags(F, primary);
    var struct = structure(F, primary);
    var vocal = opts.vocal && VOCALS[opts.vocal] ? VOCALS[opts.vocal] : null;
    // 候选描述词：生成的先后就是同一个位置里的先后
    var items = [];
    items.push({ en: primary.en, zh: primary.zh, why: primary.why.join('；') || '最接近的曲风', group: 'genre', slot: 'genre', pri: 100, short: true });
    var second = secondGenre(G);
    if (second) items.push({ en: second.en, zh: second.zh, why: second.why.join('；'), group: 'genre', slot: 'genre', pri: 66, short: true });
    var tTag = tempoTag(F);
    if (tTag) items.push({ en: tTag.en, zh: tTag.zh, why: tTag.why, group: 'tempo', slot: 'tempo', pri: 95, short: true, isTempo: true });
    var rhythm = rhythmTags(F, primary), feel = tempoFeelTags(F);
    // 速度那一格：BPM → 拍号 → 半速 / 摇摆 / 平直 → 速度浮动
    items = items.concat(feel.filter(function (x) { return x.en === '3/4 time'; }), rhythm.filter(function (x) { return x.slot === 'tempo'; }), feel.filter(function (x) { return x.en !== '3/4 time'; }));
    var kTag = keyTag(F);
    if (kTag) items.push({ en: kTag.en, zh: kTag.zh, why: kTag.why, group: 'key', slot: 'harmony', pri: 90, short: true, isKey: true });
    items = items.concat(harmonyTags(F, struct, primary), mood.tags);
    if (vocal) items.push({ en: vocal.en, zh: vocal.zh, why: '你选的（人声不在测量范围里）', group: 'vocal', slot: 'vocal', pri: 92, short: true, user: true });
    // 同一个位置里的先后：旋律 → 乐器家族 → 低频 → 鼓型 → 打击乐细节 → 器乐领奏线（选了人声、主旋律却是乐器时，见 SLOTS）→ 编曲 → 母带 / 音色 / 声场 → 空间与效果
    items = items.concat(producer.sectionTags(F, opts, posName));
    var mel = melodyTags(F, opts, primary);
    items = items.concat(mel.filter(function (x) { return !x.lead; }), instrumentTags(F, primary), soundTags(F, primary), mel.filter(function (x) { return x.lead; }),
      rhythm.filter(function (x) { return x.slot !== 'tempo'; }), percTags(F), arrangeTags(F, struct, primary), spaceTags(F));

    // 候选描述词先落成结构化的结论（每条带证据的时间、测量值、置信度），提示词只从这份数据生成：
    // 情绪词和泛化的混音形容词在这一步拿掉，分轨分析的结论在这一步加进来，低置信度的结论不进任何提示词
    F.drumEntry = drumEntry(F);
    var E = evidence.build({
      res: res, F: F, items: items, groove: grooveSentence(F, primary), opts: opts, keyEn: F.d.key ? ascii(keyEn(F.d.key)) : 'the key',
      note: function (m) { return noteName(m); }, noteZh: function (m) { return noteName(m, 1); },
      roleEn: function (role) { return roleEn(role, primary); }, roleZh: function (role) { return rz(F, role); },
      names: gridNames(F, struct), spell: SPELL.slice(), flat: SPELL === FLAT, core: coreClaims(F), voiceTypeOf: voiceType
    });
    // 歌词框的段落标签：画像里分得出段落的选择（主歌 / 副歌的唱法、力度、叠唱，和声出现的段落）写到对应的段上
    if (E.profile) applyVocalHints(struct, vocalprofile.lyricHints(E.profile));
    var prompts = buildPrompts(F, G, evidence.itemsOf(E), struct, opts);
    var style = prompts._style;
    delete prompts._style;
    prompts.producer = evidence.describe(E, style);
    prompts.producer.zh = zhSpace(prompts.producer.zh);
    prompts.brief = buildBrief(F, G, struct, style, res, opts, vocal, E);
    // 依据表就是 Style 本身（按 Style 的顺序），升华版自己加的几条排在最后
    var clean = function (t) { var o = { en: t.en, zh: t.zh, why: t.why, group: t.group }; if (t.user) o.user = true; if (t.lead) o.lead = true; if (t.fid) o.fid = t.fid; if (t.profile) { o.profile = t.profile.field; o.core = !!t.profile.core; } return o; };
    var tags = style.map(clean);
    if (prompts.elevate) {
      prompts.elevate.items.forEach(function (t) { if (t.group === 'elevate') tags.push(clean(t)); });
      delete prompts.elevate.items;
    }
    var blocks = [
      tempoBlock(F, res), drumsBlock(F, res), formBlock(F, res, struct), arrangementBlock(F, res, struct), lowBlock(F, res),
      harmonyBlock(F, res), melodyBlock(F, res, struct, opts), instrumentsBlock(F, res), soundBlock(F, res), spaceBlockOf(F, res), genreBlock(F, G), limitsBlock(F, res, opts)
    ].filter(Boolean);
    // 人声、配器两块换成证据数据里的结论，最前面加一块说明这次有没有分轨、分得怎么样
    blocks = evidence.blocks(blocks, E);
    tags.forEach(function (t) { t.zh = zhSpace(t.zh); t.why = zhSpace(t.why); });
    ['zh', 'shortZh'].forEach(function (k) { prompts.suno[k] = zhSpace(prompts.suno[k]); });
    prompts.udio.zh = zhSpace(prompts.udio.zh); prompts.musicful.zh = zhSpace(prompts.musicful.zh);
    if (prompts.elevate) {
      prompts.elevate.zh = zhSpace(prompts.elevate.zh);
      prompts.elevate.changes.forEach(function (c) { c.zh = zhSpace(c.zh); c.why = zhSpace(c.why); });
    }
    struct.list.forEach(function (x) { if (x.descZh) x.descZh = zhSpace(x.descZh); });
    blocks.forEach(spaceBlock);
    // 人声画像：界面照这份数据画（类目、每一项的取值、来源、置信度、数值说明、矛盾提示）；没生效（没选人声、也没有人声轨）是 null
    var profile = E.profile ? vocalprofile.view(E.profile, function (m) { return noteName(m, 1); }) : null;
    if (profile) {
      profile.categories.forEach(function (c) { c.fields.forEach(function (f) { f.status = zhSpace(f.status); }); });
      profile.warnings.forEach(function (x) { x.zh = zhSpace(x.zh); });
      profile.rows.forEach(function (r) { r.zh = zhSpace(r.zh); r.detail = zhSpace(r.detail); });
      profile.inStyle = style.filter(function (t) { return t.profile; }).map(function (t) { return t.profile.field; });
      profile.preset = vocalprofile.toPreset(profile.suggestedName, E.profile);
    }
    var dr = blocks.filter(function (b) { return b.id === 'drums'; })[0];
    if (dr && dr.summary) dr.summary = zhSpace(dr.summary);
    return {
      genre: { primary: primary, ranked: G },
      energy: mood.energy,
      tags: tags,
      prompts: prompts,
      structure: struct,
      blocks: blocks,
      quick: zhSpace(quickTake(F, G, res, struct)),
      vocalHint: evidence.vocalHint(E) || vocalHint(F),
      profile: profile,
      // 结构化的证据数据：依据表、置信度标注都读它。mode = 'stems'（分轨成功）或 'mix'（整曲，降级）
      findings: evidence.rows(E).map(function (r) { r.claim = zhSpace(r.claim); r.tagZh = zhSpace(r.tagZh); r.detail = zhSpace(r.detail); r.caveats = r.caveats.map(zhSpace); r.evidence.forEach(function (e) { e.zh = zhSpace(e.zh); }); return r; }),
      evidence: { mode: E.mode, notes: E.notes.map(zhSpace), notesEn: E.notesEn.slice(), quality: E.quality, inStyle: style.filter(function (t) { return t.fid; }).map(function (t) { return t.fid; }) }
    };
  }

  var api = {
    VOICE_PROFILE: vocalprofile.SCHEMA, write: write, conflicts: conflicts, VOCALS: VOCALS, ROLE_ZH: ROLE_ZH, ROLE_ZH_EDM: ROLE_ZH_EDM,
    _internals: { features: features, scoreGenres: scoreGenres, progression: progression, nameProgression: nameProgression, parseChord: parseChord, degree: degree, roman: roman, posName: posName, conflicts: conflicts, fit: fit, noteName: noteName, vocalHint: vocalHint, moodTags: moodTags }
  };
  root.TheOne = root.TheOne || {};
  root.TheOne.prompt = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
