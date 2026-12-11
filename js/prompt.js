/*
 * THE ONE — Song2Prompt 的“写词”部分
 *
 * 输入：细听引擎（listen.js）对一首歌的测量 { f, d }。
 * 输出：
 *   1. 曲风判断（每一条依据都是量到的数）；
 *   2. 描述词：英文标签 + 中文释义 + 依据，拼成 Suno / Udio / Musicful 可以直接粘贴的提示词；
 *   3. 一份制作人口吻的中文解读（段落、鼓型、低频、和声、音色），每一句都落在这首歌自己的数字和时间点上。
 *
 * 这里不碰 DOM，Node 里也能跑（测试就是这么跑的）。
 * 听不出来的东西（人声、具体乐器、歌词）不写进描述词；人声只用用户自己选的。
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
  function lufsStr(x) { return (x < 0 ? '−' : '') + n1(Math.abs(x)); }
  function time(sec) {
    sec = Math.max(0, Math.round(sec));
    return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
  }
  function uniq(arr) { var seen = {}; return arr.filter(function (x) { if (seen[x]) return false; seen[x] = 1; return true; }); }
  function cap(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }
  function article(word) { return /^[aeiou]/i.test(word) ? 'an' : 'a'; }

  var NOTE = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
  var NOTE_EN = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

  var ROLE_ZH = {
    intro: '前奏', verse: '主歌', pre: '预副歌', build: '铺垫', chorus: '副歌', bridge: '桥段',
    breakdown: '抽空段', interlude: '间奏', outro: '尾奏', loop: '循环', other: '过渡段'
  };
  // 舞曲的叫法：副歌叫 Drop，预副歌叫 Build
  var ROLE_ZH_EDM = { chorus: 'Drop 主段', pre: 'Build 铺垫', build: 'Build 铺垫' };

  // ---------- 读出来的特征 ----------

  /** 第几拍的第几个十六分：1 / 1e / 1& / 1a（& 是后半拍） */
  function posName(step) {
    var b = Math.floor(step / 4) + 1, s = step % 4;
    return b + ['', 'e', '&', 'a'][s];
  }
  function posList(steps) { return steps.map(posName).join('、'); }

  function features(res) {
    var f = res.f, d = res.d;
    var p = d.pattern || d.songPattern || null;
    var t = d.tempo;
    var hasPattern = !!p && (p.fourOnFloor || p.backbeat || p.halfTime || p.dembow);
    // 有鼓：读出了成型的鼓型；或者鼓型没读清，但打击乐成分多、拍子也稳（失真吉他盖住军鼓的摇滚、很密的 techno）
    var drums = (hasPattern && (d.texture.perc >= 0.25 || p.hatDiv > 0)) || (d.texture.perc >= 0.35 && f.pulse >= 0.3);
    var secs = d.sections || [];
    var chorus = secs.filter(function (s) { return s.role === 'chorus'; });
    var verse = secs.filter(function (s) { return s.role === 'verse'; });
    var lift = chorus.length && verse.length ? mean(chorus.map(function (s) { return s.loud; })) - mean(verse.map(function (s) { return s.loud; })) : null;
    var drumLift = chorus.length && verse.length ? mean(chorus.map(function (s) { return s.drums; })) - mean(verse.map(function (s) { return s.drums; })) : null;
    var hi = f.bands.presence + f.bands.air, lo = f.bands.low + f.bands.lowMid + f.bands.mid;
    return {
      f: f, d: d, p: p,
      bpm: t.bpm, grid: t.gridBpm, halved: !!t.halved, free: !!t.free, reliable: !!t.reliable,
      meter: d.meter,
      fo: !!(p && p.fourOnFloor), bb: !!(p && p.backbeat), ht: !!(p && p.halfTime), dem: !!(p && p.dembow),
      hats: p ? p.hatDiv : 0, offHats: !!(p && p.offbeatHats), sync: p ? p.syncopation : 0,
      hasPattern: hasPattern, drums: drums,
      swing: d.swing && d.swing.clear && d.swing.pct ? d.swing : null,
      pump: d.pump ? d.pump.db : 0,
      sub: d.low.subShare, sustain: d.low.sustain,
      lufs: f.lufs, plr: f.plr, lra: f.lra,
      width: f.width == null ? null : f.width, wHi: d.width ? d.width.high : null, wLow: d.width ? d.width.low : null, wMid: d.width ? d.width.mid : null,
      bright: 10 * Math.log10((hi + 1e-6) / (lo + 1e-6)), centroid: f.centroidHz,
      flat: d.texture.flatness, perc: d.texture.perc,
      mode: d.key.mode, clarity: d.key.clarity, penta: f.key.penta,
      seventh: d.chords.seventh, chg: d.chords.changesPerBar,
      onsetRate: f.onsetRate,
      secs: secs, lift: lift, drumLift: drumLift,
      loop: !!d.loop,
      roles: uniq(secs.map(function (s) { return s.role; }))
    };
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

  var GENRES = [
    {
      id: 'house', en: 'house', zh: '浩室（House）', family: 'edm',
      gate: function (F) { return F.fo ? 1 : 0; },
      parts: function (F) {
        return [
          isPart(2, true, '四踩，底鼓四拍都打'),
          bpmPart(1.5, F, 98, 112, 128, 134, '浩室'),
          isPart(1.5, F.offHats, '开镲落在反拍上', '开镲不在反拍上'),
          isPart(0.8, F.bb, '拍手 / 军鼓在 2、4 拍', '2、4 拍没有拍手'),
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
      gate: function (F) { return F.fo ? 1 : !F.hasPattern && F.perc >= 0.45 && F.sub >= 0.45 && F.reliable ? 0.7 : F.drums ? 0.3 : 0; },
      parts: function (F) {
        return [
          bpmPart(2, F, 120, 126, 140, 150, '科技舞曲'),
          lowPart(1.5, F.chg, 0.2, 0.6, '和弦几乎不动（每小节换 ' + n2(F.chg) + ' 次）', '和弦一直在换（每小节 ' + n2(F.chg) + ' 次）'),
          rampPart(1, F.perc, 0.4, 0.6, '打击乐占能量的 ' + pct(F.perc), '打击乐只占 ' + pct(F.perc)),
          [1, ramp(F.sustain, 0.5, 0.8) * ramp(F.sub, 0.4, 0.6), '超低频占低频的 ' + pct(F.sub) + '，持续压着', '超低频不够持续'],
          isPart(0.5, F.mode === 'minor', '小调', '大调')
        ];
      },
      refine: function (F) {
        if (F.chg >= 0.4) return { en: 'melodic techno', zh: '旋律科技（Melodic Techno）', why: '和弦在走（每小节换 ' + n2(F.chg) + ' 次），不是纯律动的 techno' };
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
        return (F.halved || F.ht) && g >= 120 && g <= 175 ? 1 : F.bb && F.bpm >= 65 && F.bpm <= 85 ? 0.5 : 0;
      },
      parts: function (F) {
        return [
          [2.5, ramp(F.sub, 0.4, 0.6) * ramp(F.sustain, 0.5, 0.85), '超低频占低频的 ' + pct(F.sub) + '，持续度 ' + pct(F.sustain) + '：808 式的长音贝斯', '没有 808 式的长音超低频（超低频 ' + pct(F.sub) + '，持续度 ' + pct(F.sustain) + '）'],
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
          lowPart(1.5, F.bright, -22, -14, '高频收着（2 kHz 以上比中低频低 ' + n1(-F.bright) + ' dB）', '高频不够暗（2 kHz 以上只比中低频低 ' + n1(-F.bright) + ' dB）'),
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
          [0.8, F.ht || F.bb ? 1 : 0.4, F.ht ? '鼓是半速的' : F.bb ? '鼓是 2、4 拍的反拍' : '', '']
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
      gate: function (F) { return F.fo ? 0.2 : F.sub > 0.45 ? 0.4 : 1; },
      parts: function (F) {
        return [
          [1.5, F.bb ? 1 : F.hasPattern ? 0.3 : 0.6, F.bb ? '2、4 拍军鼓' : '鼓被中频盖住，图形读不清', ''],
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
      id: 'cinematic', en: 'cinematic', zh: '电影配乐感（Cinematic）', family: 'score',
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
          [2, F.free ? 1 : 0.3, '速度跟着乐句走（律动稳定度 ' + n2(F.f.pulse) + (F.d.tempo.drift != null ? '，局部速度漂 ' + n1(F.d.tempo.drift * 100) + '%' : '') + '）', '速度是稳的'],
          lowPart(1.5, F.sub, 0.02, 0.1, '完全没有超低频（' + pct(F.sub) + '），是原声乐器的低频', '有超低频（' + pct(F.sub) + '）'),
          rampPart(1.2, F.plr, 13, 17, '峰值比响度高 ' + n1(F.plr) + ' dB，没有压缩', '峰值只比响度高 ' + n1(F.plr) + ' dB，压过'),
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
    var T = [];
    function add(en, zh, why) { T.push({ en: en, zh: zh, why: why, group: 'mood' }); }
    var beat = primary.family === 'hiphop' || primary.family === 'edm' || primary.family === 'latin';
    if (F.clarity < 0.5) {
      // 调性不清楚，大小调靠不住：只按能量说
      var cw = '调性不清晰（' + n2(F.clarity) + '），只按能量判断：' + eWhy;
      if (E === 'high') { add('intense', '激烈', cw); add('driving', '推进感强', '每秒 ' + n1(F.onsetRate) + ' 个起音，一直往前推'); }
      else if (E === 'mid') { add('driving', '推进感', cw); add(F.flat >= 0.04 ? 'raw' : 'steady', F.flat >= 0.04 ? '粗粝' : '稳', F.flat >= 0.04 ? '频谱里噪声、失真成分多（平坦度 ' + n2(F.flat) + '）' : '全曲响度起伏只有 ' + n1(F.lra) + ' LU，能量一直在一个水平'); }
      else { add('calm', '平静', cw); add('understated', '克制', quiet + '，留白多'); }
    }
    else if (minor && E === 'low') { add('melancholic', '忧郁', modeWhy + '，能量低：' + eWhy); add(beat ? 'moody' : 'introspective', beat ? '阴郁' : '内省', quiet + '，留白多'); }
    else if (minor && E === 'mid') { add('moody', '阴郁', modeWhy + '，中等能量：' + eWhy); add('nocturnal', '夜色感', modeWhy + '，' + lufsStr(F.lufs) + ' LUFS 的克制能量'); }
    else if (minor && E === 'high') { add('dark', '暗黑', modeWhy + '，高能量：' + eWhy); add('driving', '推进感强', F.fo ? n0(F.bpm) + ' BPM 的四踩一直往前推' : '每秒 ' + n1(F.onsetRate) + ' 个起音，一直往前推'); }
    else if (!minor && E === 'low') {
      if (beat) { add('chill', '放松', modeWhy + '，能量低：' + eWhy); add('mellow', '柔和', modeWhy + '，峰值比响度高 ' + n1(F.plr) + ' dB，没压扁'); }
      else { add('tender', '温柔', modeWhy + '，能量低：' + eWhy); add('warm', '温暖', modeWhy + (F.bpm ? '，' + n0(F.bpm) + ' BPM 的慢歌' : '的慢歌') + '，' + quiet); }
    }
    else if (!minor && E === 'mid') {
      if (beat) { add('feel-good', '愉悦', modeWhy + '，中等能量：' + eWhy); add('groovy', '有律动感', '鼓型每小节重复，律动稳定度 ' + n2(F.f.pulse)); }
      else { add('uplifting', '昂扬', modeWhy + '，中等能量：' + eWhy); add('hopeful', '充满希望', modeWhy + (F.lift != null && F.lift >= 1 ? '，副歌比主歌响 ' + n1(F.lift) + ' dB，情绪往上走' : '，中等能量')); }
    }
    else { add('euphoric', '欢腾', modeWhy + '，高能量：' + eWhy); add('energetic', '活力四射', modeWhy + '，' + (F.drums ? '鼓组完整，' : '') + '每秒 ' + n1(F.onsetRate) + ' 个起音'); }
    if (F.seventh >= 0.3) add('jazzy', '爵士味', pct(F.seventh) + ' 的和弦带七音');
    if (F.lift != null && F.lift >= 5) add('anthemic', '大合唱感', '副歌比主歌响 ' + n1(F.lift) + ' dB');
    if (F.swing && F.swing.pct >= 56) add('laid-back', '松弛', '反拍拖后到 ' + F.swing.pct + '%');
    if (primary.id === 'lofi') add('nostalgic', '怀旧', '高频比中低频低 ' + n1(-F.bright) + ' dB、峰值比响度高 ' + n1(F.plr) + ' dB，旧录音的质感');
    if (F.free && !F.drums) add('contemplative', '沉思', '律动稳定度 ' + n2(F.f.pulse) + '，速度跟着乐句呼吸，没有鼓');
    return { tags: T, energy: E };
  }

  function rhythmTags(F, primary) {
    var T = [];
    function add(en, zh, why) { T.push({ en: en, zh: zh, why: why, group: 'rhythm' }); }
    var p = F.p;
    if (!F.drums) {
      if (F.free && !F.bpm) add('rubato, free tempo', '自由速度', '律动稳定度只有 ' + n2(F.f.pulse) + '，局部速度在漂');
      else if (!F.free) add('beatless', '无鼓', '没有读出成型的鼓型，打击乐只占 ' + pct(F.perc));
      return T;
    }
    if (!F.hasPattern) {
      add('dense, pounding drums', '密集有力的鼓', '打击乐占能量的 ' + pct(F.perc) + '、每秒 ' + n1(F.onsetRate) + ' 个起音，但鼓型被别的声部盖住，读不出固定图形');
      if (F.pump >= 2.5) add('sidechain pumping', '侧链泵感', '中频在拍头被压下 ' + n1(F.pump) + ' dB，拍尾回来');
      return T;
    }
    if (F.dem) add('dembow rhythm', 'dembow 节奏型', '每拍一个底鼓，军鼓落在 3+3+2 的位置');
    else if (F.fo) add('four-on-the-floor kick', '四踩底鼓', '底鼓四拍都打：' + posList([0, 4, 8, 12]) + ' 拍的力度都在 ' + n2(Math.min(p.grid.kick[0], p.grid.kick[4], p.grid.kick[8], p.grid.kick[12])) + ' 以上');
    if (F.bb && !F.dem) {
      if (primary.id === 'trap') add('trap drums with snare on 2 and 4', 'trap 鼓，军鼓在 2、4 拍', F.halved ? '按 ' + n0(F.bpm) + ' BPM 数；鼓机网格上是 ' + n0(F.grid) + ' BPM 的半速' : '军鼓在 2、4 拍');
      else add(primary.family === 'edm' && F.fo ? 'claps on 2 and 4' : 'backbeat snare on 2 and 4', primary.family === 'edm' && F.fo ? '2、4 拍拍手' : '2、4 拍军鼓', '军鼓 / 拍手的力度在 2、4 拍最高');
    }
    if (F.ht && !F.bb) add('half-time groove', '半速律动', '军鼓每小节只在第 3 拍');
    if (F.offHats) add('offbeat open hi-hats', '反拍开镲', '踩镲在每拍后半拍最响');
    else if (F.hats === 16) add('16th-note hi-hats', '十六分音符踩镲', '踩镲铺满每个十六分');
    else if (F.hats === 8) add('8th-note hi-hats', '八分音符踩镲', '踩镲走八分');
    if (F.sync >= 0.65 && !F.fo && !F.dem) add('syncopated kicks', '切分底鼓', pct(F.sync) + ' 的底鼓落在拍头以外');
    if (F.swing && F.swing.pct >= 54) {
      var lv = F.swing.level === 16 ? '16th' : '8th', lvz = F.swing.level === 16 ? '十六分音符' : '八分音符';
      var feel = F.swing.pct >= 64 ? 'shuffle' : 'swing';
      add('swung ' + lv + ' notes (~' + F.swing.pct + '% ' + feel + ')', lvz + ' ' + (feel === 'shuffle' ? 'Shuffle' : 'Swing') + ' 约 ' + F.swing.pct + '%',
        '反拍的' + lvz + '落在 ' + F.swing.pct + '% 处（50% 是完全平直）');
    } else if (F.swing && F.swing.pct <= 52) {
      add('straight quantized groove', '平直的网格律动', '反拍正好落在 ' + F.swing.pct + '% 处，没有摇摆');
    }
    if (F.pump >= 2.5) add('sidechain pumping', '侧链泵感', '中频在拍头被压下 ' + n1(F.pump) + ' dB，拍尾回来');
    return T;
  }

  function soundTags(F, primary) {
    var T = [];
    function add(en, zh, why) { T.push({ en: en, zh: zh, why: why, group: 'sound' }); }
    if (F.sub >= 0.5 && F.sustain >= 0.6) {
      add(primary.family === 'hiphop' ? '808 sub bass' : 'deep sustained sub bass', primary.family === 'hiphop' ? '808 式超低频' : '持续的超低频',
        '60 Hz 以下占低频能量的 ' + pct(F.sub) + '，持续度 ' + pct(F.sustain));
    } else if (F.sub >= 0.45) add('deep sub bass', '深的超低频', '60 Hz 以下占低频能量的 ' + pct(F.sub));
    else if (F.sub <= 0.12 && F.drums) add('tight mid-bass', '紧的中低频贝斯', '超低频只占 ' + pct(F.sub) + '，低频集中在 60–250 Hz');
    if (F.lufs >= -9 && F.plr <= 10) add('loud modern master', '响亮的现代母带', lufsStr(F.lufs) + ' LUFS，峰值只比响度高 ' + n1(F.plr) + ' dB');
    else if (F.plr >= 14 || F.lufs <= -16) add('dynamic, uncompressed mix', '动态充足、不压缩', '峰值比响度高 ' + n1(F.plr) + ' dB（' + lufsStr(F.lufs) + ' LUFS）');
    if (F.bright <= -20) add('warm, rolled-off highs', '高频收敛、温暖', '2 kHz 以上比中低频低 ' + n1(-F.bright) + ' dB');
    else if (F.bright >= -11) add('bright, airy top end', '明亮通透', '2 kHz 以上只比中低频低 ' + n1(-F.bright) + ' dB');
    var wide = (F.wHi != null && F.wHi >= 0.25) || (F.width != null && F.width >= 0.2);
    if (wide) add('wide stereo image', '宽的立体声场', '2.5 kHz 以上侧声道占 ' + pct(F.wHi || 0) + '（全频段 ' + pct(F.width || 0) + '，低频压在中间）');
    else if (F.width != null && F.width < 0.03 && (F.wHi == null || F.wHi < 0.08)) add('narrow, mono-focused mix', '集中在中间的窄声场', '侧声道只占 ' + pct(F.width));
    if (F.perc >= 0.6) add('punchy percussive mix', '打击感强的混音', '打击乐成分占能量的 ' + pct(F.perc));
    else if (F.perc <= 0.2) add('lush sustained textures', '以长音铺陈的质感', '打击乐成分只占 ' + pct(F.perc) + '，其余都是持续音');
    if (F.flat >= 0.09) add('gritty, noisy texture', '颗粒 / 噪声质感', '频谱平坦度 ' + n2(F.flat) + '：噪声和失真成分多');
    if (F.lra >= 10) add('big dynamic contrast', '段落动态反差大', '全曲起伏 ' + n1(F.lra) + ' LU');
    else if (F.lra <= 4 && F.drums && F.perc < 0.5) add('dense wall-of-sound mix', '密不透风的满编制', '全曲起伏只有 ' + n1(F.lra) + ' LU，从头满到尾');
    if (F.penta >= 0.58) add('pentatonic melody', '五声音阶旋律', pct(F.penta) + ' 的音高能量落在五声音阶上');
    return T;
  }

  // ---------- 段落 → Suno 歌词框的结构标签 ----------

  function edmFamily(primary) { return primary.family === 'edm'; }

  /** 把细碎的段落合成适合写进歌词框的骨架：相邻同名合并，3 小节以下的并进前一段 */
  function skeleton(F) {
    var out = [];
    F.secs.forEach(function (s) {
      var last = out[out.length - 1];
      var tiny = s.bars < 3 && s.role !== 'intro' && s.role !== 'outro';
      if (last && (last.role === s.role || tiny)) {
        last.bars += s.bars; last.end = s.end;
        last.loudSum += s.loud * s.bars; last.drumSum += s.drums * s.bars;
        if (!last.pattern && s.pattern) last.pattern = s.pattern;
        return;
      }
      out.push({ role: s.role, start: s.start, end: s.end, bars: s.bars, loudSum: s.loud * s.bars, drumSum: s.drums * s.bars, pattern: s.pattern, letter: s.letter });
    });
    out.forEach(function (s) { s.loud = s.loudSum / Math.max(1, s.bars); s.drums = s.drumSum / Math.max(1, s.bars); });
    return out;
  }

  function sectionTag(role, edm) {
    return {
      intro: 'Intro', verse: 'Verse', pre: edm ? 'Build' : 'Pre-Chorus', build: 'Build', chorus: edm ? 'Drop' : 'Chorus',
      bridge: 'Bridge', breakdown: 'Breakdown', interlude: 'Interlude', outro: 'Outro', loop: 'Instrumental', other: 'Interlude'
    }[role] || 'Interlude';
  }

  function sectionDesc(s, prev, F) {
    var bits = [];
    var p = s.pattern;
    if (s.drums < 0.35) bits.push(prev && prev.drums >= 0.6 ? 'drums drop out' : 'no drums');
    else if (p) {
      if (p.fourOnFloor) bits.push('four-on-the-floor');
      else if (p.dembow) bits.push('dembow beat');
      else if (p.halfTime) bits.push('half-time drums');
      else if (p.backbeat) bits.push('backbeat drums');
      if (prev && prev.pattern && p.hatDiv > prev.pattern.hatDiv && p.hatDiv >= 16) bits.push('16th hi-hats');
    }
    if (prev) {
      var dl = s.loud - prev.loud;
      if (dl >= 3) bits.push('energy lifts');
      else if (dl <= -3) bits.push('pulls back');
    }
    if (s.role === 'chorus' && s.loud >= 0.5) bits.push('full energy');
    return uniq(bits).slice(0, 3).join(', ');
  }

  function structure(F, primary) {
    var edm = edmFamily(primary);
    var sk = skeleton(F);
    var list = [];
    if (F.loop || (sk.length === 1 && sk[0].role === 'loop')) {
      list.push({ tag: 'Instrumental', desc: 'one continuous loop', zh: '整首一个循环', start: 0, end: F.f.duration, bars: sk.length ? sk[0].bars : 0 });
    } else {
      sk.forEach(function (s, i) {
        var tag = sectionTag(s.role, edm);
        list.push({ tag: tag, desc: sectionDesc(s, sk[i - 1], F), zh: (edm && ROLE_ZH_EDM[s.role]) || ROLE_ZH[s.role] || '过渡段', start: s.start, end: s.end, bars: s.bars, role: s.role });
      });
    }
    var bare = list.map(function (x) { return '[' + x.tag + ']'; });
    var rich = list.map(function (x) { return '[' + x.tag + (x.desc ? ': ' + x.desc : '') + ']'; });
    bare.push('[End]'); rich.push('[End]');
    return { list: list, bare: bare.join('\n'), rich: rich.join('\n') };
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
    if (F.free) return { en: 'rubato around ' + n0(F.bpm) + ' BPM', zh: '自由速度，约 ' + n0(F.bpm) + ' BPM', why: '律动稳定度 ' + n2(F.f.pulse) + '，速度不是一条直线' };
    return { en: n0(F.bpm) + ' BPM', zh: n0(F.bpm) + ' BPM', why: F.halved ? '网格是 ' + n0(F.grid) + ' BPM，按半速记' : '跟拍得到的速度' };
  }

  function keyTag(F) {
    var k = F.d.key;
    if (k.clarity < 0.5) return null; // 调性不清楚就不写，免得把生成工具带偏
    return { en: NOTE_EN[k.tonic] + (k.mode === 'major' ? ' major' : ' minor'), zh: k.name, why: '调性清晰度 ' + n2(k.clarity) + (k.switched ? '；和弦围着 ' + NOTE[k.tonic] + (k.mode === 'minor' ? 'm' : '') + ' 转，读成关系' + (k.mode === 'minor' ? '小' : '大') + '调' : '') };
  }

  /** 结构和和声上量得到的特点，只进完整版的 Style */
  function formTags(F, struct) {
    var T = [];
    function add(en, zh, why) { T.push({ en: en, zh: zh, why: why, group: 'form' }); }
    if (struct.list.length === 1) add('hypnotic single-loop arrangement', '单一循环的编排', '整首没有换段');
    var first = F.secs[0];
    if (first && first.role === 'intro' && first.drums < 0.35 && F.drums) add('beatless intro', '无鼓前奏', time(first.start) + ' 起 ' + first.bars + ' 小节没有鼓');
    if (F.lift != null && F.lift >= 4) add('big chorus lift', '副歌大幅抬升', '副歌比主歌响 ' + n1(F.lift) + ' dB');
    var br = F.secs.filter(function (s) { return s.role === 'bridge' || s.role === 'breakdown'; })[0];
    if (br && br.drums < 0.35) add('stripped-back ' + (br.role === 'bridge' ? 'bridge' : 'breakdown'), '抽掉鼓的' + ROLE_ZH[br.role], time(br.start) + ' 的' + ROLE_ZH[br.role] + '鼓几乎全撤');
    var main = F.secs.filter(function (s) { return s.role === 'chorus' || s.role === 'loop'; })[0] || F.secs.filter(function (s) { return s.role === 'verse'; })[0];
    var pr = main ? progression(main, F.d.key) : null;
    if (pr && pr.steady && pr.chords.length >= 2) add(pr.roman.join('–') + ' progression', pr.degrees.join('-') + ' 和弦进行', ROLE_ZH[main.role] + '里原样循环 ' + pr.repeats + ' 次');
    return T;
  }

  function buildPrompts(F, G, tags, struct, opts) {
    var primary = G[0];
    var second = secondGenre(G);
    var tTag = tempoTag(F, primary), kTag = keyTag(F);
    var vocal = opts.vocal && VOCALS[opts.vocal] ? VOCALS[opts.vocal] : null;
    var genreEn = primary.en + (second ? ', ' + second.en : '');
    var moods = tags.filter(function (t) { return t.group === 'mood'; });
    var rhythm = tags.filter(function (t) { return t.group === 'rhythm'; });
    var sound = tags.filter(function (t) { return t.group === 'sound'; });

    // Suno 的 Style：曲风 → 速度 → 调 → 情绪 → 鼓和低频 → 制作 → 人声
    var ordered = [genreEn];
    if (tTag) ordered.push(tTag.en);
    if (kTag) ordered.push(kTag.en);
    var full = ordered.concat(moods.map(function (t) { return t.en; }), rhythm.map(function (t) { return t.en; }), vocal ? [vocal.en] : [],
      sound.map(function (t) { return t.en; }), formTags(F, struct).map(function (t) { return t.en; }));
    var short = ordered.concat(moods.slice(0, 2).map(function (t) { return t.en; }), rhythm.slice(0, 2).map(function (t) { return t.en; }), sound.slice(0, 1).map(function (t) { return t.en; }));
    if (vocal) short.push(vocal.en);
    var shortStr = joinWithin(short, 200), fullStr = joinWithin(full, 1000);
    var zhAll = [primary.zh + (second ? '、' + second.zh : '')].concat(tTag ? [tTag.zh] : [], kTag ? [kTag.zh] : [],
      moods.map(function (t) { return t.zh; }), rhythm.map(function (t) { return t.zh; }), vocal ? [vocal.zh] : [],
      sound.map(function (t) { return t.zh; }), formTags(F, struct).map(function (t) { return t.zh; }));

    // Udio / 通用的自然语言描述
    var m1 = moods[0] ? moods[0].en : '', m2 = moods[1] ? moods[1].en : '';
    var dur = time(F.f.duration);
    var en = [], zh = [];
    en.push(cap(article(m1 || primary.en) + ' ' + (m1 ? m1 + (m2 ? ', ' + m2 + ' ' : ' ') : '') + primary.en + ' track' +
      (tTag ? (F.free ? ', ' + tTag.en : ' at ' + tTag.en) : '') + (kTag ? ' in ' + kTag.en : '') + '.'));
    zh.push('一首' + (moods[0] ? moods[0].zh + (moods[1] ? '、' + moods[1].zh : '') + '的' : '') + primary.zh.replace(/（.*$/, '') + (tTag ? '，' + tTag.zh : '') + (kTag ? '，' + kTag.zh : '') + '。');
    var groove = grooveSentence(F, primary);
    en.push(groove.en); zh.push(groove.zh);
    var form = formSentence(F, struct);
    if (form) { en.push(form.en); zh.push(form.zh); }
    var mix = mixSentence(sound);
    if (mix) { en.push(mix.en); zh.push(mix.zh); }
    if (vocal) { en.push(opts.vocal === 'instrumental' ? 'No vocals.' : cap(vocal.en) + '.'); zh.push(opts.vocal === 'instrumental' ? '不要人声。' : vocal.zh + '。'); }
    en.push('About ' + dur + ' long.'); zh.push('时长约 ' + dur + '。');

    // Musicful：[曲风 / 情绪] + [速度] + [乐器] + [人声] + [时长]
    var mf = [cap((m1 ? m1 + ' ' : '') + primary.en)].concat(tTag ? [tTag.en] : [], rhythm.slice(0, 2).map(function (t) { return t.en; }), sound.slice(0, 1).map(function (t) { return t.en; }), vocal ? [vocal.en] : [], [dur]);
    var mfZh = [(moods[0] ? moods[0].zh : '') + primary.zh.replace(/（.*$/, '')].concat(tTag ? [tTag.zh] : [], rhythm.slice(0, 2).map(function (t) { return t.zh; }), sound.slice(0, 1).map(function (t) { return t.zh; }), vocal ? [vocal.zh] : [], ['时长 ' + dur]);

    return {
      suno: { full: fullStr, short: shortStr, zh: zhAll.join('，'), exclude: opts.vocal === 'instrumental' ? 'vocals, singing, rap' : '' },
      udio: { en: en.join(' '), zh: zh.join('') },
      musicful: { en: mf.join(', '), zh: mfZh.join('，') },
      lyrics: { bare: struct.bare, rich: struct.rich },
      tempoTag: tTag, keyTag: kTag, vocal: vocal
    };
  }

  function grooveSentence(F, primary) {
    if (!F.drums) {
      return F.free
        ? { en: 'No drum kit; the tempo breathes freely with the phrasing.', zh: '没有鼓组，速度跟着乐句自由呼吸。' }
        : { en: 'No steady drum pattern; the motion comes from sustained harmony.', zh: '没有固定的鼓型，推进靠持续的和声。' };
    }
    if (!F.hasPattern) return { en: 'Dense, driving drums carry the track, with the pattern buried under the other parts.', zh: '鼓很密、一直在推，但图形被其他声部盖住了。' };
    var en = [], zh = [];
    if (F.dem) { en.push('a dembow beat'); zh.push('dembow 节奏'); }
    else if (F.fo) { en.push('a four-on-the-floor kick'); zh.push('四踩底鼓'); }
    if (F.bb && !F.dem) {
      if (primary.id === 'trap') { en.push('half-time snares'); zh.push('半速军鼓'); }
      else {
        var clap = primary.family === 'edm' && F.fo;
        en.push(clap ? 'claps on 2 and 4' : 'a backbeat snare on 2 and 4'); zh.push(clap ? '2、4 拍拍手' : '2、4 拍的反拍军鼓');
      }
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
      zh: '律动是' + (zh.length ? zh.join('、') + '加' + lastZh : lastZh) + '。'
    };
  }

  function formSentence(F, struct) {
    var L = struct.list;
    if (!L.length) return null;
    if (L.length === 1) return { en: 'One hypnotic loop from start to finish, with no section changes.', zh: '从头到尾是同一个循环，不换段。' };
    var names = L.map(function (x) { return x.tag.toLowerCase(); });
    var hookWord = names.indexOf('drop') >= 0 ? 'drop' : 'chorus', hookZh = hookWord === 'drop' ? 'Drop' : '副歌';
    var en = 'Structure: ' + names.join(' → ');
    var zh = '结构：' + L.map(function (x) { return x.zh; }).join(' → ');
    if (F.lift != null && F.lift >= 2) { en += ', with the ' + hookWord + ' about ' + n0(F.lift) + ' dB louder than the verse'; zh += '，' + hookZh + '比主歌响约 ' + n0(F.lift) + ' dB'; }
    return { en: en + '.', zh: zh + '。' };
  }

  function mixSentence(sound) {
    if (!sound.length) return null;
    var s = sound.slice(0, 3);
    return { en: 'Production: ' + s.map(function (t) { return t.en; }).join(', ') + '.', zh: '制作上：' + s.map(function (t) { return t.zh; }).join('，') + '。' };
  }

  // ---------- 中文解读 ----------

  function tempoBlock(F, res) {
    var t = res.d.tempo, f = res.f, body = [], stats = [];
    if (!t.bpm) {
      return { id: 'tempo', title: '速度与律动', lead: '没有能跟住的拍子', body: ['律动稳定度只有 ' + n2(f.pulse) + '（满分 1）：这首歌没有一个能让人跟着点头的固定拍子，速度和拍号都不写进提示词。'], stats: [['律动稳定度', n2(f.pulse)]] };
    }
    var drift = t.drift;
    var lead = F.free ? '速度跟着乐句走，大约 ' + n0(t.bpm) + ' BPM' : n0(t.bpm) + ' BPM，' + res.d.meter + '/4';
    if (F.free) {
      body.push('律动稳定度 ' + n2(f.pulse) + '，每 16 拍算一次局部速度，离散有 ' + (drift != null ? n1(drift * 100) + '%' : '很大') + '。这不是跟着节拍器的音乐，是演奏者在推拉速度（rubato）。' +
        '我给的 ≈' + n0(t.bpm) + ' BPM 只是平均值，拍号也不作数。');
    } else {
      var feel = drift == null ? '' : drift < 0.002 ? '离散只有 ' + n2(drift * 100) + '%，拍子像钉在网格上：这是量化过的程序化鼓，或者是跟着节拍器（click）录的。' :
        drift < 0.01 ? '离散 ' + n2(drift * 100) + '%，有人手的细小浮动，但整体是稳的。' : '离散 ' + n1(drift * 100) + '%，速度在走。';
      body.push('速度 ' + n0(t.bpm) + ' BPM，' + res.d.meter + '/4 拍。每 16 拍算一次局部速度，' + feel);
    }
    if (t.halved) {
      body.push('鼓机网格上它是 ' + n0(t.gridBpm) + ' BPM，军鼓每小节只在第 3 拍出现一次。我按慢的那一档数，记成 ' + n0(t.bpm) + ' BPM，军鼓就回到了 2、4 拍。' +
        (F.primary.id === 'trap' ? 'trap 也常被写成 ' + n0(t.gridBpm) + ' BPM 的半速（half-time），两种写法说的是同一个律动；这里统一按 ' + n0(t.bpm) + ' BPM 数，鼓型图和描述词才对得上。' : '提示词里写 ' + n0(t.bpm) + ' BPM，生成工具才不会把它做成一首快歌。'));
    }
    if (t.source === 'listen' && f.bpm > 0 && Math.abs(f.bpm - t.gridBpm) / t.gridBpm > 0.03) {
      var r = t.gridBpm / f.bpm;
      var rel = Math.abs(r - 1.5) < 0.06 ? '3:2' : Math.abs(r - 2 / 3) < 0.04 ? '2:3' : Math.abs(r - 2) < 0.08 ? '2:1' : Math.abs(r - 0.5) < 0.03 ? '1:2' : null;
      body.push('“只选一首”的评级报的是 ≈' + n0(f.bpm) + ' BPM。' + (rel ? '两个数是 ' + rel + ' 的关系：' : '') +
        '细听这边用底鼓加重的起音重新数了一遍，并且验证每一拍能不能干净地一分为二落在八分音符上，' + n0(t.gridBpm) + ' BPM 站得住。');
    }
    if (res.d.swing && res.d.swing.pct && F.drums) {
      var s = res.d.swing, lv = s.level === 16 ? '十六分音符' : '八分音符';
      var desc = s.pct <= 52 ? '完全平直，没有摇摆' : s.pct <= 57 ? '轻微的摇摆（MPC 上 54–57% 这一档）' : s.pct <= 62 ? '明显的摇摆（MPC 58–62% 这一档，松而不晃）' : s.pct <= 70 ? '接近三连音的 shuffle（66% 是标准三连音）' : '很重的 shuffle';
      body.push('把每一拍叠起来看，反拍的' + lv + '落在拍子的 ' + s.pct + '% 处' + (s.clear ? '' : '（峰不太明显，仅供参考）') + '：' + desc + '。');
      stats.push(['摇摆', lv + ' ' + s.pct + '%']);
    }
    stats.unshift(['速度', (F.free ? '≈' : '') + n0(t.bpm) + ' BPM']);
    if (!F.free) stats.splice(1, 0, ['拍号', res.d.meter + '/4']);
    if (drift != null) stats.push(['速度离散', (drift < 0.01 ? n2(drift * 100) : n1(drift * 100)) + '%']);
    return { id: 'tempo', title: '速度与律动', lead: lead, body: body, stats: stats };
  }

  function drumWords(p) {
    var k = p.kickHits.length ? posList(p.kickHits) : '没有固定落点';
    // 底鼓的低频会漏进军鼓频段：和底鼓重合的位置，军鼓要够响才算；反拍型的 2、4 拍一定算
    var s = p.snareHits.filter(function (x) { return p.kickHits.indexOf(x) < 0 || p.grid.snare[x] >= 0.8; });
    if (p.backbeat) s = uniq(s.concat([4, 12])).sort(function (a, b) { return a - b; });
    var hat = p.hatDiv === 16 ? (p.offbeatHats ? '铺满十六分，每拍的 & 最响（反拍开镲）' : '铺满十六分') : p.hatDiv === 8 ? (p.offbeatHats ? '只在反拍（每拍的 &）' : '走八分') : p.hatDiv === 4 ? '只打四分' : '几乎没有';
    return { kick: k, snare: s.length ? posList(s) : '没有固定落点', hat: hat };
  }

  function patternName(p) {
    if (!p) return '没有成型的鼓';
    if (p.dembow) return 'dembow';
    if (p.fourOnFloor && p.backbeat) return '四踩 + 2、4 拍军鼓';
    if (p.fourOnFloor) return '四踩';
    if (p.backbeat) return '2、4 拍反拍';
    if (p.halfTime) return '半速（军鼓在第 3 拍）';
    return '鼓型不规整';
  }

  function drumsBlock(F, res) {
    var d = res.d, p = F.p, body = [], stats = [];
    if (!F.drums || !p) {
      return { id: 'drums', title: '鼓型', lead: '没有成型的鼓', body: ['逐小节叠起来看，底鼓、军鼓、踩镲三路都没有在固定位置上反复出现' + (F.free ? '，速度也在漂' : '') + '。这首歌的推进不靠鼓。'], stats: [['打击乐占比', pct(F.perc)]], grid: p ? p.grid : null };
    }
    if (!F.hasPattern) {
      return {
        id: 'drums', title: '鼓型', lead: '鼓在，但图形读不清',
        body: ['打击乐成分占能量的 ' + pct(F.perc) + '，每秒 ' + n1(F.onsetRate) + ' 个起音，拍子也稳（律动稳定度 ' + n2(F.f.pulse) + '）——鼓肯定在。但逐小节叠起来，底鼓、军鼓、踩镲都没有落在一个固定的图形上：' +
          '要么是失真吉他、铺底把军鼓的频段盖住了，要么鼓本身就是不断变化的碎拍。下面的鼓型图只当参考，提示词里不写具体鼓型。'],
        stats: [['打击乐占比', pct(F.perc)], ['起音密度', n1(F.onsetRate) + ' 个/秒']], grid: p.grid, steps: p.grid.kick.length
      };
    }
    var w = drumWords(p);
    var lead = patternName(p) + (p.hatDiv ? '，踩镲' + (p.offbeatHats ? '在反拍' : ' ' + p.hatDiv + ' 分') : '');
    body.push('主段的鼓型（' + (d.loop ? '整首' : '副歌 / 鼓最满的段落') + '逐小节叠加）：底鼓落在 ' + w.kick + '，军鼓 / 拍手落在 ' + w.snare + '，踩镲' + w.hat + '。（数字是第几拍，& 是后半拍，e / a 是前后两个十六分。）');
    // 段落之间的鼓型变化
    var bySec = {};
    F.secs.forEach(function (s) { if (s.pattern && !bySec[s.role]) bySec[s.role] = s; });
    var v = bySec.verse, c = bySec.chorus;
    if (v && c && v.pattern && c.pattern) {
      var diff = [];
      if (c.pattern.fourOnFloor && !v.pattern.fourOnFloor) diff.push('底鼓从 ' + (v.pattern.kickHits.length ? posList(v.pattern.kickHits) : '零散的几下') + ' 改成四踩');
      if (c.pattern.hatDiv > v.pattern.hatDiv && v.pattern.hatDiv) diff.push('踩镲从 ' + v.pattern.hatDiv + ' 分加密到 ' + c.pattern.hatDiv + ' 分');
      if (c.pattern.backbeat && !v.pattern.backbeat) diff.push('军鼓回到 2、4 拍');
      var dd = c.drums - v.drums;
      if (diff.length) body.push('主歌和副歌的鼓不是一套：' + diff.join('，') + '。副歌的推进' + (dd >= 0.3 ? '主要靠鼓——鼓的密度是主歌的 ' + n1(c.drums / Math.max(0.05, v.drums)) + ' 倍。' : '有一半是鼓给的。'));
      else if (Math.abs(dd) < 0.2) body.push('主歌和副歌用的是同一套鼓型，副歌的抬升来自鼓以外的东西（响度差 ' + n1(c.loud - v.loud) + ' dB）。');
    }
    var noDrum = F.secs.filter(function (s) { return s.drums < 0.35 && s.bars >= 2; });
    if (noDrum.length && !d.loop) {
      body.push('鼓撤掉的地方：' + noDrum.map(function (s) { return time(s.start) + ' 的' + ROLE_ZH[s.role] + '（' + s.bars + ' 小节）'; }).join('、') + '。');
    }
    if (F.pump >= 2.5) body.push('中频（300 Hz–3 kHz）在底鼓那一拍的拍头之后被压下去 ' + n1(F.pump) + ' dB，到拍尾再回来：这是侧链压缩的泵感，跟着底鼓一起呼吸。');
    else if (F.pump >= 1.5) body.push('中频在拍头之后有 ' + n1(F.pump) + ' dB 的轻微下沉，有一点侧链，但不是标志性的泵感。');
    if (d.tempo.halved) body.push('鼓型图按 ' + n0(d.tempo.bpm) + ' BPM 数拍画：每一格是一个十六分音符。');
    stats.push(['鼓型', patternName(p)]);
    stats.push(['踩镲', p.hatDiv ? (p.offbeatHats ? '反拍' : p.hatDiv + ' 分') : '无']);
    stats.push(['底鼓切分', pct(p.syncopation)]);
    if (F.pump >= 1.5) stats.push(['泵感', n1(F.pump) + ' dB']);
    return { id: 'drums', title: '鼓型', lead: lead, body: body, stats: stats, grid: p.grid, steps: p.grid.kick.length };
  }

  function formBlock(F, res, struct) {
    var d = res.d, f = res.f, body = [], stats = [];
    var secs = F.secs;
    if (d.loop || secs.length <= 1) {
      var bars = secs.length ? secs[0].bars : 0;
      return {
        id: 'form', title: '段落与能量', lead: (bars ? bars + ' 小节' : '整首') + '同一个循环',
        body: ['从头到尾没有换段：和弦、鼓型、响度都在同一个状态里（hook 覆盖全曲的 ' + (f.hook ? pct(f.hook.coverage) : '—') + '）。这是功能性的循环音乐——给生成工具的结构标签就只写一个 [Instrumental]，别让它自作主张加副歌。'],
        stats: [['时长', time(f.duration)], ['小节', String(bars)]]
      };
    }
    var line = secs.map(function (s) { return time(s.start) + ' ' + ROLE_ZH[s.role] + ' ' + s.bars + ' 小节'; }).join(' → ');
    body.push(line + '。');
    var ch = secs.filter(function (s) { return s.role === 'chorus'; }), vs = secs.filter(function (s) { return s.role === 'verse'; });
    if (ch.length) {
      var first = ch[0];
      body.push('第一次副歌在 ' + time(first.start) + ' 进来' + (vs.length && F.lift != null ? '，比主歌响 ' + n1(F.lift) + ' dB' : '') +
        (ch.length > 1 ? '，全曲回来 ' + ch.length + ' 次' : '') + '。' +
        (ch.length > 1 && ch[ch.length - 1].loud - first.loud >= 1 ? '最后一次比第一次还响 ' + n1(ch[ch.length - 1].loud - first.loud) + ' dB。' : ''));
    }
    var br = secs.filter(function (s) { return s.role === 'bridge'; })[0];
    if (br) body.push(time(br.start) + ' 的桥段 ' + br.bars + ' 小节，' + (br.drums < 0.35 ? '鼓几乎全撤，' : '') + '和声换到 ' + uniq([].concat.apply([], br.chords)).filter(function (c) { return c !== 'N'; }).join('–') + '：主歌副歌里都没出现过的和弦，用来制造离家感，再把最后的副歌推回来。');
    var builds = secs.filter(function (s) { return s.role === 'build' || s.role === 'pre'; });
    if (builds.length) body.push(builds.map(function (s) { return time(s.start) + ' 的' + ROLE_ZH[s.role] + '响度一路抬 ' + n1(Math.max(0, s.slope)) + ' dB'; }).join('；') + '，是给下一段蓄力的。');
    var bk = secs.filter(function (s) { return s.role === 'breakdown' || s.role === 'interlude'; });
    if (bk.length) body.push(bk.map(function (s) { return time(s.start) + ' 的' + ROLE_ZH[s.role] + '（' + s.bars + ' 小节，比全曲平均' + (s.loud < 0 ? '轻 ' + n1(-s.loud) : '响 ' + n1(s.loud)) + ' dB）'; }).join('、') + '是全曲的呼吸口。');
    stats.push(['时长', time(f.duration)]);
    stats.push(['段落', secs.length + ' 段']);
    if (F.lift != null) stats.push(['副歌抬升', signed(F.lift) + ' dB']);
    stats.push(['响度起伏', n1(f.lra) + ' LU']);
    return { id: 'form', title: '段落与能量', lead: secs.length + ' 段' + (F.lift != null && F.lift >= 1 ? '，副歌比主歌响 ' + n1(F.lift) + ' dB' : ''), body: body, stats: stats };
  }

  function lowBlock(F, res) {
    var d = res.d, oct = d.texture.octave, body = [], stats = [];
    var subPct = pct(F.sub);
    var lead = F.sub >= 0.5 ? '低频靠 60 Hz 以下的超低频撑着' : F.sub >= 0.25 ? '超低频和贝斯各占一块' : '贝斯在 60–250 Hz 唱主角';
    body.push('低频（20–250 Hz）里，60 Hz 以下的超低频占 ' + subPct + '。' +
      (F.sub >= 0.5 ? '这种低频在手机外放上几乎听不见，在耳机和大音箱上是胸口的压迫感。' : F.sub >= 0.25 ? '超低频有，但主力在 60 Hz 以上，小音箱上也能听到贝斯线。' : '超低频很少，低频的能量集中在能听出音高的贝斯音区。'));
    body.push(F.sustain >= 0.6 ? '超低频的持续度 ' + pct(F.sustain) + '：长音多，是一条拖着的贝斯（808 或合成器长音），不是一下一下的短促底鼓。' :
      F.sustain <= 0.35 ? '超低频的持续度只有 ' + pct(F.sustain) + '：低频是一下一下的，跟着底鼓和贝斯的起音走，中间是空的。' :
        '超低频的持续度 ' + pct(F.sustain) + '：长音和短音都有。');
    if (F.wLow != null) body.push(F.wLow < 0.02 ? '150 Hz 以下几乎是单声道（侧声道 ' + pct(F.wLow) + '），低频收在正中间，这是俱乐部和流媒体都安全的做法。' : '150 Hz 以下侧声道占 ' + pct(F.wLow) + '，低频有一点立体声，在单声道外放上会丢掉一些。');
    stats.push(['超低频占比', subPct]);
    stats.push(['持续度', pct(F.sustain)]);
    if (oct) stats.push(['63 Hz 比 125 Hz', signed(oct[0] - oct[1]) + ' dB']);
    return { id: 'low', title: '低频', lead: lead, body: body, stats: stats };
  }

  function harmonyBlock(F, res) {
    var d = res.d, key = d.key, body = [], stats = [], progs = [];
    var lead = key.name;
    var kz = '调是 ' + key.name + '，调性清晰度 ' + n2(key.clarity) + '。' + (key.clarity < 0.5 ? '清晰度偏低：音高分布不集中（失真、噪声或者频繁转调），这个调只当参考，提示词里不写。' : '');
    if (key.switched) kz += '整首的音高分布更像它的关系' + (key.mode === 'minor' ? '大调 ' + key.profile.name.replace(/ .*/, '') : '小调 ' + key.profile.name.replace(/ .*/, '')) + '，但和弦一直围着 ' + NOTE[key.tonic] + (key.mode === 'minor' ? 'm' : '') + ' 转（占和弦时长的 ' + pct(key.tonicShare) + '），所以读成 ' + key.name + '。';
    body.push(kz);
    // 每类段落一条和弦走向
    var seen = {}, order = ['loop', 'chorus', 'verse', 'pre', 'bridge'];
    order.forEach(function (role) {
      F.secs.forEach(function (s) {
        if (s.role !== role || seen[role]) return;
        var pr = progression(s, key);
        if (!pr || pr.chords.length < 2) return;
        seen[role] = true;
        pr.role = role;
        progs.push(pr);
      });
    });
    var unsteady = progs.filter(function (pr) { return !pr.steady; });
    progs = progs.filter(function (pr) { return pr.steady; });
    progs.forEach(function (pr) {
      var who = ROLE_ZH[pr.role];
      var txt = who + '：' + pr.chords.join(' – ') + '（' + pr.roman.join('–') + '，简谱级数 ' + pr.degrees.join('-') + '）';
      if (pr.name) txt += '，' + nameText(pr.name);
      txt += '。这一段里原样循环了 ' + pr.repeats + ' 次。';
      body.push(txt);
    });
    if (unsteady.length) {
      body.push(unsteady.map(function (pr) { return ROLE_ZH[pr.role]; }).join('、') + '的和弦没有找到稳定的循环' +
        (F.seventh >= 0.3 ? '（七和弦、九和弦这类带颜色的和声，三和弦模板对不太准）' : '（和弦可能跟着旋律在变，或者被别的声部盖住）') + '，我不硬报。');
    }
    if (progs.length) lead += '，' + ROLE_ZH[progs[0].role] + ' ' + progs[0].degrees.join('-');
    body.push((F.seventh >= 0.3 ? pct(F.seventh) + ' 的和弦带七音，和声是有颜色的，不是干净的三和弦。' : F.seventh >= 0.15 ? pct(F.seventh) + ' 的和弦带七音，偶尔有一点颜色。' : '几乎全是三和弦（七音只占 ' + pct(F.seventh) + '），和声直给。') +
      '和弦平均每小节换 ' + n2(F.chg) + ' 次' + (F.chg < 0.35 ? '，几乎不动，旋律和律动在扛。' : F.chg > 1.2 ? '，和声节奏很快。' : '。'));
    if (Math.abs(d.tuning) >= 15) body.push('整体音高偏离标准音高 ' + (d.tuning > 0 ? '+' : '−') + n0(Math.abs(d.tuning)) + ' 音分：可能是 A=' + n0(440 * Math.pow(2, d.tuning / 1200)) + ' Hz 的调律，或者录完整体变过速。');
    if (F.penta >= 0.58) body.push(pct(F.penta) + ' 的音高能量落在五声音阶上，旋律的骨架是五声的。');
    stats.push(['调', key.name]);
    stats.push(['七和弦', pct(F.seventh)]);
    stats.push(['每小节换和弦', n2(F.chg)]);
    if (Math.abs(d.tuning) >= 15) stats.push(['调律偏差', (d.tuning > 0 ? '+' : '−') + n0(Math.abs(d.tuning)) + ' 音分']);
    return { id: 'harmony', title: '和声', lead: lead, body: body, stats: stats, progressions: progs };
  }

  function soundBlock(F, res) {
    var f = res.f, d = res.d, body = [], stats = [];
    var lead = lufsStr(f.lufs) + ' LUFS，' + (F.bright <= -20 ? '高频收着' : F.bright >= -11 ? '高频很亮' : '高频适中');
    body.push('整合响度 ' + lufsStr(f.lufs) + ' LUFS，峰值比响度高 ' + n1(f.plr) + ' dB，全曲起伏 ' + n1(f.lra) + ' LU。' +
      (f.lufs >= -9 ? '这是压得很满的现代流行母带。' : f.lufs >= -14 ? '响度在流媒体的常见区间。' : '母带没有往响里做，动态留着。'));
    var oct = d.texture.octave, hz = d.texture.octaveHz;
    if (oct && oct.length) {
      var mx = Math.max.apply(null, oct), top = hz[oct.indexOf(mx)];
      var hi4 = oct[6], mid1 = oct[4];
      body.push('倍频程能量最大的是 ' + (top >= 1000 ? top / 1000 + ' kHz' : top + ' Hz') + ' 一带；4 kHz 比 1 kHz ' + (hi4 >= mid1 ? '高 ' : '低 ') + n1(Math.abs(hi4 - mid1)) + ' dB，2 kHz 以上的能量比中低频低 ' + n1(-F.bright) + ' dB——' +
        (F.bright <= -20 ? '暗、暖，高频是收着的。' : F.bright >= -11 ? '亮，齿音和空气感都在前面。' : '不刺也不闷。'));
    }
    if (F.width != null) {
      body.push('声场：侧声道占 ' + pct(F.width) + (d.width ? '（150 Hz 以下 ' + pct(d.width.low) + '，150 Hz–2.5 kHz ' + pct(d.width.mid) + '，2.5 kHz 以上 ' + pct(d.width.high) + '）' : '') + '。' +
        (F.width < 0.03 && (F.wHi == null || F.wHi < 0.08) ? '几乎是单声道，所有东西都挤在中间。' : (F.wHi != null && F.wHi >= 0.25) || F.width >= 0.2 ? '高频铺得很开，低频收在中间，是标准的宽声场做法。' : '宽度适中。'));
    }
    body.push('打击乐成分占能量的 ' + pct(F.perc) + '，' + (F.perc >= 0.6 ? '这是一首靠瞬态说话的歌。' : F.perc <= 0.2 ? '绝大部分是长音和铺底。' : '长音和瞬态大致平衡。') +
      (F.flat >= 0.09 ? '频谱平坦度 ' + n2(F.flat) + '，噪声、失真或白噪扫频的成分不少。' : ''));
    stats.push(['整合响度', lufsStr(f.lufs) + ' LUFS']);
    stats.push(['峰值响度比', n1(f.plr) + ' dB']);
    if (d.width) stats.push(['高频宽度', pct(d.width.high)]);
    else if (F.width != null) stats.push(['声场宽度', pct(F.width)]);
    stats.push(['打击乐占比', pct(F.perc)]);
    return { id: 'sound', title: '音色与混音', lead: lead, body: body, stats: stats, octave: oct ? { db: oct, hz: hz } : null };
  }

  function genreBlock(F, G) {
    var p = G[0], body = [];
    body.push('我把它归到' + p.zh + '。依据：' + (p.why.length ? p.why.join('；') : '没有强烈指向任何一种曲风，这是最接近的') + '。');
    var alts = G.slice(1).filter(function (g) { return g.score >= 0.35; }).slice(0, 2);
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
    if (!res.d.tempo.reliable) hedges.push('速度（律动稳定度 ' + n2(res.f.pulse) + '）');
    if (res.d.key.clarity < 0.6) hedges.push('调（清晰度 ' + n2(res.d.key.clarity) + '）');
    var steady = F.secs.some(function (s) { return (s.chordRepeats || 0) >= 2 && (s.chordCover || 0) >= 0.5; });
    if (!steady) hedges.push('和弦走向（没有找到稳定循环的和弦）');
    if (hedges.length) body.push('这首歌里把握不大的：' + hedges.join('、') + '。');
    body.push('速度、调、和弦、段落都是从音频里估出来的，生成工具也只把 BPM 和调当作大致方向。音频只在你的浏览器里分析，没有上传到任何地方。');
    return { id: 'limits', title: '听不出的', lead: '人声、乐器、歌词不在测量范围里', body: body, stats: [] };
  }

  function quickTake(F, G, res, struct) {
    var p = G[0], d = res.d, parts = [];
    var tempo = d.tempo.bpm ? (F.free ? '≈' + n0(d.tempo.bpm) + ' BPM 自由速度' : n0(d.tempo.bpm) + ' BPM') : '没有固定拍子';
    parts.push('一首 ' + tempo + ' 的 ' + d.key.name + p.zh.replace(/（.*$/, '') + '。');
    var g = grooveSentence(F, p).zh;
    parts.push(g);
    if (F.lift != null && F.lift >= 2) {
      var v = F.secs.filter(function (s) { return s.role === 'verse' && s.pattern; })[0], c = F.secs.filter(function (s) { return s.role === 'chorus' && s.pattern; })[0];
      parts.push('副歌比主歌响 ' + n1(F.lift) + ' dB' + (v && c && c.pattern.fourOnFloor && !v.pattern.fourOnFloor ? '，鼓从主歌的反拍换成四踩' : '') + '。');
    } else if (struct.list.length === 1) parts.push('从头到尾一个循环，不换段。');
    var h = harmonyBlock(F, res).progressions[0];
    if (h && h.steady) parts.push((ROLE_ZH[h.role] || '') + '和弦 ' + h.degrees.join('-') + (h.name && !h.name.part ? '（' + h.name.name + (h.name.exact ? '' : '的轮换') + '）' : '') + '。');
    return parts.join('');
  }

  // ---------- 中英文之间留空格（和页面其他文案一致） ----------

  function zhSpace(str) {
    if (typeof str !== 'string') return str;
    return str.replace(/([\u4e00-\u9fa5])([A-Za-z0-9≈♯♭])/g, '$1 $2').replace(/([A-Za-z0-9%♯♭])([\u4e00-\u9fa5])/g, '$1 $2')
      .replace(/([，。；：、！？）])[ \t]+/g, '$1').replace(/[ \t]+([，。；：、！？（])/g, '$1');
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
    var tags = [];
    var gTag = { en: primary.en, zh: primary.zh, why: primary.why.join('；') || '最接近的曲风', group: 'genre' };
    tags.push(gTag);
    var second = secondGenre(G);
    if (second) tags.push({ en: second.en, zh: second.zh, why: second.why.join('；'), group: 'genre' });
    var tTag = tempoTag(F, primary);
    if (tTag) tags.push({ en: tTag.en, zh: tTag.zh, why: tTag.why, group: 'tempo' });
    var kTag = keyTag(F);
    if (kTag) tags.push({ en: kTag.en, zh: kTag.zh, why: kTag.why, group: 'key' });
    tags = tags.concat(mood.tags, rhythmTags(F, primary), soundTags(F, primary));
    var struct = structure(F, primary);
    tags = tags.concat(formTags(F, struct));
    var prompts = buildPrompts(F, G, tags, struct, opts);
    if (prompts.vocal) tags.push({ en: prompts.vocal.en, zh: prompts.vocal.zh, why: '你选的（人声不在测量范围里）', group: 'vocal', user: true });
    var blocks = [
      tempoBlock(F, res), drumsBlock(F, res), formBlock(F, res, struct), lowBlock(F, res),
      harmonyBlock(F, res), soundBlock(F, res), genreBlock(F, G), limitsBlock(F, res, opts)
    ];
    tags.forEach(function (t) { t.zh = zhSpace(t.zh); t.why = zhSpace(t.why); });
    prompts.suno.zh = zhSpace(prompts.suno.zh); prompts.udio.zh = zhSpace(prompts.udio.zh); prompts.musicful.zh = zhSpace(prompts.musicful.zh);
    blocks.forEach(spaceBlock);
    return {
      genre: { primary: primary, ranked: G },
      energy: mood.energy,
      tags: tags,
      prompts: prompts,
      structure: struct,
      blocks: blocks,
      quick: zhSpace(quickTake(F, G, res, struct))
    };
  }

  var api = { write: write, VOCALS: VOCALS, _internals: { features: features, scoreGenres: scoreGenres, progression: progression, nameProgression: nameProgression, parseChord: parseChord, degree: degree, roman: roman, posName: posName } };
  root.TheOne = root.TheOne || {};
  root.TheOne.prompt = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
