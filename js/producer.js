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
      ['mandarin', '普通话', 'Mandarin'], ['cantonese', '粤语', 'Cantonese'], ['english', '英语', 'English'],
      ['japanese', '日语', 'Japanese'], ['korean', '韩语', 'Korean'], ['spanish', '西班牙语', 'Spanish']
    ]),
    field('delivery', '唱法', [
      ['sung', '旋律演唱', 'melodic singing'], ['rap', '节奏说唱', 'rhythmic rap'],
      ['melodicRap', '旋律说唱', 'conversational melodic rap'], ['belt', '强声演唱', 'powerful belting'],
      ['soft', '轻声吟唱', 'soft, intimate singing']
    ]),
    field('tone', '音色', [
      ['bright', '明亮清澈', 'a clear, bright tone'], ['grainy', '明亮带砂感', 'a bright, grainy edge'],
      ['warm', '温暖圆润', 'a warm, rounded tone'], ['breathy', '轻柔带气声', 'an airy, breathy tone'],
      ['nasal', '明亮带鼻腔共鸣', 'a bright, slightly nasal tone'], ['husky', '低沉沙哑', 'a husky, low-set tone']
    ]),
    field('layers', '叠唱与和声', [
      ['doubled', '同旋律叠唱', 'doubled vocal lines'], ['harmony', '多声部和声', 'stacked vocal harmonies'],
      ['response', '应答式和声', 'call-and-response vocals']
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
        slot: 'vocal', group: 'vocal', voiceField: f.id, user: true, pri: 85, short: lang || f.id === 'delivery' });
    });
    return out;
  }

  function percent(x) { return Math.round(100 * x) + '%'; }
  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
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
    var p = contrast && !F.atonal && F.d.melody && F.d.melody.phrasing;
    return {
      loop: loop, guitar: guitar, riff: riff, mutedIntro: mutedIntro, openHook: openHook,
      popRock: popRock, punk: punk, phrasing: p || null,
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

  function sectionTags(F, opts, posName) {
    var A = F.details, hw = F.primary.family === 'edm' ? 'drop' : 'chorus', hz = hw === 'drop' ? 'Drop' : '副歌';
    var out = manualTags(opts);
    function add(id, en, zh, why, slot, group, pri) {
      out.push({ detail: id, en: en, zh: zh.replace(/，/g, '、'), why: why, slot: slot, group: group, pri: pri, short: pri >= 70 });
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
      add('repeat', 'back-to-back final ' + (hw === 'drop' ? 'drops' : 'choruses'), '末尾连续两遍' + hz,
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

  // 从最终入选的描述词写一段可独立复制的双语文字。避免把“加一层”当成“换一个人”。
  function describe(F, style, groove) {
    var en = [], zh = [], A = F.details;
    function say(a, b) { en.push(a); zh.push(b); }
    function by(slot) { return style.filter(function (x) { return x.slot === slot; }); }
    function item(id) { return style.find(function (x) { return x.detail === id; }); }
    function confirmed(id) { return style.find(function (x) { return x.voiceField === id; }); }
    function list(items, lang) { return items.map(function (t) { return t[lang]; }).join(lang === 'en' ? ', ' : '、'); }
    var voice = by('vocal').find(function (x) { return x.user && !x.voiceField; });
    var spoken = voice && voice.en !== 'instrumental';
    var edm = F.primary.family === 'edm', hook = edm ? 'drop' : 'chorus', hz = edm ? 'Drop' : '副歌';
    var tempo = style.find(function (x) { return x.isTempo; }), key = style.find(function (x) { return x.isKey; });
    var mood = by('mood').slice(0, 2), meter = style.find(function (x) { return x.en === '3/4 time' || x.en === '4/4 time'; });
    var basics = [tempo, meter && { en: meter.en.split(' ')[0], zh: meter.zh }, key].filter(Boolean);
    var genre = F.primary, first = F.secs[0], drums = F.drums && first && first.role === 'intro' && first.drums < 0.35;
    var acts = confirmed('delivery'), tone = confirmed('tone'), lang = confirmed('language');
    var rap = acts && /rap$/.test(acts.en);
    var head = rap ? acts.en + ' meets ' + genre.en : genre.en;
    var feel = mood.length ? mood.map(function (t) { return t.en; }).join(' and ') : '';
    say(cap(head) + (basics.length ? ', ' + list(basics, 'en') : '') + (feel ? '. The feel is ' + feel : '') + '.',
      genre.zh.replace(/（.*$/, '') + (rap ? '融合' + acts.zh : '') + (basics.length ? '，' + list(basics, 'zh') : '') + (mood.length ? '，' + list(mood, 'zh') : '') + '。');
    if (item('cycle')) {
      var t = loopText(A.loop);
      say('The harmony follows a' + (A.loop.bars === 8 ? 'n ' : ' ') + t.en +
        (item('bassLine') ? ', with the bass ' + (A.loop.descending ? 'descending' : 'moving') + ' through ' + ascii(A.loop.bass.join('–')) : '') + '.',
        '和声循环为 ' + t.zh + (item('bassLine') ? '，低音' + (A.loop.descending ? '依次下行至 ' : '依次为 ') + A.loop.bass.join('–') : '') + '。');
    } else {
      var h = by('harmony').filter(function (x) { return !x.isKey; }).slice(0, 2);
      if (h.length) say(cap(list(h, 'en')) + '.', list(h, 'zh') + '。');
    }
    var counted = F.reliable && !F.free && !F.changing && first && first.bars > 0;
    var bars = counted ? first.bars + '-bar ' : '', count = counted ? first.bars + ' 小节' : '';
    if (item('riff') && A.mutedIntro) {
      say('A palm-muted electric guitar riff sets the pulse' + (drums ? ' through the ' + bars + 'intro before the drums enter' : ' from the start') + '.',
        (drums ? count + '前奏' : '开头') + '用电吉他闷音短句立住拍子' + (drums ? '，随后鼓组进入' : '') + '。');
    } else if (drums && counted) {
      say('The drums enter after a' + (first.bars === 8 ? 'n ' : ' ') + bars + 'intro.', '前奏过了 ' + count + '，鼓组才加入。');
    }
    var parts = by('instrument').filter(function (x) { return !x.detail || (x.detail === 'riff' && !A.mutedIntro); }).slice(0, 3);
    if (parts.length) say('The arrangement features ' + list(parts, 'en') + '.', '配器突出' + list(parts, 'zh') + '。');
    if (F.drums && F.hasPattern) say(groove.en, groove.zh.replace(/^律动是底鼓/, '底鼓'));
    else if (!F.drums && !F.quiet) say('No clear drum pattern stands out.', '听不到明确的鼓型。');
    var sungLift = spoken && item('lift') && (!F.line || F.line.kind !== 'inst') && !tone && !acts && !confirmed('layers') && !confirmed('adlibs');
    if (spoken) {
      var notes = [!rap && acts, confirmed('layers'), confirmed('adlibs')].filter(Boolean);
      var lead = cap(voice.en) + (lang ? ' in ' + lang.en.replace(/ lyrics$/, '') : '');
      var sound = voice.zh + (lang ? '用' + lang.zh : '') + (tone ? '，音色' + tone.zh : '');
      var extras = notes.map(function (x) { return x.en; }).join(' and ');
      if (sungLift) say(lead + ' move from tightly spaced verse phrases to a higher hook.', sound + '，主歌短句紧凑，' + hz + '旋律向高音区展开。');
      else say(lead + (tone ? ' have ' + tone.en : '') + (extras ? (tone ? ', with ' : ' with ') + extras : '') + '.',
        sound + (notes.length ? '，带有' + list(notes, 'zh') : '') + '。');
    } else if (voice) say('Instrumental throughout.', '全曲为纯音乐。');
    var melody = by('melody').concat(by('vocal'), by('lead')).filter(function (x) { return !x.detail && !x.user; }).slice(0, 2);
    if (melody.length) say(cap(list(melody, 'en')) + '.', list(melody, 'zh') + '。');
    if (!sungLift && item('lift')) say('Tightly spaced verse phrases give way to a higher hook.', '主歌短句紧凑，' + hz + '的旋律抬向更高的音区。');
    if (item('tail')) say('Additional layers accent the second half of the bar in the pre-chorus.', '预副歌里，叠层多出现在小节的后半段。');
    if (item('layers')) {
      var vocalLine = spoken && (!F.line || F.line.kind !== 'inst');
      say((vocalLine ? 'The vocal' : 'The lead') + ' stays centred as matching layers spread out to the sides in the ' + hook + '.',
        (vocalLine ? '主唱' : '主线') + '保持居中，到了' + hz + '，两侧的同音叠层更明显。');
    }
    if (item('open')) {
      say(A.openHook ? 'Overdriven power chords ring out across the ' + hook + (item('wide') ? ', opening up the stereo field' : '') + '.' : 'The muted riff alternates with ringing overdriven chords.',
        A.openHook ? hz + '的过载电吉他拉长五度和弦' + (item('wide') ? '，声场比主歌更宽' : '') + '。' : '闷音短句与放响的过载和弦交替出现。');
    } else if (item('wide') && !item('layers')) say('The stereo field widens from verse to ' + hook + '.', '从主歌到' + hz + '，声场向两侧展开。');
    if (F.loop) say('One repeating section carries the track.', '全曲围绕一个段落循环。');
    else if (F.lift >= 4) say('The ' + hook + ' hits markedly harder than the verses.', hz + '比主歌有明显的力度跃升。');
    if (item('kicks')) {
      var positions = item('kicks').positions;
      say((item('repeat') ? 'The hook repeats with ' : 'The last ' + hook + ' adds ') +
        (positions.length === 1 ? 'an extra kick on beat ' : 'extra kicks on beats ') + positions.join(' and ') + '.',
        (item('repeat') ? '最后两遍' + hz + '连在一起，' : '') + item('kicks').zh + '。');
    } else if (item('repeat')) say('Two ' + (edm ? 'drops' : 'choruses') + ' run back to back near the end.', '最后两遍' + hz + '紧接着出现。');
    var mix = by('mix').slice(0, 3);
    if (F.wLow != null && F.wLow <= 0.06 && F.wMid >= 0.18 && F.wHi >= 0.2 && !F.noise) {
      say('The low end stays tight in the centre beneath wide mids and highs.', '低频收在中央，中高频向左右铺开。');
    } else if (mix.length) say(cap(list(mix, 'en')) + '.', list(mix, 'zh') + '。');
    var end = F.space && F.space.ending;
    if (end && !F.quiet) {
      if (end.kind === 'ringout') say(end.fastStop ? 'A sharp stop leaves a short decaying tail.' : 'The final notes ring out.', end.fastStop ? '齐收后只留下短短的余响。' : '最后的音自然延响。');
      if (end.kind === 'fade') say('The track fades out.', '全曲淡出收尾。');
      if (end.kind === 'cold') say('The ending cuts off abruptly.', '结尾干脆切断。');
    }
    return { en: en.join(' '), zh: zh.join('') };
  }

  var api = { VOICE_DETAILS: VOICE_DETAILS, inspect: inspect, addedKicks: addedKicks, loopText: loopText, sectionTags: sectionTags, describe: describe };
  root.TheOne = root.TheOne || {};
  root.TheOne.producer = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
