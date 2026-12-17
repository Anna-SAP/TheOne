/*
 * Song2Prompt：分轨之后的那一层分析。
 * 输入是浏览器里分离出来的人声轨（伴奏 = 原混音 − 人声）、分离时顺手记下的逐帧统计、
 * 声音类别模型在各个时间窗上的输出，以及 deepListen 在整曲上数出来的小节与段落。
 * 这里只量、不写句子：每一项都带着“在哪些时间量到、量到多少”，句子在 evidence.js 里由这些数生成。
 *
 * 分离不是干净的。两条轨互相漏了多少，这里一并量出来（quality），下游按它给每条结论打置信度：
 *   - 掩码拿不准的能量 ÷ 判给人声的能量：在 87 段带真实分轨的公开数据上，和真实分离质量（SDR）的秩相关是 −0.87
 *   - 伴奏轨里还听得出人声的时间窗占多少
 *   - 人声轨在没人唱的地方还剩多少电平
 */
(function (root) {
  'use strict';
  var T = root.TheOne = root.TheOne || {};
  var need = function (name, file) { return T[name] || (typeof require !== 'undefined' ? require(file) : null); };
  var core = need('sepcore', './sepcore.js'), voice = need('voice', './voice.js');
  var tagdata = function () { return T.tagdata || (typeof require !== 'undefined' ? (function () { try { return require('./tagdata.js'); } catch (e) { return null; } })() : null); };
  var SR = 22050;

  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
  function db(x) { return 10 * Math.log10(Math.max(x, 1e-12)); }
  function r1(x) { return Math.round(x * 10) / 10; }
  function r2(x) { return Math.round(x * 100) / 100; }
  function median(a) {
    if (!a.length) return NaN;
    var s = Array.prototype.slice.call(a).sort(function (x, y) { return x - y; }), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  function tick() { return new Promise(function (r) { setTimeout(r, 0); }); }
  function sigmoid(x) { return 1 / (1 + Math.exp(-x)); }

  // ---------- 1. 分离质量 ----------

  /**
   * 估计的分离质量（dB，越高越干净）。回归自 MUSDB18-HQ 的 87 个片段：
   *   SDR ≈ 2.94 − 7.62·log10(拿不准的能量 ÷ 判给人声的能量)，R² 0.75，残差标准差 1.5 dB。
   * 三档的分界也来自同一批数据：估计值在 8 dB 以上的三分之一，音高中位数与真人声的差 80% 在 0.3 个半音内；
   * 6.4 dB 以下的三分之一，这个差的 80 分位是 7 个半音（常常跟到了别的声部）。
   */
  var SDR_GOOD = 8, SDR_FAIR = 6.4;
  function qualityOf(frames) {
    var sm = 0, sv = 0, sa = 0, i;
    for (i = 0; i < frames.mix.length; i++) { sm += frames.mix[i]; sv += frames.voc[i]; sa += frames.amb[i]; }
    if (!(sm > 0)) return { vocShare: 0, ambShare: 0, sdr: null, tier: 'none' };
    var voc = sv / sm, amb = sa / sm;
    if (voc < 0.005) return { vocShare: r2(voc * 100) / 100, ambShare: r2(amb * 100) / 100, sdr: null, tier: 'none' };
    var sdr = clamp(2.94 - 7.62 * Math.log10(Math.max(amb, 1e-4) / voc), -5, 15);
    return { vocShare: Math.round(voc * 1000) / 1000, ambShare: Math.round(amb * 1000) / 1000, sdr: r1(sdr), tier: sdr >= SDR_GOOD ? 'good' : sdr >= SDR_FAIR ? 'fair' : 'poor' };
  }

  // ---------- 2. 各段里两条轨各有多响 ----------

  function powerSeries(x, hop) {
    var n = Math.floor(x.length / hop), out = new Float64Array(n);
    for (var k = 0; k < n; k++) { var s = 0, o = k * hop; for (var i = 0; i < hop; i++) s += x[o + i] * x[o + i]; out[k] = s / hop; }
    return out;
  }
  function meanBetween(series, hop, t0, t1) {
    var a = clamp(Math.floor(t0 * SR / hop), 0, series.length), b = clamp(Math.ceil(t1 * SR / hop), 0, series.length), s = 0;
    if (b <= a) return 0;
    for (var i = a; i < b; i++) s += series[i];
    return s / (b - a);
  }

  /** 每一段：人声轨、伴奏轨的电平（dBFS，均方），和这一段里有人唱的时间占比 */
  function levelsOf(vp, ap, hop, sections, active, fps, sp) {
    return sections.map(function (s) {
      var v = meanBetween(vp, hop, s.start, s.end), a = meanBetween(ap, hop, s.start, s.end);
      var f0 = Math.round(s.start * fps), f1 = Math.min(active ? active.length : 0, Math.round(s.end * fps)), on = 0;
      for (var i = f0; i < f1; i++) if (active[i]) on++;
      var out = { vocal: r1(db(v)), accomp: r1(db(a)), sung: f1 > f0 ? r2(on / (f1 - f0)) : 0 };
      // 伴奏的声像宽度：侧声道（左减右）比中间（左加右）低多少 dB。人声一般在正中，去掉它以后量到的才是编曲自己铺得多开
      if (sp) { var sd = meanBetween(sp, hop, s.start, s.end); out.accompWidth = a > 1e-9 && sd > 0 ? r1(db(sd) - db(a)) : null; }
      return out;
    });
  }

  // ---------- 3. 声音类别模型：乐器时间线 ----------

  /**
   * 20 类乐器之外的背景音、采样和效果：只能看模型的原始类别（AudioSet 的类名，过线的概率）。
   * 这些类别没有单独标定过，下游最多给到中等置信度，多数只作为低置信度的线索留在依据表里。
   */
  var BACKGROUND = [
    ['Harp', 0.1], ['Choir', 0.1], ['Pizzicato', 0.1], ['Brass instrument', 0.12], ['Harmonica', 0.1], ['String section', 0.12], ['Orchestra', 0.15],
    ['Wind chime', 0.1], ['Chime', 0.1], ['Bell', 0.12], ['Church bell', 0.12], ['Jingle bell', 0.12], ['Tubular bells', 0.12], ['Glockenspiel', 0.12], ['Vibraphone', 0.12],
    ['Marimba, xylophone', 0.12], ['Steelpan', 0.12], ['Singing bowl', 0.12], ['Gong', 0.12], ['Timpani', 0.12], ['Tabla', 0.12],
    ['Tambourine', 0.12], ['Maraca', 0.12], ['Cowbell', 0.12], ['Clapping', 0.12], ['Finger snapping', 0.12], ['Whistling', 0.12],
    ['Theremin', 0.12], ['Sitar', 0.12], ['Didgeridoo', 0.12], ['Bagpipes', 0.12], ['Steel guitar, slide guitar', 0.12],
    ['Scratching (performance technique)', 0.1], ['Distortion', 0.15], ['Echo', 0.15], ['Static', 0.12], ['White noise', 0.12], ['Radio', 0.15],
    ['Bird vocalization, bird call, bird song', 0.12], ['Rain', 0.12], ['Thunder', 0.12], ['Ocean', 0.12], ['Waves, surf', 0.12], ['Wind', 0.12], ['Stream', 0.12], ['Fire', 0.12], ['Crackle', 0.12],
    ['Applause', 0.12], ['Crowd', 0.12], ['Cheering', 0.12], ['Laughter', 0.12], ['Telephone', 0.12], ['Siren', 0.12], ['Heart sounds, heartbeat', 0.12], ['Tick-tock', 0.12], ['Whoosh, swoosh, swish', 0.12]
  ];

  /**
   * 探针：标签器 192 维向量上的 20 个线性分类器（OpenMIC-2018 训练，见 tagdata.js 的说明）。
   * 每个时间窗、每一类给一个等级：4 = 超过“误报 0.5%”的线，3 = 超过“误报 2%”，2 = 超过“误报 5%”，1 = 超过“误报 15%”，0 = 没过线。
   * 这四条线是在 OpenMIC 官方测试集的反例上定的。
   */
  function probeScores(P, embed) {
    var out = new Float32Array(P.classes.length);
    for (var c = 0; c < out.length; c++) {
      var w = P.W[c], s = P.b[c];
      for (var i = 0; i < w.length; i++) s += w[i] * embed[i];
      out[c] = s;
    }
    return out;
  }
  function levelOf(P, c, s) { return P.very && s > P.very[c] ? 4 : s > P.strong[c] ? 3 : s > P.clear[c] ? 2 : s > P.weak[c] ? 1 : 0; }

  /**
   * 模型自带的分类头（AudioSet 类别）给探针把一道关。只对“分类头有判别力”的乐器起作用：
   * OpenMIC 里真有这件乐器的片段，90% 的同类概率都在 0.05 以上的那几类（现在是吉他和钢琴）。
   *   - 一个窗探针过了线，但分类头的同类概率不到 HEAD_FLOOR：不算（OpenMIC 上这种情况 8 条里只有 2 条是真的）
   *   - 一个窗里“像竖琴”的概率比同类概率还高：不算（探针的 20 类里没有竖琴，拨弦的琶音会被它归到吉他或钢琴）
   * 被否决的窗降成“弱”，仍然参与把相邻的段连起来
   */
  var HEAD_FLOOR = 0.01, HEAD_INFORMATIVE = 0.05, RIVALS = { guitar: ['Harp'], piano: ['Harp'] };

  /**
   * 过了“误报 5%”那条线的窗连成一段；中间只隔一个窗、而且那个窗也过了“误报 15%”的线，就并在一起。
   * 窗长 10 秒、步长 5 秒：一段的两头各收进半个步长（只有一个窗时就是窗的中间一半）
   */
  function spansOf(rows, lv, hop, duration) {
    var out = [], k = 0, n = rows.length;
    while (k < n) {
      if (lv[k] < 2) { k++; continue; }
      var a = k, b = k, peak = lv[k], clear = 1;
      for (;;) {
        if (b + 1 < n && lv[b + 1] >= 2) b++;
        else if (b + 2 < n && lv[b + 1] >= 1 && lv[b + 2] >= 2) b += 2;
        else break;
        if (lv[b] > peak) peak = lv[b];
        clear++;
      }
      k = b + 1;
      var t0 = a === 0 ? rows[a].t0 : rows[a].t0 + hop / 2, t1 = b === n - 1 ? Math.min(duration, rows[b].t1) : rows[b].t1 - hop / 2;
      out.push({ t0: r1(t0), t1: r1(Math.max(t0 + hop / 2, t1)), peak: peak, windows: b - a + 1, clear: clear });
    }
    return out;
  }
  function overlap(a0, a1, b0, b1) { return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0)); }

  /**
   * @param {(t0:number,t1:number)=>number} [levelAt] 伴奏轨在一个时间窗里的电平（dB）。比全曲各窗的中位数低 20 dB 以上的窗不看：
   *        尾音、淡出、静音段里模型看到的只是一点余响，什么都可能认出来
   */
  function instrumentsOf(tags, duration, sections, levelAt) {
    var D = tagdata();
    if (!tags || !tags.accomp || !tags.accomp.length || !D || !D.probe) return null;
    var P = D.probe, H = P.head || null, win = tags.window || 10, wins = tags.accomp;
    var hop = wins.length > 1 ? Math.max(1, wins[1].t - wins[0].t) : win;
    var rows = wins.map(function (w) { return { t0: w.t, t1: Math.min(duration, w.t + win), s: probeScores(P, w.embed), logits: w.logits }; });
    var quiet = 0;
    if (levelAt) {
      rows.forEach(function (r) { r.level = levelAt(r.t0, r.t1); });
      var ref = median(rows.map(function (r) { return r.level; }));
      rows.forEach(function (r) { r.quiet = r.level < ref - 20; if (r.quiet) quiet++; });
    }
    var label = function (name) { return D.labels.indexOf(name); };
    var prob = function (row, name) { var i = label(name); return i < 0 ? 0 : sigmoid(row.logits[i]); };
    // 分类头的同类概率：同类的几个 AudioSet 类别里取最大的
    var family = function (row, c) {
      var ix = H.family[c], m = 0;
      for (var i = 0; i < ix.length; i++) { var p = sigmoid(row.logits[ix[i]]); if (p > m) m = p; }
      return m;
    };
    var levels = [];
    var list = P.classes.map(function (id, c) {
      var checked = !!(H && H.p10[c] >= HEAD_INFORMATIVE), vetoed = 0, rivals = RIVALS[id] || [];
      var lv = rows.map(function (r) {
        if (r.quiet) return 0;
        var v = levelOf(P, c, r.s[c]);
        if (v >= 2 && checked) {
          var f = family(r, c), rival = 0;
          rivals.forEach(function (nm) { rival = Math.max(rival, prob(r, nm)); });
          if (f < HEAD_FLOOR || rival > f) { vetoed++; return 1; }
        }
        return v;
      });
      levels.push(lv);
      var spans = spansOf(rows, lv, hop, duration);
      var very = 0, strong = 0, clear = 0, weak = 0, best = -Infinity, bestAt = 0, headSum = 0;
      lv.forEach(function (v, k) {
        if (v >= 4) very++; if (v >= 3) strong++; if (v >= 2) clear++; if (v >= 1) weak++;
        if (v >= 2 && checked) headSum += family(rows[k], c);
        var m = rows[k].s[c] - P.clear[c];
        if (m > best) { best = m; bestAt = k; }
      });
      var covered = 0;
      spans.forEach(function (sp) { covered += sp.t1 - sp.t0; });
      return {
        id: id, auc: P.auc[c], recall: P.recall[c], very: very, strong: strong, clear: clear, weak: weak, windows: rows.length,
        margin: r1(best), bestAt: r1(rows[bestAt].t0), spans: spans, coverage: r2(covered / Math.max(1, duration)),
        // 分类头的同类概率在“听出”的那些窗上的平均，以及 OpenMIC 正例的 5% / 10% 分位（只有吉他、钢琴有）
        head: checked ? { mean: clear ? Math.round(headSum / clear * 1000) / 1000 : 0, p05: H.p05[c], p10: H.p10[c], vetoed: vetoed } : null,
        sections: sections.map(function (s) {
          var o = 0;
          spans.forEach(function (sp) { o += overlap(sp.t0, sp.t1, s.start, s.end); });
          return o >= Math.min(4, 0.4 * (s.end - s.start));
        })
      };
    });
    // 原始类别里用得上的几个限定词：在这件乐器“听出”的那些窗上取平均概率
    function rawOver(inst, names) {
      var lvIdx = P.classes.indexOf(inst), out = {}, n = 0;
      names.forEach(function (nm) { out[nm] = 0; });
      rows.forEach(function (r, k) {
        if (r.quiet || (lvIdx >= 0 && levels[lvIdx][k] < 2)) return;
        n++;
        names.forEach(function (nm) { out[nm] += prob(r, nm); });
      });
      names.forEach(function (nm) { out[nm] = n ? Math.round(out[nm] / n * 1000) / 1000 : 0; });
      out.windows = n;
      return out;
    }
    // 不在 20 类里、只能看原始类别的几样：概率过线的窗连成段（没有标定过，下游只给低置信度）
    function rawSpans(name, thr) {
      var lv = rows.map(function (r) { var p = r.quiet ? 0 : prob(r, name); return p >= 2 * thr ? 3 : p >= thr ? 2 : p >= thr / 2 ? 1 : 0; });
      var sp = spansOf(rows, lv, hop, duration), peak = 0;
      rows.forEach(function (r) { var p = r.quiet ? 0 : prob(r, name); if (p > peak) peak = p; });
      return { name: name, spans: sp, peak: r2(peak) };
    }
    var byId = {};
    list.forEach(function (x) { byId[x.id] = x; });
    // 几件乐器并成一条时间线（小提琴 + 大提琴 = 弓弦乐）：每个窗取其中最高的一档再连成段，同一个窗、同一段时间不会算两遍
    function union(ids) {
      var idx = ids.map(function (id) { return P.classes.indexOf(id); }).filter(function (c) { return c >= 0; });
      if (idx.length < 2) return null;
      var lv = rows.map(function (_, k) { var m = 0; idx.forEach(function (c) { if (levels[c][k] > m) m = levels[c][k]; }); return m; });
      var spans = spansOf(rows, lv, hop, duration), very = 0, strong = 0, clear = 0, weak = 0, covered = 0;
      lv.forEach(function (v) { if (v >= 4) very++; if (v >= 3) strong++; if (v >= 2) clear++; if (v >= 1) weak++; });
      spans.forEach(function (sp) { covered += sp.t1 - sp.t0; });
      return { ids: ids, very: very, strong: strong, clear: clear, weak: weak, windows: rows.length, spans: spans, coverage: r2(covered / Math.max(1, duration)),
        auc: Math.max.apply(null, idx.map(function (c) { return P.auc[c]; })) };
    }
    return {
      window: win, hop: hop, windows: rows.length, quietWindows: quiet, list: list, byId: byId, groups: { strings: union(['cello', 'violin']) },
      qualifiers: {
        piano: rawOver('piano', ['Piano', 'Electric piano', 'Keyboard (musical)']),
        guitar: rawOver('guitar', ['Guitar', 'Acoustic guitar', 'Electric guitar', 'Steel guitar, slide guitar', 'Bass guitar']),
        organ: rawOver('organ', ['Organ', 'Electronic organ', 'Hammond organ']),
        strings: rawOver(null, ['Bowed string instrument', 'String section', 'Violin, fiddle', 'Cello', 'Double bass', 'Pizzicato', 'Orchestra']),
        drums: rawOver('drums', ['Drum kit', 'Drum machine', 'Snare drum', 'Bass drum', 'Hi-hat', 'Cymbal', 'Tambourine'])
      },
      extras: BACKGROUND.filter(function (b) { return label(b[0]) >= 0; }).map(function (b) { return rawSpans(b[0], b[1]); })
        .filter(function (x) { return x.spans.length; }),
      rows: rows.map(function (r, k) { return { t0: r1(r.t0), t1: r1(r.t1), quiet: !!r.quiet, levels: P.classes.map(function (_, c) { return levels[c][k]; }) }; })
    };
  }

  // ---------- 4. 声音类别模型：人声的类别、曲风与情绪的印象 ----------

  var VOCAL_CLASSES = ['Singing', 'Female singing', 'Male singing', 'Child singing', 'Humming', 'Choir', 'Rapping', 'Speech', 'Whispering', 'Chant', 'Yodeling', 'Vocal music', 'A capella', 'Synthetic singing', 'Beatboxing', 'Screaming', 'Shout'];
  var GENRE_CLASSES = ['Pop music', 'Hip hop music', 'Rock music', 'Heavy metal', 'Punk rock', 'Grunge', 'Progressive rock', 'Rock and roll', 'Psychedelic rock', 'Rhythm and blues', 'Soul music', 'Reggae', 'Country', 'Swing music', 'Bluegrass', 'Funk', 'Folk music', 'Jazz', 'Disco', 'Classical music', 'Opera', 'Electronic music', 'House music', 'Techno', 'Dubstep', 'Drum and bass', 'Electronica', 'Electronic dance music', 'Ambient music', 'Trance music', 'Music of Latin America', 'Salsa music', 'Flamenco', 'Blues', 'New-age music', 'Gospel music', 'Ska', 'Independent music', 'Soundtrack music', 'Lullaby'];
  var MOOD_CLASSES = ['Happy music', 'Sad music', 'Tender music', 'Exciting music', 'Angry music', 'Scary music'];

  /** 一组类别在若干时间窗上的平均概率、过 0.1 的窗数，按平均概率排好 */
  function classStats(D, wins, names, keep) {
    var use = wins.filter(function (w) { return !keep || keep(w); });
    return names.map(function (name) {
      var i = D.labels.indexOf(name), sum = 0, over = 0, peak = 0, peakAt = 0;
      if (i < 0 || !use.length) return { name: name, mean: 0, over: 0, peak: 0, peakAt: 0, windows: use.length };
      use.forEach(function (w) { var p = sigmoid(w.logits[i]); sum += p; if (p >= 0.1) over++; if (p > peak) { peak = p; peakAt = w.t; } });
      return { name: name, mean: Math.round(sum / use.length * 1000) / 1000, over: over, peak: r2(peak), peakAt: r1(peakAt), windows: use.length };
    }).sort(function (a, b) { return b.mean - a.mean; });
  }

  function classesOf(tags, phrases) {
    var D = tagdata();
    if (!tags || !D || !D.labels) return null;
    var win = tags.window || 10;
    // 人声轨的窗：至少有 2 秒落在唱的乐句里才算数
    var sungIn = function (w) {
      var o = 0;
      (phrases || []).forEach(function (p) { o += overlap(p.t0, p.t1, w.t, w.t + win); });
      return o >= 2;
    };
    return {
      vocal: tags.vocals && tags.vocals.length ? classStats(D, tags.vocals, VOCAL_CLASSES, phrases ? sungIn : null) : [],
      genre: tags.mix && tags.mix.length ? classStats(D, tags.mix, GENRE_CLASSES) : [],
      mood: tags.mix && tags.mix.length ? classStats(D, tags.mix, MOOD_CLASSES) : []
    };
  }

  // ---------- 5. 鼓的质感：伴奏轨上，按小节里的十六分位置看“新冒出来的能量”落在哪些频段 ----------

  var DN = 1024, DH = 256, EDGES = [0, 120, 300, 1000, 3000, 6000, 11025];

  /**
   * @param {Float32Array} accomp 伴奏轨（单声道）
   * @param {Array<{t0:number,t1:number}>} bars 有鼓的小节（4/4）
   * @param {{halfTime?:boolean}} pattern
   * 返回 null（小节太少）或：
   *   snareHigh  反拍那一下，3 kHz 以上的新能量比 300–3000 Hz 低多少 dB（越负越闷；摇滚鼓组约 −6，闷掉的军鼓约 −19）
   *   hats       6 kHz 以上的新能量比全频低多少 dB（越负越说明没有镲 / 踩镲）
   *   kickLow    第 1 拍那一下，120 Hz 以下占新能量的比例
   *   contrast   最强的格子比中位的格子高多少 dB（图形有多分明）
   */
  async function drumSoundOf(accomp, bars, pattern) {
    if (!bars || bars.length < 4) return null;
    var use = bars.length > 48 ? bars.filter(function (_, i) { return i % Math.ceil(bars.length / 48) === 0; }) : bars;
    var fft = new core.FftPlan(DN), re = new Float64Array(DN), im = new Float64Array(DN), win = new Float64Array(DN), i;
    for (i = 0; i < DN; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / DN);
    var nb = EDGES.length - 1, half = DN / 2, bandOf = new Uint8Array(half + 1);
    for (i = 0; i <= half; i++) { var f = i * SR / DN, e = 0; while (e < nb - 1 && f >= EDGES[e + 1]) e++; bandOf[i] = e; }
    var prof = [];
    for (i = 0; i < 16; i++) prof.push(new Float64Array(nb));
    var prev = new Float64Array(half + 1), cur = new Float64Array(half + 1), counted = 0;
    for (var q = 0; q < use.length; q++) {
      var bar = use[q], step = (bar.t1 - bar.t0) / 16;
      if (!(step > 0.04)) continue;
      var from = Math.round((bar.t0 - 0.06) * SR), to = Math.round((bar.t1 + 0.04) * SR), first = true;
      for (var at = from; at + DN <= to && at + DN <= accomp.length; at += DH) {
        if (at < 0) continue;
        for (i = 0; i < DN; i++) { re[i] = accomp[at + i] * win[i]; im[i] = 0; }
        fft.run(re, im, false);
        for (i = 0; i <= half; i++) cur[i] = re[i] * re[i] + im[i] * im[i];
        if (!first) {
          var tc = (at + DN / 2) / SR, pos = (tc - bar.t0) / step, s16 = Math.round(pos);
          if (s16 >= 0 && s16 < 16 && Math.abs(pos - s16) * step <= 0.035) {
            for (i = 1; i <= half; i++) { var d = cur[i] - prev[i]; if (d > 0) prof[s16][bandOf[i]] += d; }
          }
        }
        var tmp = prev; prev = cur; cur = tmp; first = false;
      }
      counted++;
      if (q % 12 === 11) await tick();
    }
    if (counted < 4) return null;
    var total = prof.map(function (p) { var s = 0; for (var k = 0; k < nb; k++) s += p[k]; return s; });
    var all = total.reduce(function (a, b) { return a + b; }, 0);
    if (!(all > 0)) return null;
    var sum = function (positions, b0, b1) { var s = 0; positions.forEach(function (p) { for (var k = b0; k < b1; k++) s += prof[p][k]; }); return s; };
    var snare = pattern && pattern.halfTime ? [8] : [4, 12], every = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
    var sorted = total.slice().sort(function (a, b) { return a - b; });
    return {
      bars: counted, snareAt: snare,
      snareHigh: r1(db(sum(snare, 4, 6)) - db(sum(snare, 2, 4))),
      hats: r1(db(sum(every, 5, 6)) - db(all)),
      kickLow: r2(sum([0], 0, 1) / Math.max(1e-12, total[0])),
      contrast: r1(db(sorted[15]) - db((sorted[7] + sorted[8]) / 2)),
      beat1: r1(db(total[0]) - db(sorted[15])), backbeat: r1(db(sum(snare, 0, nb) / snare.length) - db((sorted[7] + sorted[8]) / 2))
    };
  }

  // ---------- 6. 串音 ----------

  /** 人声轨在离任何乐句都远（0.5 秒开外）、而混音并不安静的地方还剩多少电平：相对唱着的时候（dB，越负越干净） */
  function vocalFloor(V, mixPower, hop) {
    if (!V || !V._track) return null;
    var tr = V._track, n = tr.level.length, far = new Uint8Array(n).fill(1), reach = Math.round(0.5 * V.fps), i;
    V.activity.phrases.forEach(function (p) {
      for (i = Math.max(0, Math.round(p.t0 * V.fps) - reach); i < Math.min(n, Math.round(p.t1 * V.fps) + reach); i++) far[i] = 0;
    });
    var ref = 0, mixed = [], k;
    for (k = 0; k < mixPower.length; k++) mixed.push(mixPower[k]);
    mixed.sort(function (a, b) { return a - b; });
    ref = mixed[Math.floor(mixed.length * 0.5)] || 0;            // 混音的中位电平：只在混音不比它低 10 dB 的地方看
    var on = 0, onN = 0, off = 0, offN = 0;
    for (i = 0; i < n; i++) {
      var p = Math.pow(10, tr.level[i] / 10);
      if (tr.active[i]) { on += p; onN++; continue; }
      if (!far[i]) continue;
      var mk = Math.min(mixPower.length - 1, Math.floor(i / V.fps * SR / hop));
      if (mixPower[mk] < ref * 0.1) continue;
      off += p; offN++;
    }
    if (onN < 50 || offN < 50) return null;
    return { db: r1(db(off / offN) - db(on / onN)), seconds: r1(offN / V.fps) };
  }

  // ---------- 主入口 ----------

  /**
   * @param {{mix: Float32Array[], vocals: Float32Array[], frames: object, tags: object|null}} input 22.05 kHz
   * @param {{duration:number, sections:Array, bars:Array, pattern:object, drumBars?:number[]}} ctx deepListen 在整曲上数出来的
   * @param {(p:number)=>void} [onProgress]
   */
  async function analyze(input, ctx, onProgress) {
    var report = function (p) { if (onProgress) onProgress(p); };
    var ML = input.mix[0], MR = input.mix[1] || ML, VL = input.vocals[0], VR = input.vocals[1] || VL, n = Math.min(ML.length, VL.length);
    var duration = n / SR, sections = ctx.sections || [];
    var quality = qualityOf(input.frames);
    var V = await voice.analyze({ vocals: [VL, VR], mix: [ML, MR] }, { sections: sections }, function (p) { report(0.7 * p); });
    await tick();
    var vm = new Float32Array(n), am = new Float32Array(n), i;
    for (i = 0; i < n; i++) { vm[i] = (VL[i] + VR[i]) / 2; am[i] = (ML[i] + MR[i]) / 2 - vm[i]; }
    var HOP = 1024, vp = powerSeries(vm, HOP), ap = powerSeries(am, HOP), mp = new Float64Array(vp.length), sp = new Float64Array(vp.length);
    for (i = 0; i < mp.length; i++) {
      var s = 0, sd = 0, o = i * HOP;
      for (var j = 0; j < HOP; j++) {
        var x = (ML[o + j] + MR[o + j]) / 2, y = ((ML[o + j] - VL[o + j]) - (MR[o + j] - VR[o + j])) / 2;   // y：伴奏的侧声道
        s += x * x; sd += y * y;
      }
      mp[i] = s / HOP; sp[i] = sd / HOP;
    }
    // 有没有人声：唱的时间不到 4 秒、也不到全曲的 3%，当作没有（纯音乐，或者只有零星的采样人声）。
    // 还要成句：1.5 秒以上的乐句加起来不到 4 秒的也当作没有。纯器乐曲分离之后，人声轨里剩下的是一堆不到一秒半的碎片
    //（实测一首管弦乐：14 段、最长 1.4 秒、合计 8.5 秒）；真有人唱的四首歌里，1.5 秒以上的乐句占唱的时间的 88% 以上
    var phraseSec = 0;
    (V.activity.phrases || []).forEach(function (ph) { if (ph.t1 - ph.t0 >= 1.5) phraseSec += ph.t1 - ph.t0; });
    var present = V.activity.sung >= 4 && V.activity.share >= 0.03 && phraseSec >= 4;
    var levels = levelsOf(vp, ap, HOP, sections, V._track.active, V.fps, sp);
    var accompWidth = (function () { var a = meanBetween(ap, HOP, 0, duration), b = meanBetween(sp, HOP, 0, duration); return a > 1e-9 && b > 0 ? r1(db(b) - db(a)) : null; })();
    report(0.78);
    var instruments = instrumentsOf(input.tags, duration, sections, function (t0, t1) { return db(meanBetween(ap, HOP, t0, t1)); });
    var classes = classesOf(input.tags, present ? V.activity.phrases : null);
    await tick();
    report(0.84);
    // 有鼓的小节：所在段落的鼓活跃度过 0.35，并且不低于全曲最高那一段的六成（钢琴的起音也可能刚过 0.35）
    var topDrums = sections.reduce(function (mx, sc) { return Math.max(mx, sc.drums || 0); }, 0);
    var drumBars = (ctx.bars || []).filter(function (b) {
      var mid = (b.t0 + b.t1) / 2;
      return sections.some(function (sc) { return mid >= sc.start && mid < sc.end && sc.drums >= Math.max(0.35, 0.6 * topDrums); });
    });
    var drumSound = ctx.meter === 4 || !ctx.meter ? await drumSoundOf(am, drumBars, ctx.pattern) : null;
    report(0.96);
    // 串音：伴奏轨里还听得出人声的窗、人声轨在没人唱的地方的电平
    var voiceIn = null;
    if (instruments && instruments.byId.voice) {
      var vi = instruments.byId.voice;
      voiceIn = { windows: vi.windows, clear: vi.clear, share: r2(vi.clear / Math.max(1, vi.windows)), spans: vi.spans };
    }
    var floor = present ? vocalFloor(V, mp, HOP) : null;
    delete V._track;                                  // 逐帧的轨迹只在这里用，不往外带
    report(1);
    return {
      mode: 'stems', duration: duration, quality: quality,
      crosstalk: { voiceInAccomp: voiceIn, vocalFloor: floor, farRate: V.diction ? V.diction.farRate : null },
      vocal: { present: present, sung: V.activity.sung, share: V.activity.share, first: V.activity.first, last: V.activity.last },
      voice: present ? V : null, levels: levels, accompWidth: accompWidth, instruments: instruments, classes: classes, drumSound: drumSound
    };
  }

  var api = { analyze: analyze, SDR_GOOD: SDR_GOOD, SDR_FAIR: SDR_FAIR, _internals: { qualityOf: qualityOf, instrumentsOf: instrumentsOf, classesOf: classesOf, drumSoundOf: drumSoundOf, spansOf: spansOf, levelsOf: levelsOf, vocalFloor: vocalFloor, probeScores: probeScores } };
  T.stems = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
