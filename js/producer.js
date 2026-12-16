/*
 * Song2Prompt：把同一首歌不同段落的测量放在一起比。
 * 不读文件名和元数据。人声细节只能从下列选项中确认，和声学推断分列。
 */
(function (root) {
  'use strict';

  function field(id, label, rows) {
    return { id: id, label: label, choices: rows.map(function (r) { return { id: r[0], zh: r[1], en: r[2] }; }) };
  }
  var VOICE_DETAILS = [
    field('language', '演唱语言', [
      ['mandarin', '普通话', 'Mandarin'], ['mandarinEnglish', '普通话与英语', 'Mandarin and English'],
      ['cantonese', '粤语', 'Cantonese'], ['english', '英语', 'English'],
      ['japanese', '日语', 'Japanese'], ['korean', '韩语', 'Korean'], ['spanish', '西班牙语', 'Spanish']
    ]),
    field('delivery', '唱法', [
      ['sung', '旋律演唱', 'melodic singing'], ['rap', '节奏说唱', 'rhythmic rap'],
      ['melodicRap', '旋律说唱', 'conversational melodic rap'], ['belt', '强声演唱', 'powerful belting'],
      ['soft', '轻声吟唱', 'soft, intimate singing'], ['singAndRap', '旋律演唱穿插说唱', 'singing interspersed with rap verses']
    ]),
    field('tone', '音色', [
      ['bright', '明亮清澈', 'a clear, bright tone'], ['grainy', '明亮带砂感', 'a bright, grainy edge'],
      ['warm', '温暖圆润', 'a warm, rounded tone'], ['breathy', '轻柔带气声', 'an airy, breathy tone'],
      ['nasal', '明亮带鼻腔共鸣', 'a bright, slightly nasal tone'], ['husky', '低沉沙哑', 'a husky, low-set tone']
    ]),
    field('layers', '叠唱与和声', [
      ['doubled', '同旋律叠唱', 'doubled vocal lines'], ['harmony', '多声部和声', 'stacked vocal harmonies'],
      ['response', '应答式和声', 'call-and-response vocals'], ['unison', '齐唱式叠唱', 'layered unison chants']
    ]),
    field('adlibs', '即兴插句', [
      ['spoken', '口语式插句', 'spoken ad-libs'], ['english', '英语插句', 'English ad-libs'],
      ['sung', '旋律式插句', 'sung ad-libs']
    ])
  ];

  function manualTags(opts) {
    if (['male', 'female', 'duet'].indexOf(opts.vocal) < 0 || !opts.voiceDetails) return [];
    var out = [];
    VOICE_DETAILS.forEach(function (f) {
      var c = f.choices.find(function (x) { return x.id === opts.voiceDetails[f.id]; });
      if (!c) return;
      var lang = f.id === 'language';
      out.push({ en: c.en + (lang ? ' lyrics' : ''), zh: c.zh + (lang ? '演唱' : ''), why: '你选的' + f.label + '（人工确认）',
        slot: 'vocal', group: 'vocal', voiceField: f.id, choice: c.id, user: true, pri: 85, short: lang || f.id === 'delivery' });
    });
    return out;
  }

  function percent(x) { return Math.round(100 * x) + '%'; }
  function ascii(s) { return s.replace(/♭/g, 'b').replace(/♯/g, '#'); }
  function meanOf(sections, read) {
    var total = 0, bars = 0;
    sections.forEach(function (s) {
      var v = read(s);
      if (Number.isFinite(v) && s.bars >= 4) { total += s.bars * v; bars += s.bars; }
    });
    return bars ? total / bars : null;
  }

  // 同名副歌也可能换鼓型。比较确实新增的强击，避开在检测阈值附近跳动的格子。
  function addedKicks(a, b) {
    if (!a || !b || !a.pattern || !b.pattern || a.bars < 4 || b.bars < 4) return [];
    var x = a.pattern, y = b.pattern;
    if (!x.backbeat || !y.backbeat || x.fourOnFloor || y.fourOnFloor || !x.grid || !y.grid ||
        !x.kickHits.length || y.kickHits.length <= x.kickHits.length ||
        !x.kickHits.every(function (k) { return y.kickHits.indexOf(k) >= 0; })) return [];
    return y.kickHits.filter(function (k) {
      return x.grid.kick[k] < 0.4 && y.grid.kick[k] >= 0.65 && y.grid.kick[k] - x.grid.kick[k] >= 0.3;
    });
  }

  // 方波听感、同一段旋律再现和舞曲结构分别判断。单个高音或重复的和弦不足以认出钩子。
  function danceArrangement(F, timed, loop) {
    var secs = F.secs, first = secs[0], chip = F.d.instruments && F.d.instruments.chip;
    if (F.atonal || !chip || !(chip.conf >= 0.65) || !Array.isArray(chip.perBar)) chip = null;
    function active(s) {
      return chip && s && s.bars >= 4 && chip.perBar.slice(s.b0, s.b1).filter(function (x) { return x >= 0.5; }).length >= s.bars / 2;
    }
    var opening = !!(timed && first && first.role === 'intro' && active(first));
    var returns = [], breaks = [];
    if (timed && !F.loop && F.drums) secs.forEach(function (s, i) {
      if (s.role !== 'chorus' || !s.pattern || !s.pattern.fourOnFloor || s.drums < 0.55 || s.bars < 4) return;
      var before = secs[i - 1];
      if (before && before.role !== 'intro' && before.bars >= 3 && before.drums < 0.35) breaks.push(s);
      if (!opening || !active(s)) return;
      var hit = (chip.matches || []).some(function (m) {
        return m.score >= 0.55 && m.a >= first.b0 && m.a + 4 <= first.b1 && m.b >= s.b0 && m.b + 4 <= s.b1;
      });
      if (hit) returns.push(s);
    });
    // 只有简短的段落反复、反拍、调内循环和可辨认的电子主句同时出现时才细分风格。
    var pop = !!(timed && !F.loop && F.fo && F.bb && !F.dem && !F.ht && F.meter === 4 &&
      F.bpm >= 100 && F.bpm <= 160 && loop && loop.chords.length >= 3 && breaks.length >= 2 &&
      secs.some(function (s) { return s.role === 'verse' && s.bars >= 4; }) &&
      breaks.filter(function (s) { return s.bars <= 12; }).length >= 2 &&
      (returns.length || (F.mel && F.mel.vocalLike >= 0.55)));
    // 年代仅作风格类比。需要重复的旋律型 Drop 和紧凑的响度动态。
    var edmPop = !!(pop && returns.length >= 2 && F.lra <= 6 && F.plr <= 12 && F.sub >= 0.2);
    return { chip: chip, opening: opening, returns: returns, breaks: breaks, pop: pop, edmPop: edmPop };
  }

  // 末段低频和鼓抽空而中频主线仍在，区别于整段淡出或只剩衰减声。
  function exposedEnding(F) {
    var s = F.secs, a = s[s.length - 2], b = s[s.length - 1];
    if (!a || !F.drums || b.role !== 'outro' || b.bars > 4 || !a.bands || !b.bands || !b.arr || !b.arr.lead) return null;
    var drop = a.bands.lo - b.bands.lo;
    return drop >= 12 && Math.abs(a.bands.md - b.bands.md) <= 6 && a.drums - b.drums >= 0.2 &&
      b.arr.lead.voiced >= 0.3 ? { drop: Math.round(drop), voiced: b.arr.lead.voiced } : null;
  }

  function inspect(F) {
    var verses = F.secs.filter(function (s) { return s.role === 'verse'; });
    var hooks = F.secs.filter(function (s) { return s.role === 'chorus'; });
    var first = F.secs[0], last = hooks[hooks.length - 1], prev = hooks[hooks.length - 2];
    var timed = F.reliable && F.bpm && !F.free && !F.changing;
    var contrast = !!(timed && !F.loop && verses.length && hooks.length);
    var width = function (s) { return s.arr && s.arr.width; };
    var v = meanOf(verses, width), c = meanOf(hooks, width);
    var guitar = F.layers.find(function (l) { return l.id === 'distorted_guitar' && l.sure; });
    var riff = guitar && guitar.evidence && guitar.evidence.mutedRiff ? guitar.evidence : null;
    function articulation(s, type) {
      if (!riff || !riff.articulation || !s || !s.bars) return 0;
      return riff.articulation.slice(s.b0, s.b1).filter(function (a) { return a === type; }).length / s.bars;
    }
    var mutedIntro = !!(timed && first && first.role === 'intro' && first.bars >= 2 && articulation(first, 'muted') >= 0.5);
    var openHook = !!(contrast && riff && meanOf(hooks, function (s) { return articulation(s, 'open'); }) >= 0.5);
    var loop = F.d.chords.loop;
    if (!timed || !F.tonal || F.secs.some(function (s) { return s.key; }) ||
        !loop || !(loop.confidence >= 0.65 && loop.cover >= 0.6 && loop.repeats >= 3)) loop = null;
    // 仅失真不代表重型音乐。流行段式、换和弦、反拍、奏法变化要同时成立。
    var popRock = !!(contrast && guitar && F.bb && !F.fo && !F.ht && F.tonal && F.meter === 4 &&
      hooks.length >= 2 && F.chg >= 0.3 && (loop || openHook) && (F.lift >= 1 || openHook));
    var punk = !!(popRock && riff && F.bpm >= 130 && F.bpm <= 205 && F.sub < 0.35 &&
      (!F.swing || F.swing.pct <= 53) && (mutedIntro || openHook));
    var dance = danceArrangement(F, timed, loop);
    var context = timed && !F.atonal && F.d.melody && F.d.melody.context;
    var mixed = !!((context && context.mixed) || (dance.returns.length && verses.some(function (s) {
      // 分段主音相差很大时，整曲追踪可能轮流落在人声和合成器上。
      var v = s.arr && s.arr.lead;
      return v && v.voiced >= 0.35 && v.median != null && dance.returns.some(function (h) {
        var l = h.arr && h.arr.lead;
        return l && l.voiced >= 0.35 && l.median != null && l.median - v.median >= 7;
      });
    })));
    var p = contrast && !F.atonal && !mixed && F.d.melody && F.d.melody.phrasing;
    return {
      loop: loop, guitar: guitar, riff: riff, mutedIntro: mutedIntro, openHook: openHook,
      popRock: popRock, punk: punk, phrasing: p || null, dance: dance, mixed: mixed,
      context: context || null, exposed: timed && !F.atonal ? exposedEnding(F) : null,
      wider: contrast && v != null && c != null && c >= 0.12 && c - v >= 0.055 ? { verse: v, hook: c } : null,
      kicks: contrast && F.drums && prev ? addedKicks(prev, last) : [],
      repeat: !!(contrast && prev && F.secs.indexOf(last) === F.secs.indexOf(prev) + 1 &&
        last.letter === prev.letter && last.bars === prev.bars && last.bars >= 4)
    };
  }

  function loopText(loop) {
    var same = loop.lengths.every(function (n) { return n === loop.lengths[0]; });
    var chords = loop.chords.join('–'), bass = loop.bass && loop.bass.every(Boolean) ? loop.bass.join('–') : '';
    var bar = loop.lengths[0], steps = same ? '' : loop.lengths.join(' + ');
    var timing = same ? (bar === 1 ? 'one bar per chord' : bar + ' bars per chord') : 'bar lengths ' + steps;
    var timingZh = same ? '每个和弦 ' + bar + ' 小节' : '各占 ' + steps + ' 小节';
    return {
      en: loop.bars + '-bar ' + ascii(chords) + ' loop, ' + timing,
      zh: chords + '（' + loop.bars + ' 小节一轮、' + timingZh + '）',
      bassEn: bass && (loop.descending ? 'descending bass line ' : 'bass line ') + ascii(bass),
      bassZh: bass && '低音' + (loop.descending ? '下行' : '') + ' ' + bass,
      why: '跨段对齐 ' + loop.repeats + ' 轮，覆盖 ' + percent(loop.cover) + ' 的小节，置信度 ' + loop.confidence.toFixed(2)
    };
  }

  function stamp(t) {
    var n = Math.round(t);
    return Math.floor(n / 60) + ':' + ('0' + n % 60).slice(-2);
  }

  function pluralHook(hook) { return hook === 'drop' ? 'drops' : 'choruses'; }

  function sectionTags(F, opts, posName) {
    var A = F.details, hw = F.primary.family === 'edm' ? 'drop' : 'chorus', hz = hw === 'drop' ? 'Drop' : '副歌';
    var out = manualTags(opts);
    function add(id, en, zh, why, slot, group, pri) {
      out.push({ detail: id, en: en, zh: zh.replace(/，/g, '、'), why: why, slot: slot, group: group, pri: pri, short: pri >= 70 });
    }
    var dance = A.dance, chip = dance.chip, ctx = A.context, instrumental = opts.vocal === 'instrumental';
    if (chip) {
      add('chip', 'bright staccato 8-bit-style square-wave synth' + (dance.opening ? ' intro' : ''),
        (dance.opening ? '前奏的' : '') + '明亮短促的 8-bit 风格方波合成音',
        chip.why + '。8-bit 指音色听感，不能从成品确认原始位深', 'instrument', 'instrument', 83);
      if (dance.returns.length) {
        add('return', 'opening synth hook reprised in the ' + (dance.returns.length > 1 ? pluralHook(hw) : hw),
          '开场合成器动机在' + hz + '再现',
          '前奏有四小节音型与 ' + dance.returns.map(function (s) { return stamp(s.start); }).join('、') +
            ' 附近的主段相符，逐音核对音高和小节内的起音位置', 'arrange', 'arrange', 64);
      }
    }
    if (dance.breaks.length >= 2) {
      add('breaks', 'stripped-back breaks before the four-on-the-floor ' + pluralHook(hw),
        '主鼓抽离后以四踩进入' + hz,
        dance.breaks.map(function (s) { return stamp(s.start); }).join('、') + ' 前的鼓活跃度低于 0.35，重入时都有四踩', 'arrange', 'arrange', 65);
    }
    if (ctx && ctx.fast) {
      var fast = ctx.fast;
      add('fast', instrumental ? 'clipped repeated notes' : 'a tightly clipped passage with a speech-like cadence',
        instrumental ? '短促的重复音' : '音高集中、短促近口语的节奏型',
        stamp(fast.time) + ' 附近的中置短音时长中位数为 ' + fast.duration.toFixed(2) + ' 秒，' + percent(fast.concentration) +
          ' 集中在中位音高附近' + (instrumental ? '' : '，无法单凭音符判断是否说唱'), 'melody', 'melody', 59);
    }
    if (ctx && ctx.singalong) {
      var ch = ctx.singalong;
      add('chant', instrumental ? 'a wider repeating melodic hook near the end' : 'a wider chant-like refrain near the end',
        instrumental ? '尾段反复的宽阔主句' : '尾段反复齐唱般的宽阔主句',
        stamp(ch.time) + ' 附近的 ' + ch.bars + ' 小节音型至少重复 ' + ch.repeats + ' 轮，' + percent(ch.side) +
        ' 的中置音高在两侧同步出现' + (instrumental ? '' : '，不能推断人数'), 'melody', 'melody', 61);
    }
    if (A.exposed) {
      add('exposed', 'backing thins out for the last line', '伴奏收薄、末句主线突出',
        '末段低频比上一段低 ' + A.exposed.drop + ' dB，中频变化在 6 dB 内，主线仍覆盖 ' + percent(A.exposed.voiced), 'arrange', 'arrange', 53);
    }
    if (A.riff) {
      var e = A.riff, loc = A.mutedIntro ? 'intro ' : '';
      add('riff', 'palm-muted electric guitar ' + loc + 'riff', (loc ? '前奏的' : '') + '掌根闷音电吉他短句',
        A.guitar.why, 'instrument', 'instrument', 77);
      add('open', 'ringing overdriven power chords' + (A.openHook ? ' in the ' + hw : ''),
        (A.openHook ? hz : '') + '放响的过载和弦', e.openBars + ' 小节放响' + (A.openHook ? '，覆盖' + hz + '至少一半的小节' : ''), 'instrument', 'instrument', 61);
    }
    if (A.wider) {
      add('wide', 'tighter verses opening into a wider ' + hw, '主歌声场收紧，' + hz + '向两侧展开',
        '侧声道占比从主歌的 ' + percent(A.wider.verse) + ' 增至' + hz + '的 ' + percent(A.wider.hook), 'arrange', 'arrange', 59);
    }
    if (A.kicks.length) {
      var pos = A.kicks.map(posName);
      add('kicks', 'extra kick on beat ' + pos.join(' and ') + ' in the final ' + hw, '末轮' + hz + '在第 ' + pos.join('、') + ' 拍加底鼓',
        '比较末两轮' + hz + '的底鼓网格，' + pos.join('、') + ' 从低于 0.40 升至至少 0.65', 'arrange', 'rhythm', 56);
      out[out.length - 1].positions = pos;
    }
    if (A.repeat) {
      var last = F.secs.filter(function (s) { return s.role === 'chorus'; }).pop();
      add('repeat', 'back-to-back final ' + pluralHook(hw), '末尾连续两遍' + hz,
        '最后两段' + hz + '相邻，素材相近，各 ' + last.bars + ' 小节', 'arrange', 'arrange', 52);
    }
    var p = A.phrasing;
    if (p) {
      var chosen = ['male', 'female', 'duet'].indexOf(opts.vocal) >= 0 && (!F.line || F.line.kind !== 'inst');
      var lead = chosen ? 'vocal' : 'lead', name = chosen ? '人声' : '主线';
      if (p.rhythmic && p.lift) {
        add('lift', 'rhythmic verse lines rising into a higher ' + hw + ' hook', '主歌短句紧凑，' + hz + '旋律抬高',
          '主歌短音占 ' + percent(p.verse.short) + '，高位音从 MIDI ' + p.verse.high + ' 升到 ' + p.chorus.high, 'melody', 'melody', 67);
      }
      if (p.preTail && hw === 'chorus' && F.secs[p.preTail.section] && F.secs[p.preTail.section].role === 'pre') {
        add('tail', 'layered accents in the second half of pre-chorus bars', '预副歌小节后半的同音叠层',
          '首段预副歌小节前后半的两侧同音跟随率中位数为 ' + percent(p.preTail.first) + ' 和 ' + percent(p.preTail.last),
          'melody', 'melody', 55);
      }
      if (p.layered) {
        add('layers', 'centred ' + lead + ' lines with wider layers in the ' + hw, name + '居中，' + hz + '两侧的同音层次加厚',
          '中置主线的谐波在两侧同步出现的比例从 ' + percent(p.verse.side) + ' 升到 ' + percent(p.chorus.side) + '，不能据此判断有几位歌手',
          'melody', 'melody', 62);
      }
    }
    return out;
  }

  var api = { VOICE_DETAILS: VOICE_DETAILS, inspect: inspect, addedKicks: addedKicks, loopText: loopText, sectionTags: sectionTags };
  root.TheOne = root.TheOne || {};
  root.TheOne.producer = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
