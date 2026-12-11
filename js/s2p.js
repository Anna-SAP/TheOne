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
  function relDb(v) { var d = Math.round(v); return d < 0 ? '−' + (-d) : '0'; }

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

  var pure = {
    posName: posName, relDb: relDb, octaveLabel: octaveLabel, drumSummary: drumSummary, looksAudio: looksAudio,
    chooseFile: chooseFile, plainClick: plainClick, sectionNamer: sectionNamer, ROLE_ZH: ROLE_ZH, ROLE_ZH_EDM: ROLE_ZH_EDM
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = pure;
  if (typeof document === 'undefined') return;

  var T = window.TheOne;
  var ui = T.ui, listen = T.listen, prompt = T.prompt, demo = T.demo;
  var h = ui.h, fmtTime = ui.fmtTime;

  var $ = function (id) { return document.getElementById(id); };
  var el = {
    one: $('view-one'), s2p: $('view-s2p'), note: $('mast-note'),
    upload: $('s2p-upload'), result: $('s2p-result'), drop: $('s2p-drop'), input: $('s2p-input'),
    file: $('s2p-file'), status: $('s2p-note'), demos: $('s2p-demos'), criteria: $('s2p-criteria')
  };
  var NOTES = { one: '爆款试听室 · 只选一首', s2p: '扒带室 · 一首歌，一串提示词' };
  var TITLES = { one: 'THE ONE 爆款试听室', s2p: 'Song2Prompt · THE ONE' };

  var state = { busy: false, seq: 0, track: null, res: null, vocal: '', hosts: null };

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

  var LAYERS = [
    ['速度与律动', 'BPM、拍号、拍点稳不稳、反拍有没有摇摆'],
    ['鼓型', '底鼓、军鼓、踩镲落在十六分网格的哪一格，主歌和副歌换没换'],
    ['段落与能量', '前奏、主歌、副歌、桥段从哪一小节开始，各响多少'],
    ['低频', '60 Hz 以下的超低频占多少，是长音还是短促，是不是单声道'],
    ['和声', '调、每段的和弦循环，罗马数字和简谱级数'],
    ['音色与混音', '响度、动态、亮度、各频段的声场宽度、侧链泵感'],
    ['曲风', '上面这些加起来像什么，每条依据都给数字']
  ];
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

  async function run(track, extraNote) {
    extraNote = extraNote || '';
    setBusy(true);
    state.vocal = '';  // 人声是给这一首选的，换歌就清空
    ui.stopPlayback();
    el.result.hidden = true;
    el.result.textContent = '';
    state.hosts = null;
    // 进度条不是 live region：开始和听完都写进状态行，读屏才知道（和“只选一首”一样）
    setStatus(extraNote + '正在听：' + track.name + '…');
    var bar = fileRow(track.name, '解码中', 0);
    try {
      await nextFrame();
      var pcm = track.spec ? demo.renderSong(track.spec) : await ui.decodeFile(track.file);
      if (track.spec) track.pcm = pcm;
      fileRow(track.name, '细听中：速度、鼓型、和弦、段落', 0);
      bar = el.file.querySelector('.q-bar i');
      var stageEl = el.file.querySelector('.s2p-file-stage');
      var res = await listen.deepListen(pcm, function (p) {
        bar.style.width = Math.round(p * 100) + '%';
        stageEl.textContent = p < 0.5 ? '测响度、速度和调' : p < 0.95 ? '细听：鼓、和弦、低频' : '切段落、写描述词';
      });
      state.track = track;
      state.res = res;
      el.file.hidden = true;
      setStatus(extraNote + '听完了。解读和提示词在下面。');
      render();
    } catch (err) {
      fileRow(track.name, '没能听', 0);
      setStatus((err && err.message) || '分析失败', true);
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

  /** 六个复制按钮看上去都叫“复制”，读屏名字里带上复制的是哪一张卡 */
  function copyButton(getText, name) {
    var btn = h('button', { class: 'copy', type: 'button', text: '复制', 'aria-label': '复制：' + name });
    function show(text, ms) {
      btn.textContent = text; btn.setAttribute('aria-label', text + '：' + name);
      announce(text + '：' + name);
      setTimeout(function () { btn.classList.remove('is-done'); btn.textContent = '复制'; btn.setAttribute('aria-label', '复制：' + name); }, ms);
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

  var VOCAL_CHOICES = [['', '不写人声'], ['female', '女声'], ['male', '男声'], ['duet', '男女对唱'], ['instrumental', '纯音乐']];

  function voice(text) { return h('p', { class: 'voice', text: text }); }

  function statsList(stats) {
    return h('dl', { class: 'stats' }, stats.map(function (st) { return h('div', { class: 'stat' }, [h('dt', { text: st[0] }), h('dd', { text: st[1] })]); }));
  }

  function promptCard(tool, label, text, zh, limit, wide) {
    var pre = h('pre', { class: 'prompt-text', text: text });
    var count = text.length + ' 字符' + (limit ? ' / 上限 ' + limit : '');
    return h('div', { class: 'prompt-card' + (wide ? ' is-wide' : '') }, [
      h('div', { class: 'prompt-head' }, [h('span', { class: 'prompt-tool', text: tool }), h('span', { class: 'prompt-label', text: label })]),
      pre,
      zh ? h('p', { class: 'prompt-zh', text: zh }) : null,
      h('div', { class: 'prompt-foot' }, [h('span', { class: 'prompt-count num', text: count }), copyButton(function () { return text; }, tool + ' · ' + label)])
    ]);
  }

  function promptsSection(w) {
    var P = w.prompts, box = h('div', { class: 'prompts' });
    box.appendChild(promptCard('Suno', 'Style 完整版（v4.5 及以后）', P.suno.full, '中文释义：' + P.suno.zh, 1000, true));
    box.appendChild(promptCard('Suno', 'Style 精简版（v4 等 200 字符上限的版本）', P.suno.short, null, 200));
    if (P.suno.exclude) box.appendChild(promptCard('Suno', 'Exclude Styles（排除）', P.suno.exclude, '你选了纯音乐：把人声排除掉。', null));
    box.appendChild(promptCard('Udio', '描述（自然语言）', P.udio.en, '中文释义：' + P.udio.zh, null, true));
    // 乐器听不出来，这一格放的是鼓型和音色
    box.appendChild(promptCard('Musicful', '描述（曲风 / 速度 / 鼓与音色 / 人声 / 时长）', P.musicful.en, '中文释义：' + P.musicful.zh, null));
    box.appendChild(promptCard('Suno', '歌词框 · 结构标签（带段落说明）', P.lyrics.rich, '贴进 Lyrics 框，在标签之间写你的歌词。方括号里冒号后面的说明是社区常用写法；如果生成时被唱出来，就换成「只有标签」那一版。', null));
    box.appendChild(promptCard('Suno', '歌词框 · 结构标签（只有标签）', P.lyrics.bare, '[End] 让歌在这里收尾。', null));
    return box;
  }

  var GROUP_ZH = { genre: '曲风', tempo: '速度', key: '调', mood: '情绪', rhythm: '鼓与律动', sound: '音色与制作', form: '结构与和声', vocal: '人声' };

  function tagTable(w) {
    var rows = w.tags.map(function (t) {
      return h('tr', { class: t.user ? 'is-user' : '' }, [
        h('td', { class: 'tag-en', text: t.en }),
        h('td', { class: 'tag-zh', text: t.zh }),
        h('td', { class: 'tag-group', text: GROUP_ZH[t.group] || '' }),
        h('td', { class: 'tag-why', text: t.why })
      ]);
    });
    return h('div', { class: 'table-scroll' }, [h('table', { class: 'tags' }, [
      h('thead', {}, [h('tr', {}, [h('th', { scope: 'col', text: '描述词' }), h('th', { scope: 'col', text: '中文' }), h('th', { scope: 'col', text: '类别' }), h('th', { scope: 'col', text: '依据（量到的）' })])]),
      h('tbody', {}, rows)
    ])]);
  }

  function vocalPicker() {
    var box = h('div', { class: 'vocal-pick', role: 'group', 'aria-label': '人声' });
    box.appendChild(h('span', { class: 'vocal-label', text: '人声我听不出来，你来选：' }));
    VOCAL_CHOICES.forEach(function (c) {
      var on = state.vocal === c[0];
      box.appendChild(h('button', {
        class: 'chip', type: 'button', 'aria-pressed': on ? 'true' : 'false', text: c[1],
        onclick: function () { if (state.vocal !== c[0]) { state.vocal = c[0]; renderPrompts(); } }
      }));
    });
    return box;
  }

  /** 十六分网格的鼓型图：三行（底鼓 / 军鼓·拍手 / 踩镲），格子的深浅是这一格的平均力度 */
  function drumGrid(grid) {
    var steps = grid.kick.length, beats = steps / 4;
    var box = h('div', { class: 'steps', role: 'img', 'aria-label': drumSummary(grid) });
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

  function analysisBlock(b, i, extra) {
    return h('li', { class: 'reason' }, [
      h('span', { class: 'reason-no num', 'aria-hidden': 'true', text: String(i + 1) }),
      h('div', { class: 'reason-body' }, [
        h('span', { class: 'reason-label', text: '解读 ' + (i + 1) + ' · ' + b.title }),
        h('h3', { text: b.lead })
      ].concat(b.body.map(voice)).concat([b.stats.length ? statsList(b.stats) : null]).concat(extra || []))
    ]);
  }

  function render() {
    var res = state.res, track = state.track, f = res.f, d = res.d;
    var w = prompt.write(res, { vocal: state.vocal || undefined });
    var roleName = sectionNamer(w.blocks, prompt.ROLE_ZH, prompt.ROLE_ZH_EDM);
    var root = el.result;
    root.textContent = '';

    // 1. 一句话结论
    var head = [
      ['速度', d.tempo.bpm ? (d.tempo.free ? '≈' : '') + Math.round(d.tempo.bpm) + ' BPM' : '—'],
      ['调', d.key.clarity >= 0.5 ? d.key.name : d.key.name + '?'],
      ['曲风', w.genre.primary.en]
    ];
    var play = h('button', { class: 'play', type: 'button', 'aria-pressed': 'false', text: '从头听' });
    play.addEventListener('click', function () { ui.togglePlay(track, 0, Infinity, play); });
    root.appendChild(h('div', { class: 'one' }, [h('div', { class: 'wrap' }, [
      h('span', { class: 'one-eyebrow', text: 'SONG2PROMPT' }),
      h('h2', { class: 'one-name', tabindex: '-1', text: track.name }),
      h('p', { class: 'one-tag', text: w.quick }),
      h('div', { class: 'one-row' }, head.map(function (x) {
        return h('div', { class: 'one-fact' }, [h('span', { text: x[0] }), h('b', { text: x[1] })]);
      }).concat([play]))
    ])]));

    var body = h('div', { class: 'wrap' });
    root.appendChild(body);

    // 2. 提示词
    var promptHost = h('div', { id: 's2p-prompts' });
    body.appendChild(h('section', { class: 'block', 'aria-labelledby': 's2p-h-prompts' }, [
      h('div', { class: 'block-head' }, [
        h('h2', { id: 's2p-h-prompts', text: '提示词' }),
        h('p', { text: '顺序按 Suno 推荐的写法：曲风 → 速度 → 调 → 情绪 → 鼓与律动 → 人声 → 音色与制作。没写歌手名字：这些工具不认，也不该认。BPM 和调只是方向，生成出来的歌不一定严格照做。' })
      ]),
      promptHost,
      h('p', { class: 's2p-live', role: 'status', 'aria-live': 'polite' })
    ]));

    // 3. 每个词从哪儿来
    var tagHost = h('div');
    body.appendChild(h('section', { class: 'block' }, [
      h('div', { class: 'block-head' }, [
        h('h2', { text: '每个词从哪儿来' }),
        h('p', { text: '提示词里的每一个描述词，以及它背后量到的数。人声那一行是你选的，不是听出来的。' })
      ]),
      tagHost
    ]));

    // 4. 解读
    var blocks = w.blocks, list = h('ol', { class: 'reasons' });
    var chartHost = h('div');
    blocks.forEach(function (b, i) {
      var extra = [];
      if (b.id === 'form') extra.push(h('figure', { class: 's2p-chart' }, [h('figcaption', { text: '能量曲线：短时响度相对全曲平均（dB）。色带是段落，点一下听这一段。' }), chartHost]));
      if (b.id === 'drums' && b.grid) extra.push(drumGrid(b.grid));
      if (b.id === 'harmony' && b.progressions && b.progressions.length) extra.push(h('div', { class: 'chord-strips' }, b.progressions.map(function (pr) { return chordStrip(pr, roleName); })));
      if (b.id === 'sound' && b.octave) extra.push(h('figure', { class: 's2p-octave' }, [h('figcaption', { text: '倍频程能量，相对最强的一带（dB）' }), octaveChart(b.octave)]));
      list.appendChild(analysisBlock(b, i, extra));
    });
    body.appendChild(h('section', { class: 'block' }, [
      h('div', { class: 'block-head' }, [h('h2', { text: '我听到了什么' }), h('p', { text: '下面每一句都落在这首歌自己的数字和时间点上。' })]),
      list
    ]));

    // 5. 收尾
    body.appendChild(h('div', { class: 'closing' }, [
      voice('描述词给的是方向，不是复印件：拿去生成，挑出最像的那一版，再回来对一对数。'),
      h('span', { class: 'sign', text: '—— THE ONE 扒带室 · Song2Prompt' }),
      h('button', { class: 'btn btn-ghost', type: 'button', text: '换一首再来', onclick: reset })
    ]));

    root.hidden = false;
    state.hosts = { prompt: promptHost, tag: tagHost };
    renderPrompts(w);

    var sections = d.sections.map(function (sc) {
      var name = roleName(sc.role);
      return { t: sc.start, len: Math.max(0.5, sc.end - sc.start), label: name, title: name, cls: sc.role === 'chorus' || sc.role === 'loop' ? 'is-main' : 'is-alt' };
    });
    ui.energyChart(chartHost, { id: track.id, name: track.name, f: f }, { height: window.innerWidth < 600 ? 200 : 240, accent: true, bands: sections, track: track });
    // 发起分析的按钮在听的时候被禁用，焦点掉到了 body：挪到结果的标题上，读屏从这儿接着念
    var lost = document.activeElement;
    var moveFocus = !lost || lost === document.body || el.upload.contains(lost);
    root.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    if (moveFocus) root.querySelector('.one-name').focus({ preventScroll: true });
  }

  /** 换人声只重写提示词和标签表，解读和图不动 */
  function renderPrompts(w) {
    if (!state.res || !state.hosts) return;
    if (!w) w = prompt.write(state.res, { vocal: state.vocal || undefined });
    var promptHost = state.hosts.prompt, tagHost = state.hosts.tag;
    var focusIdx = -1;
    var oldPick = promptHost.querySelector('.vocal-pick');
    if (oldPick && oldPick.contains(document.activeElement)) focusIdx = Array.prototype.indexOf.call(oldPick.querySelectorAll('.chip'), document.activeElement);
    promptHost.textContent = '';
    promptHost.appendChild(vocalPicker());
    promptHost.appendChild(promptsSection(w));
    if (focusIdx >= 0) promptHost.querySelectorAll('.vocal-pick .chip')[focusIdx].focus();
    tagHost.textContent = '';
    tagHost.appendChild(tagTable(w));
  }

  function reset() {
    ui.stopPlayback();
    state.track = null; state.res = null; state.hosts = null;
    el.result.hidden = true;
    el.result.textContent = '';
    el.file.hidden = true;
    setStatus('');
    el.upload.scrollIntoView({ block: 'start' });
    el.input.focus({ preventScroll: true });  // “换一首再来”随结果一起没了，焦点交给选文件
  }

  show(currentView());
})();
