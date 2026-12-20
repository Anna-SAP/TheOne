/*
 * THE ONE — Song2Prompt 界面
 * 顶栏的“/ Song2Prompt”进来：上传一首歌 → 细听（listen.js）→ 写解读和提示词（prompt.js）→ 渲染。
 * 解码、播放器和 DOM 小工具都用 app.js 的同一套（T.ui），两个模块同一时间只响一首。
 */
(function () {
  'use strict';

  // ---------- 不碰 DOM 的小函数（node --test 直接测） ----------

  var SUB = ['', 'e', '&', 'a'];
  function posName(i) { return (Math.floor(i / 4) + 1) + SUB[i % 4]; }
  function hzName(hz) { return hz >= 1000 ? hz / 1000 + ' kHz' : hz + ' Hz'; }
  /** 相对最强一带的 dB，取整；图上和读屏用同一个数，不写“−0” */
  function relDb(v) { var d = Math.round(-v); return d > 0 ? '−' + d : '0'; }

  /** 倍频程图的读屏文字：每一带的频率和图上写的那个数 */
  function octaveLabel(oct) {
    var max = Math.max.apply(null, oct.db);
    return '倍频程能量，相对最强的一带：' + oct.hz.map(function (hz, i) { return hzName(hz) + ' ' + relDb(oct.db[i] - max) + ' dB'; }).join('，');
  }

  var DRUM_ROWS = [['kick', '底鼓'], ['snare', '军鼓 / 拍手'], ['hat', '踩镲']];

  /** 鼓型图的读屏文字：每一路力度过半（格子至少半深）的位置；几乎铺满的只说缺哪几格 */
  function drumSummary(grid) {
    var steps = grid.kick.length;
    return '鼓型图，一小节 ' + steps + ' 个十六分里力度过半的位置：' + DRUM_ROWS.map(function (row) {
      var hits = [], miss = [];
      grid[row[0]].forEach(function (v, j) { (v >= 0.5 ? hits : miss).push(posName(j)); });
      return row[1] + ' ' + (!hits.length ? '没有' : !miss.length ? '每一格都有' :
        miss.length <= 4 && miss.length < hits.length ? '除了 ' + miss.join('、') + ' 每一格都有' : hits.join('、'));
    }).join('；');
  }

  /**
   * 鼓型图的读屏文字以解读正文为准：鼓型块给了 summary（正文里那句鼓的落点）就原样用，
   * 免得图说一套、字说一套；没有才按格子自己数
   */
  function drumLabel(grid, summary) {
    var s = typeof summary === 'string' ? summary.trim().replace(/[。.]+$/, '') : '';
    if (!s) return drumSummary(grid);
    return '鼓型图，一小节 ' + grid.kick.length + ' 个十六分：' + s;
  }

  // ---------- 图上的数和字 ----------

  // 中性拼法：数据里没给这首歌的拼法时才用
  var NOTE = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
  /**
   * 这首歌的音名表：旋律块的 range.notes 是按调号拼好的 C 到 B 十二个音名（升号调全用 ♯，降号调全用 ♭），
   * 有就照它写，图上的音名才和正文、人声提示一致；没给或不像一张音名表才退回中性拼法
   */
  function spelling(range) {
    var t = range && range.notes;
    if (!Array.isArray(t) || t.length !== 12) return NOTE;
    for (var i = 0; i < 12; i++) if (typeof t[i] !== 'string' || !/^[A-G][♯♭]?$/.test(t[i])) return NOTE;
    return t;
  }
  /** MIDI 音高 → 音名（C4 是中央 C）；names 是这首歌的音名表，不给就用中性拼法 */
  function noteName(m, names) { m = Math.round(m); return (names || NOTE)[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1); }
  function clock(sec) { sec = Math.max(0, Math.round(sec || 0)); return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'); }
  function finite(x) { return typeof x === 'number' && isFinite(x); }
  function clamp01(x) { return finite(x) ? Math.max(0, Math.min(1, x)) : 0; }
  /** 相对的 dB：和正文一样带正负号、一位小数（−0.0 写成 +0.0） */
  function signedDb(x) { var r = Math.round(x * 10) / 10; return (r >= 0 ? '+' : '−') + Math.abs(r).toFixed(1) + ' dB'; }
  function isMain(role) { return role === 'chorus' || role === 'loop'; }

  /** 编曲图一格的读数：响度和频段写相对全曲中位数的 dB，占比写百分数，其余写这一格的深浅 */
  function arrCellText(row, j) {
    var raw = row.raw && finite(row.raw[j]) ? row.raw[j] : null;
    if (raw != null && row.unit === 'dB') return signedDb(raw);
    if (raw != null && row.unit === '%') return Math.round(raw * 100) + '%';
    var v = row.cells ? row.cells[j] : null;
    return finite(v) ? Math.round(clamp01(v) * 100) + '%' : '—';
  }

  // 编曲图的行分两组：整段的能量和频段（编曲块固定给的这几行），其余是声部（乐器家族、主旋律）
  var ENERGY_ROWS = { loud: 1, drums: 1, low: 1, mid: 1, high: 1, perc: 1 };
  var ARR_GROUPS = [['energy', '能量与频段'], ['part', '声部']];

  /**
   * 编曲图（行是声部 / 能量层，列是段落）要画的东西：列名和时间、每一格的深浅和读数。
   * grid 来自编曲块：{sections:[{label, start, end, role}], rows:[{id, zh, cells:[0–1], raw?, unit?}]}
   * 两组行都有时 groups 给出分组（能量与频段在前、声部在后），只有一组就不分
   */
  function arrangementModel(grid) {
    if (!grid || !grid.sections || !grid.sections.length || !grid.rows || !grid.rows.length) return null;
    var cols = grid.sections.map(function (s, j) {
      var label = s.label || String(j + 1);
      return { label: label, time: clock(s.start), main: isMain(s.role) };
    });
    var rows = grid.rows.filter(function (r) { return r && r.cells && r.cells.length; }).map(function (r) {
      var name = r.zh || r.id;
      return {
        id: r.id, label: name, group: ENERGY_ROWS[r.id] ? 'energy' : 'part',
        cells: cols.map(function (c, j) {
          var text = arrCellText(r, j);
          return { v: clamp01(r.cells[j]), text: text, title: name + ' · ' + c.label + '（' + c.time + ' 起）· ' + text };
        })
      };
    });
    if (!rows.length) return null;
    var groups = ARR_GROUPS.map(function (g) {
      return { id: g[0], label: g[1], rows: rows.filter(function (r) { return r.group === g[0]; }) };
    }).filter(function (g) { return g.rows.length; });
    // 分组后行的先后以分组为准（能量在前），和画出来的一致
    if (groups.length > 1) rows = groups[0].rows.concat(groups[1].rows);
    return { cols: cols, rows: rows, groups: groups.length > 1 ? groups : null };
  }

  /** 编曲图的说明：只说图上真有的那几种行 */
  function arrangementCaption(grid) {
    var rows = (grid && grid.rows) || [];
    var db = rows.some(function (r) { return r.unit === 'dB'; }), share = rows.some(function (r) { return r.unit !== 'dB'; });
    return '编曲图：每一行是一层，每一列是一段（按时间先后）；格子越深，这一层在这一段越满、越响。' +
      (db ? '响度和各频段按相对全曲中位数的 dB 上色' + (share ? '，其余几行是这一段里它出现的比例' : '') + '。' : share ? '数是这一段里它出现的比例。' : '') +
      '鼠标停在格子上看读数。';
  }

  /**
   * 主旋律音域图：每段一根竖条，从这一段的最低音画到最高音，横线是中位音高；纵轴标出每个 C。
   * range 来自旋律块：{lo, hi, notes, sections:[{label, lo, hi, median}]}，都是 MIDI 音高；某段没有主旋律时 lo / hi 是 null；
   * notes 是这首歌的音名表，刻度、条上的音名和读屏文字都照它拼
   */
  function melodyModel(range) {
    if (!range || !range.sections || !range.sections.length) return null;
    var names = spelling(range), nm = function (m) { return noteName(m, names); };
    var ok = function (s) { return s && finite(s.lo) && finite(s.hi); };
    var have = range.sections.filter(ok);
    if (!have.length) return null;
    var lo = Math.min.apply(null, have.map(function (s) { return s.lo; }));
    var hi = Math.max.apply(null, have.map(function (s) { return s.hi; }));
    // 全曲音域写块里给的稳健音域（和正文、人声提示同一对数）；纵轴要把各段的极端音也装下
    var songLo = finite(range.lo) ? range.lo : lo, songHi = finite(range.hi) ? range.hi : hi;
    lo = Math.min(lo, songLo); hi = Math.max(hi, songHi);
    // 上下各留两个半音；太窄的音域也至少画 14 个半音高，免得一两个半音被拉成满屏
    var min = Math.floor(lo) - 2, max = Math.ceil(hi) + 2;
    if (max - min < 14) { var pad = 14 - (max - min); min -= Math.floor(pad / 2); max += Math.ceil(pad / 2); }
    var span = max - min;
    var pos = function (m) { return Math.round(1000 * (m - min) / span) / 10; };
    var ticks = [];
    for (var c = Math.ceil(min / 12) * 12; c <= max; c += 12) if (c > min && c < max) ticks.push({ midi: c, name: nm(c), pos: pos(c) });
    var top = Math.round(hi);
    var cols = range.sections.map(function (s, j) {
      var label = (s && s.label) || String(j + 1);
      if (!ok(s)) return { label: label, lo: null, hi: null, median: null, text: '几乎没有主旋律' };
      var med = finite(s.median) ? s.median : null;
      return {
        label: label, lo: s.lo, hi: s.hi, median: med,
        // 每个音占一个半音的高度：只有一个音的段落也看得见
        bottom: pos(s.lo - 0.5), top: pos(s.hi + 0.5), med: med != null ? pos(med) : null,
        hiName: nm(s.hi), peak: Math.round(s.hi) === top,
        text: Math.round(s.lo) === Math.round(s.hi) ? '只有 ' + nm(s.lo) + ' 一个音' : nm(s.lo) + '–' + nm(s.hi) + (med != null ? '，中位 ' + nm(med) : '')
      };
    });
    // 段落多、柱子窄时只给最高的那几段标音名；相邻两段都到顶只标前一段，两个音名才不会挤在一起
    var prevKey = false;
    cols.forEach(function (c) { c.key = !!c.peak && !prevKey; prevKey = c.key; });
    return { min: min, max: max, lo: songLo, hi: songHi, loName: nm(songLo), hiName: nm(songHi), names: names, ticks: ticks, cols: cols };
  }

  /** 音域图的读屏文字：全曲音域，再逐段说从哪个音到哪个音 */
  function melodyLabel(range) {
    var m = melodyModel(range);
    if (!m) return '';
    return '主旋律音域图，全曲 ' + m.loName + '–' + m.hiName + '。按段落：' +
      m.cols.map(function (c) { return c.label + ' ' + c.text; }).join('；');
  }

  /**
   * 在一串逗号分隔的描述词里标出整条命中的那几条（升华版新加的词），返回连起来就是原文的若干段。
   * 只认整条：'lift' 不会把 'big chorus lift' 的一半标出来
   */
  function markPhrases(text, phrases) {
    var spans = [];
    (phrases || []).forEach(function (p) {
      if (!p) return;
      for (var from = 0, i; (i = text.indexOf(p, from)) >= 0; from = i + 1) {
        var end = i + p.length;
        var startOk = i === 0 || /,\s*$/.test(text.slice(Math.max(0, i - 2), i));
        var endOk = end === text.length || text.charAt(end) === ',';
        if (startOk && endOk) { spans.push([i, end]); break; }
      }
    });
    spans.sort(function (a, b) { return a[0] - b[0]; });
    var out = [], at = 0;
    spans.forEach(function (s) {
      if (s[0] < at) return;  // 重叠的只标前一条
      if (s[0] > at) out.push({ text: text.slice(at, s[0]), mark: false });
      out.push({ text: text.slice(s[0], s[1]), mark: true });
      at = s[1];
    });
    if (at < text.length) out.push({ text: text.slice(at), mark: false });
    return out;
  }

  /**
   * 把逗号连起来的 Style 拆回一条一条。描述词自己也可能带逗号（'narrow, mono-focused mix'），
   * 所以在逗号处切开后，相邻几块拼起来正好是一条已知描述词（依据表里的 en）就合成一条，取能拼成的最长那条
   */
  function splitStyle(text, known) {
    var parts = String(text || '').split(', ').filter(function (s) { return s !== ''; }), set = {}, out = [];
    (known || []).forEach(function (k) { if (k) set['=' + k] = true; });
    for (var i = 0; i < parts.length;) {
      var take = 1;
      for (var n = parts.length - i; n > 1; n--) if (set['=' + parts.slice(i, i + n).join(', ')]) { take = n; break; }
      out.push(parts.slice(i, i + take).join(', '));
      i += take;
    }
    return out;
  }

  /**
   * 升华版和完整版逐条比，说清楚升华版到底动了哪几条：
   * 每一处改动换下了完整版里哪几条（两条放在一起自相矛盾，clash(原词, 新词) 给出原因，留下新的），
   * 其余从完整版里拿掉的放在 dropped；放回去会超过 1000 字符时 overLimit 为真（是为了不超上限才拿掉的）。
   * E = prompts.elevate，full = suno.full，known = 依据表里所有的 en，clash 一般是 prompt.conflicts 包一层
   */
  function elevateDiff(E, full, known, clash) {
    var a = splitStyle(full, known), b = splitStyle(E && E.en, known);
    var left = {};
    b.forEach(function (p) { left['=' + p] = (left['=' + p] || 0) + 1; });
    var removed = a.filter(function (p) { if (left['=' + p]) { left['=' + p]--; return false; } return true; });
    var changes = ((E && E.changes) || []).map(function (c) {
      var rep = [];
      removed = removed.filter(function (r) {
        var why = clash ? clash(r, c.en) : null;
        if (why == null || why === false) return true;
        rep.push({ en: r, why: typeof why === 'string' ? why : '' });
        return false;
      });
      return { en: c.en, zh: c.zh, why: c.why, replaces: rep };
    });
    var back = removed.reduce(function (n, r) { return n + r.length + 2; }, 0);
    return { changes: changes, dropped: removed, overLimit: removed.length > 0 && String((E && E.en) || '').length + back > 1000 };
  }

  /**
   * 编曲图和音域图按段落数排版：超过 8 段，窄屏上列名竖排（is-dense）；超过 16 段，宽屏上也竖排（is-crowded）。
   * 每一列另有最小宽度，再多的段落就在图里左右滑动，不挤成一团
   */
  function chartDensity(n) {
    return (n > 8 ? ' is-dense' : '') + (n > 16 ? ' is-crowded' : '');
  }

  /**
   * 提示词卡片的先后和宽窄：制作人描述 → Suno 完整版 → 精简版（选了纯音乐时旁边是 Exclude）→ 升华版 → 完整描述 → Udio → Musicful →
   * 歌词框两版并排。精简版旁边没有 Exclude 时占满一行，免得右边空一块
   */
  function cardPlan(P) {
    var exclude = !!(P && P.suno && P.suno.exclude);
    var plan = [{ id: 'full', wide: true }, { id: 'short', wide: !exclude }];
    if (P && P.producer && P.producer.en && P.producer.zh) plan.unshift({ id: 'producer', wide: true });
    if (exclude) plan.push({ id: 'exclude', wide: false });
    if (P && P.elevate && P.elevate.en && P.elevate.changes && P.elevate.changes.length) plan.push({ id: 'elevate', wide: true });
    if (P && P.brief && P.brief.en) plan.push({ id: 'brief', wide: true });
    return plan.concat([{ id: 'udio', wide: true }, { id: 'musicful', wide: true }, { id: 'lyricsRich', wide: false }, { id: 'lyricsBare', wide: false }]);
  }

  // 人声画像的词表和校验在 vocalprofile.js；Node 里测的时候直接 require
  var VP = (function () {
    var root = typeof self !== 'undefined' ? self : globalThis;
    return (root.TheOne && root.TheOne.vocalprofile) || (typeof require === 'function' ? require('./vocalprofile.js') : null);
  })();

  var VOCAL_CHOICES = [['', '不写人声'], ['female', '女声'], ['male', '男声'], ['duet', '男女对唱'], ['instrumental', '纯音乐']];

  /**
   * 历史记录里存的人声选择 → 现在的状态。只认当前词表里有的主唱和画像取值，
   * 不认得的（旧版本的选项、手改过的文件）一律丢掉。旧版记录里的“补充人声细节”（五个单选）换算成画像里的对应项。
   * 画像的选择跟着这首歌存着；它生不生效（要选了女声 / 男声 / 对唱，或者分出了人声轨）由 prompt.write 判断
   */
  function restoreChoices(c) {
    c = c && typeof c === 'object' ? c : {};
    var vocal = VOCAL_CHOICES.some(function (x) { return x[0] && x[0] === c.vocal; }) ? c.vocal : '';
    var profile = VP.clean(c.voiceProfile);
    if (VP.isEmpty(profile) && c.voiceDetails) profile = VP.migrate(c.voiceDetails);
    // 纯音乐不带画像（和界面上选「纯音乐」时清空是同一条规则）
    if (vocal === 'instrumental') profile = {};
    return { vocal: vocal, voiceProfile: profile };
  }
  /** 画像里你动过几项 */
  function profileCount(c) { return Object.keys(restoreChoices(c).voiceProfile).length; }
  /** 画像的一项在提示词里归到哪一条：四个音高并成“音域”一条，主歌 / 副歌的三项各并成一条 */
  function profileEntryId(id) { return VP.NOTE_FIELDS.indexOf(id) >= 0 ? 'range' : /^(verse|chorus)\./.test(id) ? id.split('.')[0] : id; }

  /** 历史记录列表上那一行的摘要：和结果页顶上那一栏同样的速度、调、曲风写法 */
  function summaryOf(res, w) {
    var d = (res && res.d) || {}, k = d.key, f = (res && res.f) || {};
    var tempoB = ((w && w.blocks) || []).filter(function (b) { return b && b.id === 'tempo'; })[0] || null;
    return {
      tempo: tempoHead(d.tempo, tempoB).value,
      key: k && k.name ? (k.clarity >= 0.5 ? k.name : k.name + '?') : '',
      genre: w && w.genre && w.genre.primary ? w.genre.primary.en : '',
      duration: finite(f.duration) ? Math.round(f.duration * 10) / 10 : null,
      stems: !!(res && res.separation && res.separation.ok)
    };
  }

  /** 列表上的一行小字：什么时候听的 · 多长 · 速度 · 调 · 曲风 · 分没分轨 · 你选的人声 */
  function historyMeta(e, stampOf) {
    var s = (e && e.summary) || {}, c = (e && e.choices) || {}, parts = [];
    if (stampOf && finite(e.savedAt)) parts.push(stampOf(e.savedAt));
    if (finite(s.duration)) parts.push(clock(s.duration));
    [s.tempo, s.key, s.genre].forEach(function (x) { if (x && x !== '—') parts.push(x); });
    parts.push(e && e.source && e.source.kind === 'demo' ? '示例' : s.stems ? '分轨' : '整曲分析');
    var vocal = VOCAL_CHOICES.filter(function (x) { return x[0] && x[0] === c.vocal; })[0];
    if (vocal) {
      var n = profileCount(c);
      parts.push(vocal[1] + (n ? '，画像改了 ' + n + ' 项' : ''));
    } else if (profileCount(c)) parts.push('人声画像改了 ' + profileCount(c) + ' 项');
    return parts.join(' · ');
  }

  /** 导出 JSON 里每首的提示词：按当时的人声选择写出来的那几张卡（和结果页上复制的是同一份字） */
  function exportPrompts(w) {
    var P = (w && w.prompts) || {}, pick = function (o, keys) {
      if (!o) return null;
      var out = {};
      keys.forEach(function (k) { if (o[k] != null) out[k] = o[k]; });
      return out;
    };
    return {
      genre: w && w.genre && w.genre.primary ? w.genre.primary.en : '',
      summary: (w && w.quick) || '',
      producer: pick(P.producer, ['en', 'zh']),
      suno: pick(P.suno, ['full', 'short', 'zh', 'shortZh', 'exclude']),
      elevate: P.elevate && P.elevate.en ? pick(P.elevate, ['en', 'zh']) : null,
      brief: P.brief && P.brief.en ? pick(P.brief, ['en', 'zh']) : null,
      udio: pick(P.udio, ['en', 'zh']),
      musicful: pick(P.musicful, ['en', 'zh']),
      lyrics: pick(P.lyrics, ['rich', 'bare'])
    };
  }

  /**
   * 进度条旁边的一句。分界不在这里抄一份数，而是读 listen.js 导出的 STAGES（deepListen 自己的 P_ONE、P_C、P_GRID、P_MEL、P_TIM）：
   * 那边改了分界，这里跟着走。每一段到 STAGES 里同名的分界为止；空间那一步一直到 deepListen 报 1，报了 1 就是在写描述词
   */
  var STAGE_TEXT = [
    ['one', '测响度、速度和调'], ['passes', '细听：鼓、和弦、低频'], ['grid', '跟拍、切段落'],
    ['melody', '听主旋律'], ['timbre', '认乐器'], [null, '听混响和空间']
  ];
  var STAGE_DONE = '写描述词', STAGE_ANY = '细听中';
  var listenStages = null;
  function stagesOf() {
    if (!listenStages) {
      var root = typeof self !== 'undefined' ? self : globalThis;
      var L = (root.TheOne && root.TheOne.listen) || (typeof require === 'function' ? require('./listen.js') : null);
      listenStages = (L && L.STAGES) || null;
    }
    return listenStages;
  }
  /** p 是 deepListen 报的进度（0–1）；S 默认是 listen.STAGES（测试可以传别的分界） */
  function stageText(p, S) {
    S = S && typeof S === 'object' ? S : stagesOf();
    if (!S) return p >= 1 ? STAGE_DONE : STAGE_ANY;
    for (var i = 0; i < STAGE_TEXT.length; i++) {
      var k = STAGE_TEXT[i][0];
      if (k && !finite(S[k])) continue;  // listen 那边没有这一步：跳过它的说明，不拿别的分界顶替
      if (p < (k ? S[k] : 1)) return STAGE_TEXT[i][1];
    }
    return STAGE_DONE;
  }

  /**
   * 分离那一行进度条旁边的一句。p 是 separate.start 报的 {phase, ratio, loaded, total, done, segments, eta}，
   * 分完以后的分轨分析也走这一行（phase 'stems'）
   */
  function sepStageText(p) {
    if (!p || !p.phase) return '准备分离人声和伴奏';
    // 十进制的 MB，和页面上写的“约 17.5 MB”是同一种算法
    var mb = function (b) { return (Math.max(0, b || 0) / 1e6).toFixed(1); };
    var eta = finite(p.eta) && p.eta >= 3 ? '，大约还要 ' + Math.round(p.eta) + ' 秒' : '';
    if (p.phase === 'download') return p.total ? '下载分离模型 ' + mb(p.loaded) + ' / ' + mb(p.total) + ' MB（只在第一次下载，之后走浏览器缓存）' : '下载分离模型';
    if (p.phase === 'init') return '启动分离引擎';
    if (p.phase === 'separate') return '分离人声和伴奏：第 ' + (p.done || 0) + ' / ' + (p.segments || '?') + ' 段' + eta;
    if (p.phase === 'tag') return '识别乐器和声音类别：' + (p.done || 0) + ' / ' + (p.segments || '?') + ' 个时间窗' + eta;
    if (p.phase === 'stems') return '分轨分析：人声的音域、音色、颤音，伴奏里的乐器和鼓';
    if (p.phase === 'wait') return '分好了，等整曲听完';
    return '准备分离人声和伴奏';
  }
  /** 分离那一行的进度条：下载到 15%，启动到 20%，分离到 70%，识别声音类别到 88%，分轨分析到 100% */
  var SEP_SPAN = { download: [0, 0.15], init: [0.15, 0.2], separate: [0.2, 0.7], tag: [0.7, 0.88], wait: [0.88, 0.88], stems: [0.88, 1] };
  function sepRatio(p) {
    var sp = p && SEP_SPAN[p.phase];
    if (!sp) return 0;
    return sp[0] + (sp[1] - sp[0]) * clamp01(p.ratio);
  }

  /**
   * 结果页最上面那条说明：这次有没有分轨、分得怎么样、哪些结论因此变弱。
   * ev 是 prompt.write 返回的 evidence（mode / notes / quality），sep 是这一首的分离结果摘要
   */
  var RETRY_REASONS = { download: 1, corrupt: 1, init: 1, crash: 1, slow: 1, skipped: 1, analysis: 1 };
  function separationNotice(ev, sep) {
    ev = ev || {};
    var notes = (ev.notes || []).slice(), q = ev.quality;
    if (ev.mode === 'stems') {
      var tier = q && q.tier === 'poor' ? 'poor' : q && q.tier === 'fair' ? 'fair' : 'good';
      return {
        kind: tier === 'poor' ? 'weak' : 'ok',
        title: tier === 'poor' ? '已自动分离人声和伴奏，但这一首分得不干净：人声的结论大多降为低置信度' : '已自动分离出人声和伴奏：人声、配器的结论来自分轨测量',
        lines: notes, retry: false
      };
    }
    var reason = sep && sep.reason;
    return {
      kind: reason === 'demo' ? 'info' : 'degraded',
      title: reason === 'demo' ? '示例曲目没有做分离：下面是整曲分析' : '这一首没有分轨，已自动改用整曲分析：人声和配器的结论变弱',
      lines: notes, retry: !!RETRY_REASONS[reason]
    };
  }

  /** 逐项结论按“人声 / 编曲 / 和声 …”分组（rows 已经按这个顺序排好）。每组带各档置信度的条数 */
  function findingGroups(rows) {
    var groups = [];
    (rows || []).forEach(function (r) {
      var g = groups[groups.length - 1];
      if (!g || g.area !== r.area) { g = { area: r.area, title: r.areaZh || '', rows: [], counts: { high: 0, medium: 0, low: 0 } }; groups.push(g); }
      g.rows.push(r);
      if (g.counts[r.level] !== undefined) g.counts[r.level]++;
    });
    return groups;
  }
  /** 一条证据的时间写法：0:18–0:27；整曲范围的写“全曲” */
  function evidenceSpan(e, duration) {
    if (!e || !finite(e.t0) || !finite(e.t1)) return '';
    if (finite(duration) && e.t0 <= 0.5 && e.t1 >= duration - 1) return '全曲';
    // 不到一秒的证据（一个长音、一个齿音）只写一个时间点
    return clock(e.t0) === clock(e.t1) || e.t1 - e.t0 < 1 ? clock(e.t0) : clock(e.t0) + '–' + clock(e.t1);
  }
  /** 试听一条证据：太短的片段前后各放宽一点，至少放 3 秒，不然听不出是什么 */
  function evidencePlay(e) {
    var len = Math.max(0.5, e.t1 - e.t0);
    if (len >= 3) return { start: e.t0, len: len };
    var start = Math.max(0, e.t0 - (3 - len) / 2);
    return { start: Math.round(start * 10) / 10, len: 3 };
  }

  // 依据表的“类别”一栏：prompt.js 里每个 group 都要有中文名
  var GROUP_ZH = {
    profile: '人声画像',
    genre: '曲风', tempo: '速度', key: '调', mood: '情绪', rhythm: '鼓与律动', sound: '音色与制作', form: '结构与和声', vocal: '人声',
    melody: '旋律', instrument: '配器', space: '空间与效果', arrange: '编曲', elevate: '升华版',
    // 分轨之后多出来的几类（evidence.js 里没有单独指定类别的结论，类别就是它所在的分区）
    harmony: '和声', arrangement: '编曲', background: '背景音', mix: '音色与制作', global: '整体'
  };

  // “我听这几层”：和解读块一一对应（曲风判断对“曲风”；“听不出的”和最前面说明分轨情况的那一块不在这里）
  var LAYERS = [
    ['速度与律动', 'BPM、拍号、拍点稳不稳、反拍有没有摇摆'],
    ['鼓型', '底鼓、军鼓、踩镲落在十六分网格的哪一格，主歌和副歌换没换'],
    ['段落与能量', '前奏、主歌、副歌、桥段从哪一小节开始，各响多少'],
    ['编曲', '每一段有哪些声部、谁进谁出，鼓什么时候进来，响度和高中低频在哪一段撑满、哪一段抽空'],
    ['低频', '60 Hz 以下的超低频占多少，是长音还是短促，是不是单声道'],
    ['和声', '调、段内和跨段的和弦循环、低音走向，罗马数字和简谱级数'],
    ['旋律与人声', '先在本机把人声和伴奏分开，再在人声轨上量音域、音色、气声与咬字、颤音和滑音、叠唱、混响。演唱语言和歌词不识别'],
    ['配器', '在伴奏轨上逐个时间窗听有哪些乐器（钢琴、吉他、合成器、弦乐、管乐等约 20 类）、各自从哪里进来，贝斯和鼓的律动与音色，背景里还有什么声音。没能分轨时，只按声学特征推断钢琴、失真吉他、Pad、合成器主音四类家族'],
    ['音色与混音', '响度、动态、亮度、各频段的声场宽度、侧链泵感'],
    ['空间与效果', '混响长短和干湿、底噪和 lo-fi 质感、段落交界的上扬音效和骤停，开头怎么进、结尾怎么收'],
    ['曲风', '上面这些加起来像什么，每条依据都给数字']
  ];

  function looksAudio(file) {
    return /^audio\//.test(file.type) || /\.(mp3|wav|m4a|aac|flac|ogg|oga|opus|aif|aiff|wma|webm)$/i.test(file.name);
  }

  /** 一次拖进来好几个文件：听第一个音频，其余的说一声。一个音频都没有就交回第一个，由调用方报错 */
  function chooseFile(files) {
    var list = Array.prototype.slice.call(files || []), audio = list.filter(looksAudio);
    var skipped = list.filter(function (f) { return !looksAudio(f); }).map(function (f) { return f.name; });
    var file = audio[0] || list[0] || null, note = '';
    if (audio.length > 1) note += '一次只听一首，先听第一首：' + file.name + '。';
    if (audio.length && skipped.length) note += '跳过了不是音频的：' + (skipped.length > 3 ? skipped.slice(0, 3).join('、') + ' 等 ' + skipped.length + ' 个' : skipped.join('、')) + '。';
    return { file: file, note: note };
  }

  /** 带修饰键或不是左键的点击交给浏览器（新标签页 / 新窗口） */
  function plainClick(ev) { return ev.button === 0 && !ev.metaKey && !ev.ctrlKey && !ev.shiftKey && !ev.altKey; }

  // 段落名：和 prompt.js 的同一张表（它导出了就用它的）
  var ROLE_ZH = {
    intro: '前奏', verse: '主歌', pre: '预副歌', build: '铺垫', chorus: '副歌', bridge: '桥段',
    breakdown: '抽空段', interlude: '间奏', outro: '尾奏', loop: '循环', other: '过渡段'
  };
  var ROLE_ZH_EDM = { chorus: 'Drop 主段', pre: 'Build 铺垫', build: 'Build 铺垫' };

  /** 图和和弦条上的段落名跟解读正文一致：正文用了舞曲叫法，这里也用 */
  function sectionNamer(blocks, base, edm) {
    base = base || ROLE_ZH; edm = edm || ROLE_ZH_EDM;
    var form = (blocks || []).filter(function (b) { return b.id === 'form'; })[0];
    var text = form ? [form.lead].concat(form.body || []).join('\n') : '';
    var useEdm = Object.keys(edm).some(function (k) { return edm[k] && text.indexOf(edm[k]) >= 0; });
    return function (role) { return (useEdm && edm[role]) || base[role] || base.other; };
  }

  // ---------- 速度：顶部那一栏、候选速度表、分段 BPM 表（只有实测到漂移才有） ----------

  function bpmText(x) { return (Math.round(x * 10) / 10).toFixed(1); }
  function clockText(sec) { sec = Math.max(0, Math.round(sec || 0)); return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'); }
  /**
   * 顶部“速度”一栏：大字是数，小字说明它是哪一种——全曲固定 / 实测在变 / 中途换了 / 把握不大。
   * 不再用“≈”一个符号同时表示“在变”和“读不准”
   * @param {object} t listen 的 d.tempo
   * @param {object|null} block 速度那一块解读（prompt.js 的 tempoBlock：kind、drift）
   * @returns {{value:string, note:string}}
   */
  function tempoHead(t, block) {
    if (!t || !t.bpm) return { value: '—', note: '没有稳定的拍子' };
    var kind = block && block.kind ? block.kind : t.free ? 'unclear' : 'fixed', D = block && block.drift;
    if (kind === 'drift' && D) {
      var moving = D.shape === 'accelerando' || D.shape === 'ritardando';
      return { value: moving ? Math.round(D.from) + '→' + Math.round(D.to) + ' BPM' : Math.round(D.lo) + '–' + Math.round(D.hi) + ' BPM', note: '实测在变：' + (D.shape === 'accelerando' ? '渐快' : D.shape === 'ritardando' ? '渐慢' : '来回浮动') };
    }
    if (kind === 'change' && t.changing && t.changing.length === 2) return { value: Math.round(t.changing[0]) + '→' + Math.round(t.changing[1]) + ' BPM', note: '中途换了速度' };
    if (kind === 'unclear') return { value: '约 ' + Math.round(t.bpm) + ' BPM', note: '把握不大' };
    // 同一张网格的另一种数法也写出来：记快的时候是“半速感 80”，记慢的时候是“也可数成 160（半速感）”
    var half = !(t.other && t.other.bpm) ? '' : t.feel && t.feel.kind === 'half-time' ? '，半速感 ' + Math.round(t.other.bpm)
      : t.other.reading === 'half-time' ? '，也可数成 ' + Math.round(t.other.bpm) + '（半速感）' : '';
    return { value: Math.round(t.bpm) + ' BPM', note: '全曲固定' + half };
  }
  /** 候选速度表的数据：一行一个候选，分数都是 0–1；没有网格支撑的不能当选 */
  function tempoTableModel(block) {
    var C = (block && block.candidates) || [];
    if (C.length < 2) return null;
    var f2 = function (x) { return x == null || !isFinite(x) ? '—' : (Math.round(x * 100) / 100).toFixed(2); };
    return C.map(function (c) {
      return {
        bpm: bpmText(c.bpm) + ' BPM', relation: c.relationZh || '', score: f2(c.score), grid: f2(c.grid), accent: f2(c.accent),
        lanes: c.lanes ? f2(c.lanes.kick) + ' / ' + f2(c.lanes.snare) + ' / ' + f2(c.lanes.hat) : '—',
        loop: c.loopBeats == null ? '—' : (Math.round(c.loopBeats * 10) / 10) + ' 拍（' + f2(c.loopFit) + '）',
        ioi: c.ioiBeats == null ? '—' : (Math.round(c.ioiBeats * 100) / 100) + ' 拍（' + f2(c.ioiFit) + '）',
        verdict: c.chosen ? '选定' : c.supported ? '有网格支撑' : '无网格支撑，不能当选', chosen: !!c.chosen, supported: !!c.supported
      };
    });
  }
  /** 分段 BPM 表的数据。只有实测到速度在变（block.drift）才有；固定速度的歌返回 null，界面上就不出现分段 BPM */
  function driftTableModel(block) {
    var D = block && block.kind === 'drift' ? block.drift : null;
    if (!D || !D.sections || !D.sections.length) return null;
    // 曲线的纵轴取读数自己的最低和最高（全曲范围是 5%–95% 分位，个别窗会超出去，按它画会把线切掉一截）
    var pts = D.curve || [], cLo = Infinity, cHi = -Infinity;
    pts.forEach(function (q) { if (q[1] < cLo) cLo = q[1]; if (q[1] > cHi) cHi = q[1]; });
    return {
      summary: '全曲范围 ' + bpmText(D.lo) + '–' + bpmText(D.hi) + ' BPM（各窗读数的 5%–95% 分位）；中位 ' + bpmText(D.median) + '、平均 ' + bpmText(D.mean) + '（只是摘要，不能单独代表这首歌）',
      rows: D.sections.map(function (x) { return { label: x.label, span: clockText(x.t0) + '–' + clockText(x.t1), bpm: bpmText(x.bpm) + ' BPM', range: bpmText(x.lo) + '–' + bpmText(x.hi) }; }),
      curve: pts.length >= 4 ? { points: pts, lo: cLo, hi: cHi, t0: pts[0][0], t1: pts[pts.length - 1][0] } : null
    };
  }

  var pure = {
    tempoHead: tempoHead, tempoTableModel: tempoTableModel, driftTableModel: driftTableModel,
    posName: posName, relDb: relDb, octaveLabel: octaveLabel, drumSummary: drumSummary, drumLabel: drumLabel, looksAudio: looksAudio,
    chooseFile: chooseFile, plainClick: plainClick, sectionNamer: sectionNamer, ROLE_ZH: ROLE_ZH, ROLE_ZH_EDM: ROLE_ZH_EDM,
    noteName: noteName, arrCellText: arrCellText, arrangementModel: arrangementModel, arrangementCaption: arrangementCaption,
    melodyModel: melodyModel, melodyLabel: melodyLabel, markPhrases: markPhrases, splitStyle: splitStyle, elevateDiff: elevateDiff, stageText: stageText, GROUP_ZH: GROUP_ZH, LAYERS: LAYERS,
    chartDensity: chartDensity, cardPlan: cardPlan, profileCount: profileCount, profileEntryId: profileEntryId,
    VOCAL_CHOICES: VOCAL_CHOICES, restoreChoices: restoreChoices, summaryOf: summaryOf, historyMeta: historyMeta, exportPrompts: exportPrompts,
    sepStageText: sepStageText, sepRatio: sepRatio, separationNotice: separationNotice, findingGroups: findingGroups, evidenceSpan: evidenceSpan, evidencePlay: evidencePlay
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = pure;
  if (typeof document === 'undefined') return;

  var T = window.TheOne;
  var ui = T.ui, listen = T.listen, prompt = T.prompt, demo = T.demo;
  var H = T.history || null;
  var h = ui.h, fmtTime = ui.fmtTime;

  var $ = function (id) { return document.getElementById(id); };
  var el = {
    one: $('view-one'), s2p: $('view-s2p'), note: $('mast-note'),
    upload: $('s2p-upload'), result: $('s2p-result'), drop: $('s2p-drop'), input: $('s2p-input'),
    file: $('s2p-file'), status: $('s2p-note'), demos: $('s2p-demos'), criteria: $('s2p-criteria'),
    hist: $('s2p-history'), histList: $('s2p-history-list'), histCount: $('s2p-history-count'), histMsg: $('s2p-history-msg'),
    histNote: $('s2p-history-note'), histExport: $('s2p-history-export'), histImport: $('s2p-history-import'),
    histFile: $('s2p-history-file'), histClear: $('s2p-history-clear')
  };
  var NOTES = { one: '爆款试听室 · 只选一首', s2p: '扒带室 · 一首歌，一串提示词' };
  var TITLES = { one: 'THE ONE 爆款试听室', s2p: 'Song2Prompt · THE ONE' };

  // track.record：这一首在历史记录里的 id（存进去以后才有）；track.saved：从历史记录打开时那一条的小记录
  var state = { busy: false, seq: 0, track: null, res: null, vocal: '', voiceProfile: {}, pui: { cats: {}, parts: {} }, hosts: null, briefOpen: false, entries: null, histOk: !!H };

  // ---------- 两个模块之间切换（#song2prompt） ----------

  function currentView() { return location.hash === '#song2prompt' ? 's2p' : 'one'; }

  function show(view) {
    ui.stopPlayback();
    el.one.hidden = view !== 'one';
    el.s2p.hidden = view !== 's2p';
    el.note.textContent = NOTES[view];
    document.title = TITLES[view];
    Array.prototype.forEach.call(document.querySelectorAll('.mast-nav a'), function (a) {
      if (a.getAttribute('data-view') === view) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    Array.prototype.forEach.call(document.querySelectorAll('.foot [data-for]'), function (p) { p.hidden = p.getAttribute('data-for') !== view; });
  }

  window.addEventListener('hashchange', function () { show(currentView()); window.scrollTo(0, 0); });
  // “THE ONE”回到评级页：清掉 #，不在地址里留一个空的井号
  document.querySelector('.mast-nav a[data-view="one"]').addEventListener('click', function (ev) {
    if (!plainClick(ev)) return;
    ev.preventDefault();
    if (currentView() === 'one') return;
    history.pushState('', document.title, location.pathname + location.search);
    show('one');
    window.scrollTo(0, 0);
  });
  window.addEventListener('popstate', function () { show(currentView()); });

  // ---------- 上传页 ----------

  LAYERS.forEach(function (l) { el.criteria.appendChild(h('li', {}, [h('b', { text: l[0] }), h('span', { text: l[1] })])); });

  demo.DEMOS.forEach(function (d, i) {
    el.demos.appendChild(h('button', { class: 'btn btn-ghost', type: 'button', text: d.name, onclick: function () { runDemo(i); } }));
  });

  function setStatus(text, isError) {
    el.status.textContent = text || '';
    el.status.classList.toggle('is-error', !!isError);
  }

  function setBusy(on) {
    state.busy = on;
    el.drop.classList.toggle('is-busy', on);
    el.input.disabled = on;
    Array.prototype.forEach.call(el.demos.querySelectorAll('button'), function (b) { b.disabled = on; });
    historyControls();
  }

  function fileRow(name, stage, progress) {
    el.file.hidden = false;
    el.file.textContent = '';
    var bar = h('i');
    bar.style.width = Math.round((progress || 0) * 100) + '%';
    el.file.appendChild(h('span', { class: 's2p-file-name', text: name }));
    el.file.appendChild(h('span', { class: 's2p-file-stage', text: stage }));
    el.file.appendChild(h('span', { class: 'q-bar' }, [bar]));
    return bar;
  }

  function pickFile(files) {
    if (state.busy || !files || !files.length) return;
    var pick = chooseFile(files), file = pick.file;
    if (!looksAudio(file)) { setStatus(file.name + ' 不是音频文件。', true); return; }
    if (file.size > ui.MAX_BYTES) { setStatus(file.name + ' 超过 200 MB。', true); return; }
    run({ id: 's' + (++state.seq), name: file.name.replace(/\.[^.]+$/, '').trim() || file.name, file: file }, pick.note);
  }

  function runDemo(i) {
    if (state.busy) return;
    var spec = demo.DEMOS[i];
    run({ id: 's' + (++state.seq), name: spec.name, spec: spec }, '');
  }

  function nextFrame() { return new Promise(function (r) { setTimeout(r, 30); }); }

  /**
   * 进度区：歌名和“取消”，下面两行各有一条进度条。
   * 第一行是整曲细听（在页面线程上），第二行是人声 / 伴奏分离（在后台线程上，和第一行同时进行），分完接着做分轨分析。
   * 示例曲目不分离，只有第一行
   */
  function progressBox(name, withSep) {
    el.file.hidden = false;
    el.file.textContent = '';
    var step = function (label, stage, extra) {
      var bar = h('i'), stageEl = h('span', { class: 's2p-file-stage', text: stage });
      var row = h('div', { class: 's2p-step' }, [h('span', { class: 's2p-step-label', text: label }), stageEl, extra || null, h('span', { class: 'q-bar' }, [bar])]);
      el.file.appendChild(row);
      return { row: row, bar: bar, stage: stageEl };
    };
    var cancel = h('button', { class: 'btn btn-ghost s2p-cancel', type: 'button', text: '取消' });
    el.file.appendChild(h('span', { class: 's2p-file-name', text: name }));
    el.file.appendChild(cancel);
    var one = step('整曲', '解码中');
    var skip = withSep ? h('button', { class: 'btn btn-ghost s2p-skip', type: 'button', text: '跳过分离，只做整曲分析' }) : null;
    var two = withSep ? step('人声 / 伴奏分离', sepStageText(null), skip) : null;
    return { cancel: cancel, skip: skip, listen: one, sep: two };
  }
  function setBar(bar, ratio) { bar.style.width = Math.round(clamp01(ratio) * 100) + '%'; }

  /** 分离引擎要 22.05 kHz 的左右声道：解码出来不是这个采样率（少数浏览器只肯按 44.1 kHz 解）就先降采样 */
  function stemInput(pcm) {
    var SR = T.analysis.SAMPLE_RATE;
    return pcm.sampleRate === SR ? pcm.channels : pcm.channels.map(function (ch) { return T.analysis.resample(ch, pcm.sampleRate, SR); });
  }

  // 用户点了“取消”：细听和分轨分析在进度回调里抛出这个记号，整个流程就此停下
  var CANCELLED = { cancelled: true };

  async function run(track, extraNote) {
    extraNote = extraNote || '';
    setBusy(true);
    state.vocal = '';  // 人声是给这一首选的，换歌就清空
    state.voiceProfile = {};  // 画像也是给这一首选的；想带到下一首，存成预设
    state.pui = { cats: {}, parts: {} };
    state.briefOpen = false;
    ui.stopPlayback();
    el.result.hidden = true;
    el.result.textContent = '';
    state.hosts = null;
    // 进度条不是 live region：开始和听完都写进状态行，读屏才知道（和“只选一首”一样）
    setStatus(extraNote + '正在听：' + track.name + '…');
    var token = { cancelled: false, job: null };
    var box = progressBox(track.name, !track.spec);
    box.cancel.addEventListener('click', function () {
      token.cancelled = true;
      if (token.job) token.job.cancel();
      box.cancel.disabled = true;
      box.cancel.textContent = '正在取消…';
    });
    try {
      await nextFrame();
      var pcm = track.spec ? demo.renderSong(track.spec) : await ui.decodeFile(track.file);
      if (token.cancelled) throw CANCELLED;
      if (track.spec) track.pcm = pcm;

      // 分离在后台线程上跑，和下面的整曲细听同时进行；它不会抛错，失败时给出原因，后面降级成整曲分析
      var chans = null, sepDone, listened = false;
      if (track.spec || !T.separate) {
        sepDone = Promise.resolve({ ok: false, reason: track.spec ? 'demo' : 'unsupported', message: track.spec ? '示例曲目是合成的纯伴奏，没有做分离' : '这个浏览器缺少分离需要的功能' });
      } else {
        chans = stemInput(pcm);
        token.job = T.separate.start(chans, {
          onProgress: function (p) {
            if (token.cancelled) return;
            box.sep.stage.textContent = sepStageText(p);
            setBar(box.sep.bar, sepRatio(p));
          }
        });
        box.skip.addEventListener('click', function () { box.skip.disabled = true; token.job.skip(); });
        sepDone = token.job.promise;
        sepDone.then(function (r) {
          box.skip.hidden = true;
          if (token.cancelled) return;
          if (!r.ok) {
            box.sep.row.classList.add('is-off');
            box.sep.stage.textContent = '没有分离（' + r.message + '），改用整曲分析';
          } else if (!listened) {
            box.sep.stage.textContent = sepStageText({ phase: 'wait' });
            setBar(box.sep.bar, sepRatio({ phase: 'wait' }));
          }
        });
      }

      box.listen.stage.textContent = '细听中：速度、鼓型、和弦、旋律、配器、段落';
      var res = await listen.deepListen(pcm, function (p) {
        if (token.cancelled) throw CANCELLED;
        setBar(box.listen.bar, p);
        box.listen.stage.textContent = stageText(p);
      });
      listened = true;
      box.listen.stage.textContent = '整曲听完了';
      var sep = await sepDone;
      if (token.cancelled) throw CANCELLED;
      if (sep.ok) {
        try {
          box.sep.stage.textContent = sepStageText({ phase: 'stems' });
          await nextFrame();
          await listen.withStems(res, chans, sep, function (p) {
            if (token.cancelled) throw CANCELLED;
            setBar(box.sep.bar, sepRatio({ phase: 'stems', ratio: p }));
          });
          res.separation = { ok: true, timing: sep.timing };
        } catch (e) {
          if (e === CANCELLED) throw e;
          // 分开了但分轨分析出了错：当作没有分轨，照样给出整曲的结果
          delete res.stems;
          res.separation = { ok: false, reason: 'analysis', message: '人声和伴奏分开了，但分轨分析出了错', detail: String((e && e.message) || e), timing: sep.timing };
        }
      } else {
        res.separation = { ok: false, reason: sep.reason, message: sep.message, detail: sep.detail || '', timing: sep.timing || null };
      }
      // 人声轨和逐帧数据用完就放掉，结果里只留结论
      sep.vocals = null; sep.frames = null; sep.tags = null;
      state.track = track;
      state.res = res;
      el.file.hidden = true;
      setStatus(extraNote + (res.separation.ok ? '听完了，人声和伴奏已分开分析。' : track.spec ? '听完了。' : '听完了。这一首没有分轨（' + res.separation.message + '），用的是整曲分析。') + '解读和提示词在下面。');
      remember(track, res, render());
    } catch (err) {
      if (token.job) token.job.cancel();
      if (err === CANCELLED || token.cancelled) {
        el.file.hidden = true;
        setStatus('已取消。');
      } else {
        fileRow(track.name, '没能听', 0);
        setStatus((err && err.message) || '分析失败', true);
      }
    }
    setBusy(false);
  }

  el.input.addEventListener('change', function () { pickFile(el.input.files); el.input.value = ''; });
  ['dragenter', 'dragover'].forEach(function (type) {
    el.drop.addEventListener(type, function (ev) { ev.preventDefault(); if (!state.busy) el.drop.classList.add('is-over'); });
  });
  ['dragleave', 'drop'].forEach(function (type) {
    el.drop.addEventListener(type, function (ev) { ev.preventDefault(); el.drop.classList.remove('is-over'); });
  });
  el.drop.addEventListener('drop', function (ev) { if (ev.dataTransfer && ev.dataTransfer.files) pickFile(ev.dataTransfer.files); });

  // ---------- 复制 ----------

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    return new Promise(function (resolve, reject) {
      var ta = h('textarea', { readonly: '', 'aria-hidden': 'true' });
      ta.value = text;
      ta.style.position = 'fixed'; ta.style.opacity = '0'; ta.style.top = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      if (ok) resolve(); else reject(new Error('copy failed'));
    });
  }

  /** 读屏用的状态行：复制的结果念出来。先清空再写，同一句连着两次也会念 */
  function announce(text) {
    var live = el.result.querySelector('.s2p-live');
    if (!live) return;
    live.textContent = '';
    setTimeout(function () { live.textContent = text; }, 60);
  }

  /** 复制按钮看上去大多叫“复制”，读屏名字里带上复制的是哪一张卡；一张卡有两个按钮时 base 写清复制哪一份 */
  function copyButton(getText, name, base) {
    base = base || '复制';
    var btn = h('button', { class: 'copy', type: 'button', text: base, 'aria-label': base + '：' + name });
    function show(text, ms) {
      btn.textContent = text; btn.setAttribute('aria-label', text + '：' + name);
      announce(text + '：' + name);
      setTimeout(function () { btn.classList.remove('is-done'); btn.textContent = base; btn.setAttribute('aria-label', base + '：' + name); }, ms);
    }
    btn.addEventListener('click', function () {
      copyText(getText()).then(function () {
        btn.classList.add('is-done');
        show('已复制', 1600);
      }, function () {
        show('复制失败，请手动选中', 2400);
      });
    });
    return btn;
  }

  // ---------- 结果页 ----------

  function voice(text) { return h('p', { class: 'voice', text: text }); }

  function statsList(stats) {
    return h('dl', { class: 'stats' }, stats.map(function (st) { return h('div', { class: 'stat' }, [h('dt', { text: st[0] }), h('dd', { text: st[1] })]); }));
  }

  /**
   * 一张提示词卡：工具名、用途、可复制的英文（pre）、中文释义，底下是字数和复制按钮。
   * o = {tool, label, text, zh?, limit?, wide?, pre? (自己拼好的 pre), after? (释义下面再放的东西), copies? [{base, name, get}], countPrefix?,
   *      fold? {open, close, expanded?, onToggle?}（正文太长时先收起一部分，按钮展开；复制的永远是全文）}
   */
  var foldSeq = 0;
  function card(o) {
    var name = o.tool + ' · ' + o.label;
    var count = (o.countPrefix || '') + o.text.length + ' 字符' + (o.limit ? ' / 上限 ' + o.limit : '');
    var copies = o.copies || [{ name: name, get: function () { return o.text; } }];
    var body = [
      o.pre || h('pre', { class: 'prompt-text', lang: 'en', text: o.text }),
      o.zh ? (typeof o.zh === 'string' ? h('p', { class: 'prompt-zh', text: o.zh }) : o.zh) : null
    ];
    var box = h('div', { class: 'prompt-card' + (o.wide ? ' is-wide' : '') });
    var parts = [h('div', { class: 'prompt-head' }, [h('span', { class: 'prompt-tool', text: o.tool }), h('span', { class: 'prompt-label', text: o.label })])];
    if (o.fold) {
      var id = 's2p-fold-' + (++foldSeq);
      var start = !!o.fold.expanded;
      var fold = h('div', { class: 'prompt-fold' + (start ? '' : ' is-folded'), id: id }, body);
      var more = h('button', { class: 'btn btn-ghost prompt-more', type: 'button', 'aria-expanded': start ? 'true' : 'false', 'aria-controls': id, text: start ? o.fold.close : o.fold.open });
      more.addEventListener('click', function () {
        var open = fold.classList.contains('is-folded');
        fold.classList.toggle('is-folded', !open);
        more.setAttribute('aria-expanded', open ? 'true' : 'false');
        more.textContent = open ? o.fold.close : o.fold.open;
        if (o.fold.onToggle) o.fold.onToggle(open);
        // 在卡片中间收起：卡片的开头已经滚出屏幕，就把它拉回来，读到哪儿不至于跟丢
        if (!open && box.getBoundingClientRect().top < 0) box.scrollIntoView({ block: 'start' });
      });
      parts.push(fold, more);
    } else parts = parts.concat(body);
    parts = parts.concat(o.after || []).concat([
      h('div', { class: 'prompt-foot' }, [
        h('span', { class: 'prompt-count num', text: count }),
        h('span', { class: 'prompt-copies' }, copies.map(function (c) { return copyButton(c.get, c.name, c.base); }))
      ])
    ]);
    parts.forEach(function (c) { if (c) box.appendChild(c); });
    return box;
  }

  function promptCard(tool, label, text, zh, limit, wide) {
    return card({ tool: tool, label: label, text: text, zh: zh, limit: limit, wide: wide });
  }

  /** 划掉的原词：英文照抄，词与词之间用顿号 */
  function struck(list) {
    var out = [];
    list.forEach(function (en, i) { if (i) out.push('、'); out.push(h('del', { class: 'prompt-del', text: en })); });
    return out;
  }

  /**
   * 升华版：pre 里把新加的几条标出来，下面逐条写改了什么、原曲量到的是多少。
   * 和完整版逐条比过：为某一处改动换下的原词写在那一处下面（两条为什么不能同时写），其余拿掉的原词列在最后，都划线
   */
  function elevateCard(E, full, tags) {
    var known = (tags || []).map(function (t) { return t.en; });
    var D = elevateDiff(E, full, known, function (a, b) { var c = prompt.conflicts([a, b]); return c.length ? c[0].why || true : null; });
    var pre = h('pre', { class: 'prompt-text' }, markPhrases(E.en, E.changes.map(function (c) { return c.en; })).map(function (s) {
      return s.mark ? h('mark', { class: 'prompt-mark', text: s.text }) : document.createTextNode(s.text);
    }));
    var out = D.dropped.length + D.changes.reduce(function (n, c) { return n + c.replaces.length; }, 0);
    var list = h('div', { class: 'prompt-changes' }, [
      h('p', { class: 'prompt-changes-head', text: '比完整版多改了 ' + E.changes.length + ' 处（上面标色的' + (E.changes.length > 1 ? '那几条），每一处都' : '那一条），') + '对着原曲量到的一个短板' +
        (out ? '；完整版里拿掉的 ' + out + ' 条也列在下面，划了线：' : '：') }),
      h('ul', {}, D.changes.map(function (c) {
        return h('li', {}, [h('b', { class: 'prompt-change-en', text: c.en }), h('span', { class: 'prompt-change-zh', text: c.zh }), h('span', { class: 'prompt-change-why', text: c.why })].concat(
          c.replaces.length ? [h('span', { class: 'prompt-change-out' }, ['换下了完整版里的 '].concat(struck(c.replaces.map(function (r) { return r.en; })),
            c.replaces.some(function (r) { return r.why; }) ? ['（两条不能同时写：' + c.replaces.map(function (r) { return r.why; }).filter(Boolean).join('；') + '）'] : []))] : []));
      }))
    ].concat(D.dropped.length ? [h('p', { class: 'prompt-changes-foot' }, [(D.overLimit ? '为了不超过 1000 字符，' : '') + '升华版还拿掉了完整版里的 '].concat(struck(D.dropped)))] : []));
    return card({
      tool: 'Suno', label: 'Style 升华版（可选）', text: E.en, limit: 1000, wide: true, pre: pre,
      zh: E.zh ? '中文释义：' + E.zh : null, after: [list]
    });
  }

  function bilingualCopies(name, text) {
    var en = { base: text.zh ? '复制英文' : '复制', name: name + '（英文）', get: function () { return text.en; } };
    return text.zh ? [en, { base: '复制中文', name: name + '（中文）', get: function () { return text.zh; } }] : [en];
  }

  function producerCard(P) {
    var box = card({
      tool: 'Song2Prompt', label: '制作人描述', text: P.en, zh: P.zh, wide: true, countPrefix: '英文 ',
      copies: bilingualCopies('Song2Prompt · 制作人描述', P)
    });
    box.classList.add('prompt-producer');
    return box;
  }

  /** 完整描述：英文放 pre（复制它），中文逐段放在下面；两份各有一个复制按钮。全文很长，先收起，按钮展开 */
  function briefCard(B) {
    var paras = B.parts && B.parts.length ? B.parts.map(function (p) { return p.zh; }) : String(B.zh || '').split(/\n{2,}/);
    var zh = B.zh ? h('div', { class: 'prompt-zh prompt-brief-zh' }, paras.filter(Boolean).map(function (t) {
      // 段首的“概览：”“律动与鼓：”是这一段的标签
      var m = /^([^：]{1,8})：/.exec(t);
      return h('p', {}, m ? [h('b', { text: m[1] + '：' }), t.slice(m[0].length)] : [t]);
    })) : null;
    var name = 'Song Brief · 完整描述';
    var long = B.en.length + String(B.zh || '').length > 1200;
    return card({
      tool: 'Song Brief', label: '完整描述（复刻用）', text: B.en, wide: true, zh: zh, countPrefix: B.zh ? '英文 ' : '',
      // 换人声会重画卡片：展开过的就保持展开
      fold: long ? { open: '展开完整描述', close: '收起完整描述', expanded: state.briefOpen, onToggle: function (v) { state.briefOpen = v; } } : null,
      copies: bilingualCopies(name, B)
    });
  }

  function promptsSection(w) {
    var P = w.prompts, box = h('div', { class: 'prompts' });
    var make = {
      producer: function () { return producerCard(P.producer); },
      full: function (wide) { return promptCard('Suno', 'Style 完整版（v4.5 及以后）', P.suno.full, '中文释义：' + P.suno.zh, 1000, wide); },
      short: function (wide) { return promptCard('Suno', 'Style 精简版（v4 等 200 字符上限的版本）', P.suno.short, P.suno.shortZh ? '中文释义：' + P.suno.shortZh : null, 200, wide); },
      exclude: function (wide) { return promptCard('Suno', 'Exclude Styles（排除）', P.suno.exclude, '你选了纯音乐：把人声排除掉。', null, wide); },
      elevate: function () { return elevateCard(P.elevate, P.suno.full, w.tags); },
      brief: function () { return briefCard(P.brief); },
      udio: function (wide) { return promptCard('Udio', '描述（自然语言）', P.udio.en, '中文释义：' + P.udio.zh, null, wide); },
      musicful: function (wide) { return promptCard('Musicful', '描述（曲风 / 速度 / 配器、鼓与音色 / 人声 / 时长）', P.musicful.en, '中文释义：' + P.musicful.zh, null, wide); },
      lyricsRich: function (wide) { return promptCard('Suno', '歌词框 · 结构标签（带段落说明）', P.lyrics.rich, '贴进 Lyrics 框，在标签之间写你的歌词。方括号里冒号后面的说明是社区常用写法；如果生成时被唱出来，就换成「只有标签」那一版。', null, wide); },
      lyricsBare: function (wide) { return promptCard('Suno', '歌词框 · 结构标签（只有标签）', P.lyrics.bare, '[End] 让歌在这里收尾。', null, wide); }
    };
    cardPlan(P).forEach(function (c) { box.appendChild(make[c.id](c.wide)); });
    return box;
  }

  function tagTable(w) {
    var rows = w.tags.map(function (t) {
      return h('tr', { class: t.user ? 'is-user' : t.group === 'elevate' ? 'is-elevate' : '' }, [
        h('td', { class: 'tag-en', text: t.en }),
        h('td', { class: 'tag-zh', text: t.zh }),
        h('td', { class: 'tag-group', text: GROUP_ZH[t.group] || '' }),
        h('td', { class: 'tag-why', text: t.why })
      ]);
    });
    return h('div', { class: 'table-scroll' }, [h('table', { class: 'tags' }, [
      h('thead', {}, [h('tr', {}, [h('th', { scope: 'col', text: '描述词' }), h('th', { scope: 'col', text: '中文' }), h('th', { scope: 'col', text: '类别' }), h('th', { scope: 'col', text: '依据与来源' })])]),
      h('tbody', {}, rows)
    ])]);
  }

  /** 结果页最上面：这次有没有分轨、分得怎么样、哪些结论因此变弱。降级和分得不干净时整段展开，正常时收起细节 */
  function noticeBox(w, res, track) {
    var N = separationNotice(w.evidence, res.separation), tm = res.separation && res.separation.timing;
    var lines = N.lines.slice();
    if (res.separation && res.separation.ok && tm) {
      var sec = function (ms) { return (ms / 1000).toFixed(1); };
      lines.push('这次分离用时 ' + sec(tm.totalMs) + ' 秒（' + (tm.cached ? '模型读缓存' : '下载模型') + ' ' + sec(tm.downloadMs) + ' 秒，启动 ' + sec(tm.initMs) + ' 秒，分离 ' + sec(tm.separateMs) + ' 秒，识别声音类别 ' + sec(tm.tagMs) +
        ' 秒；' + tm.workers + ' 个后台线程，' + tm.segments + ' 段）。');
    }
    var list = lines.length ? h('ul', {}, lines.map(function (t) { return h('li', { text: t }); })) : null;
    var kids = [h('p', { class: 's2p-notice-title', text: N.title })];
    if (list) kids.push(N.kind === 'ok' ? h('details', {}, [h('summary', { text: '分离质量、用时和没有写的内容' }), list]) : list);
    if (N.retry && track && track.file) {
      kids.push(h('button', { class: 'btn btn-ghost', type: 'button', text: '重新分析，再试一次分离', onclick: function () { if (!state.busy) { el.upload.scrollIntoView({ block: 'start' }); run(track, ''); } } }));
    }
    return h('div', { class: 's2p-notice is-' + N.kind, role: 'note' }, kids);
  }

  /** 逐项结论与证据：一条结论一行，后面跟证据的时间（点一下听那一段）、测量值、置信度和来源 */
  function findingsTable(w, track) {
    var dur = state.res ? state.res.f.duration : NaN;
    var box = h('div', { class: 'findings' });
    findingGroups(w.findings).forEach(function (g) {
      var rows = g.rows.map(function (r) {
        var evs = (r.evidence || []).map(function (e) {
          var span = evidenceSpan(e, dur);
          var btn = h('button', { class: 'ev-play', type: 'button', 'aria-pressed': 'false', 'aria-label': '试听 ' + span + (e.zh ? '：' + e.zh : ''), text: span });
          var seg = evidencePlay(e);
          btn.addEventListener('click', function () { listenTo(track, seg.start, seg.len, btn); });
          return h('li', {}, [btn, e.zh ? h('span', { text: e.zh }) : null]);
        });
        var meas = (r.measureList || []).map(function (m) { return h('li', {}, [h('span', { class: 'find-k', text: m.label }), ' ', h('b', { class: 'num', text: m.text })]); });
        // 人声画像的各项：来源写成“自动测量 / 用户选择”，自动测量的数值在测量值那一栏
        var from = !r.profile ? r.sourceZh || '' : r.origin === 'user' ? '用户选择' : r.origin === 'confirmed' ? '用户选择（和自动测量一致）' : '自动测量 · ' + (r.sourceZh || '');
        var conf = [h('b', { class: 'find-level', text: r.levelZh + ' ' + r.confidence.toFixed(2) }), h('span', { text: from })];
        if (r.level === 'low' || r.muted || (r.profile && !r.inPrompts)) conf.push(h('span', { class: 'find-out', text: '不进提示词' }));
        return h('tr', { class: 'is-' + r.level + (r.user ? ' is-user' : '') }, [
          h('th', { scope: 'row', class: 'find-topic', text: r.topic }),
          h('td', { class: 'find-claim' }, [h('p', { text: r.claim })].concat((r.caveats || []).map(function (c) { return h('p', { class: 'find-caveat', text: '注意：' + c }); }))),
          h('td', { class: 'find-ev' }, evs.length ? [h('ul', {}, evs)] : ['—']),
          h('td', { class: 'find-meas' }, (meas.length ? [h('ul', {}, meas)] : []).concat(r.detail ? [h('p', { class: 'find-detail', text: r.detail })] : meas.length ? [] : ['—'])),
          h('td', { class: 'find-conf' }, conf)
        ]);
      });
      var c = g.counts;
      box.appendChild(h('h3', { class: 'find-group' }, [g.title, h('span', { class: 'num', text: g.rows.length + ' 条 · 高 ' + c.high + ' / 中 ' + c.medium + ' / 低 ' + c.low })]));
      box.appendChild(h('div', { class: 'table-scroll' }, [h('table', { class: 'findings-table' }, [
        h('thead', {}, [h('tr', {}, [h('th', { scope: 'col', text: '项目' }), h('th', { scope: 'col', text: '结论' }), h('th', { scope: 'col', text: '证据（点时间试听）' }), h('th', { scope: 'col', text: '测量值' }), h('th', { scope: 'col', text: '置信度 · 来源' })])]),
        h('tbody', {}, rows)
      ])]));
    });
    return box;
  }

  // ---------- 人声画像 ----------

  // 预设存在这台设备的浏览器里（localStorage），只有类目取值，没有音频、音高和测量值
  var PRESET_KEY = 'theone.s2p.voicePresets', PRESET_LIMIT = 24;
  function loadPresets() {
    try {
      var a = JSON.parse(window.localStorage.getItem(PRESET_KEY) || '[]');
      return (Array.isArray(a) ? a : []).map(VP.cleanPreset).filter(Boolean).slice(0, PRESET_LIMIT);
    } catch (e) { return []; }
  }
  function storePresets(list) {
    try { window.localStorage.setItem(PRESET_KEY, JSON.stringify(list)); return true; } catch (e) { return false; }
  }

  /** 改画像里的一项：v 是 undefined 表示回到自动测量（没有测量就是留空），'' / [] 表示这一项不写 */
  function setField(id, v) {
    var p = Object.assign({}, state.voiceProfile || {});
    if (v === undefined) delete p[id]; else p[id] = v;
    state.voiceProfile = VP.clean(p);
    saveChoices(renderPrompts());
  }

  /** 重画画像面板：焦点回到同一个控件上（它没了就回到同一项的第一个控件），折叠状态记在 state.pui 里 */
  function renderProfile(w) {
    var host = state.hosts && state.hosts.profile;
    if (!host) return;
    var a = document.activeElement, key = a && host.contains(a) ? a.getAttribute('data-k') : null;
    host.textContent = '';
    host.appendChild(profilePanel(w));
    if (!key) return;
    var again = null;
    host.querySelectorAll('[data-k]').forEach(function (n) { if (!again && n.getAttribute('data-k') === key) again = n; });
    if (!again) host.querySelectorAll('[data-f]').forEach(function (n) { if (!again && n.getAttribute('data-f') === key.split(':')[0]) again = n.querySelector('[data-k]'); });
    if (again) again.focus({ preventScroll: true });
  }

  var ORIGIN_BADGE = { auto: '自动测量', user: '你选的', confirmed: '你确认了', cleared: '你清空了' };
  var PRESET_NOTE = '预设只存特质的选项（比如「温暖、清澈、男高音、轻颤音」），不存音高、测量值和任何音频数据：它描述的是一类声音，不是谁的声纹，也做不了声音克隆。存在这台设备的浏览器里；套用到另一首歌时，音域仍按那首歌自己的测量。';

  function profilePanel(w) {
    var P = w.profile, pui = state.pui, presets = loadPresets();
    var box = h('section', { class: 'profile', 'aria-label': '人声画像' });
    var rerender = function () { renderProfile(w); };
    var btn = function (text, key, fn) { return h('button', { class: 'pf-act', type: 'button', 'data-k': key, text: text, onclick: fn }); };
    var say = function (text) { pui.msg = text; announce(text); };

    function presetBar() {
      var kids = [h('span', { class: 'preset-label', text: '预设' })];
      presets.forEach(function (p, i) {
        kids.push(h('span', { class: 'preset' }, [
          h('button', { class: 'chip', type: 'button', 'data-k': 'preset:' + i, title: VP.presetSummary(p), 'aria-label': '套用预设「' + p.name + '」：' + VP.presetSummary(p), text: p.name, onclick: function () {
            state.voiceProfile = VP.applyPreset(p);
            // 这首歌还没选人声、也没有人声轨：预设里记着男声 / 女声就一起选上，不然画像不生效
            if (!P && p.vocal) { state.vocal = p.vocal; if (state.syncVocal) state.syncVocal(); }
            say('已套用预设「' + p.name + '」。' + (!P && !p.vocal ? '这个预设没有记男声还是女声：先在上面选人声，画像才生效。' : '音域仍按这首歌自己的测量。'));
            saveChoices(renderPrompts());
          } }),
          h('button', { class: 'preset-del', type: 'button', 'data-k': 'preset-del:' + i, 'aria-label': '删除预设「' + p.name + '」', text: '×', onclick: function () {
            if (!window.confirm('删掉预设「' + p.name + '」？')) return;
            var rest = loadPresets().filter(function (x) { return x.name !== p.name; });
            say(storePresets(rest) ? '已删掉预设「' + p.name + '」。' : '没能删掉：浏览器不让这个网站改存着的东西。');
            rerender();
          } })
        ]));
      });
      if (!presets.length) kids.push(h('span', { class: 'preset-none', text: P ? '还没有存过。把现在这份画像起个名字存下来，下一首歌一点就套用。' : '还没有存过。' }));
      var bar = h('div', { class: 'preset-bar' }, [h('div', { class: 'preset-list', role: 'group', 'aria-label': '人声画像预设' }, kids)]);
      if (P) {
        var input = h('input', { type: 'text', class: 'preset-name', maxlength: '30', 'aria-label': '预设的名字', placeholder: '给这把声音起个名字', value: pui.name != null ? pui.name : P.suggestedName, 'data-k': 'preset-name' });
        input.addEventListener('input', function () { pui.name = input.value; });
        var save = function () {
          var p = P.preset ? VP.cleanPreset({ name: input.value, vocal: P.preset.vocal, traits: P.preset.traits }) : null;
          if (!P.preset) say('画像里还没有可以存的特质：先选几项，或者等自动测量填上。');
          else if (!p) say('先给预设起个名字。');
          else {
            var out = VP.addPreset(loadPresets(), p, PRESET_LIMIT);
            say(storePresets(out.list) ? (out.replaced ? '已更新预设「' : '已存为预设「') + p.name + '」：' + Object.keys(p.traits).length + ' 项特质（' + VP.presetSummary(p) + (Object.keys(p.traits).length > 6 ? ' …' : '') + '）。'
              : '没能存下来：浏览器不让这个网站存东西（可能开着无痕模式）。');
          }
          rerender();
        };
        input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); save(); } });
        bar.appendChild(h('div', { class: 'preset-save' }, [input, h('button', { class: 'btn btn-ghost', type: 'button', 'data-k': 'preset-save', text: '存为预设', onclick: save })]));
      }
      bar.appendChild(h('p', { class: 'preset-note', text: PRESET_NOTE }));
      return bar;
    }
    function message() {
      var m = pui.msg ? h('p', { class: 'profile-msg', text: pui.msg }) : null;
      pui.msg = '';
      return m;
    }

    if (!P) {
      // 画像没生效：纯音乐什么都不出；没选人声（也没有人声轨）时说明怎么让它出现，存过预设的可以直接套用
      if (state.vocal === 'instrumental') return box;
      box.classList.add('is-off');
      box.appendChild(h('p', { class: 'profile-off', text: '选了女声 / 男声 / 男女对唱以后，这里会出现人声画像：声部与音区、音色质地、唱法与技巧、叠唱与和声、制作与空间……你选的每一项都写进下面的提示词。' }));
      if (presets.length) box.appendChild(presetBar());
      var m0 = message();
      if (m0) box.appendChild(m0);
      return box;
    }

    var noteName = {}, byField = {}, inStyle = {};
    P.notes.forEach(function (n) { noteName[n.midi] = n.name; });
    P.categories.forEach(function (c) { c.fields.forEach(function (f) { byField[f.id] = f; }); });
    (P.inStyle || []).forEach(function (id) { inStyle[id] = true; });
    var hasValue = function (f) { return f.type === 'multi' ? f.value.length > 0 : f.value != null; };
    var zhOf = function (f, id) { var c = (f.choices || []).filter(function (x) { return x.id === id; })[0]; return c ? c.zh : ''; };
    var valueText = function (f) {
      if (f.type === 'note') return f.value == null ? '' : noteName[f.value] || '';
      return f.type === 'multi' ? f.value.map(function (id) { return zhOf(f, id); }).join('、') : f.value == null ? '' : zhOf(f, f.value);
    };
    var written = P.rows.filter(function (r) { return r.written; }).length;

    // 标题行：预填了几项、你改了几项、写进提示词几条
    var tools = [];
    if (P.counts.user) tools.push(btn('全部还原为自动测量', 'all-reset', function () { state.voiceProfile = {}; saveChoices(renderPrompts()); }));
    box.appendChild(h('div', { class: 'profile-head' }, [
      h('h3', { text: '人声画像' }),
      h('p', { class: 'profile-sum num', text: '自动测量预填 ' + P.counts.auto + ' 项 · 你改了 ' + P.counts.user + ' 项 · 写进提示词 ' + written + ' 条' }),
      h('div', { class: 'profile-tools' }, tools)
    ]));
    box.appendChild(h('p', { class: 'profile-hint', text: (P.counts.auto
      ? '量得到的（音域、颤音、气声、叠唱宽度、混响尾巴……）已经预填，带着置信度和数值；量不准的（情绪、口音、麦克风距离……）留空，不猜。带 ● 的选项是自动测量的值。'
      : '这一首没有量到可以预填的人声读数（没有分出人声轨，或者人声轨上的读数不够可靠），所以每一项都留空，不猜。') +
      '你选的以你为准，下面的提示词马上跟着改；每一项的来源也写在「逐项结论与证据」里。' }));

    // 矛盾提示：只提示，照你选的写
    if (P.warnings.length) {
      box.appendChild(h('div', { class: 'profile-warn', role: 'status' }, [
        h('p', { class: 'profile-warn-title', text: '有 ' + P.warnings.length + ' 处可能互相矛盾。只是提示，不拦：提示词照你选的写。' }),
        h('ul', {}, P.warnings.map(function (x) { return h('li', { text: x.zh }); }))
      ]));
    }
    var warned = {};
    P.warnings.forEach(function (x) { x.fields.forEach(function (id) { warned[id] = true; }); });

    function chip(f, c, on, fn) {
      var measured = f.auto && (Array.isArray(f.auto) ? f.auto.some(function (p) { return p.value === c.id; }) : f.auto.value === c.id);
      return h('button', { class: 'chip' + (measured ? ' is-measured' : ''), type: 'button', 'aria-pressed': String(on), 'data-k': f.id + ':' + c.id, 'aria-label': measured ? c.zh + '（自动测量的值）' : null, text: c.zh, onclick: fn });
    }
    function fieldRow(f) {
      var k = f.id, lid = 'pf-' + k.replace('.', '-'), ctl;
      if (f.control === 'note') {
        ctl = h('select', { 'data-k': k, 'aria-labelledby': lid }, [h('option', { value: '', text: '不指定' })].concat(P.notes.map(function (n) { return h('option', { value: String(n.midi), text: n.name }); })));
        ctl.value = f.value == null ? '' : String(f.value);
        ctl.addEventListener('change', function () { setField(k, ctl.value === '' ? (f.auto ? '' : undefined) : +ctl.value); });
      } else if (f.type === 'multi') {
        ctl = h('div', { class: 'pf-chips' }, f.choices.map(function (c) {
          var on = f.value.indexOf(c.id) >= 0;
          return chip(f, c, on, function () {
            var next = on ? f.value.filter(function (x) { return x !== c.id; }) : f.value.concat([c.id]);
            setField(k, next.length || f.auto ? next : undefined);
          });
        }));
      } else {
        var chips = f.choices.map(function (c) { return chip(f, c, f.value === c.id, function () { setField(k, f.value === c.id ? (f.auto ? '' : undefined) : c.id); }); });
        if (f.control === 'slider') {
          // 连续量：滑杆拖到哪一档就是哪一档；下面的刻度也能直接点
          var idx = f.choices.map(function (c) { return c.id; }).indexOf(f.value);
          var range = h('input', { type: 'range', class: 'pf-range' + (idx < 0 ? ' is-unset' : ''), min: '0', max: String(f.choices.length - 1), step: '1', value: String(Math.max(0, idx)),
            'aria-labelledby': lid, 'aria-valuetext': idx < 0 ? '未指定' : f.choices[idx].zh, 'data-k': k });
          range.addEventListener('input', function () { range.setAttribute('aria-valuetext', f.choices[+range.value].zh); range.classList.remove('is-unset'); });
          range.addEventListener('change', function () { setField(k, f.choices[+range.value].id); });
          ctl = h('div', { class: 'pf-slider' }, [range, h('div', { class: 'pf-ticks' }, chips)]);
        } else ctl = h('div', { class: f.control === 'steps' ? 'pf-seg' : 'pf-chips' }, chips);
      }
      // 来源、置信度、数值；自动测量但没写进提示词的可以确认，写了的可以拿掉，你动过的可以还原
      var status = f.status;
      if (f.part && f.origin === 'none') status = '继承全曲设置' + (hasValue(byField[f.base]) ? '（' + valueText(byField[f.base]) + '）' : '（全曲这一项也没指定）');
      else if (f.type !== 'note' && !f.part && hasValue(f) && f.written && !inStyle[profileEntryId(k)]) status += ' · 写进了制作人描述；Suno 完整版按字符预算（或矛盾检查）没排进';
      var unwritten = f.origin === 'auto' && (f.type === 'multi' ? f.auto.some(function (p) { return p.plain || p.level === 'low'; }) : !f.written);
      var acts = [];
      if (unwritten) acts.push(btn('确认，写进提示词', k + ':confirm', function () { setField(k, f.type === 'multi' ? f.value.slice() : f.value); }));
      if (f.origin === 'auto' && f.written) acts.push(btn('这一项不写', k + ':clear', function () { setField(k, f.type === 'multi' ? [] : ''); }));
      if (f.origin === 'user' || f.origin === 'confirmed' || f.origin === 'cleared') acts.push(btn(f.auto ? '还原为自动测量' : '清除', k + ':reset', function () { setField(k, undefined); }));
      return h('div', { class: 'pf is-' + f.origin + (warned[k] ? ' is-warned' : ''), role: 'group', 'aria-labelledby': lid, 'data-f': k }, [
        h('div', { class: 'pf-head' }, [
          h('span', { class: 'pf-label', id: lid, text: f.label }),
          f.origin !== 'none' ? h('span', { class: 'pf-badge is-' + f.origin, text: ORIGIN_BADGE[f.origin] + (f.origin === 'auto' && !f.written ? ' · 未写入' : '') }) : null,
          warned[k] ? h('span', { class: 'pf-badge is-warn', text: '见上面的提示' }) : null
        ]),
        ctl,
        h('p', { class: 'pf-status', text: status }),
        acts.length ? h('div', { class: 'pf-acts' }, acts) : null
      ]);
    }
    /** 类目那一行的摘要：现在的取值，一眼看完不用展开 */
    function catSummary(c, fields) {
      var parts = [];
      if (c.id === 'voice') {
        var g = function (id) { return byField[id].value; }, nm = function (id) { return noteName[g(id)]; };
        if (g('lowNote') != null && g('highNote') != null) parts.push(nm('lowNote') + '–' + nm('highNote'));
        if (g('coreLow') != null && g('coreHigh') != null) parts.push('核心 ' + nm('coreLow') + '–' + nm('coreHigh'));
      } else fields.forEach(function (f) { if (hasValue(f)) parts.push(f.summary); });
      return parts.join(' · ');
    }

    // 核心特质：常显，不折叠。它们排在提示词人声那一格的最前面，优先落进 Suno 前 200 字符
    var coreFields = [];
    P.categories.forEach(function (c) { c.fields.forEach(function (f) { if (f.core != null) coreFields.push(f); }); });
    coreFields.sort(function (a, b) { return a.core - b.core; });
    var nCore = coreFields.filter(hasValue).length;
    box.appendChild(h('section', { class: 'profile-core', 'aria-labelledby': 'profile-core-title' }, [
      h('div', { class: 'profile-sec-head' }, [
        h('h4', { id: 'profile-core-title', text: '核心特质' }),
        h('span', { class: 'profile-cat-n num', text: '已选 ' + nCore + ' / ' + coreFields.length }),
        h('span', { class: 'profile-sec-note', text: '排在提示词人声部分的最前面，优先写进 Suno 前 200 个字符' })
      ]),
      h('div', { class: 'pf-grid' }, coreFields.map(fieldRow))
    ]));

    // 更多细节：按类目折叠，每一类带已选计数
    var adv = P.categories.map(function (c) { return { c: c, fields: c.fields.filter(function (f) { return f.core == null; }) }; }).filter(function (x) { return x.fields.length; });
    var nAdv = 0;
    adv.forEach(function (x) { nAdv += x.fields.filter(hasValue).length; });
    box.appendChild(h('div', { class: 'profile-sec-head is-adv' }, [
      h('h4', { text: '更多细节' }),
      h('span', { class: 'profile-cat-n num', text: '已选 ' + nAdv + ' 项' }),
      h('div', { class: 'profile-tools' }, [
        btn('全部展开', 'all-open', function () { adv.forEach(function (x) { pui.cats[x.c.id] = true; }); rerender(); }),
        btn('全部收起', 'all-close', function () { adv.forEach(function (x) { pui.cats[x.c.id] = false; }); rerender(); })
      ])
    ]));

    adv.forEach(function (x) {
      var c = { id: x.c.id, label: x.c.label, hint: x.c.hint, fields: x.fields };
      var kids = [h('p', { class: 'profile-cat-hint', text: c.hint })];
      if (c.id === 'sections') {
        // 主歌、副歌：默认继承全曲设置，要单独设才展开
        [['verse', '主歌'], ['chorus', '副歌']].forEach(function (pt) {
          var fs = c.fields.filter(function (f) { return f.part === pt[0]; }), any = fs.some(function (f) { return f.origin !== 'none'; }), open = any || !!pui.parts[pt[0]];
          kids.push(h('div', { class: 'pf-part' + (open ? ' is-open' : '') }, [
            h('div', { class: 'pf-part-head' }, [
              h('b', { text: pt[1] }),
              h('span', { text: open ? '单独设置：和全曲相同的不重复写' : '继承全曲设置' }),
              btn(open ? '恢复继承全曲' : pt[1] + '单独设置', 'part:' + pt[0], function () {
                pui.parts[pt[0]] = !open;
                if (!open || !any) return rerender();
                var p = Object.assign({}, state.voiceProfile);
                fs.forEach(function (f) { delete p[f.id]; });
                state.voiceProfile = VP.clean(p);
                saveChoices(renderPrompts());
              })
            ])
          ].concat(open ? [h('div', { class: 'pf-grid' }, fs.map(fieldRow))] : [])));
        });
      } else kids.push(h('div', { class: 'pf-grid' }, c.fields.map(fieldRow)));
      var nSet = c.fields.filter(hasValue).length, nAuto = c.fields.filter(function (f) { return f.origin === 'auto' && hasValue(f); }).length;
      var sum = catSummary(c, c.fields);
      var det = h('details', { class: 'profile-cat' + (c.fields.some(function (f) { return warned[f.id]; }) ? ' is-warned' : '') }, [
        h('summary', { 'data-k': 'cat:' + c.id }, [
          h('span', { class: 'profile-cat-name', text: c.label }),
          h('span', { class: 'profile-cat-val' + (sum ? '' : ' is-empty'), text: sum || '未指定' }),
          h('span', { class: 'profile-cat-n num' + (nSet ? '' : ' is-empty'), text: '已选 ' + nSet + (nAuto ? '（自动 ' + nAuto + '）' : '') })
        ])
      ].concat(kids));
      det.open = !!pui.cats[c.id];
      det.addEventListener('toggle', function () { pui.cats[c.id] = det.open; });
      box.appendChild(det);
    });

    box.appendChild(presetBar());
    var m1 = message();
    if (m1) box.appendChild(m1);
    return box;
  }

  function vocalPicker(hint, auto) {
    var box = h('div', { class: 'vocal-pick', role: 'group', 'aria-label': '人声' });
    // 分了轨：男声 / 女声是自动判断的，第一个选项就是“按自动判断”；没分轨：人声要你来确认
    box.appendChild(h('span', { class: 'vocal-label', text: auto ? '人声（自动判断，可以改）' : '人声（手动确认）' }));
    var sync = function () { buttons.forEach(function (b, i) { b.setAttribute('aria-pressed', String(state.vocal === VOCAL_CHOICES[i][0])); }); };
    var buttons = VOCAL_CHOICES.map(function (c) {
      return h('button', {
        class: 'chip', type: 'button', 'aria-pressed': String(state.vocal === c[0]), text: auto && c[0] === '' ? '按自动判断' : c[1],
        onclick: function () {
          if (state.vocal === c[0]) return;
          state.vocal = c[0];
          sync();
          var w = renderPrompts();
          // 退出人声模式（纯音乐，或者没有人声轨时的“不写人声”）：清空画像，和换歌一样，免得下次带回旧描述
          if (!w.profile && !VP.isEmpty(state.voiceProfile)) { state.voiceProfile = {}; state.pui = { cats: {}, parts: {} }; }
          saveChoices(w);
        }
      });
    });
    state.syncVocal = sync;   // 套用预设时预设会带着男声 / 女声一起选上
    buttons.forEach(function (b) { box.appendChild(b); });
    box.setAttribute('aria-describedby', 's2p-vocal-hint');
    box.appendChild(h('p', { id: 's2p-vocal-hint', class: 'vocal-hint',
      text: (auto ? '' : '按主唱选择。同一人叠唱或加和声时，仍选单人主唱。') + (hint || '') }));
    return box;
  }

  /** 十六分网格的鼓型图：三行（底鼓 / 军鼓·拍手 / 踩镲），格子的深浅是这一格的平均力度 */
  function drumGrid(grid, summary) {
    var steps = grid.kick.length, beats = steps / 4;
    var box = h('div', { class: 'steps', role: 'img', 'aria-label': drumLabel(grid, summary) });
    box.style.setProperty('--n', steps);
    box.appendChild(h('span', { class: 'steps-corner' }));
    for (var i = 0; i < steps; i++) {
      var sub = i % 4;
      box.appendChild(h('span', { class: 'steps-head' + (sub === 0 ? ' is-beat' : ''), text: sub === 0 ? String(i / 4 + 1) : SUB[sub] }));
    }
    DRUM_ROWS.forEach(function (row) {
      box.appendChild(h('span', { class: 'steps-label', text: row[1] }));
      grid[row[0]].forEach(function (v, j) {
        var cell = h('span', { class: 'steps-cell' + (j % 4 === 0 ? ' is-beat' : ''), title: row[1] + ' · ' + posName(j) + ' · ' + v.toFixed(2) }, [h('i')]);
        cell.firstChild.style.opacity = Math.max(0.04, Math.min(1, v)).toFixed(2);
        box.appendChild(cell);
      });
    });
    box.appendChild(h('p', { class: 'steps-cap', text: beats + ' 拍 × 4 个十六分。数字是第几拍，& 是后半拍，e / a 是前后两个十六分；颜色越深，这一格越常打、越响。' }));
    return box;
  }

  function chordStrip(pr, roleName) {
    return h('div', { class: 'chord-row' }, [
      h('span', { class: 'chord-role', text: pr.role ? roleName(pr.role) : '' }),
      h('ol', { class: 'chords' }, pr.chords.map(function (c, i) {
        return h('li', { class: 'chord' }, [h('b', { text: c }), h('span', { text: pr.roman[i] }), h('span', { text: pr.degrees[i] })]);
      }))
    ]);
  }

  function octaveChart(oct) {
    var max = Math.max.apply(null, oct.db), floor = max - 30;
    var box = h('div', { class: 'octave', role: 'img', 'aria-label': octaveLabel(oct) });
    oct.db.forEach(function (v, i) {
      var fill = h('i');
      fill.style.height = Math.max(2, Math.round(100 * (v - floor) / (max - floor))) + '%';
      var hz = oct.hz[i];
      box.appendChild(h('span', { class: 'octave-bar', title: hzName(hz) + ' · ' + (v - max).toFixed(1) + ' dB' }, [
        h('span', { class: 'octave-track' }, [fill]),
        h('span', { class: 'octave-val num', text: relDb(v - max) }),
        h('span', { class: 'octave-hz', text: hz >= 1000 ? hz / 1000 + 'k' : String(hz) })
      ]));
    });
    return box;
  }

  /**
   * 图里装不下的段落就左右滑动：图比外框宽时给外框打上 is-scrollable（图名里显示一句“可以左右滑动”），
   * 外框也变成能用键盘聚焦、滚动的区域，名字就是图名
   */
  var chartSeq = 0;
  function scroller(fig, box, capId) {
    var sync = function () {
      var more = box.scrollWidth > box.clientWidth + 1;
      fig.classList.toggle('is-scrollable', more);
      if (more) { box.setAttribute('tabindex', '0'); box.setAttribute('role', 'region'); box.setAttribute('aria-labelledby', capId); }
      else { box.removeAttribute('tabindex'); box.removeAttribute('role'); box.removeAttribute('aria-labelledby'); }
    };
    if (typeof ResizeObserver === 'function') new ResizeObserver(sync).observe(box);
    else setTimeout(sync, 0);
  }
  var SWIPE = '段落多，图可以左右滑动。';

  /**
   * 编曲图：一张真正的表格（读屏能按行列走），行是声部 / 能量层，列是段落；
   * 格子的深浅和鼓型图同一套画法，数写在悬停提示和读屏文字里。两组行之间有一行组名；
   * 段落多时表格比外框宽，左右滑动，行名那一列钉在左边
   */
  function arrangementChart(grid) {
    var m = arrangementModel(grid);
    if (!m) return null;
    var n = m.cols.length, capId = 's2p-arr-cap-' + (++chartSeq);
    var head = h('tr', {}, [h('td', { class: 'arr-corner' })].concat(m.cols.map(function (c) {
      return h('th', { scope: 'col', class: 'arr-head' + (c.main ? ' is-main' : ''), title: c.label + ' · ' + c.time + ' 起' }, [
        h('span', { class: 'arr-sec', text: c.label }), h('span', { class: 'arr-time num', text: c.time })
      ]);
    })));
    var row = function (r) {
      return h('tr', {}, [h('th', { scope: 'row', class: 'arr-label', text: r.label })].concat(r.cells.map(function (c) {
        var fill = h('i');
        fill.style.opacity = Math.max(0.04, c.v).toFixed(2);
        return h('td', { class: 'arr-cell', title: c.title }, [h('span', { class: 'arr-box', 'aria-hidden': 'true' }, [fill]), h('span', { class: 'vh', text: c.text })]);
      })));
    };
    var bodies = m.groups ? m.groups.map(function (g) {
      return h('tbody', { class: 'arr-' + g.id }, [
        h('tr', { class: 'arr-group' }, [h('th', { scope: 'rowgroup', colspan: String(n + 1) }, [h('span', { text: g.label })])])
      ].concat(g.rows.map(row)));
    }) : [h('tbody', {}, m.rows.map(row))];
    var table = h('table', { class: 'arr', 'aria-labelledby': capId }, [h('thead', {}, [head])].concat(bodies));
    table.style.setProperty('--n', n);
    var box = h('div', { class: 's2p-arr table-scroll' + chartDensity(n) }, [table]);
    var fig = h('figure', { class: 's2p-arr-fig' }, [
      h('figcaption', { id: capId }, [arrangementCaption(grid), h('span', { class: 'scroll-hint', text: SWIPE })]),
      box
    ]);
    scroller(fig, box, capId);
    return fig;
  }

  /**
   * 主旋律音域图：每段一根竖条（最低到最高），横线是中位音高，纵轴标 C；有图名，整张图一句读屏文字。
   * 段落多时柱子有最小宽度，图在外框里左右滑动，纵轴钉在左边
   */
  function melodyChart(range) {
    var m = melodyModel(range);
    if (!m) return null;
    var n = m.cols.length, capId = 's2p-mel-cap-' + (++chartSeq);
    var box = h('div', { class: 'mel' + chartDensity(n), role: 'img', 'aria-label': melodyLabel(range) });
    box.style.setProperty('--n', n);
    var axis = h('div', { class: 'mel-axis' }), lines = h('div', { class: 'mel-grid' });
    m.ticks.forEach(function (t) {
      var lab = h('span', { class: 'num', text: t.name }), line = h('i');
      lab.style.bottom = t.pos + '%'; line.style.bottom = t.pos + '%';
      axis.appendChild(lab); lines.appendChild(line);
    });
    box.appendChild(axis);
    box.appendChild(h('span', { class: 'mel-corner' }));
    box.appendChild(lines);
    m.cols.forEach(function (c, i) {
      var col = h('span', { class: 'mel-col', title: c.label + ' · ' + c.text });
      col.style.gridColumn = String(i + 2);
      if (c.lo != null) {
        var bar = h('i', { class: 'mel-bar' });
        bar.style.bottom = c.bottom + '%'; bar.style.height = Math.max(1, c.top - c.bottom) + '%';
        col.appendChild(bar);
        if (c.med != null) { var med = h('i', { class: 'mel-med' }); med.style.bottom = c.med + '%'; col.appendChild(med); }
        var top = h('span', { class: 'mel-hi num' + (c.peak ? ' is-peak' : '') + (c.key ? ' is-key' : ''), text: c.hiName });
        top.style.bottom = c.top + '%';
        col.appendChild(top);
      } else col.appendChild(h('span', { class: 'mel-none', text: '—' }));
      box.appendChild(col);
      var lab = h('span', { class: 'mel-lab', text: c.label });
      lab.style.gridColumn = String(i + 2);
      box.appendChild(lab);
    });
    var wrap = h('div', { class: 'mel-scroll' }, [box]);
    var fig = h('figure', { class: 's2p-melody' }, [
      h('figcaption', { id: capId }, [
        '主旋律音域：每一段一根色条，从这一段最低的音画到最高的音，横线是中位音高；条上标的是这一段的最高音，段落多、柱子窄时只标到达全曲最高音的那几段。纵轴标的是每个 C（C4 是中央 C）。',
        h('span', { class: 'scroll-hint', text: SWIPE })
      ]),
      wrap
    ]);
    scroller(fig, wrap, capId);
    return fig;
  }

  /** 候选速度和各自的验证分 */
  function tempoTable(block) {
    var rows = tempoTableModel(block);
    if (!rows) return null;
    var cols = ['候选', '验证分', '对固定网格的对齐度', '强拍重音', '底鼓 / 军鼓 / 踩镲', '和弦循环', '有音高的音头间隔', '结论'];
    return h('figure', { class: 's2p-tempo' }, [
      h('figcaption', { text: '候选速度与验证分（都是 0–1）。和弦循环、音头间隔两栏是“按这个速度数是几拍（是不是整数拍）”。没有网格支撑的候选不能当选。' +
        (block.kind === 'drift' ? '这首歌的速度在变，候选是按全曲的中位速度折算的。' : '') }),
      h('div', { class: 'table-scroll' }, [h('table', { class: 'tags tempo-cands' }, [
        h('thead', {}, [h('tr', {}, cols.map(function (c) { return h('th', { scope: 'col', text: c }); }))]),
        h('tbody', {}, rows.map(function (r) {
          return h('tr', { class: r.chosen ? 'is-chosen' : r.supported ? '' : 'is-unsupported' }, [
            h('th', { scope: 'row', class: 'num', text: r.bpm }), h('td', { class: 'num', text: r.score }), h('td', { class: 'num', text: r.grid }), h('td', { class: 'num', text: r.accent }),
            h('td', { class: 'num', text: r.lanes }), h('td', { class: 'num', text: r.loop }), h('td', { class: 'num', text: r.ioi }), h('td', { text: r.verdict + (r.relation && !r.chosen ? '：' + r.relation : '') })
          ]);
        }))
      ])])
    ]);
  }

  /** 实测到速度在变时：速度曲线和各段的中位 BPM、范围。固定速度的歌不画 */
  function driftTable(block) {
    var m = driftTableModel(block);
    if (!m) return null;
    var kids = [h('figcaption', { text: '实测的速度变化（不是律动感的变化）。' + m.summary + '。' })];
    if (m.curve) {
      var W = 600, H = 120, pad = 6, C = m.curve, span = Math.max(1e-6, C.t1 - C.t0), rng = Math.max(1e-6, C.hi - C.lo);
      var pts = C.points.map(function (q) { return (pad + (W - 2 * pad) * (q[0] - C.t0) / span).toFixed(1) + ',' + (H - pad - (H - 2 * pad) * (q[1] - C.lo) / rng).toFixed(1); }).join(' ');
      var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('class', 'tempo-curve');
      svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', '速度曲线：' + clockText(C.t0) + ' 到 ' + clockText(C.t1) + '，' + bpmText(C.lo) + ' 到 ' + bpmText(C.hi) + ' BPM');
      var line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
      line.setAttribute('points', pts); line.setAttribute('fill', 'none'); line.setAttribute('vector-effect', 'non-scaling-stroke');
      svg.appendChild(line);
      kids.push(h('div', { class: 'tempo-curve-box' }, [
        h('span', { class: 'tempo-curve-hi num', text: '最高读数 ' + bpmText(C.hi) + ' BPM' }), svg, h('span', { class: 'tempo-curve-lo num', text: '最低读数 ' + bpmText(C.lo) + ' BPM' }),
        h('span', { class: 'tempo-curve-t0 num', text: clockText(C.t0) }), h('span', { class: 'tempo-curve-t1 num', text: clockText(C.t1) })
      ]));
    }
    kids.push(h('div', { class: 'table-scroll' }, [h('table', { class: 'tags tempo-drift' }, [
      h('thead', {}, [h('tr', {}, ['段落', '时间', '中位 BPM', '这一段的最低–最高'].map(function (c) { return h('th', { scope: 'col', text: c }); }))]),
      h('tbody', {}, m.rows.map(function (r) { return h('tr', {}, [h('th', { scope: 'row', text: r.label }), h('td', { class: 'num', text: r.span }), h('td', { class: 'num', text: r.bpm }), h('td', { class: 'num', text: r.range })]); }))
    ])]));
    return h('figure', { class: 's2p-tempo' }, kids);
  }

  function analysisBlock(b, i, extra) {
    return h('li', { class: 'reason' }, [
      h('span', { class: 'reason-no num', 'aria-hidden': 'true', text: String(i + 1) }),
      h('div', { class: 'reason-body' }, [
        h('span', { class: 'reason-label', text: '解读 ' + (i + 1) + ' · ' + b.title }),
        h('h3', { text: b.lead })
      ].concat((b.body || []).map(voice)).concat([b.stats && b.stats.length ? statsList(b.stats) : null]).concat(extra || []))
    ]);
  }

  function writePrompts() {
    return prompt.write(state.res, { vocal: state.vocal || undefined, voiceProfile: state.voiceProfile || undefined });
  }

  function render() {
    var res = state.res, track = state.track, d = res.d;
    var w = writePrompts();
    var root = el.result;
    root.textContent = '';

    // 1. 一句话结论
    var tempoB = w.blocks.filter(function (b) { return b && b.id === 'tempo'; })[0] || null, th = tempoHead(d.tempo, tempoB);
    var head = [
      ['速度', th.value, th.note],
      ['调', d.key.clarity >= 0.5 ? d.key.name : d.key.name + '?', d.key.clarity >= 0.5 && d.key.alt ? '备选 ' + d.key.alt.name : ''],
      ['曲风', w.genre.primary.en, '']
    ];
    var play = h('button', { class: 'play', type: 'button', 'aria-pressed': 'false', text: '从头听' });
    play.addEventListener('click', function () { listenTo(track, 0, Infinity, play); });
    root.appendChild(h('div', { class: 'one' }, [h('div', { class: 'wrap' }, [
      h('span', { class: 'one-eyebrow', text: 'SONG2PROMPT' }),
      h('h2', { class: 'one-name', tabindex: '-1', text: track.name }),
      h('p', { class: 'one-tag', text: w.quick }),
      h('div', { class: 'one-row' }, head.map(function (x) {
        return h('div', { class: 'one-fact' }, [h('span', { text: x[0] }), h('b', { text: x[1] }), x[2] ? h('small', { text: x[2] }) : null]);
      }).concat([play]))
    ])]));

    var body = h('div', { class: 'wrap' });
    root.appendChild(body);
    if (track.saved) body.appendChild(recordBox(track));
    body.appendChild(noticeBox(w, res, track));

    // 2. 提示词
    var promptHost = h('div'), profileHost = h('div', { id: 's2p-profile' });
    body.appendChild(h('section', { class: 'block', 'aria-labelledby': 's2p-h-prompts' }, [
      h('div', { class: 'block-head' }, [
        h('h2', { id: 's2p-h-prompts', text: '提示词' }),
        h('p', { text: '先确认人声和人声画像，再看「制作人描述」，按需要复制 Suno、Udio 或 Musicful 提示词。想逐段核对编曲，可以展开「完整描述」。' })
      ]),
      h('div', { id: 's2p-prompts' }, [vocalPicker(w.vocalHint, w.evidence && w.evidence.mode === 'stems'), profileHost, promptHost]),
      h('p', { class: 's2p-live', role: 'status', 'aria-live': 'polite' })
    ]));

    // 3. 逐项结论与证据：提示词就是从这份数据生成的
    var findHost = h('div');
    body.appendChild(h('section', { class: 'block', 'aria-labelledby': 's2p-h-findings' }, [
      h('div', { class: 'block-head' }, [
        h('h2', { id: 's2p-h-findings', text: '逐项结论与证据' }),
        h('p', { text: '上面的提示词和描述都从这张表生成。每条结论后面是它的证据（点时间可以听那一段）、测量值、置信度和来源；低置信度的只留在表里，不进提示词。' })
      ]),
      findHost
    ]));

    // 4. 每个词从哪儿来
    var tagHost = h('div'), tagNote = h('p');
    body.appendChild(h('section', { class: 'block' }, [
      h('div', { class: 'block-head' }, [h('h2', { text: '每个词从哪儿来' }), tagNote]),
      tagHost
    ]));

    // 5. 解读（块和图在 renderBlocks 里画：换人声时和卡片一起重画）
    var list = h('ol', { class: 'reasons' });
    body.appendChild(h('section', { class: 'block' }, [
      h('div', { class: 'block-head' }, [h('h2', { text: '我听到了什么' }), h('p', { text: '下面每一句都落在这首歌自己的数字和时间点上。' })]),
      list
    ]));

    // 6. 收尾
    body.appendChild(h('div', { class: 'closing' }, [
      voice('描述词给的是方向，不是复印件：拿去生成，挑出最像的那一版，再回来对一对数。'),
      h('span', { class: 'sign', text: '—— THE ONE 扒带室 · Song2Prompt' }),
      h('button', { class: 'btn btn-ghost', type: 'button', text: '换一首再来', onclick: reset })
    ]));

    root.hidden = false;
    state.hosts = { prompt: promptHost, profile: profileHost, tag: tagHost, tagNote: tagNote, find: findHost, blocks: list };
    renderPrompts(w);

    // 发起分析的按钮在听的时候被禁用，焦点掉到了 body：挪到结果的标题上，读屏从这儿接着念
    var lost = document.activeElement;
    var moveFocus = !lost || lost === document.body || el.upload.contains(lost);
    root.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    if (moveFocus) root.querySelector('.one-name').focus({ preventScroll: true });
    return w;
  }

  /**
   * “我听到了什么”：一块一块的解读和图。人声选择会改其中几块（分轨与把握的结论条数、人声、听不出的东西），
   * 所以换人声时和卡片、结论表一起重画，页面上不会一处是旧选择、一处是新选择
   */
  function renderBlocks(list, w) {
    var res = state.res, track = state.track, f = res.f, d = res.d;
    var roleName = sectionNamer(w.blocks, prompt.ROLE_ZH, prompt.ROLE_ZH_EDM);
    var chartHost = h('div');
    list.textContent = '';
    w.blocks.forEach(function (b, i) {
      var extra = [];
      if (b.id === 'form') extra.push(h('figure', { class: 's2p-chart' }, [h('figcaption', { text: '能量曲线：短时响度相对全曲平均（dB）。色带是段落，点一下听这一段。' }), chartHost]));
      if (b.id === 'tempo') { extra.push(tempoTable(b)); extra.push(driftTable(b)); }
      if (b.id === 'drums' && b.grid) extra.push(drumGrid(b.grid, b.summary));
      if (b.id === 'arrangement' && b.grid) extra.push(arrangementChart(b.grid));
      if (b.id === 'melody' && b.range) extra.push(melodyChart(b.range));
      if (b.id === 'harmony' && b.progressions && b.progressions.length) extra.push(h('div', { class: 'chord-strips' }, b.progressions.map(function (pr) { return chordStrip(pr, roleName); })));
      if (b.id === 'sound' && b.octave) extra.push(h('figure', { class: 's2p-octave' }, [h('figcaption', { text: '倍频程能量，相对最强的一带（dB）' }), octaveChart(b.octave)]));
      list.appendChild(analysisBlock(b, i, extra));
    });
    var sections = d.sections.map(function (sc) {
      var name = roleName(sc.role);
      return { t: sc.start, len: Math.max(0.5, sc.end - sc.start), label: name, title: name, cls: sc.role === 'chorus' || sc.role === 'loop' ? 'is-main' : 'is-alt' };
    });
    // 能量图要量宽度：列表已经在页面上、结果页已经显示出来以后才画
    ui.energyChart(chartHost, { id: track.id, name: track.name, f: f }, { height: window.innerWidth < 600 ? 200 : 240, accent: true, bands: sections, track: track, play: listenTo });
  }

  /** 重写人声画像、卡片、结论表、依据表和解读块，保留人声控件的焦点与折叠状态 */
  function renderPrompts(w) {
    if (!state.res || !state.hosts) return;
    if (!w) { w = writePrompts(); announce('提示词和依据表已更新'); }
    var promptHost = state.hosts.prompt, tagHost = state.hosts.tag, tagNote = state.hosts.tagNote;
    renderProfile(w);
    promptHost.textContent = '';
    promptHost.appendChild(promptsSection(w));
    if (state.hosts.find) {
      // 换人声会重画这张表：正在试听的证据片段先停下，免得按钮没了声音还在
      ui.stopPlayback();
      state.hosts.find.textContent = '';
      state.hosts.find.appendChild(findingsTable(w, state.track));
    }
    tagHost.textContent = '';
    tagHost.appendChild(tagTable(w));
    if (state.hosts.blocks) renderBlocks(state.hosts.blocks, w);
    tagNote.textContent = '下表列出 Suno Style 的描述词和依据。' +
      (w.tags.some(function (t) { return t.user; }) ? '斜体行来自你的选择（人声和人声画像里你选的各项）。' : '') +
      (w.tags.some(function (t) { return t.group === 'elevate'; }) ? '类别写着「升华版」的几行只在升华版里：不是原曲的样子，是照着原曲量到的数往前推一步的建议。' : '');
    return w;
  }

  function reset() {
    ui.stopPlayback();
    state.track = null; state.res = null; state.hosts = null;
    el.result.hidden = true;
    el.result.textContent = '';
    el.file.hidden = true;
    setStatus('');
    renderHistory();
    el.upload.scrollIntoView({ block: 'start' });
    el.input.focus({ preventScroll: true });  // “换一首再来”随结果一起没了，焦点交给选文件
  }

  // ---------- 历史记录（存取在 history.js，这里是列表、打开、导出导入和试听） ----------

  function choicesNow() {
    var p = VP.clean(state.voiceProfile);
    return { vocal: state.vocal || '', voiceProfile: VP.isEmpty(p) ? null : p };
  }
  function sourceOf(track) {
    if (track.spec) return { kind: 'demo', name: track.spec.name };
    var f = track.file || {};
    return H.cleanSource({ kind: 'file', name: f.name || track.name, size: f.size, type: f.type, lastModified: f.lastModified });
  }
  function errText(err) {
    if (err && err.name === 'QuotaExceededError') return '浏览器给这个网站的存储空间不够了，删掉几条旧记录再试';
    return (err && err.message) || String(err || '原因不明');
  }
  function histNote(text, isError) {
    if (!el.histNote) return;
    el.histNote.textContent = text || '';
    el.histNote.classList.toggle('is-error', !!isError);
  }

  /** 听完一首就存一条。满了先移出最早的一首，并在历史记录下面说清楚移出了哪一首 */
  function remember(track, res, w) {
    if (!H || !state.histOk || !w) return;
    var now = Date.now();
    var entry = { id: H.newId(now), savedAt: now, updatedAt: now, name: track.name, source: sourceOf(track), summary: summaryOf(res, w), choices: choicesNow() };
    try { entry.bytes = H.toJSON(res).length; } catch (e) { /* 只是估个大小，估不了就不写 */ }
    track.record = entry.id;
    H.add(entry, res).then(function (out) {
      var gone = out.evicted || [];
      histNote('已存进历史记录：' + entry.name + '。' + (!gone.length ? '' : '历史记录最多 ' + H.LIMIT + ' 首，移出了最早的' +
        gone.map(function (g) { return '「' + g.name + '」（' + H.stamp(g.savedAt) + '）'; }).join('、') + '。'));
      H.persist();
      refreshHistory();
    }, function (err) {
      if (track.record === entry.id) track.record = null;
      histNote('「' + entry.name + '」没能存进历史记录：' + errText(err) + '。', true);
      refreshHistory();
    });
  }

  /** 改了人声或人声画像：写回这一首的记录，下次打开还是这样 */
  function saveChoices(w) {
    var track = state.track, id = track && track.record;
    if (!H || !id) return;
    var patch = { choices: choicesNow() };
    if (w) patch.summary = summaryOf(state.res, w);
    H.update(id, patch).then(function () { refreshHistory(); }, function (err) {
      histNote('人声选择没能存进历史记录：' + errText(err) + '。', true);
    });
  }

  function openRecord(id) {
    if (state.busy || !H) return;
    histNote('正在打开…');
    H.load(id).then(function (got) {
      if (state.busy) { histNote(''); return; }  // 等读的时候又开始听一首新的了
      if (!got.entry || !got.res) { histNote('这一条已经不在了（可能在别的标签页里删掉了）。', true); refreshHistory(); return; }
      showRecord(got.entry, got.res);
    }, function (err) { histNote('没能打开这一条：' + errText(err) + '。', true); });
  }

  /** 把存着的 res 和人声选择放回 state，走和听完时同一个 render：页面就是当时那一页 */
  function showRecord(e, res) {
    var prev = { track: state.track, res: state.res, vocal: state.vocal, voiceProfile: state.voiceProfile, pui: state.pui, briefOpen: state.briefOpen };
    var c = restoreChoices(e.choices);
    var spec = e.source && e.source.kind === 'demo' ? demo.DEMOS.filter(function (d) { return d.name === e.source.name; })[0] : null;
    ui.stopPlayback();
    state.track = { id: 'h' + (++state.seq), name: e.name, record: e.id, saved: e, spec: spec || undefined, file: null };
    state.res = res; state.vocal = c.vocal; state.voiceProfile = c.voiceProfile; state.pui = { cats: {}, parts: {} }; state.briefOpen = false;
    el.file.hidden = true;
    try {
      render();
    } catch (err) {
      // 打不开（多半是旧版本存的数据，现在的代码读不了）：退回原来那一页
      state.track = prev.track; state.res = prev.res; state.vocal = prev.vocal; state.voiceProfile = prev.voiceProfile; state.pui = prev.pui; state.briefOpen = prev.briefOpen;
      state.hosts = null;
      el.result.textContent = '';
      el.result.hidden = true;
      if (prev.res) { try { render(); } catch (e2) { state.track = null; state.res = null; } }
      histNote('「' + e.name + '」打不开：' + errText(err) + '。可能是旧版本存的数据；可以先导出 JSON 留着。', true);
      renderHistory();
      return;
    }
    setStatus('打开了历史记录里的「' + e.name + '」：' + H.stamp(e.savedAt) + ' 听的结果，没有重新分析。');
    histNote('');
    renderHistory();
  }

  function sizeText(bytes) { return bytes < 1e6 ? Math.max(1, Math.round(bytes / 1e3)) + ' KB' : (bytes / 1e6).toFixed(1) + ' MB'; }

  function refreshHistory(focusAt) {
    if (!H || !state.histOk) { renderHistory(); return; }
    H.list().then(function (entries) {
      state.entries = entries;
      renderHistory(focusAt);
    }, function (err) {
      state.histOk = false;
      state.histError = errText(err);
      renderHistory();
    });
  }

  function renderHistory(focusAt) {
    if (!el.hist) return;
    el.hist.hidden = false;
    var list = state.entries || [], cur = state.track && state.track.record;
    el.histList.textContent = '';
    if (!H || !state.histOk) {
      el.histCount.textContent = '';
      el.histMsg.hidden = false;
      el.histMsg.textContent = '这个浏览器现在不能在本机存历史记录（' + (state.histError || '没有 IndexedDB') + '）。' +
        '常见于无痕 / 隐私模式、关掉了网站数据，或者直接从本地磁盘打开页面。分析照常能用，只是不会留下记录。';
      historyControls();
      return;
    }
    var bytes = list.reduce(function (n, e) { return n + (finite(e.bytes) ? e.bytes : 0); }, 0);
    el.histCount.textContent = list.length + ' / ' + H.LIMIT + ' 首' + (bytes ? ' · 约 ' + sizeText(bytes) : '');
    var msg = !state.entries ? '' : !list.length ? '还没有记录。听完一首会自动存在这里，下次打开页面还在。'
      : list.length >= H.LIMIT - 9 ? '快满了：存满 ' + H.LIMIT + ' 首以后，每存一首新的就移出最早的一首。想全部留着，先导出 JSON。' : '';
    el.histMsg.hidden = !msg;
    el.histMsg.textContent = msg;
    list.forEach(function (e) {
      var here = e.id === cur;
      el.histList.appendChild(h('li', { class: 'history-item' + (here ? ' is-current' : '') }, [
        h('button', { class: 'history-open', type: 'button', 'aria-current': here ? 'true' : null, onclick: function () { openRecord(e.id); } }, [
          h('span', { class: 'history-name', text: e.name }),
          h('span', { class: 'history-meta', text: historyMeta(e, H.stamp) })
        ]),
        h('button', { class: 'history-act', type: 'button', text: '导出', 'aria-label': '导出 JSON：' + e.name, onclick: function () { exportRecords(e.id); } }),
        h('button', { class: 'history-act', type: 'button', text: '删除', 'aria-label': '删除：' + e.name, onclick: function () { removeRecord(e, list.indexOf(e)); } })
      ]));
    });
    historyControls();
    // 删掉一条以后，焦点落到原来那个位置上的下一条（删光了就交给“导入”）
    if (focusAt != null) {
      var opens = el.histList.querySelectorAll('.history-open');
      (opens[Math.min(focusAt, opens.length - 1)] || el.histImport).focus();
    }
  }

  function historyControls() {
    if (!el.hist) return;
    var ok = !!H && state.histOk, n = (state.entries || []).length;
    el.histExport.disabled = !ok || !n || !!state.exporting;
    el.histImport.disabled = !ok || state.busy;
    el.histClear.disabled = !ok || !n || state.busy;
    Array.prototype.forEach.call(el.histList.querySelectorAll('.history-open'), function (b) { b.disabled = state.busy; });
  }

  function removeRecord(e, at) {
    if (!window.confirm('从历史记录里删掉「' + e.name + '」（' + H.stamp(e.savedAt) + ' 听的）？删掉以后找不回来。')) return;
    H.remove(e.id).then(function () {
      if (state.track && state.track.record === e.id) state.track.record = null;
      histNote('删掉了「' + e.name + '」。');
      refreshHistory(at);
    }, function (err) { histNote('没能删掉：' + errText(err) + '。', true); });
  }

  /** 导出 JSON：一首（id）或全部（不给 id）。每首带上按存着的人声选择写出来的提示词，和完整的分析结果 */
  function exportRecords(id) {
    if (state.exporting || !H) return;
    state.exporting = true;
    historyControls();
    histNote(id ? '正在导出…' : '正在导出全部 ' + (state.entries || []).length + ' 条…');
    (id ? H.load(id).then(function (got) { return [got]; }) : H.all()).then(function (items) {
      items = items.filter(function (it) { return it && it.entry && it.res; });
      if (!items.length) throw new Error('没有能导出的记录');
      var out = items.map(function (it) {
        var c = restoreChoices(it.entry.choices), o = { entry: it.entry, res: it.res };
        try { o.prompts = exportPrompts(prompt.write(it.res, { vocal: c.vocal || undefined, voiceProfile: c.voiceProfile })); }
        catch (err) { o.promptsError = errText(err); }
        return o;
      });
      var now = Date.now(), text = H.toJSON(H.exportDoc(out, now));
      download(text, H.exportName(now, id ? items[0].entry.name : null));
      histNote('导出了 ' + items.length + ' 条（' + sizeText(text.length) + '）。');
    }).catch(function (err) {
      histNote('没能导出：' + errText(err) + '。', true);
    }).then(function () {
      state.exporting = false;
      historyControls();
    });
  }

  function download(text, name) {
    var url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    var a = h('a', { href: url, download: name, hidden: '' });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
  }

  /** 导入导出过的 JSON：同一条（同一个 id）不重复放；放满 99 首为止，不挤掉已有的记录 */
  function importFile(file) {
    if (file.size > 400 * 1024 * 1024) { histNote(file.name + ' 太大了，不像导出的历史记录。', true); return; }
    histNote('正在读 ' + file.name + '…');
    file.text().then(function (text) {
      var got = H.readExport(text);
      if (got.error) throw new Error(got.error);
      if (!got.records.length) throw new Error('里面没有能还原的记录' + (got.bad ? '（' + got.bad + ' 条缺少分析结果）' : ''));
      return H.addMany(got.records).then(function (r) {
        var parts = ['导入了 ' + r.added + ' 条'];
        if (r.dup) parts.push(r.dup + ' 条已经在历史记录里，跳过了');
        if (r.over) parts.push('历史记录最多 ' + H.LIMIT + ' 首，另有 ' + r.over + ' 条放不下，没有导入');
        if (got.bad) parts.push(got.bad + ' 条缺少分析结果，跳过了');
        histNote(parts.join('；') + '。');
        refreshHistory();
      });
    }).catch(function (err) { histNote('没能导入：' + errText(err) + '。', true); });
  }

  if (el.hist) {
    el.histExport.addEventListener('click', function () { exportRecords(null); });
    el.histImport.addEventListener('click', function () { el.histFile.click(); });
    el.histFile.addEventListener('change', function () {
      var f = el.histFile.files && el.histFile.files[0];
      el.histFile.value = '';
      if (f) importFile(f);
    });
    el.histClear.addEventListener('click', function () {
      var n = (state.entries || []).length;
      if (!n || !window.confirm('清空全部 ' + n + ' 条历史记录？清空以后找不回来；想留一份，先点「导出全部为 JSON」。')) return;
      H.clear().then(function () {
        if (state.track) state.track.record = null;
        histNote('历史记录清空了。');
        refreshHistory(0);
      }, function (err) { histNote('没能清空：' + errText(err) + '。', true); });
    });
  }

  // ---------- 试听：从历史记录打开的一页没有存音频 ----------

  /**
   * 所有试听按钮都走这里。示例曲目现场重新合成；从历史记录打开、还没选回音频的，先请你选回原文件，选好就接着放这一段
   */
  function listenTo(track, start, len, btn) {
    if (track && !track.file && !track.pcm && track.spec) track.pcm = demo.renderSong(track.spec);
    if (track && track.saved && !track.file && !track.pcm && track.audio) {
      state.pendingPlay = function () { ui.togglePlay(track, start, len, btn); };
      announce('这条历史记录没有存音频：选回原来的文件就能试听');
      track.audio.input.click();
      return;
    }
    ui.togglePlay(track, start, len, btn);
  }

  /** 从历史记录打开时，结果页最上面那条：什么时候听的、没有重新分析、音频怎么接回来 */
  function recordBox(track) {
    var e = track.saved, line = h('p', { class: 's2p-record-audio' });
    var kids = [h('p', { class: 's2p-notice-title', text: '历史记录：' + H.stamp(e.savedAt) + ' 听的结果，从本机直接读回来，没有重新分析' }), line];
    if (track.spec || (e.source && e.source.kind === 'demo')) {
      line.textContent = track.spec ? '示例曲目的音频没有存，试听时现场重新合成。' : '这首示例在这一版里找不到了，没法试听。';
    } else {
      var input = h('input', { type: 'file', accept: el.input.getAttribute('accept') || 'audio/*', hidden: '' });
      var btn = h('button', { class: 'btn btn-ghost', type: 'button', text: '选回原来的音频' });
      btn.addEventListener('click', function () { state.pendingPlay = null; input.click(); });
      input.addEventListener('change', function () {
        var f = input.files && input.files[0];
        input.value = '';
        if (f) attachAudio(track, f);
      });
      track.audio = { line: line, btn: btn, input: input };
      audioLine(track);
      kids.push(btn, input);
    }
    return h('div', { class: 's2p-notice is-record', role: 'note' }, kids);
  }

  function audioLine(track) {
    var src = track.saved.source || {}, a = track.audio, f = track.file;
    var was = src.name ? '「' + src.name + '」' + (finite(src.size) ? '（' + sizeText(src.size) + '）' : '') : '';
    if (!f) {
      a.line.textContent = '音频没有存进历史记录。想试听，选回原来的文件' + was + '：只用来播放，不会重新分析。直接点试听按钮也会请你选。';
      a.btn.textContent = '选回原来的音频';
      return;
    }
    var same = (!src.name || f.name === src.name) && (!finite(src.size) || f.size === src.size);
    a.line.textContent = '已接上「' + f.name + '」，可以试听了。' + (same ? '' : '注意：它和当时分析的文件' + was + '不一样，试听的时间点可能对不上。');
    a.btn.textContent = '换一个文件';
  }

  function attachAudio(track, file) {
    if (!looksAudio(file)) { track.audio.line.textContent = file.name + ' 不是音频文件。'; return; }
    ui.stopPlayback();
    track.file = file;
    track.id = 'h' + (++state.seq);  // 播放器按 id 缓存解码好的音频：换了文件就换一个 id
    audioLine(track);
    announce(track.audio.line.textContent);
    var then = state.pendingPlay;
    state.pendingPlay = null;
    if (then) then();
  }

  // 给自动化验证用的只读出口：当前这首歌的分离结果摘要和写出来的全部内容
  T.s2p = {
    current: function () { return state.res ? { name: state.track.name, separation: state.res.separation || null, written: writePrompts() } : null; },
    busy: function () { return state.busy; }
  };

  refreshHistory();
  show(currentView());
})();
