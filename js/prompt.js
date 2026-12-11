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

  // ---------- 小工具 ----------

  function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }
  function ramp(x, a, b) { return clamp((x - a) / (b - a), 0, 1); }
  /** 梯形：a→b 上升，b→c 满分，c→d 下降 */
  function trap(x, a, b, c, d) { return x <= b ? ramp(x, a, b) : 1 - ramp(x, c, d); }
  function mean(a) { var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return a.length ? s / a.length : 0; }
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
  function uniq(arr) { var seen = {}; return arr.filter(function (x) { if (seen[x]) return false; seen[x] = 1; return true; }); }
  function cap(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }
  // euphoric、unique 这类开头读 /j/ 的词用 a
  function article(word) { return /^(eu|uni|use|usu|one)/i.test(word) ? 'a' : /^[aeiou]/i.test(word) ? 'an' : 'a'; }

  var NOTE = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
  var NOTE_EN = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

  var ROLE_ZH = {
    intro: '前奏', verse: '主歌', pre: '预副歌', build: '铺垫', chorus: '副歌', bridge: '桥段',
    breakdown: '抽空段', interlude: '间奏', outro: '尾奏', loop: '循环', other: '过渡段'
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

  function features(res) {
    var f = res.f, d = res.d;
    var t = d.tempo;
    // 没有拍子：鼓型和主副歌都是在假网格上叠出来的，不算数
    var p = t.bpm ? d.pattern || d.songPattern || null : null;
    var hasPattern = !!p && (p.fourOnFloor || p.backbeat || p.halfTime || p.dembow);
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
    return {
      f: f, d: d, p: p,
      bpm: t.bpm, grid: t.gridBpm, halved: !!t.halved, free: !!t.free, reliable: !!t.reliable,
      changing: t.changing && t.changing.length === 2 ? t.changing : null,
      meter: d.meter,
      fo: !!(on && p.fourOnFloor), bb: !!(on && p.backbeat), ht: !!(on && p.halfTime), dem: !!(on && p.dembow),
      hats: p ? p.hatDiv : 0, offHats: !!(p && p.offbeatHats), sync: p ? p.syncopation : 0,
      hasPattern: drums && hasPattern, drums: drums,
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
      mode: d.key.mode, clarity: d.key.clarity, penta: f.key.penta,
      seventh: d.chords.seventh, chg: d.chords.changesPerBar,
      onsetRate: f.onsetRate,
      // 每 16 拍的局部速度波动（比例）；150 Hz 以下占全频能量的比例
      drift: t.drift == null ? null : t.drift, lowShare: f.bands ? f.bands.low : null,
      // 有鼓、拍子稳，局部速度却有 0.12%–1% 的浮动：语料里程序化的电子乐都在 0.08% 以下，现场乐队在 0.13% 以上
      human: !!(drums && t.bpm && t.drift != null && t.drift >= 0.0012 && t.drift <= 0.01 && !t.free && !(t.changing && t.changing.length === 2)),
      secs: secs, lift: lift, drumLift: drumLift,
      loop: !!d.loop,
      roles: uniq(secs.map(function (s) { return s.role; }))
    };
  }

  // ---------- 段落小工具 ----------

  /** 段落里的和弦是一个站得住的循环：原样出现两次以上、占了段内一半以上的小节 */
  function steadySec(s) { return (s.chordRepeats || 0) >= 2 && (s.chordCover || 0) >= 0.5; }
  /** 这一段有鼓（和 listen 的分段同一个门槛） */
  function drumOn(s) { return s.drums >= 0.35; }
  function bandsOf(s) { return s.bands || { lo: 0, md: 0, hi: 0 }; }
  /** 段落的中文叫法：同一种段落出现不止一次就编号（副歌 2） */
  function secLabels(secs) {
    var total = {}, seen = {};
    secs.forEach(function (s) { total[s.role] = (total[s.role] || 0) + 1; });
    return secs.map(function (s) {
      seen[s.role] = (seen[s.role] || 0) + 1;
      return (ROLE_ZH[s.role] || ROLE_ZH.other) + (total[s.role] > 1 ? ' ' + seen[s.role] : '');
    });
  }
  /** 英文的位置列表：1, 2, 3 and 4 */
  function andList(arr) { return arr.length <= 1 ? arr.join('') : arr.slice(0, -1).join(', ') + ' and ' + arr[arr.length - 1]; }
  function r2(x) { return Math.round(x * 100) / 100; }
  var NOTE_ZH = NOTE;
  /** MIDI 音高 → 音名（60 = C4） */
  function noteName(m, zh) { m = Math.round(m); return (zh ? NOTE_ZH : NOTE_EN)[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1); }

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

  var GENRES = [
    {
      id: 'house', en: 'house', zh: '浩室（House）', family: 'edm',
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
      id: 'techno', en: 'techno', zh: '科技舞曲（Techno）', family: 'edm',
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
      id: 'trance', en: 'trance', zh: '迷幻舞曲（Trance）', family: 'edm',
      gate: function (F) { return F.fo ? 1 : 0; },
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
      id: 'dancepop', en: 'dance-pop', zh: '舞曲流行（Dance-Pop）', family: 'edm',
      gate: function (F) { return F.fo || F.bb ? 1 : 0; },
      parts: function (F) {
        var form = F.roles.indexOf('verse') >= 0 && F.roles.indexOf('chorus') >= 0;
        return [
          bpmPart(2, F, 108, 116, 130, 136, '舞曲流行'),
          [1.2, F.fo ? 1 : 0.4, F.fo ? '有四踩的段落' : '', '没有四踩'],
          isPart(1.2, form, '主歌 / 副歌分得清', '分不出主歌和副歌'),
          [1, F.lift != null ? ramp(F.lift, 2, 6) : 0, F.lift != null ? '副歌比主歌响 ' + n1(F.lift) + ' dB' : '', F.lift != null ? '副歌只比主歌响 ' + n1(F.lift) + ' dB' : ''],
          rampPart(0.8, F.chg, 0.4, 0.9, '和弦在走（每小节换 ' + n2(F.chg) + ' 次）', '和弦换得少（每小节 ' + n2(F.chg) + ' 次）')
        ];
      },
      refine: function () { return null; }
    },
    {
      id: 'trap', en: 'trap', zh: '陷阱说唱（Trap）', family: 'hiphop',
      gate: function (F) {
        var g = F.halved ? F.grid : F.bpm;
        // 记成半速只说明拍子的数法，没有鼓组就谈不上 trap
        if (!F.drums) return 0;
        return (F.halved || F.ht) && g >= 120 && g <= 175 ? 1 : F.bb && F.bpm >= 65 && F.bpm <= 85 ? 0.5 : 0;
      },
      parts: function (F) {
        return [
          [2.5, ramp(F.sub, 0.4, 0.6) * ramp(F.sustain, 0.5, 0.85), '超低频占低频的 ' + pct(F.sub) + '，持续度 ' + pct(F.sustain) + '：拖着的长音超低频', '没有拖着的长音超低频（超低频 ' + pct(F.sub) + '，持续度 ' + pct(F.sustain) + '）'],
          [1.2, F.hats >= 16 ? 1 : F.hats === 8 ? 0.4 : 0, F.hats >= 16 ? '踩镲铺满十六分' : '', '踩镲不够密'],
          rampPart(1, F.perc, 0.45, 0.65, '打击乐占能量的 ' + pct(F.perc), '打击乐只占 ' + pct(F.perc)),
          isPart(0.8, F.mode === 'minor', '小调', '大调'),
          rampPart(0.8, F.sync, 0.5, 0.75, '底鼓切分（' + pct(F.sync) + ' 落在拍头以外）', '底鼓切分少')
        ];
      },
      refine: function () { return null; }
    },
    {
      id: 'lofi', en: 'lo-fi hip hop', zh: 'Lo-fi 嘻哈', family: 'hiphop',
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
      id: 'boombap', en: 'boom bap hip hop', zh: 'Boom Bap 嘻哈', family: 'hiphop',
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
      id: 'rnb', en: 'R&B', zh: '节奏布鲁斯（R&B）', family: 'hiphop',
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
      id: 'ballad', en: 'pop ballad', zh: '流行抒情（Pop Ballad）', family: 'pop',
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
      id: 'pop', en: 'pop', zh: '流行（Pop）', family: 'pop',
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
      id: 'dnb', en: 'drum and bass', zh: '鼓打贝斯（Drum & Bass）', family: 'edm',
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
      id: 'breakbeat', en: 'breakbeat', zh: '碎拍（Breakbeat）', family: 'edm',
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
      id: 'reggaeton', en: 'reggaeton', zh: '雷鬼动（Reggaeton）', family: 'latin',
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
      id: 'rock', en: 'rock', zh: '摇滚（Rock）', family: 'band',
      // 没有鼓组的长音、钢琴、噪声不该落到摇滚
      gate: function (F) { return !F.drums || F.fo ? 0.2 : F.sub > 0.45 ? 0.4 : 1; },
      parts: function (F) {
        return [
          [1.5, F.bb ? 1 : (F.hasPattern || !F.drums) ? 0.3 : 0.6, F.bb ? '2、4 拍军鼓' : '鼓被中频盖住，图形读不清', ''],
          lowPart(1.5, F.lra, 3.5, 7, '从头到尾都很满（起伏只有 ' + n1(F.lra) + ' LU）', '段落起伏 ' + n1(F.lra) + ' LU，不够满'),
          [1.2, trap(F.perc, 0.25, 0.32, 0.48, 0.55), '持续音和打击乐各占一半（打击乐 ' + pct(F.perc) + '）', '打击乐占 ' + pct(F.perc)],
          lowPart(1, F.sub, 0.15, 0.35, '超低频很少（' + pct(F.sub) + '），低频在 60 Hz 以上', '超低频占 ' + pct(F.sub) + '，太深'),
          rampPart(0.8, F.onsetRate, 2.5, 4, '每秒 ' + n1(F.onsetRate) + ' 个起音，很密', '每秒只有 ' + n1(F.onsetRate) + ' 个起音'),
          bpmPart(0.6, F, 80, 95, 150, 175, '摇滚')
        ];
      },
      refine: function () { return null; }
    },
    {
      id: 'cinematic', en: 'cinematic', zh: '电影配乐（Cinematic）', family: 'score',
      gate: function (F) { return F.drums && !F.free ? 0.4 : 1; },
      parts: function (F) {
        return [
          [1.5, F.free ? 1 : F.drums ? 0 : 0.6, F.free ? '速度不固定（律动稳定度 ' + n2(F.f.pulse) + '）' : '没有固定的鼓型', '有固定的流行鼓型'],
          lowPart(1.5, F.perc, 0.15, 0.35, '以持续音为主（打击乐只占 ' + pct(F.perc) + '）', '打击乐占 ' + pct(F.perc)),
          rampPart(1, F.lra, 5, 10, '起伏 ' + n1(F.lra) + ' LU', '起伏只有 ' + n1(F.lra) + ' LU'),
          rampPart(0.8, F.chg, 0.4, 0.9, '和弦在走（每小节换 ' + n2(F.chg) + ' 次）', '和弦几乎不动')
        ];
      },
      refine: function () { return null; }
    },
    {
      id: 'neoclassical', en: 'neoclassical', zh: '新古典（Neoclassical）', family: 'score',
      gate: function (F) { return F.drums ? 0 : 1; },
      parts: function (F) {
        return [
          [2, F.free ? 1 : 0.3, '速度跟着乐句走（律动稳定度 ' + n2(F.f.pulse) + (F.bpm && F.d.tempo.drift != null ? '，局部速度漂 ' + n1(F.d.tempo.drift * 100) + '%' : '') + '）', '速度是稳的'],
          lowPart(1.5, F.sub, 0.02, 0.1, '完全没有超低频（' + pct(F.sub) + '），是原声乐器的低频', '有超低频（' + pct(F.sub) + '）'),
          rampPart(1.2, F.plr, 13, 17, '峰值比响度高 ' + plrStr(F.plr) + ' dB，没有压缩', '峰值只比响度高 ' + plrStr(F.plr) + ' dB，压过'),
          lowPart(1, F.lufs, -20, -14, '响度只有 ' + lufsStr(F.lufs) + ' LUFS，没按流行母带做', '响度 ' + lufsStr(F.lufs) + ' LUFS，按古典录音来说偏响'),
          lowPart(0.8, F.perc, 0.12, 0.25, '几乎全是持续音（打击乐 ' + pct(F.perc) + '）', '打击乐占 ' + pct(F.perc))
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
      var score = gate * (den ? num / den : 0);
      var ref = gate > 0 ? g.refine(F) : null;
      return { id: g.id, en: ref ? ref.en : g.en, zh: ref ? ref.zh : g.zh, family: g.family, score: score, gate: gate, why: ref ? why.concat([ref.why]) : why, miss: miss };
    });
    out.sort(function (a, b) { return b.score - a.score; });
    return out;
  }

  // ---------- 和声：罗马数字、简谱级数、常见进行的名字 ----------

  var CHORD_RE = /^([A-G][♯♭]?)(m?)$/;
  function parseChord(name) {
    var m = CHORD_RE.exec(name || '');
    if (!m) return null;
    return { root: NOTE.indexOf(m[1]), minor: m[2] === 'm', name: name };
  }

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
      roman: cs.map(function (c) { return roman(c, key); }),
      degrees: cs.map(function (c) { return degree(c, key); }),
      name: name,
      bars: (sec.chords || []).length,
      repeats: sec.chordRepeats || 0,
      cover: sec.chordCover || 0,
      steady: (sec.chordRepeats || 0) >= 2 && (sec.chordCover || 0) >= 0.5
    };
  }

  function nameText(nm) {
    if (!nm) return '';
    if (nm.part) return '里面有一个 2-5-1';
    var sp = /^[0-9]/.test(nm.name) ? ' ' : '';
    return nm.exact ? '就是' + sp + nm.name : '是' + sp + nm.name + '的轮换（从 ' + nm.from + ' 级起）';
  }

  // ---------- 标签 ----------

  function moodTags(F, primary) {
    var energy = (F.drums ? 1 : 0) + ramp(F.lufs, -16, -8) + ramp(F.bpm || 80, 80, 128) + ramp(F.onsetRate, 1.5, 4);
    var E = energy >= 2.6 ? 'high' : energy >= 1.5 ? 'mid' : 'low';
    var minor = F.mode === 'minor';
    var modeWhy = (minor ? '小调' : '大调') + '（' + F.d.key.name + '）';
    var eWhy = (F.drums ? '有完整鼓组，' : '没有成型的鼓，') + lufsStr(F.lufs) + ' LUFS、' + (F.bpm ? n0(F.bpm) + ' BPM、' : '') + '每秒 ' + n1(F.onsetRate) + ' 个起音';
    var quiet = lufsStr(F.lufs) + ' LUFS、每秒 ' + n1(F.onsetRate) + ' 个起音';
    // “留白多”只给起音真的稀的歌：每秒 2 个起音以上的密集音型谈不上留白
    var sparse = F.onsetRate < 2 ? quiet + '，留白多' : quiet + '，能量收着';
    var T = [];
    function add(en, zh, why) { T.push({ en: en, zh: zh, why: why, group: 'mood', slot: 'mood', pri: T.length === 0 ? 80 : T.length === 1 ? 72 : 40, short: T.length < 2 }); }
    var beat = primary.family === 'hiphop' || primary.family === 'edm' || primary.family === 'latin';
    if (!F.tonal) {
      // 调性不清楚（或者根本没有音高），大小调靠不住：只按能量说
      var cw = (F.noise ? '整段接近宽频噪声（平坦度 ' + n2(F.flat) + '），听不出调' : F.atonal ? '几乎全是打击乐（占 ' + pct(F.perc) + '），听不出调' : '调性不清晰（' + n2(F.clarity) + '）') + '，只按能量判断：' + eWhy;
      if (E === 'high') { add('intense', '激烈', cw); add('driving', '推进感强', '每秒 ' + n1(F.onsetRate) + ' 个起音，一直往前推'); }
      else if (E === 'mid') {
        // 没有鼓就不说“推进”；“稳”只给起伏小、速度也稳的
        if (F.drums) add('driving', '有推进感', cw); else add('flowing', '有流动感', cw);
        if (F.flat >= 0.04) add('raw', '粗粝', '频谱里噪声、失真成分多（平坦度 ' + n2(F.flat) + '）');
        else if (F.lra <= 5 && !F.free) add('steady', '稳', '全曲响度起伏只有 ' + n1(F.lra) + ' LU，能量一直在一个水平');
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
    if (F.seventh >= 0.3 && F.tonal) add('jazzy', '爵士味', pct(F.seventh) + ' 的和弦带七音');
    // 能量低的歌（chill、mellow）不配“大合唱感”：那种抬升多半是前面的段落抽得太空
    if (F.lift != null && F.lift >= 5 && E !== 'low') add('anthemic', '大合唱感', '副歌比主歌响 ' + n1(F.lift) + ' dB');
    if (F.swing && F.swing.pct >= 56) add('laid-back', '松弛', '反拍拖后到 ' + F.swing.pct + '%');
    if (primary.id === 'lofi') add('nostalgic', '怀旧', brightStr(F) + '、峰值比响度高 ' + plrStr(F.plr) + ' dB，旧录音的质感');
    if (F.free && !F.drums && !F.atonal) add('contemplative', '沉思', '律动稳定度 ' + n2(F.f.pulse) + '，速度跟着乐句呼吸，没有鼓');
    return { tags: T, energy: E };
  }

  function rhythmTags(F, primary) {
    var T = [];
    // slot 决定它在 Style 里的位置（拍子的“感觉”紧跟 BPM，鼓的细节放在配器后面）；pri 是超长时谁先让位；short 是精简版的候选
    function add(en, zh, why, slot, pri, short) { T.push({ en: en, zh: zh, why: why, group: 'rhythm', slot: slot, pri: pri, short: !!short }); }
    var p = F.p;
    if (!F.drums) {
      // 噪声没有乐句可“推拉”：只说没有固定拍子
      if (F.free && !F.bpm) {
        if (F.noise) add('no fixed pulse', '没有固定拍子', '律动稳定度只有 ' + n2(F.f.pulse) + '，听不出拍子', 'tempo', 85, true);
        else add('rubato, free tempo', '自由速度', '律动稳定度只有 ' + n2(F.f.pulse) + '，局部速度在漂', 'tempo', 85, true);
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
      else add('backbeat on 2 and 4', '2、4 拍军鼓（或拍手）', bar16 ? '军鼓那一路在 2、4 拍最响（' + n2((sn[4] + sn[12]) / 2) + '，第 1、3 拍 ' + n2((sn[0] + sn[8]) / 2) + '）' : '军鼓那一路在 2、4 拍最响', 'drums', 79, true);
    }
    if (F.ht && !F.bb) add('half-time groove', '半速律动', bar16 ? '军鼓最重的是第 3 拍（' + n2(sn[8]) + '），第 2、4 拍只有 ' + n2(sn[4]) + ' / ' + n2(sn[12]) : '军鼓最重的是第 3 拍', 'tempo', 76, true);
    if (F.offHats) add('offbeat open hi-hats', '反拍开镲', '踩镲在每拍后半拍最响', 'drums', 62, true);
    else if (F.hats === 16) add('16th-note hi-hats', '十六分音符踩镲', '踩镲铺满每个十六分', 'drums', 60, true);
    else if (F.hats === 8) add('8th-note hi-hats', '八分音符踩镲', '踩镲走八分', 'drums', 60, true);
    if (F.sync >= 0.65 && !F.fo && !F.dem) add('syncopated kicks', '切分底鼓', pct(F.sync) + ' 的底鼓落在拍头以外', 'drums', 48);
    if (F.swing && F.swing.pct >= 54) {
      var lv = F.swing.level === 16 ? '16th' : '8th', lvz = F.swing.level === 16 ? '十六分音符' : '八分音符';
      var feel = F.swing.pct >= 64 ? 'shuffle' : 'swing';
      add('swung ' + lv + ' notes (~' + F.swing.pct + '% ' + feel + ')', lvz + '摇摆约 ' + F.swing.pct + '%' + (feel === 'shuffle' ? '（接近三连音的 shuffle）' : ''),
        '反拍的' + lvz + '落在 ' + F.swing.pct + '% 处（50% 是完全平直）', 'tempo', 66);
    } else if (F.swing && F.swing.pct <= 52) {
      // 拍子本身有人手的浮动时，不说“量化过”
      if (F.human) add('straight, unswung feel', '平直不摇摆的律动', '反拍正好落在 ' + F.swing.pct + '% 处，没有摇摆', 'tempo', 34);
      else add('straight quantized groove', '量化过的平直律动', '反拍正好落在 ' + F.swing.pct + '% 处，没有摇摆', 'tempo', 34);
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
    if (cp.hatDiv > vp.hatDiv && DIV_ZH[vp.hatDiv] && DIV_ZH[cp.hatDiv]) add('hi-hats double up in the ' + hw, hz + '踩镲加密', '踩镲从主歌的' + DIV_ZH[vp.hatDiv] + '加密到' + hz + '的' + DIV_ZH[cp.hatDiv], 38);
    var htTo = !vp.halfTime || vp.backbeat || cp.halfTime ? null : cp.backbeat ? ['a 2-and-4 backbeat', '回到 2、4 拍'] : cp.dembow ? ['dembow', '换成 dembow'] : cp.fourOnFloor ? ['four-on-the-floor', '换成四踩'] : null;
    if (htTo) add('half-time verses', '主歌是半速鼓', '主歌的军鼓最重在第 3 拍，' + hz + htTo[1], 38);
    return T;
  }

  /** 拍号和速度的稳定程度 */
  function tempoFeelTags(F) {
    var T = [];
    function add(en, zh, why, pri, short) { T.push({ en: en, zh: zh, why: why, group: 'tempo', slot: 'tempo', pri: pri, short: !!short }); }
    // 3/4 只在拍子稳的时候说：自由速度的歌，小节线本身就是猜的
    if (F.meter === 3 && F.bpm && !F.free) add('3/4 time', '3/4 拍', '强拍每 3 拍回来一次：按 3 拍一小节对得最齐', 84, true);
    // 每 16 拍的局部速度在 0.12%–1% 之间浮动：语料里程序化的电子乐都在 0.08% 以下，现场乐队在 0.13% 以上
    if (F.human) add('slight human tempo drift', '有人手的细微速度浮动', '每 16 拍算一次局部速度，波动 ' + n2(F.drift * 100) + '%：不是钉死在网格上的程序化节拍', 30);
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
    if (!F.noise) {
      if (F.sub >= 0.5 && F.sustain >= 0.6) add('deep sustained sub bass', '持续的超低频', '60 Hz 以下占低频能量的 ' + pct(F.sub) + '，持续度 ' + pct(F.sustain), 'instrument', 56, true);
      else if (F.sub >= 0.45) add('deep sub bass', '深沉的超低频', '60 Hz 以下占低频能量的 ' + pct(F.sub), 'instrument', 56, true);
      else if (F.sub <= 0.12 && F.drums) add('tight mid-bass', '紧实的中低频贝斯', '超低频只占 ' + pct(F.sub) + '，低频集中在 60–250 Hz', 'instrument', 56, true);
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
    else if (F.perc <= 0.2) add('lush sustained textures', '饱满绵长的铺底质感', '打击乐成分只占 ' + pct(F.perc) + '，其余都是持续音', 'mix', 42, true);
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
    if (F.penta >= 0.58 && !F.atonal) add('pentatonic melody', '五声音阶旋律', pct(F.penta) + ' 的音高能量落在五声音阶上', 'melody', 50, false, 'melody');
    return T;
  }

  // ---------- 段落 → Suno 歌词框的结构标签 ----------

  function edmFamily(primary) { return primary.family === 'edm'; }

  /** 把细碎的段落合成适合写进歌词框的骨架：相邻同名合并，3 小节以下的并进前一段（前奏除外：短片段里前奏后面那一段要留着） */
  function skeleton(F) {
    var out = [];
    F.secs.forEach(function (s) {
      var last = out[out.length - 1];
      var tiny = s.bars < 3 && s.role !== 'intro' && s.role !== 'outro';
      var bd = bandsOf(s);
      if (last && (last.role === s.role || (tiny && last.role !== 'intro'))) {
        last.bars += s.bars; last.end = s.end;
        last.loudSum += s.loud * s.bars; last.drumSum += s.drums * s.bars; last.loSum += bd.lo * s.bars; last.hiSum += bd.hi * s.bars;
        // 段内的走势按并进来的最后一段算（往下掉的尾巴在最后）
        if (s.role === last.role) last.slopeEnd = s.slope;
        // 鼓型只从同名段落借：并进来的碎段不代表这一段
        if (!last.pattern && s.pattern && last.role === s.role) last.pattern = s.pattern;
        return;
      }
      out.push({ role: s.role, start: s.start, end: s.end, bars: s.bars, loudSum: s.loud * s.bars, drumSum: s.drums * s.bars, loSum: bd.lo * s.bars, hiSum: bd.hi * s.bars,
        pattern: s.pattern, letter: s.letter, slope: s.slope, slopeEnd: s.slope, src: s });
    });
    out.forEach(function (s) { var b = Math.max(1, s.bars); s.loud = s.loudSum / b; s.drums = s.drumSum / b; s.lo = s.loSum / b; s.hi = s.hiSum / b; });
    return out;
  }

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
        if (p && prev && prev.pattern && p.hatDiv > prev.pattern.hatDiv && p.hatDiv >= 16) add('16th hi-hats', '踩镲加密到十六分', 5);
      }
    }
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
      else if (last && s.slopeEnd <= -10) add('fades away', '渐弱消失', 6);
    }
    if (s.role === 'chorus' && s.loud >= 0.5 && !F.quiet) add('full energy', '满能量', 4);
    // 和弦：调可信、这一段的和弦是站得住的循环才写名字
    if (F.tonal && F.bpm && s.src && steadySec(s.src)) {
      var pr = progression(s.src, s.src.key || F.d.key);
      if (pr && pr.chords.length >= 2 && pr.chords.length <= 4) add(pr.chords.join('–'), '和弦 ' + pr.chords.join('–'), 3);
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
    var rich = list.map(function (x) { return '[' + x.label + (x.desc ? ': ' + x.desc : '') + ']'; });
    bare.push('[End]'); rich.push('[End]');
    return { list: list, bare: bare.join('\n'), rich: rich.join('\n'), loop: loop, free: free };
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

  function tempoTag(F, primary) {
    if (!F.bpm) return null;
    // 中途换了速度：两个速度都写，不写一个假的平均值
    if (F.changing) return { en: 'tempo shift from ' + n0(F.changing[0]) + ' to ' + n0(F.changing[1]) + ' BPM', zh: '速度从 ' + n0(F.changing[0]) + ' 变到 ' + n0(F.changing[1]) + ' BPM', why: '按 20 秒一窗分别数拍：前面约 ' + n0(F.changing[0]) + ' BPM，后面约 ' + n0(F.changing[1]) + ' BPM' };
    if (F.free) return { en: 'rubato around ' + n0(F.bpm) + ' BPM', zh: '自由速度（约 ' + n0(F.bpm) + ' BPM）', why: '律动稳定度 ' + n2(F.f.pulse) + '，速度不是一条直线' };
    return { en: n0(F.bpm) + ' BPM', zh: n0(F.bpm) + ' BPM', why: F.halved ? '网格是 ' + n0(F.grid) + ' BPM，按半速记' : '跟拍得到的速度' };
  }

  /** 主和弦是怎么胜出关系调的：占比够高才说“一直围着它转”，否则照实说偏向它、从它起或落在它上 */
  function tonicHow(k) {
    var tn = NOTE[k.tonic] + (k.mode === 'minor' ? 'm' : '');
    var share = k.tonicShare != null ? '占和弦时长的 ' + pct(k.tonicShare) : '';
    if (k.tonicShare >= 0.3) return '和弦一直围着 ' + tn + ' 转（' + share + '）';
    var ends = k.startsOn && k.endsOn ? '开头和结尾都是它' : k.endsOn ? '最后落在它上面' : k.startsOn ? '开头就是它' : '';
    var note = [share, ends].filter(Boolean).join('，');
    return '和弦更偏向 ' + tn + (note ? '（' + note + '）' : '');
  }

  function keyTag(F) {
    var k = F.d.key;
    if (!F.tonal) return null; // 调性不清楚、或者根本没有音高，就不写，免得把生成工具带偏
    return { en: NOTE_EN[k.tonic] + (k.mode === 'major' ? ' major' : ' minor'), zh: k.name, why: '调性清晰度 ' + n2(k.clarity) + (k.switched ? '；' + tonicHow(k) + '，读成关系' + (k.mode === 'minor' ? '小' : '大') + '调' : '') };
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
      if (last && last.key === s.key.name && Math.abs(last.end - s.start) < 0.5) last.end = s.end;
      else runs.push({ key: s.key.name, start: s.start, end: s.end });
    });
    return runs.map(function (r) { return time(r.start) + '–' + time(r.end) + ' 在 ' + r.key; }).join('，') + '，其余部分在 ' + F.d.key.name;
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
        pr.inKey = pr.chords.filter(function (c) { return fitsKey(parseChord(c), own || key); }).length / pr.chords.length;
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
    return { bars: n, two: two / n, perBar: changes / n, text: bars.map(function (b) { return b.join(' '); }).join(' | ') };
  }

  /** 桥段的和弦是不是新的：桥段和拿来比的主歌 / 副歌都得是站得住的循环，调也得可信，才比 */
  function bridgeNovelty(F, br) {
    if (!br || F.atonal || F.d.key.clarity < 0.5 || !steadySec(br)) return null;
    var chordsOf = function (s) { return uniq([].concat.apply([], s.chords || []).filter(function (c) { return c !== 'N'; })); };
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
      label: roles.map(function (r) { return ROLE_ZH[r]; }).join('、'),
      labelEn: roles.join(' or ')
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
        add('key change ' + (step ? step[0] + ' ' : '') + 'to ' + (mk.en || NOTE_EN[mk.tonic] + ' ' + mk.mode) + (finalOnly ? ' in the final ' + hookWord(primary) : ''),
          (finalOnly ? '最后一遍' + (hookWord(primary) === 'drop' ? 'Drop' : '副歌') : '中途') + '转调' + (step ? step[1] : '') + '到 ' + mk.name, modText(F, mods), 60);
      }
      return T;
    }
    // 级数要有可信的调做参照，也要有小节网格才数得出循环；转调排在和声这一组的最后
    if (!F.tonal || !F.bpm) return keyChange(T);
    // 一半以上的和弦不在调里，级数读出来是 ♯vii–♯iii 这种：调和和弦总有一头读错了，不往描述词里写
    var progs = roleProgs(F).filter(function (pr) { return pr.steady && !pr.hedged && pr.inKey >= 0.5; });
    var byRole = {};
    progs.forEach(function (pr) { byRole[pr.role] = pr; });
    var main = byRole.loop || byRole.chorus || byRole.verse;
    var hw = hookWord(primary), hz = hw === 'drop' ? 'Drop' : '副歌';
    var word = { loop: 'looping', chorus: hw, verse: 'verse', pre: edmFamily(primary) ? 'build' : 'pre-chorus', bridge: 'bridge' };
    var wordZh = { loop: '循环', chorus: hz, verse: '主歌', pre: edmFamily(primary) ? 'Build' : '预副歌', bridge: '桥段' };
    var where = function (role) { return role === 'loop' ? '整首' : wordZh[role] || ROLE_ZH[role]; };
    function progWhy(pr) { return where(pr.role) + '里 ' + pr.chords.join('–') + ' 原样循环 ' + pr.repeats + ' 次' + (pr.key ? '（按这一段的 ' + pr.key.name + ' 数）' : ''); }
    var v = byRole.verse && main !== byRole.verse ? byRole.verse : null;
    var same = v && v.roman.join('–') === main.roman.join('–');
    if (main) {
      var en = main.role === 'loop' ? 'looping ' + main.roman.join('–') + ' progression' : main.roman.join('–') + ' ' + (same ? 'progression in verse and ' + hw : word[main.role] + ' progression');
      add(en, (same ? '主歌和' + hz : wordZh[main.role]) + ' ' + main.degrees.join('-') + ' 进行', progWhy(main) + (same ? '，主歌也是这一组' : ''), 74, true);
    }
    if (v && !same) add(v.roman.join('–') + ' verse progression', '主歌 ' + v.degrees.join('-') + ' 进行', progWhy(v), 46);
    // 桥段换到主歌、副歌里没有的和弦：只在比得过的时候说
    var br = byRole.bridge, nov = br ? bridgeNovelty(F, F.secs[br.secIndex]) : null;
    if (br && nov && nov.fresh.length) add('bridge moves to ' + br.roman.join('–'), '桥段换到 ' + br.degrees.join('-'), time(F.secs[br.secIndex].start) + ' 的桥段是 ' + nov.chords.join('–') + '，其中 ' + nov.fresh.join('、') + ' 在' + nov.label + '里没出现过', 30);
    // 和弦节奏：先看主段循环里一小节几个和弦；没有站得住的循环时只报两头的极端值
    // 速度自由（rubato）时小节线是估出来的，“一小节换几次”不作数
    var hr = main && !F.free ? harmonicRhythm(F.secs[main.secIndex]) : null;
    // 一小节一换：4 小节里换 4 次（循环回头那一下也算）；一到两小节一换：换 3 次左右；两小节以上一换：最多换一半
    var hrWhy = hr ? where(main.role) + '的 ' + hr.bars + ' 小节循环换了 ' + n0(hr.perBar * hr.bars) + ' 次和弦（' + hr.text + '）' : '';
    if (hr && hr.two >= 0.5) add('two chords per bar', '一小节两个和弦', where(main.role) + '的 ' + hr.bars + ' 小节循环里 ' + pct(hr.two) + ' 的小节有两个和弦（' + hr.text + '）', 34);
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
    // 只有真的是一个循环才说“单一循环”：短片段里只剩一段，不等于循环
    if (struct.loop) { add('hypnotic single-loop arrangement', '单一循环的编排', '整首没有换段', 70, 'form'); return T; }
    if (struct.free || n < 2 || !F.bpm) return T;
    var first = secs[0];
    if (first.role === 'intro') {
      var noDrums = first.drums < 0.35 && F.drums, noLow = bandsOf(first).lo <= -15 && !F.noise;
      var lowWhy = '35–150 Hz 比全曲中位低 ' + n0(-bandsOf(first).lo) + ' dB';
      if (noDrums && noLow) add('intro without drums or bass', '不带鼓和低频的前奏', time(first.start) + ' 起 ' + first.bars + ' 小节没有鼓，' + lowWhy, 42);
      else if (noDrums) add('beatless intro', '无鼓前奏', time(first.start) + ' 起 ' + first.bars + ' 小节没有鼓', 42);
      else if (noLow) add('intro without bass', '不带低频的前奏', time(first.start) + ' 起 ' + first.bars + ' 小节，' + lowWhy, 30);
    } else if (first.role === 'chorus' && F.lift != null) {
      add('opens on the ' + hw, '一开场就是' + hz, time(0) + ' 起就是' + hz + '（' + first.bars + ' 小节），之后才进主歌', 24);
    }
    // 鼓很晚才进来：前面至少两段完全没有鼓
    if (F.drums) {
      var fi = -1;
      for (var i = 0; i < n; i++) if (drumOn(secs[i])) { fi = i; break; }
      var clean = fi >= 2 && secs.slice(0, fi).every(function (s) { return s.drums < 0.25 && !s.pattern; });
      if (clean) add('drums enter at the first ' + (secs[fi].role === 'chorus' ? hw : secs[fi].role === 'verse' ? 'verse' : 'full section'), '鼓从第一段' + (secs[fi].role === 'chorus' ? hz : secs[fi].role === 'verse' ? '主歌' : ROLE_ZH[secs[fi].role]) + '才进来', time(secs[fi].start) + ' 之前的 ' + fi + ' 段都没有鼓', 38);
      // 主歌全都不带鼓、鼓只在副歌里：这是编排上的大特征
      var vs = secs.filter(function (s) { return s.role === 'verse'; }), cs = secs.filter(function (s) { return s.role === 'chorus'; });
      if (vs.length && cs.some(drumOn) && vs.every(function (s) { return !drumOn(s); })) {
        add('drumless verses', '主歌不带鼓', vs.length + ' 段主歌的鼓活跃度都在 ' + n2(Math.max.apply(null, vs.map(function (s) { return s.drums; }))) + ' 以下，鼓只在' + hz + '里', 44);
      }
    }
    if (F.lift != null && F.lift >= 4) add('big chorus lift', '副歌大幅抬升', '副歌比主歌响 ' + n1(F.lift) + ' dB', 52);
    // 推向副歌的铺垫：紧挨在副歌前面、段内响度一路抬 3 dB 以上
    var bi = -1;
    for (var j = 0; j + 1 < n && bi < 0; j++) if (secs[j + 1].role === 'chorus' && secs[j].role !== 'chorus' && secs[j].role !== 'intro' && secs[j].slope >= 3) bi = j;
    if (bi >= 0) add('rising build into the ' + hw, '推向' + hz + '的蓄力', time(secs[bi].start) + ' 的' + ROLE_ZH[secs[bi].role] + '段内响度一路抬 ' + n1(secs[bi].slope) + ' dB，紧接着进' + hz, 40);
    var br = secs.filter(function (s) { return s.role === 'bridge' || s.role === 'breakdown'; })[0];
    // 和“无鼓前奏”一样：整首本来就没有鼓，谈不上把鼓抽掉
    if (br && br.drums < 0.35 && F.drums) add('stripped-back ' + (br.role === 'bridge' ? 'bridge' : 'breakdown'), '抽掉鼓的' + ROLE_ZH[br.role], time(br.start) + ' 的' + ROLE_ZH[br.role] + '鼓几乎全撤', 46);
    var ch = secs.filter(function (s) { return s.role === 'chorus'; });
    if (ch.length >= 2 && !F.quiet) {
      var dl = ch[ch.length - 1].loud - ch[0].loud;
      if (dl >= 1.5) add('bigger final ' + hw, '最后一遍' + hz + '更响', '最后一遍' + hz + '（' + time(ch[ch.length - 1].start) + '）比第一遍响 ' + n1(dl) + ' dB', 36);
    }
    var last = secs[n - 1];
    if (!F.quiet) {
      if (last.role !== 'chorus' && last.slope <= -10 && last.bars >= 2) add('ending that fades away', '渐弱收尾', '最后 ' + last.bars + ' 小节的' + ROLE_ZH[last.role] + '段内响度往下掉了 ' + n1(-last.slope) + ' dB', 26);
      else if (last.role === 'chorus' && F.drums && last.drums >= 0.6 && last.loud >= -1 && last.slope > -3) add('ends on a full ' + hw, '在满编的' + hz + '上结束', '最后一段就是' + hz + '（' + time(last.start) + ' 起 ' + last.bars + ' 小节），没有尾奏', 26);
    }
    return T;
  }

  // ---------- 拼 Style：排序、矛盾检查、按优先级控长度 ----------

  // Style 的顺序：曲风 → 速度与律动感 → 调与和声 → 情绪 → 人声 / 旋律 → 配器（低频）→ 鼓 → 编曲 → 混音
  var SLOTS = ['genre', 'tempo', 'harmony', 'mood', 'vocal', 'melody', 'instrument', 'drums', 'arrange', 'mix'];
  function orderItems(items) {
    return items.map(function (x, i) { return { x: x, i: i }; }).sort(function (a, b) {
      var sa = SLOTS.indexOf(a.x.slot), sb = SLOTS.indexOf(b.x.slot);
      return (sa < 0 ? 99 : sa) - (sb < 0 ? 99 : sb) || a.i - b.i;
    }).map(function (o) { return o.x; });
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
  var DRUM_WORDS = /\b(drums?|kicks?|snares?|hi-hats?|backbeat|four-on-the-floor|dembow|half-time|sidechain|swung|syncopated)\b|beatless intro|stripped-back/i;
  var CONFLICT_RULES = [
    [/^beatless$/, DRUM_WORDS, '整首没有鼓，却又写了鼓'],
    [/\bdry\b/i, /\b(reverb|hall|plate|cavernous)\b/i, '干声和大混响'],
    [/loud modern master|heavily compressed/, /uncompressed|breathing|open transients/, '压满的母带和大动态'],
    [/wide stereo|stereo-wide image|wider stereo/, /narrow, mono-focused/, '宽声场和窄声场'],
    [/rolled-off highs|muffled/, /bright, airy|brighter/, '高频又暗又亮'],
    [/quantized/, /swung|shuffle|\bswing\b|human tempo drift|^rubato|free tempo|no fixed pulse|tempo shift/, '量化的网格和自由 / 摇摆 / 人手浮动'],
    [/lush sustained textures/, /punchy percussive mix/, '铺底为主和打击为主'],
    [/sustained sub bass/, /tight mid-bass|short, punchy low-end/, '长音超低频和短促的低频'],
    [/sub bass|bass-heavy/, /light low end/, '低频很重又很轻'],
    [/^rubato|free tempo|no fixed pulse/, /human tempo drift|3\/4 time/, '自由速度和固定拍子'],
    [/single-loop/, /chorus lift|drop lift|stripped-back|key change|drums enter|rising build|bigger final|opens on|explosive|final (chorus|drop)/, '单一循环却又写了段落变化'],
    [/mono low end/, /stereo-wide low end/, '低频又收在中间又铺得很开'],
    [/fades away|fade-out/, /ends on a full/, '渐弱收尾和满编收尾'],
    [/big chorus lift/, /explosive (chorus|drop) lift/, '同一件事说两遍'],
    [/static one-chord harmony/, /progression|chord every bar|chords per bar|every bar or two/, '和声不动又在走'],
    [/narrow, mono-focused/, /mono low end/, '同一件事说两遍'],
    [/drumless verses/, /in the verses|half-time verses|drums enter at the first (verse|full)/, '主歌没有鼓又写了主歌的鼓'],
    [/plain triads/, /seventh-chord|jazzy/, '三和弦和七和弦'],
    [/dense wall-of-sound/, /big dynamic contrast/, '音墙和大动态反差'],
    [/^calm$|^chill$|^tender$|^mellow$/, /^intense$|^euphoric$|^anthemic$/, '情绪一静一闹']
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
        if (/^(beatless intro|intro without drums)/.test(ph) && !(secs[0] && secs[0].role === 'intro' && secs[0].drums < 0.35)) out.push({ a: ph, b: null, why: '前奏其实有鼓' });
        if (/^drums enter/.test(ph) && !secs.some(function (s) { return s.drums >= 0.35; })) out.push({ a: ph, b: null, why: '没有哪一段有鼓' });
      });
    }
    return out;
  }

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
    // 副歌几乎没比主歌响：要爆发力
    if (form && F.lift != null && F.lift < 2) add('explosive ' + hw + ' lift', hz + '更有爆发力', '原曲' + hz + (F.lift < 0 ? '反而比主歌轻 ' + n1(-F.lift) : '只比主歌响 ' + n1(F.lift)) + ' dB，这里写得更有爆发力', 'arrange');
    // 没有转调、最后一遍副歌也没更响：流行歌常用的最后一遍升一个全音
    if (form && popish && F.tonal && !modulations(F).length && ch.length >= 2) {
      var dl = ch[ch.length - 1].loud - ch[0].loud;
      if (dl < 1) add('final ' + hw + ' lifted a whole step', '最后一遍' + hz + '升一个全音', '原曲没有转调，最后一遍' + hz + (dl < 0 ? '反而比第一遍轻 ' + n1(-dl) : '只比第一遍响 ' + n1(dl)) + ' dB，这里让它升一个全音再推一次', 'harmony');
    }
    // 不是舞曲却压得很死：留出动态
    if (F.plr < 7 && fam !== 'edm' && fam !== 'hiphop') add('more dynamic, breathing mix', '更有呼吸感的动态', '原曲峰值只比响度高 ' + plrStr(F.plr) + ' dB，压得很满，这里留出动态', 'mix');
    // 流行和舞曲的声场几乎是单声道：打开
    if (F.width != null && F.width < 0.05 && (F.wHi == null || F.wHi < 0.1) && (fam === 'pop' || fam === 'edm')) add('wider stereo image', '更宽的立体声场', '原曲侧声道只占 ' + (F.width < 0.005 ? '不到 1%' : pct(F.width)) + '，这里把声场打开', 'mix');
    return C.slice(0, 4);
  }

  function buildPrompts(F, G, items, struct, opts) {
    var primary = G[0];
    var ctx = { drums: F.drums, sections: F.secs };
    var vocal = opts.vocal && VOCALS[opts.vocal] ? VOCALS[opts.vocal] : null;
    var style = fit(resolve(orderItems(items), ctx), 1000);
    var short = fit(style.filter(function (x) { return x.short; }), 200);
    var en = function (x) { return x.en; }, zhOf = function (x) { return x.zh; };
    var tTag = items.filter(function (x) { return x.isTempo; })[0] || null, kTag = items.filter(function (x) { return x.isKey; })[0] || null;

    // 升华版：改动的几条优先级最高，和它们打架的原词让位
    var changes = elevateChanges(F, G, struct), elevate = null;
    if (changes.length) {
      var up = fit(resolve(orderItems(style.concat(changes)), ctx), 1000);
      changes = changes.filter(function (c) { return up.indexOf(c) >= 0; });
      if (changes.length) elevate = { en: up.map(en).join(', '), zh: up.map(zhOf).join('，'), changes: changes.map(function (c) { return { en: c.en, zh: c.zh, why: c.why }; }), items: up };
    }

    var udio = udioText(F, G, struct, style, vocal, opts);
    var dur = time(F.f.duration);
    var by = function (slot) { return style.filter(function (x) { return x.slot === slot; }); };
    var moods = by('mood'), m1 = moods[0] || null;
    // Musicful：[曲风 / 情绪] + [速度] + [配器：低频、鼓] + [人声] + [时长]
    var inst = by('instrument').slice(0, 2).concat(style.filter(function (x) { return x.slot === 'drums' && x.short; }).slice(0, 2), by('mix').slice(0, 2));
    var mf = [cap((m1 ? m1.en + ' ' : '') + primary.en)].concat(tTag ? [tTag.en] : [], inst.map(en), vocal ? [vocal.en] : [], [dur]);
    var mfZh = [(m1 ? m1.zh : '') + primary.zh.replace(/（.*$/, '')].concat(tTag ? [tTag.zh] : [], inst.map(zhOf), vocal ? [vocal.zh] : [], ['时长 ' + dur]);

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

  /** Udio / 通用的自然语言描述：开头一句定调，然后律动、和声、配器、结构、制作，每一句都只复述 Style 里量到的词 */
  function udioText(F, G, struct, style, vocal, opts) {
    var primary = G[0];
    var by = function (slot) { return style.filter(function (x) { return x.slot === slot; }); };
    var tTag = style.filter(function (x) { return x.isTempo; })[0], kTag = style.filter(function (x) { return x.isKey; })[0];
    var moods = by('mood'), m1 = moods[0] ? moods[0].en : '', m2 = moods[1] ? moods[1].en : '';
    var three = style.some(function (x) { return x.en === '3/4 time'; });
    var en = [], zh = [];
    en.push(cap(article(m1 || primary.en) + ' ' + (m1 ? m1 + (m2 ? ', ' + m2 + ' ' : ' ') : '') + primary.en + ' track' +
      (tTag ? (F.free ? ', ' + tTag.en : ' at ' + tTag.en) : '') + (three ? ' in 3/4 time' : '') + (kTag ? (three ? ', in ' : ' in ') + kTag.en : '') + '.'));
    zh.push('一首' + (moods[0] ? moods[0].zh + (moods[1] ? '、' + moods[1].zh : '') + '的' : '') + primary.zh.replace(/（.*$/, '') + (tTag ? '，' + tTag.zh : '') + (three ? '，3/4 拍' : '') + (kTag ? '，' + kTag.zh : '') + '。');
    var groove = grooveSentence(F, primary);
    en.push(groove.en); zh.push(groove.zh);
    function list(items, labelEn, labelZh, sep) {
      if (!items.length) return;
      en.push(labelEn + items.map(function (x) { return x.en; }).join(', ') + '.');
      zh.push(labelZh + items.map(function (x) { return x.zh; }).join(sep || '，') + '。');
    }
    // 律动那句已经说过的鼓型、踩镲、摇摆、泵感不再重复
    var said = /^(dembow rhythm|four-on-the-floor kick|trap drums|backbeat on 2 and 4|half-time groove|offbeat open hi-hats|16th-note hi-hats|8th-note hi-hats|sidechain pumping|swung |dense, pounding drums|beatless|rubato, free tempo|no fixed pulse|3\/4 time)/;
    list(by('tempo').concat(by('drums')).filter(function (x) { return !x.isTempo && !said.test(x.en); }), 'Rhythm details: ', '律动细节：');
    list(by('harmony').filter(function (x) { return !x.isKey; }), 'Harmony: ', '和声：');
    list(by('melody').concat(by('instrument')), 'Sound sources: ', '声部：');
    var form = formSentence(F, struct);
    if (form) { en.push(form.en); zh.push(form.zh); }
    if (!struct.loop) list(by('arrange'), 'Arrangement: ', '编曲：');
    // 制作那一句用顿号串：音色词自己不带顿号
    list(by('mix'), 'Production: ', '制作上：', '、');
    if (vocal) { en.push(opts.vocal === 'instrumental' ? 'No vocals.' : cap(vocal.en) + '.'); zh.push(opts.vocal === 'instrumental' ? '不要人声。' : vocal.zh + '。'); }
    var dur = time(F.f.duration);
    en.push('About ' + dur + ' long.'); zh.push('时长约 ' + dur + '。');
    return { en: en.join(' '), zh: zh.join('') };
  }

  function grooveSentence(F, primary) {
    if (!F.drums) {
      if (F.noise) return { en: 'No drum kit; a wash of broadband noise with no clear pitch.', zh: '没有鼓组，整段是一片听不出音高的宽频噪声。' };
      return F.free
        ? { en: 'No drum kit; the tempo breathes freely with the phrasing.', zh: '没有鼓组，速度跟着乐句自由呼吸。' }
        : { en: 'No steady drum pattern; the motion comes from sustained harmony.', zh: '没有固定的鼓型，推进靠持续的和声。' };
    }
    if (!F.hasPattern) return { en: 'Dense, driving drums carry the track, with the pattern buried under the other parts.', zh: '鼓很密、一直在推，但图形被其他声部盖住了。' };
    var en = [], zh = [];
    if (F.dem) { en.push('a dembow beat'); zh.push('dembow 节奏'); }
    else if (F.fo) { en.push('a four-on-the-floor kick'); zh.push('四踩底鼓'); }
    if (F.bb && !F.dem) {
      // 这里的速度已经按军鼓落在 2、4 拍来记了（trap 记成半速之后也是），不能再说 half-time
      if (primary.id === 'trap') { en.push('trap snares on 2 and 4'); zh.push('2、4 拍的 trap 军鼓'); }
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
    var tempoEn = !F.bpm ? 'no steady beat' : ch ? 'a tempo shift from ' + n0(ch[0]) + ' to ' + n0(ch[1]) + ' BPM' : F.free ? 'a free, rubato tempo around ' + n0(t.bpm) + ' BPM' : n0(t.bpm) + ' BPM in ' + F.meter + '/4';
    var tempoZh = !F.bpm ? '没有固定拍子' : ch ? '速度从 ' + n0(ch[0]) + ' 变到 ' + n0(ch[1]) + ' BPM' : F.free ? '自由速度，大约 ' + n0(t.bpm) + ' BPM' : n0(t.bpm) + ' BPM，' + F.meter + '/4 拍';
    var keyEn = F.tonal ? key.en : F.atonal ? 'no clear key' : 'an unclear key (reads as ' + key.en + ', clarity ' + n2(key.clarity) + ')';
    var keyZh = F.tonal ? key.name : F.atonal ? '听不出调' : '调不清楚（读成 ' + key.name + '，清晰度 ' + n2(key.clarity) + '）';
    var L = struct.list;
    var formEn = struct.loop ? 'one continuous loop' + (L[0] && L[0].bars ? ' (' + L[0].bars + ' bars)' : '') : struct.free ? 'free-flowing, no bar grid' :
      L.map(function (x, i) { return x.label.toLowerCase() + ' (' + x.bars + (i ? ')' : ' bars)'); }).join(' → ');
    var formZh = struct.loop ? '整首一个循环' + (L[0] && L[0].bars ? '（' + L[0].bars + ' 小节）' : '') : struct.free ? '自由段落，没有小节网格' :
      L.map(function (x) { return x.zh + (x.n ? ' ' + x.n : '') + '（' + x.bars + ' 小节）'; }).join(' → ');
    var en = cap(primary.en) + (second ? ' with ' + second.en + ' traits' : '') + ' at ' + tempoEn + ', ' + keyEn + ', about ' + dur + ' long.' +
      (moods.length ? ' Mood: ' + moods.map(function (x) { return x.en; }).join(', ') + '.' : '') + ' Form: ' + formEn + '.';
    var zh = primary.zh + (second ? '，也带' + second.zh.replace(/（.*$/, '') + '的特征' : '') + '，' + tempoZh + '，' + keyZh + '，时长约 ' + dur + '。' +
      (moods.length ? '情绪：' + moods.map(function (x) { return x.zh; }).join('、') + '。' : '') + '结构：' + formZh + '。';
    return { en: en, zh: zh };
  }

  function briefGroove(F, res, primary) {
    var d = res.d, p = F.p, en = [], zh = [];
    var hw = hookWord(primary), hz = hw === 'drop' ? 'Drop' : '副歌';
    if (!F.drums) {
      if (F.noise) return { en: 'No drum kit and no clear pulse: a wash of broadband noise (flatness ' + n2(F.flat) + ').', zh: '没有鼓组，也听不出拍子：整段是一片宽频噪声（平坦度 ' + n2(F.flat) + '）。' };
      if (F.free) return { en: 'No drum kit; the tempo breathes with the phrasing (pulse stability ' + n2(F.f.pulse) + (F.drift != null && F.bpm ? ', local tempo drifts ' + n1(F.drift * 100) + '%' : '') + ').', zh: '没有鼓组，速度跟着乐句呼吸（律动稳定度 ' + n2(F.f.pulse) + (F.drift != null && F.bpm ? '，局部速度漂 ' + n1(F.drift * 100) + '%' : '') + '）。' };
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
    // 拍子的感觉：摇摆、网格还是人手
    var feelEn = [], feelZh = [];
    if (F.swing) {
      var lvE = F.swing.level === 16 ? '16th' : '8th', lvZ = F.swing.level === 16 ? '十六分音符' : '八分音符';
      if (F.swing.pct >= 54) { feelEn.push('off-beat ' + lvE + 's land at ' + F.swing.pct + '% of the beat (swung)'); feelZh.push('反拍的' + lvZ + '落在 ' + F.swing.pct + '% 处，是摇摆的'); }
      else if (F.swing.pct <= 52) { feelEn.push('off-beat ' + lvE + 's land at ' + F.swing.pct + '% (dead straight)'); feelZh.push('反拍的' + lvZ + '落在 ' + F.swing.pct + '% 处，完全平直'); }
    }
    if (F.drift != null && F.bpm && !F.free && !F.changing) {
      if (F.human) { feelEn.push('slight human tempo drift (' + n2(F.drift * 100) + '% per 16 beats)'); feelZh.push('每 16 拍的速度有 ' + n2(F.drift * 100) + '% 的人手浮动'); }
      else if (F.drift < 0.0012) { feelEn.push('tempo locked to the grid (drift ' + n2(F.drift * 100) + '%)'); feelZh.push('速度钉在网格上（波动 ' + n2(F.drift * 100) + '%）'); }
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
      if (cp.hatDiv > vp.hatDiv && DIV_ZH[vp.hatDiv] && DIV_ZH[cp.hatDiv]) { de.push('hi-hats go from ' + vp.hatDiv + 'ths to ' + cp.hatDiv + 'ths'); dz.push('踩镲从' + DIV_ZH[vp.hatDiv] + '加密到' + DIV_ZH[cp.hatDiv]); }
      if (de.length) { en.push('Verse vs ' + hw + ': ' + de.join('; ') + '.'); zh.push('主歌和' + hz + '：' + dz.join('；') + '。'); }
    }
    var out = F.secs.filter(function (s) { return !drumOn(s) && s.bars >= 2; });
    if (out.length && !d.loop && F.bpm) {
      en.push('Drums are out at ' + out.map(function (s) { return time(s.start) + ' (' + s.role + ', ' + s.bars + ' bars)'; }).join(', ') + '.');
      zh.push('鼓撤掉的地方：' + out.map(function (s) { return time(s.start) + ' 的' + ROLE_ZH[s.role] + '（' + s.bars + ' 小节）'; }).join('、') + '。');
    }
    if (F.pump >= 2.5) { en.push('Sidechain pumping: the mids duck ' + n1(F.pump) + ' dB after each kick and swell back.'); zh.push('侧链泵感：中频在每个底鼓之后被压下 ' + n1(F.pump) + ' dB，再涌回来。'); }
    return { en: en.join(' '), zh: zh.join('') };
  }

  function briefHarmony(F, res, primary) {
    var key = res.d.key;
    if (F.atonal) return { en: 'No clear pitch (' + (F.noise ? 'broadband noise, flatness ' + n2(F.flat) : pct(F.perc) + ' of the energy is percussive') + '): key and chords are not reported.', zh: '听不出音高（' + (F.noise ? '宽频噪声，平坦度 ' + n2(F.flat) : '打击乐占能量的 ' + pct(F.perc)) + '）：调和和弦都不报。' };
    var hedged = key.clarity < 0.5, en = [], zh = [];
    if (hedged) { en.push('The key reads as ' + key.en + ' but clarity is low (' + n2(key.clarity) + '), so treat it as a guess; chords are given by name only.'); zh.push('调读成 ' + key.name + '，但清晰度只有 ' + n2(key.clarity) + '，只当参考；和弦只写名字。'); }
    else { en.push('Key: ' + key.en + ' (clarity ' + n2(key.clarity) + ').'); zh.push('调：' + key.name + '（清晰度 ' + n2(key.clarity) + '）。'); }
    var progs = F.bpm ? roleProgs(F) : [], steady = progs.filter(function (pr) { return pr.steady; });
    var edm = edmFamily(primary);
    var word = function (role) { return role === 'chorus' ? hookWord(primary) : role === 'pre' ? (edm ? 'build' : 'pre-chorus') : role === 'loop' ? 'main loop' : role; };
    var wordZh = function (role) { return edm && ROLE_ZH_EDM[role] ? ROLE_ZH_EDM[role] : role === 'loop' ? '整首的循环' : ROLE_ZH[role]; };
    steady.forEach(function (pr) {
      var out = !pr.hedged && pr.inKey < 0.5, kn = pr.key || key;
      en.push(cap(word(pr.role)) + ': ' + pr.chords.join('–') + (pr.hedged ? '' : ' (' + (pr.key ? 'in ' + pr.key.en + ': ' : '') + pr.roman.join('–') + ')') + ', looped ' + pr.repeats + ' times in the section' +
        (out ? '; most of these chords sit outside ' + kn.en + ', so either the key or the chord reading is off here' : '') + '.');
      zh.push(wordZh(pr.role) + '：' + pr.chords.join('–') + (pr.hedged ? '' : '（' + (pr.key ? '按 ' + pr.key.name + ' 数，' : '') + '简谱级数 ' + pr.degrees.join('-') + '）') + (pr.name && !pr.hedged ? '，' + nameText(pr.name).replace(/（[^）]*）/g, '') : '') + '，段内原样循环 ' + pr.repeats + ' 次' +
        (out ? '；这几个和弦大多不在 ' + kn.name + ' 里，调和和弦总有一头读偏了' : '') + '。');
    });
    var loose = progs.filter(function (pr) { return !pr.steady; });
    if (loose.length) { en.push('No steady loop in the ' + andList(loose.map(function (pr) { return word(pr.role); })) + '.'); zh.push(loose.map(function (pr) { return wordZh(pr.role); }).join('、') + '没有稳定的和弦循环。'); }
    var br = F.secs.filter(function (s) { return s.role === 'bridge'; })[0], nov = br ? bridgeNovelty(F, br) : null;
    if (nov && nov.fresh.length) { en.push('The bridge (' + time(br.start) + ') brings in ' + nov.fresh.join(', ') + ', chords absent from the ' + nov.labelEn + '.'); zh.push(time(br.start) + ' 的桥段带进 ' + nov.fresh.join('、') + '，' + nov.label + '里都没有。'); }
    var main = steady.filter(function (pr) { return pr.role === 'loop' || pr.role === 'chorus'; })[0] || steady[0];
    var hr = main ? harmonicRhythm(F.secs[main.secIndex]) : null;
    if (F.bpm) {
      en.push('Harmonic rhythm: ' + (hr ? 'about ' + n1(hr.perBar) + ' chord changes per bar in the ' + (main.role === 'loop' ? 'main loop' : word(main.role) + ' loop') : 'about ' + n2(F.chg) + ' chord changes per bar overall') + '; ' + pct(F.seventh) + ' of chords carry a seventh' + (hedged ? ' (template-matched, rough)' : '') + '.');
      zh.push('和弦节奏：' + (hr ? (main.role === 'loop' ? '整首的循环' : wordZh(main.role) + '的循环') + '里每小节约换 ' + n1(hr.perBar) + ' 次' : '全曲平均每小节换 ' + n2(F.chg) + ' 次') + '；' + pct(F.seventh) + ' 的和弦带七音' + (hedged ? '（按模板硬对，只当参考）' : '') + '。');
    }
    var mods = modulations(F);
    if (mods.length) { en.push('Key change: ' + mods.map(function (s) { return time(s.start) + ' in ' + (s.key.en || s.key.name); }).join(', ') + '.'); zh.push('转调：' + modText(F, mods) + '。'); }
    if (Math.abs(res.d.tuning) >= 15) { en.push('Overall pitch sits ' + (res.d.tuning > 0 ? '+' : '−') + n0(Math.abs(res.d.tuning)) + ' cents off A=440.'); zh.push('整体音高偏离 A=440 ' + (res.d.tuning > 0 ? '+' : '−') + n0(Math.abs(res.d.tuning)) + ' 音分。'); }
    return { en: en.join(' '), zh: zh.join('') };
  }

  function briefMelody(F, vocal, opts) {
    var en = [], zh = [];
    if (vocal) {
      if (opts.vocal === 'instrumental') { en.push('Instrumental, no vocals (your choice).'); zh.push('纯音乐，不要人声（你选的）。'); }
      else { en.push(cap(vocal.en) + ' (your choice; the voice itself is not measured).'); zh.push(vocal.zh + '（你选的，人声本身不在测量范围里）。'); }
    }
    if (F.penta >= 0.58 && !F.atonal) { en.push(pct(F.penta) + ' of the pitch energy sits on a pentatonic scale.'); zh.push(pct(F.penta) + ' 的音高能量落在五声音阶上。'); }
    return en.length ? { en: en.join(' '), zh: zh.join('') } : null;
  }

  function briefInstruments(F) {
    if (F.noise) return null;
    var en = [], zh = [];
    var bassEn = F.atonal ? 'low end' : F.drums ? 'bass' : 'low register', bassZh = F.atonal ? '低频' : F.drums ? '贝斯' : '低音';
    en.push('Low end: sub below 60 Hz is ' + pct(F.sub) + ' of the 20–250 Hz band' + (F.sub >= 0.1 ? ', sustain ' + pct(F.sustain) : '') + ' — ' +
      (F.sub >= 0.5 ? (F.sustain >= 0.6 ? 'a deep, long-held sub' : F.sustain <= 0.35 ? 'deep but short, punchy sub hits' : 'a deep sub') : F.sub >= 0.25 ? 'sub and pitched ' + bassEn + ' share the low end' : 'the ' + bassEn + ' lives in the pitched 60–250 Hz range') + '.');
    zh.push('低频：60 Hz 以下占 20–250 Hz 的 ' + pct(F.sub) + (F.sub >= 0.1 ? '，持续度 ' + pct(F.sustain) : '') + '——' +
      (F.sub >= 0.5 ? (F.sustain >= 0.6 ? '深而长的超低频' : F.sustain <= 0.35 ? '深、但一下一下的短促超低频' : '深沉的超低频') : F.sub >= 0.25 ? '超低频和' + bassZh + '各占一块' : bassZh + '在 60–250 Hz 能听出音高的那一段') + '。');
    if (F.lowShare != null) { en.push('Everything below 150 Hz is ' + pct(F.lowShare) + ' of the full-band energy.'); zh.push('150 Hz 以下占全频能量的 ' + pct(F.lowShare) + '。'); }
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
        en: 'No bar grid; sections follow timbre and loudness: ' + secs.map(function (s, i) { var dl = i ? s.loud - secs[i - 1].loud : 0; return time(s.start) + ' ' + s.role + (i && Math.abs(dl) >= 1 ? ' (' + (dl > 0 ? '+' : '−') + n1(Math.abs(dl)) + ' dB)' : ''); }).join(' → ') + '.',
        zh: '没有小节网格，段落按音色和响度切：' + secs.map(function (s, i) { var dl = i ? s.loud - secs[i - 1].loud : 0; return time(s.start) + ' ' + ROLE_ZH[s.role] + (i && Math.abs(dl) >= 1 ? '（' + (dl > 0 ? '响 ' : '轻 ') + n1(Math.abs(dl)) + ' dB）' : ''); }).join(' → ') + '。'
      };
    }
    en.push(L.map(function (x) { return time(x.start) + ' ' + x.label.toLowerCase() + ', ' + x.bars + ' bars' + (x.desc ? ': ' + x.desc : ''); }).join(' → ') + '.');
    zh.push(L.map(function (x) { return time(x.start) + ' ' + x.zh + (x.n ? ' ' + x.n : '') + '（' + x.bars + ' 小节' + (x.descZh ? '：' + x.descZh : '') + '）'; }).join(' → ') + '。');
    var hw = hookWord(primary), hz = hw === 'drop' ? 'Drop' : '副歌';
    if (F.lift != null) { en.push('The ' + hw + ' is ' + n1(Math.abs(F.lift)) + ' dB ' + (F.lift >= 0 ? 'louder' : 'quieter') + ' than the verse on average.'); zh.push(hz + '平均比主歌' + (F.lift >= 0 ? '响 ' : '轻 ') + n1(Math.abs(F.lift)) + ' dB。'); }
    var ch = F.secs.filter(function (s) { return s.role === 'chorus'; });
    if (ch.length >= 2 && !F.quiet) { var dl = ch[ch.length - 1].loud - ch[0].loud; if (Math.abs(dl) >= 1) { en.push('The last ' + hw + ' is ' + n1(Math.abs(dl)) + ' dB ' + (dl > 0 ? 'louder' : 'quieter') + ' than the first.'); zh.push('最后一遍' + hz + '比第一遍' + (dl > 0 ? '响 ' : '轻 ') + n1(Math.abs(dl)) + ' dB。'); } }
    return { en: en.join(' '), zh: zh.join('') };
  }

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
      var tone = F.bright <= -20 ? ['dark and warm', '暗、暖'] : F.bright >= -11 ? ['bright and airy', '亮、通透'] : ['balanced', '不刺也不闷'];
      en.push('Tone: the spectrum peaks around ' + topS + '; above 2 kHz sits ' + n1(Math.abs(F.bright)) + ' dB ' + (F.bright >= 0 ? 'above' : 'below') + ' the lows and mids (' + tone[0] + ').');
      zh.push('音色：倍频程能量最大在 ' + topS + ' 一带；' + brightStr(F) + '（' + tone[1] + '）。');
    }
    if (F.width != null) {
      var bands = d.width ? ' (below 150 Hz ' + pct(d.width.low) + ', 150 Hz–2.5 kHz ' + pct(d.width.mid) + ', above 2.5 kHz ' + pct(d.width.high) + ')' : '';
      var bandsZh = d.width ? '（150 Hz 以下 ' + pct(d.width.low) + '，150 Hz–2.5 kHz ' + pct(d.width.mid) + '，2.5 kHz 以上 ' + pct(d.width.high) + '）' : '';
      en.push('Stereo: ' + pct(F.width) + ' side energy overall' + bands + '.');
      zh.push('声场：侧声道占 ' + pct(F.width) + bandsZh + '。');
    }
    if (F.pump >= 1.5 && F.pump < 2.5) { en.push('A light ' + n1(F.pump) + ' dB mid-range dip after the kick: a touch of sidechain, not a signature pump.'); zh.push('底鼓之后中频有 ' + n1(F.pump) + ' dB 的轻微下沉：有一点侧链，但不是标志性的泵感。'); }
    return { en: en.join(' '), zh: zh.join('') };
  }

  function buildBrief(F, G, struct, style, res, opts, vocal) {
    var primary = G[0], parts = [];
    function push(id, x) {
      if (!x || !x.en) return;
      parts.push({ id: id, en: BRIEF_LABELS[id][0] + ' ' + x.en, zh: zhSpace(BRIEF_LABELS[id][1] + x.zh) });
    }
    push('overview', briefOverview(F, G, struct, style));
    push('groove', briefGroove(F, res, primary));
    push('harmony', briefHarmony(F, res, primary));
    push('melody', briefMelody(F, vocal, opts));
    push('instruments', briefInstruments(F));
    push('arrangement', briefArrangement(F, struct, primary));
    push('mix', briefMix(F, res));
    return { en: parts.map(function (x) { return x.en; }).join('\n\n'), zh: parts.map(function (x) { return x.zh; }).join('\n\n'), parts: parts };
  }

  /** 给人声选择器的一句提示：只从量到的主旋律来；没有主旋律的测量就是 null */
  function vocalHint(F) {
    var m = F.d.melody;
    if (!m || !m.present || m.lo == null || m.hi == null) return null;
    var bits = ['主旋律 ' + noteName(m.lo, 1) + '–' + noteName(m.hi, 1)];
    if (m.median != null) bits.push('中位 ' + noteName(m.median, 1));
    var v = m.vibrato || {}, deliv = [];
    if (v.share >= 0.25 && v.rate) deliv.push('带 ' + n1(v.rate) + ' Hz 颤音');
    if (m.glide >= 0.3) deliv.push('滑音多');
    if (m.steady >= 0.6) deliv.push('音高很稳');
    if (deliv.length) bits.push(deliv.join('、'));
    var vl = m.vocalLike || 0;
    var verdict = vl >= 0.6 ? '像人声（男女我分不出，你来选）' : vl >= 0.4 ? '可能是人声，也可能是乐器（你来选）' : '更像乐器在走旋律（有人声的话你来选）';
    return zhSpace(bits.join('，') + '：' + verdict);
  }

  // ---------- 中文解读 ----------

  function tempoBlock(F, res) {
    var t = res.d.tempo, f = res.f, body = [], stats = [];
    if (!t.bpm) {
      return { id: 'tempo', title: '速度与律动', lead: '没有能跟住的拍子', body: ['律动稳定度只有 ' + n2(f.pulse) + '（满分 1）：这首歌没有一个能让人跟着点头的固定拍子，速度和拍号都不写进提示词。'], stats: [['律动稳定度', n2(f.pulse)]] };
    }
    var drift = t.drift, ch = F.changing;
    var lead = ch ? '速度从 ' + n0(ch[0]) + ' 变到 ' + n0(ch[1]) + ' BPM' : F.free ? '速度跟着乐句走，大约 ' + n0(t.bpm) + ' BPM' : n0(t.bpm) + ' BPM，' + res.d.meter + '/4';
    if (ch) {
      body.push('这首歌中途换了速度：按 20 秒一窗分别数拍，前面约 ' + n0(ch[0]) + ' BPM，后面约 ' + n0(ch[1]) + ' BPM。这不是演奏者在推拉，是整段换了一个速度，所以提示词里两个速度都写。' +
        '鼓型图和段落按 ' + n0(t.bpm) + ' BPM 的网格数，和这个网格对不上的那一段不报鼓型。');
    } else if (F.free) {
      body.push('律动稳定度 ' + n2(f.pulse) + '，每 16 拍算一次局部速度，速度波动有 ' + (drift != null ? n1(drift * 100) + '%' : '很大') + '。这不是跟着节拍器的音乐，是演奏者在推拉速度（rubato）。' +
        '我给的 ≈' + n0(t.bpm) + ' BPM 只是平均值，拍号也不作数。');
    } else {
      // 拍子很死：有鼓就是量化过的鼓；没有鼓就是跟着 click 录的，或者音序器排的声部
      // 0.12% 这条线和描述词“有人手的细微速度浮动”是同一条
      var feel = drift == null ? '' : drift < 0.0012 ? '速度波动只有 ' + n2(drift * 100) + '%，拍子像钉在网格上：' + (F.drums ? '这是量化过的程序化鼓，或者是跟着节拍器（click）录的。' : '这是跟着节拍器（click）录的，或者是音序器排出来的声部。') :
        drift < 0.01 ? '速度波动 ' + n2(drift * 100) + '%，有人手的细小浮动，但整体是稳的。' : '速度波动 ' + n1(drift * 100) + '%，速度在走。';
      body.push('速度 ' + n0(t.bpm) + ' BPM，' + res.d.meter + '/4 拍。每 16 拍算一次局部速度，' + feel);
    }
    if (t.halved) {
      body.push('鼓机网格上它是 ' + n0(t.gridBpm) + ' BPM，军鼓每小节只在第 3 拍出现一次。我按慢的那一档数，记成 ' + n0(t.bpm) + ' BPM，军鼓就回到了 2、4 拍。' +
        (F.primary.id === 'trap' ? 'trap 也常被写成 ' + n0(t.gridBpm) + ' BPM 的半速（half-time），两种写法说的是同一个律动；这里统一按 ' + n0(t.bpm) + ' BPM 数，鼓型图和描述词才对得上。' : '提示词里写 ' + n0(t.bpm) + ' BPM，生成工具才不会把它做成一首快歌。'));
    }
    if (t.source === 'listen' && f.bpm > 0 && Math.abs(f.bpm - t.gridBpm) / t.gridBpm > 0.03) {
      var r = t.gridBpm / f.bpm;
      var rel = Math.abs(r - 1.5) < 0.06 ? '3:2' : Math.abs(r - 2 / 3) < 0.04 ? '2:3' : Math.abs(r - 2) < 0.08 ? '2:1' : Math.abs(r - 0.5) < 0.03 ? '1:2' : null;
      // 速度本身在漂（或中途换速度）时，不说哪个数“站得住”
      if (ch) body.push('“只选一首”的评级报的是 ≈' + n0(f.bpm) + ' BPM，那是给整首的一个数；这首歌中途换了速度，以上面分开数的两个速度为准。');
      else if (F.free) body.push('“只选一首”的评级报的是 ≈' + n0(f.bpm) + ' BPM；这首歌的速度本身在漂，两个数都只是大致范围。');
      else body.push('“只选一首”的评级报的是 ≈' + n0(f.bpm) + ' BPM。' + (rel ? '两个数是 ' + rel + ' 的关系：' : '') +
        '细听这边用' + (F.drums ? '底鼓' : '低频') + '加重的起音重新数了一遍，并且验证每一拍能不能干净地一分为二落在八分音符上，' + n0(t.gridBpm) + ' BPM 的网格站得住' +
        (t.halved ? '（按半速记成 ' + n0(t.bpm) + ' BPM）' : '') + '。');
    }
    if (res.d.swing && res.d.swing.pct && F.drums) {
      var s = res.d.swing, lv = s.level === 16 ? '十六分音符' : '八分音符';
      var desc = s.pct <= 52 ? '完全平直，没有摇摆' : s.pct <= 57 ? '轻微的摇摆（MPC 上 54–57% 这一档）' : s.pct <= 62 ? '明显的摇摆（MPC 58–62% 这一档，松而不晃）' : s.pct <= 70 ? '接近三连音的 shuffle（66% 是标准三连音）' : '很重的 shuffle';
      body.push('把每一拍叠起来看，反拍的' + lv + '落在拍子的 ' + s.pct + '% 处' + (s.clear ? '' : '（峰不太明显，仅供参考）') + '：' + desc + '。');
      stats.push(['摇摆', lv + ' ' + s.pct + '%']);
    }
    stats.unshift(['速度', ch ? n0(ch[0]) + ' → ' + n0(ch[1]) + ' BPM' : (F.free ? '≈' : '') + n0(t.bpm) + ' BPM']);
    if (!F.free) stats.splice(1, 0, ['拍号', res.d.meter + '/4']);
    if (drift != null && !ch) stats.push(['速度波动', (drift < 0.01 ? n2(drift * 100) : n1(drift * 100)) + '%']);
    return { id: 'tempo', title: '速度与律动', lead: lead, body: body, stats: stats };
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
    var hat = p.hatDiv === 16 ? (p.offbeatHats ? '铺满十六分，每拍的 & 最响（反拍开镲）' : '铺满十六分') : p.hatDiv === 8 ? (p.offbeatHats ? '只在反拍（每拍的 &）' : '走八分') :
      p.hatDiv === 4 ? (quartersOnKick ? '只在四分上，和底鼓重合（可能只是底鼓漏进了踩镲的频段）' : '只打四分') : '几乎没有';
    var names = function (arr) { return andList(arr.map(posName)); };
    var en = {
      kick: p.kickHits.length ? 'kick on ' + names(p.kickHits) : 'no fixed kick positions',
      snare: s.length ? 'snare (or a similar backbeat hit) on ' + names(s) + (heavy3 ? ' (beat 3 heaviest)' : '') : 'no fixed snare positions',
      hat: p.hatDiv === 16 ? (p.offbeatHats ? 'hi-hats on every 16th, accenting the off-beat &' : 'hi-hats on every 16th') : p.hatDiv === 8 ? (p.offbeatHats ? 'hi-hats only on the off-beat &' : '8th-note hi-hats') :
        p.hatDiv === 4 ? (quartersOnKick ? 'quarter-note hits that coincide with the kick' : 'quarter-note hi-hats') : 'almost no hi-hats'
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
    if (!F.drums || !p) {
      // 没有鼓组就不给鼓型图：图上零星的格子只会让人以为有鼓
      return { id: 'drums', title: '鼓型', lead: '没有成型的鼓', body: ['逐小节叠起来看，底鼓、军鼓、踩镲三路都没有在固定位置上反复出现' + (F.free ? '，速度也在漂' : '') + '。这首歌的推进不靠鼓。'], stats: [['打击乐占比', pct(F.perc)]], grid: F.drums && p ? p.grid : null, summary: '没有成型的鼓' };
    }
    if (!F.hasPattern) {
      return {
        id: 'drums', title: '鼓型', lead: '鼓在，但图形读不清',
        body: ['打击乐成分占能量的 ' + pct(F.perc) + '，每秒 ' + n1(F.onsetRate) + ' 个起音，拍子也稳（律动稳定度 ' + n2(F.f.pulse) + '）——鼓肯定在。但逐小节叠起来，底鼓、军鼓、踩镲都没有落在一个固定的图形上：' +
          '要么是失真吉他、铺底把军鼓的频段盖住了，要么鼓本身就是不断变化的碎拍。下面的鼓型图只当参考，提示词里不写具体鼓型。'],
        stats: [['打击乐占比', pct(F.perc)], ['起音密度', n1(F.onsetRate) + ' 个/秒']], grid: p.grid, steps: p.grid.kick.length,
        summary: '鼓在，但底鼓、军鼓、踩镲都没有落在一个固定的图形上'
      };
    }
    var w = drumWords(p);
    var lead = patternName(p) + (DIV_ZH[p.hatDiv] ? '，踩镲' + (p.offbeatHats ? '在反拍' : DIV_ZH[p.hatDiv]) : '');
    // summary：正文里那句鼓的落点原样给鼓型图当读屏说明
    var summary = w.kick + '，' + w.snare + '，踩镲' + w.hat;
    body.push('主段的鼓型（' + (d.loop ? '整首' : '副歌 / 鼓最满的段落') + '逐小节叠加）：' + summary + '。（数字是第几拍，& 是后半拍，e / a 是前后两个十六分。）');
    // 段落之间的鼓型变化
    var bySec = {};
    F.secs.forEach(function (s) { if (s.pattern && !bySec[s.role]) bySec[s.role] = s; });
    var v = bySec.verse, c = bySec.chorus;
    if (v && c && v.pattern && c.pattern) {
      var diff = [];
      // dembow 每拍也有底鼓，不算“改成四踩”
      if (c.pattern.fourOnFloor && !v.pattern.fourOnFloor && !c.pattern.dembow && !v.pattern.dembow) diff.push('主歌的底鼓' + kickText(v.pattern.kickHits) + '，副歌改成四踩');
      if (c.pattern.dembow && !v.pattern.dembow) diff.push('副歌换成 dembow');
      if (c.pattern.hatDiv > v.pattern.hatDiv && DIV_ZH[v.pattern.hatDiv] && DIV_ZH[c.pattern.hatDiv]) diff.push('踩镲从' + DIV_ZH[v.pattern.hatDiv] + '加密到' + DIV_ZH[c.pattern.hatDiv]);
      if (c.pattern.backbeat && !v.pattern.backbeat) diff.push('军鼓回到 2、4 拍');
      var dd = c.drums - v.drums;
      if (diff.length) body.push('主歌和副歌的鼓不是一套：' + diff.join('，') + '。副歌的推进' + (dd >= 0.3 ? '主要靠鼓——鼓的密度是主歌的 ' + n1(c.drums / Math.max(0.05, v.drums)) + ' 倍。' : '有一半是鼓给的。'));
      else if (Math.abs(dd) < 0.2) body.push('主歌和副歌用的是同一套鼓型' + (c.loud - v.loud >= 1 ? '，副歌的抬升来自鼓以外的东西（响 ' + n1(c.loud - v.loud) + ' dB）。' : '，两段的响度也差不多（相差 ' + n1(Math.abs(c.loud - v.loud)) + ' dB）。'));
    }
    var noDrum = F.secs.filter(function (s) { return s.drums < 0.35 && s.bars >= 2; });
    if (noDrum.length && !d.loop) {
      body.push('鼓撤掉的地方：' + noDrum.map(function (s) { return time(s.start) + ' 的' + ROLE_ZH[s.role] + '（' + s.bars + ' 小节）'; }).join('、') + '。');
    }
    if (F.pump >= 2.5) body.push('中频（300 Hz–3 kHz）在底鼓那一拍的拍头之后被压下去 ' + n1(F.pump) + ' dB，到拍尾再回来：这是侧链压缩的泵感，跟着底鼓一起呼吸。');
    else if (F.pump >= 1.5) body.push('中频在拍头之后有 ' + n1(F.pump) + ' dB 的轻微下沉，有一点侧链，但不是标志性的泵感。');
    if (d.tempo.halved) body.push('鼓型图按 ' + n0(d.tempo.bpm) + ' BPM 数拍画：每一格是一个十六分音符。');
    stats.push(['鼓型', patternName(p)]);
    stats.push(['踩镲', DIV_ZH[p.hatDiv] ? (p.offbeatHats ? '反拍' : DIV_ZH[p.hatDiv]) : '无']);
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
        body: [F.bpm ? '从头到尾没有换段：' + loopParts(F) + '都在同一个状态里（hook 覆盖全曲的 ' + cover + '）。这是功能性的循环音乐——给生成工具的结构标签就只写一个 [Instrumental]，别让它自作主张加副歌。' :
          '从头到尾没有换段，音色和响度一直在同一个状态里（hook 覆盖全曲的 ' + cover + '）。没有拍子，也就不按小节数；给生成工具的结构标签只写一个 [Instrumental]。'],
        stats: [['时长', time(f.duration)]].concat(bars ? [['小节', String(bars)]] : [])
      };
    }
    if (secs.length <= 1) {
      // 只切出一段，不等于“一个循环”：多半是片段太短，或者段落边界没找到
      var one = secs[0];
      return {
        id: 'form', title: '段落与能量', lead: '只切出一段',
        body: ['整首只切出一段' + (one && F.bpm ? '（' + ROLE_ZH[one.role] + ' ' + one.bars + ' 小节）' : '') + '：没找到明确的段落边界（hook 覆盖全曲的 ' + cover + '）。片段太短，或者段落之间的变化太小，都会这样。'],
        stats: [['时长', time(f.duration)]].concat(one && F.bpm ? [['小节', String(one.bars)]] : [])
      };
    }
    if (struct.free) {
      // 没有拍子：小节数是假的，只报时间点和响度变化
      return {
        id: 'form', title: '段落与能量', lead: secs.length + ' 段，没有小节可数',
        body: ['没有能跟住的拍子，小节数不出来；下面的段落只按音色和响度的变化切，名字只当参考：' +
          secs.map(function (s, i) { var dl = i ? s.loud - secs[i - 1].loud : 0; return time(s.start) + ' ' + ROLE_ZH[s.role] + (i && Math.abs(dl) >= 1 ? '（比前一段' + (dl > 0 ? '响 ' : '轻 ') + n1(Math.abs(dl)) + ' dB）' : ''); }).join(' → ') + '。',
          '歌词框里只写一个 [Instrumental]，不硬套主歌副歌。'],
        stats: [['时长', time(f.duration)], ['段落', secs.length + ' 段'], ['响度起伏', n1(f.lra) + ' LU']]
      };
    }
    var line = secs.map(function (s) { return time(s.start) + ' ' + ROLE_ZH[s.role] + ' ' + s.bars + ' 小节'; }).join(' → ');
    body.push(line + '。');
    var ch = secs.filter(function (s) { return s.role === 'chorus'; }), vs = secs.filter(function (s) { return s.role === 'verse'; });
    if (ch.length) {
      var first = ch[0];
      body.push('第一次副歌在 ' + time(first.start) + ' 进来' + (vs.length && F.lift != null ? (F.lift < 0 ? '，反而比主歌轻 ' + n1(-F.lift) + ' dB' : '，比主歌响 ' + n1(F.lift) + ' dB') : '') +
        (ch.length > 1 ? '，全曲一共出现 ' + ch.length + ' 次' : '') + '。' +
        (ch.length > 1 && ch[ch.length - 1].loud - first.loud >= 1 ? '最后一次比第一次还响 ' + n1(ch[ch.length - 1].loud - first.loud) + ' dB。' : ''));
    }
    var br = secs.filter(function (s) { return s.role === 'bridge'; })[0];
    if (br) {
      // 桥段的和弦是不是“新的”：桥段和拿来比的段落都是站得住的循环、调也可信，才比；比的对象按真的有的段落说
      var nov = bridgeNovelty(F, br);
      var back = secs.slice(secs.indexOf(br) + 1).some(function (s) { return s.role === 'chorus'; }) ? '，再把最后的副歌推回来' : '';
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
    if (up.length) body.push(up.map(function (s) { return time(s.start) + ' 的' + ROLE_ZH[s.role] + '响度一路抬 ' + n1(s.slope) + ' dB'; }).join('；') + '，是给下一段蓄力的。');
    // 段内往下走了 1 dB 以上就照实说“往下走”，不说“基本持平”
    if (level.length) body.push(level.map(function (s) {
      var next = secs[secs.indexOf(s) + 1], jump = next ? next.loud - s.loud : 0;
      return time(s.start) + ' 的' + ROLE_ZH[s.role] + ' ' + s.bars + ' 小节，' + (s.slope <= -1 ? '段内响度反而往下走了 ' + n1(-s.slope) + ' dB' : '响度基本持平') + (jump >= 2 ? '，下一段一进来就响 ' + n1(jump) + ' dB' : '');
    }).join('；') + '。');
    var bk = secs.filter(function (s) { return s.role === 'breakdown' || s.role === 'interlude'; });
    if (bk.length) body.push(bk.map(function (s) { return time(s.start) + ' 的' + ROLE_ZH[s.role] + '（' + s.bars + ' 小节，比全曲平均' + (s.loud < 0 ? '轻 ' + n1(-s.loud) : '响 ' + n1(s.loud)) + ' dB）'; }).join('、') + '是全曲的呼吸口。');
    var mods = modulations(F);
    if (mods.length) body.push('中途转调：' + modText(F, mods) + '。');
    stats.push(['时长', time(f.duration)]);
    stats.push(['段落', secs.length + ' 段']);
    if (F.lift != null) stats.push(['副歌抬升', signed(F.lift) + ' dB']);
    stats.push(['响度起伏', n1(f.lra) + ' LU']);
    return { id: 'form', title: '段落与能量', lead: secs.length + ' 段' + (F.lift != null && F.lift >= 1 ? '，副歌比主歌响 ' + n1(F.lift) + ' dB' : ''), body: body, stats: stats };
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
    if (!L) return secLabels(F.secs);
    var used = {};
    return F.secs.map(function (s) {
      var k = -1;
      L.forEach(function (x, i) { if (x.role && s.start >= x.start - 0.05 && s.start < x.end - 0.05) k = i; });
      if (k < 0) return ROLE_ZH[s.role] || ROLE_ZH.other;
      // 编号按歌词框的英文标签数（other 和 interlude 都叫 Interlude），中文名也跟着标签走；舞曲的 Drop 仍叫副歌，和其他解读块一致
      var base = (L[k].role === 'other' ? L[k].zh : ROLE_ZH[L[k].role] || ROLE_ZH.other) + (L[k].n ? ' ' + L[k].n : '');
      if (used[k]) return base + ' 续';
      used[k] = true;
      return base;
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

    var bars = F.bpm && !struct.free;
    var chordsOk = F.bpm && !F.atonal;
    secs.forEach(function (s, i) {
      var prev = secs[i - 1], parts = [], bd = bandsOf(s), pb = prev ? bandsOf(prev) : null;
      if (F.drums) {
        if (!drumOn(s)) parts.push(prev && drumOn(prev) ? '鼓撤掉' : '没有鼓');
        else {
          var pn = F.hasPattern && s.pattern ? patternName(s.pattern) + (DIV_ZH[s.pattern.hatDiv] ? '，踩镲' + (s.pattern.offbeatHats ? '在反拍' : DIV_ZH[s.pattern.hatDiv]) : '') : '鼓在';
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
        if (pr && pr.chords.length >= 2) parts.push('和弦 ' + pr.chords.join('–') + (F.tonal ? '' : '（调不清楚，只当参考）'));
      }
      if (s.key && F.tonal && s.key.name !== F.d.key.name) parts.push('在 ' + s.key.name);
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
    var lead = key.name + (hedged ? '（只当参考）' : '');
    var kz = '调是 ' + key.name + '，调性清晰度 ' + n2(key.clarity) + '。' + (hedged ? '清晰度偏低：音高分布不集中（失真、噪声或者频繁转调），这个调只当参考，提示词里不写；下面的和弦只写名字，不标级数。' : '');
    if (key.switched) kz += '整首的音高分布更像它的关系' + (key.mode === 'minor' ? '大调' : '小调') + '（' + key.profile.name + '），但' + tonicHow(key) + '，所以读成 ' + key.name + '。';
    body.push(kz);
    // 每类段落一条和弦走向；转了调的段落按它自己的调数级数
    progs = roleProgs(F).map(function (pr) { var o = Object.assign({}, pr); delete o.secIndex; return o; });
    var unsteady = progs.filter(function (pr) { return !pr.steady; });
    progs = progs.filter(function (pr) { return pr.steady; });
    progs.forEach(function (pr) {
      var who = ROLE_ZH[pr.role];
      var txt = who + '：' + pr.chords.join(' – ') + (pr.hedged ? '' : '（' + (pr.key ? '这一段在 ' + pr.key.name + '，按它数：' : '') + pr.roman.join('–') + '，简谱级数 ' + pr.degrees.join('-') + '）');
      if (pr.name) txt += '，' + nameText(pr.name);
      txt += '。这一段里原样循环了 ' + pr.repeats + ' 次。';
      body.push(txt);
    });
    if (unsteady.length) {
      body.push(unsteady.map(function (pr) { return ROLE_ZH[pr.role]; }).join('、') + '的和弦没有找到稳定的循环' +
        (F.seventh >= 0.3 ? '（七和弦、九和弦这类带颜色的和声，三和弦模板对不太准）' : '（和弦可能跟着旋律在变，或者被别的声部盖住）') + '，我不硬报。');
    }
    if (!F.bpm) body.push('没有能跟住的拍子，和弦循环没法按小节数，这里不报和弦走向。');
    var mods = modulations(F);
    if (mods.length) body.push('中途转调：' + modText(F, mods) + '。');
    if (progs.length && !hedged) lead += '，' + ROLE_ZH[progs[0].role] + ' ' + progs[0].degrees.join('-');
    var chg = F.bpm ? '和弦平均每小节换 ' + n2(F.chg) + ' 次' : '';
    if (hedged) body.push('七音占 ' + pct(F.seventh) + (chg ? '，' + chg : '') + '。调不清楚，和弦是按模板硬对的，这些数只当参考。');
    else body.push((F.seventh >= 0.3 ? pct(F.seventh) + ' 的和弦带七音，和声是有颜色的，不是干净的三和弦。' : F.seventh >= 0.15 ? pct(F.seventh) + ' 的和弦带七音，偶尔有一点颜色。' : '几乎全是三和弦（七音只占 ' + pct(F.seventh) + '），和声直给。') +
      (chg ? chg + (F.chg < 0.35 ? '，几乎不动，旋律和律动在扛。' : F.chg > 1.2 ? '，和声节奏很快。' : '。') : ''));
    if (Math.abs(d.tuning) >= 15) body.push('整体音高偏离标准音高 ' + (d.tuning > 0 ? '+' : '−') + n0(Math.abs(d.tuning)) + ' 音分：可能是 A=' + n0(440 * Math.pow(2, d.tuning / 1200)) + ' Hz 的调律，或者录完整体变过速' + (hedged ? '（调性不清晰，这个数只当参考）' : '') + '。');
    if (F.penta >= 0.58) body.push(pct(F.penta) + ' 的音高能量落在五声音阶上，旋律的骨架是五声的。');
    stats.push(['调', key.name + (hedged ? '（参考）' : '')]);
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
      body.push('倍频程能量最大的是 ' + (top >= 1000 ? top / 1000 + ' kHz' : top + ' Hz') + ' 一带；4 kHz 比 1 kHz ' + (hi4 >= mid1 ? '高 ' : '低 ') + n1(Math.abs(hi4 - mid1)) + ' dB，' + brightStr(F) + '——' +
        (F.bright <= -20 ? '暗、暖，高频是收着的。' : F.bright >= -11 ? '亮，高频和空气感都在前面。' : '不刺也不闷。'));
    }
    if (F.width != null) {
      // 宽在哪一段按三个频段的数说：低频是开的就不说“低频收在中间”
      var wide = (F.wHi != null && F.wHi >= 0.25) || F.width >= 0.2;
      body.push('声场：侧声道占 ' + pct(F.width) + (d.width ? '（150 Hz 以下 ' + pct(d.width.low) + '，150 Hz–2.5 kHz ' + pct(d.width.mid) + '，2.5 kHz 以上 ' + pct(d.width.high) + '）' : '') + '。' +
        (F.width < 0.03 && (F.wHi == null || F.wHi < 0.08) ? '几乎是单声道，所有东西都挤在中间。' : !wide ? '宽度适中。' : !d.width ? '声场很宽。' :
          F.wHi >= 0.25 && F.wHi >= F.wMid && F.wLow < 0.02 ? '高频铺得很开，低频收在中间，是标准的宽声场做法。' : '声场偏宽：' + widthWhere(F) + '。'));
    }
    body.push('打击乐成分占能量的 ' + pct(F.perc) + '，' + (F.perc >= 0.6 ? '这是一首靠瞬态说话的歌。' : F.perc <= 0.2 ? '绝大部分是长音和铺底。' : '长音和瞬态大致平衡。') +
      (F.flat >= 0.09 ? '频谱平坦度 ' + n2(F.flat) + '，噪声、失真或白噪扫频的成分不少。' : ''));
    stats.push(['整合响度', lufsStr(f.lufs) + ' LUFS']);
    if (!F.quiet) stats.push(['峰值响度比', plrStr(f.plr) + ' dB']);
    if (d.width) stats.push(['高频宽度', pct(d.width.high)]);
    else if (F.width != null) stats.push(['声场宽度', pct(F.width)]);
    stats.push(['打击乐占比', pct(F.perc)]);
    return { id: 'sound', title: '音色与混音', lead: lead, body: body, stats: stats, octave: oct ? { db: oct, hz: hz } : null };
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
    body.push('听不出的：有没有人声、男声还是女声、唱的什么词；具体是什么乐器（钢琴还是电钢、吉他还是合成器）；混响和效果器的具体型号。这些不写进描述词' + (opts.vocal ? '，人声标签用的是你自己选的。' : '——人声请在上面自己选，再复制提示词。'));
    var hedges = [];
    if (F.changing) hedges.push('速度（中途从 ' + n0(F.changing[0]) + ' 变到 ' + n0(F.changing[1]) + ' BPM）');
    else if (!res.d.tempo.reliable) hedges.push('速度（律动稳定度 ' + n2(res.f.pulse) + '）');
    if (F.atonal) hedges.push('调（几乎没有能听出音高的声部）');
    else if (res.d.key.clarity < 0.6) hedges.push('调（清晰度 ' + n2(res.d.key.clarity) + '）');
    var steady = F.secs.some(function (s) { return (s.chordRepeats || 0) >= 2 && (s.chordCover || 0) >= 0.5; });
    if (!F.atonal && !steady) hedges.push('和弦走向（' + (F.bpm ? '没有找到稳定循环的和弦' : '没有拍子网格可数') + '）');
    if (hedges.length) body.push('这首歌里把握不大的：' + hedges.join('、') + '。');
    body.push('速度、调、和弦、段落都是从音频里估出来的，生成工具也只把 BPM 和调当作大致方向。音频只在你的浏览器里分析，没有上传到任何地方。');
    return { id: 'limits', title: '听不出的', lead: '人声、乐器、歌词不在测量范围里', body: body, stats: [] };
  }

  function quickTake(F, G, res, struct) {
    var p = G[0], d = res.d, parts = [], ch = F.changing;
    // 不在字里硬塞空格：中英文之间的空格交给 zhSpace
    var tempo = ch ? '速度从 ' + n0(ch[0]) + ' 变到 ' + n0(ch[1]) + ' BPM' : d.tempo.bpm ? (F.free ? '速度自由（≈' + n0(d.tempo.bpm) + ' BPM）' : n0(d.tempo.bpm) + ' BPM') : '没有固定拍子';
    // 调只在提示词也写它的时候才说（清晰度够、并且有音高）
    parts.push('一首' + tempo + '的' + (F.tonal ? d.key.name : '') + p.zh.replace(/（.*$/, '') + '。');
    parts.push(grooveSentence(F, p).zh);
    if (F.lift != null && F.lift >= 2) {
      var v = F.secs.filter(function (s) { return s.role === 'verse' && s.pattern; })[0], c = F.secs.filter(function (s) { return s.role === 'chorus' && s.pattern; })[0];
      parts.push('副歌比主歌响 ' + n1(F.lift) + ' dB' + (F.drums && v && c && c.pattern.fourOnFloor && !v.pattern.fourOnFloor && !c.pattern.dembow && !v.pattern.dembow ? '，副歌的底鼓换成了四踩' : '') + '。');
    } else if (struct.loop) parts.push('从头到尾一个循环，不换段。');
    var mods = modulations(F);
    if (mods.length) parts.push('中途转调：' + modText(F, mods) + '。');
    var h = F.bpm ? harmonyBlock(F, res).progressions[0] : null;
    if (h && h.steady) {
      if (h.hedged) parts.push((ROLE_ZH[h.role] || '') + '和弦 ' + h.chords.join('–') + '。');
      else {
        // 进行的名字本身带括号（王道进行（4536）），这里只留名字，免得括号套括号
        var notes = [h.key ? '按 ' + h.key.name + ' 数' : '', h.name && !h.name.part ? h.name.name.replace(/（.*）$/, '') + (h.name.exact ? '' : '的轮换') : ''].filter(Boolean);
        parts.push((ROLE_ZH[h.role] || '') + '和弦 ' + h.degrees.join('-') + (notes.length ? '（' + notes.join('，') + '）' : '') + '。');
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
   * @param {{vocal?: 'female'|'male'|'duet'|'instrumental'}} [opts] 人声只能由用户告诉我们
   */
  function write(res, opts) {
    opts = opts || {};
    var F = features(res);
    var G = scoreGenres(F);
    var primary = G[0];
    F.primary = primary;
    var mood = moodTags(F, primary);
    var struct = structure(F, primary);
    var vocal = opts.vocal && VOCALS[opts.vocal] ? VOCALS[opts.vocal] : null;
    // 候选描述词：生成的先后就是同一个位置里的先后
    var items = [];
    items.push({ en: primary.en, zh: primary.zh, why: primary.why.join('；') || '最接近的曲风', group: 'genre', slot: 'genre', pri: 100, short: true });
    var second = secondGenre(G);
    if (second) items.push({ en: second.en, zh: second.zh, why: second.why.join('；'), group: 'genre', slot: 'genre', pri: 66, short: true });
    var tTag = tempoTag(F, primary);
    if (tTag) items.push({ en: tTag.en, zh: tTag.zh, why: tTag.why, group: 'tempo', slot: 'tempo', pri: 95, short: true, isTempo: true });
    var rhythm = rhythmTags(F, primary), feel = tempoFeelTags(F);
    // 速度那一格：BPM → 拍号 → 半速 / 摇摆 / 平直 → 人手浮动
    items = items.concat(feel.filter(function (x) { return x.en === '3/4 time'; }), rhythm.filter(function (x) { return x.slot === 'tempo'; }), feel.filter(function (x) { return x.en !== '3/4 time'; }));
    var kTag = keyTag(F);
    if (kTag) items.push({ en: kTag.en, zh: kTag.zh, why: kTag.why, group: 'key', slot: 'harmony', pri: 90, short: true, isKey: true });
    items = items.concat(harmonyTags(F, struct, primary), mood.tags);
    if (vocal) items.push({ en: vocal.en, zh: vocal.zh, why: '你选的（人声不在测量范围里）', group: 'vocal', slot: 'vocal', pri: 92, short: true, user: true });
    items = items.concat(soundTags(F, primary), rhythm.filter(function (x) { return x.slot !== 'tempo'; }), arrangeTags(F, struct, primary));

    var prompts = buildPrompts(F, G, items, struct, opts);
    var style = prompts._style;
    delete prompts._style;
    prompts.brief = buildBrief(F, G, struct, style, res, opts, vocal);
    // 依据表就是 Style 本身（按 Style 的顺序），升华版自己加的几条排在最后
    var clean = function (t) { var o = { en: t.en, zh: t.zh, why: t.why, group: t.group }; if (t.user) o.user = true; return o; };
    var tags = style.map(clean);
    if (prompts.elevate) {
      prompts.elevate.items.forEach(function (t) { if (t.group === 'elevate') tags.push(clean(t)); });
      delete prompts.elevate.items;
    }
    var blocks = [
      tempoBlock(F, res), drumsBlock(F, res), formBlock(F, res, struct), arrangementBlock(F, res, struct), lowBlock(F, res),
      harmonyBlock(F, res), soundBlock(F, res), genreBlock(F, G), limitsBlock(F, res, opts)
    ];
    tags.forEach(function (t) { t.zh = zhSpace(t.zh); t.why = zhSpace(t.why); });
    ['zh', 'shortZh'].forEach(function (k) { prompts.suno[k] = zhSpace(prompts.suno[k]); });
    prompts.udio.zh = zhSpace(prompts.udio.zh); prompts.musicful.zh = zhSpace(prompts.musicful.zh);
    if (prompts.elevate) {
      prompts.elevate.zh = zhSpace(prompts.elevate.zh);
      prompts.elevate.changes.forEach(function (c) { c.zh = zhSpace(c.zh); c.why = zhSpace(c.why); });
    }
    struct.list.forEach(function (x) { if (x.descZh) x.descZh = zhSpace(x.descZh); });
    blocks.forEach(spaceBlock);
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
      vocalHint: vocalHint(F)
    };
  }

  var api = {
    write: write, conflicts: conflicts, VOCALS: VOCALS, ROLE_ZH: ROLE_ZH, ROLE_ZH_EDM: ROLE_ZH_EDM,
    _internals: { features: features, scoreGenres: scoreGenres, progression: progression, nameProgression: nameProgression, parseChord: parseChord, degree: degree, roman: roman, posName: posName, conflicts: conflicts, fit: fit, noteName: noteName, vocalHint: vocalHint }
  };
  root.TheOne = root.TheOne || {};
  root.TheOne.prompt = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
