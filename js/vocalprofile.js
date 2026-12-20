/*
 * THE ONE — Song2Prompt 的人声画像
 *
 * 一把声音拆成 12 个类目、三十来项（SCHEMA）。每一项的取值有两个来源：
 *   自动测量  人声轨上量到的读数（evidence.js 的结论）映射过来，带置信度、数值和时间证据；
 *   用户选择  你在界面上点的。你选了就以你选的为准，被你改掉的那条测量照实留在依据表里，但不再进提示词。
 * 测不准的（情绪、人格、口音、麦克风距离、音高修正……）不猜，留空等你选。
 *
 * 所有平台的人声短语都从这里出：每个取值在词表里对应一个英文短语（和中文释义），
 * 提示词模板里不再写死人声的词。各平台按自己的字符预算取舍（BUDGET），核心特质（CORE）排在最前。
 *
 * 预设只存类目取值（“明亮、清澈、男高音、轻颤音”这类通用特质），不存任何测量值、音高轨迹或音频特征：
 * 它描述的是一类声音，不是某个人的声纹，也做不了克隆。
 *
 * 这里不碰 DOM、不碰存储，Node 里直接测。
 */
(function (root) {
  'use strict';
  var T = root.TheOne = root.TheOne || {};

  function isNum(x) { return typeof x === 'number' && isFinite(x); }
  function hasOwn(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
  function r2(x) { return Math.round(x * 100) / 100; }
  function n0(x) { return String(Math.round(x)); }
  function n1(x) { return (Math.round(x * 10) / 10).toFixed(1); }
  function n2(x) { return (Math.round(x * 100) / 100).toFixed(2); }
  function pct(x) { return Math.round(100 * x) + '%'; }
  function andList(a) { return a.length <= 1 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1]; }
  function levelOf(c) { return c >= 0.75 ? 'high' : c >= 0.5 ? 'medium' : 'low'; }
  var LEVEL_ZH = { high: '高', medium: '中', low: '低' };
  var SOURCE_ZH = { 'vocal-stem': '人声轨', model: '声音类别模型' };

  // ---------- 1. 类目和词表 ----------

  /** rows: [id, 界面上的中文, 英文短语, 提示词里的中文释义（省略时用界面上的中文）, 拼句用的词（形容词等）] */
  function field(id, label, en, type, rows, o) {
    var f = { id: id, label: label, en: en, type: type, pri: 55 };
    if (rows) f.choices = rows.map(function (r) { return { id: r[0], zh: r[1], en: r[2], zhTag: r[3] || r[1], word: r[4] || r[2] }; });
    Object.keys(o || {}).forEach(function (k) { f[k] = o[k]; });
    return f;
  }

  var DELIVERY = [
    ['sung', '旋律演唱', 'melodic singing'], ['rap', '节奏说唱', 'rhythmic rap'], ['melodicRap', '旋律说唱', 'melodic rap'],
    ['belt', '强声 belting', 'powerful belting', '强声演唱'], ['soft', '轻声吟唱', 'soft, hushed singing'], ['whisper', '耳语', 'whispered vocals'],
    ['scream', '嘶吼', 'screamed vocals'], ['cry', '哭腔', 'a tearful, crying tone']
  ];
  var POWER = [['soft', '轻柔', 'soft, gentle delivery', '力度轻柔'], ['medium', '中等', 'medium-intensity delivery', '力度中等'], ['strong', '强劲', 'forceful, powerful delivery', '力度强劲']];
  var STACK = [
    ['doubled', '同旋律叠唱', 'doubled lead vocal'], ['octave', '八度叠唱', 'octave-doubled vocals'], ['thirds', '三度 / 六度平行和声', 'parallel third and sixth harmonies', '三度六度平行和声'],
    ['multi', '多声部和声', 'stacked multi-part harmonies'], ['response', '应答式和声', 'call-and-response backing vocals'], ['unison', '齐唱', 'gang unison vocals']
  ];

  var SCHEMA = [
    { id: 'voice', label: '声部与音区', hint: '音域是人声轨上量的，可以改；声部按音区分，不是音色。', fields: [
      field('voiceType', '声部', 'Voice type', 'single', [
        ['soprano', '女高音', 'soprano voice'], ['mezzo', '女中音', 'mezzo-soprano voice'], ['alto', '女低音', 'alto voice'],
        ['tenor', '男高音', 'tenor voice'], ['baritone', '男中音', 'baritone voice'], ['bass', '男低音', 'bass voice'],
        ['child', '童声', 'a child\'s voice'], ['choir', '合唱', 'choir vocals']
      ], { pri: 87, core: 1, measurable: true }),
      field('coreLow', '核心音区 · 下沿', 'Core range, low', 'note', null, { measurable: true }),
      field('coreHigh', '核心音区 · 上沿', 'Core range, high', 'note', null, { measurable: true }),
      field('lowNote', '最低音', 'Lowest note', 'note', null, { measurable: true }),
      field('highNote', '最高音', 'Highest note', 'note', null, { measurable: true })
    ] },
    { id: 'phonation', label: '发声与共鸣', hint: '胸声、头声、共鸣位置从录音里量不准，由你来选。', fields: [
      field('register', '发声', 'Phonation', 'single', [
        ['chest', '胸声为主', 'chest-voice dominant'], ['head', '头声为主', 'head-voice dominant'], ['mixed', '混声', 'mixed voice'],
        ['falsetto', '假声', 'falsetto'], ['flip', '真假声转换明显', 'clear flips between chest voice and falsetto']
      ], { pri: 76, core: 5, measurable: true }),
      field('resonance', '共鸣位置', 'Resonance', 'multi', [
        ['oral', '口腔', 'oral', '口腔共鸣'], ['nasal', '鼻腔', 'nasal', '鼻腔共鸣'], ['mask', '面罩', 'forward mask', '面罩共鸣'], ['chest', '胸腔', 'chest', '胸腔共鸣']
      ], { pri: 52, compose: 'resonance' })
    ] },
    { id: 'texture', label: '音色质地', hint: '可以多选。明亮 / 温暖 / 清澈 / 沙哑能从频谱量出来，其余由你来选。', fields: [
      field('texture', '质地', 'Timbre', 'multi', [
        ['bright', '明亮', 'bright'], ['warm', '温暖', 'warm'], ['clear', '清澈', 'clear'], ['grainy', '砂感', 'grainy'], ['husky', '沙哑', 'husky'], ['gritty', '颗粒感', 'gritty'],
        ['silky', '丝滑', 'silky'], ['metallic', '金属感', 'metallic'], ['woody', '木质感', 'woody'], ['airy', '空灵', 'ethereal'], ['thick', '厚重', 'full-bodied'], ['thin', '纤细', 'thin, delicate']
      ], { pri: 84, core: 3, measurable: true, compose: 'tone' })
    ] },
    { id: 'breath', label: '气息与咬字', hint: '气声和齿音是量的；语言、口音、连断由你来选。', fields: [
      field('breathiness', '气声程度', 'Breathiness', 'level', [
        ['none', '无', 'a clean tone with no breathiness', '不带气声'], ['light', '轻', 'a slightly breathy tone', '轻微气声'],
        ['medium', '中', 'breathy vocals', '明显气声'], ['heavy', '重', 'very breathy, airy vocals', '很重的气声']
      ], { pri: 78, core: 4, control: 'slider', measurable: true }),
      field('language', '演唱语言', 'Language', 'single', [
        ['mandarin', '普通话', 'Mandarin lyrics', '普通话演唱'], ['mandarinEnglish', '普通话与英语', 'Mandarin and English lyrics', '普通话与英语演唱'],
        ['cantonese', '粤语', 'Cantonese lyrics', '粤语演唱'], ['english', '英语', 'English lyrics', '英语演唱'],
        ['japanese', '日语', 'Japanese lyrics', '日语演唱'], ['korean', '韩语', 'Korean lyrics', '韩语演唱'], ['spanish', '西班牙语', 'Spanish lyrics', '西班牙语演唱'],
        // 两种语言交替 / 混着唱
        ['cantoneseMandarin', '粤语与普通话', 'Cantonese and Mandarin lyrics', '粤语与普通话演唱'], ['cantoneseEnglish', '粤语与英语', 'Cantonese and English lyrics', '粤语与英语演唱'],
        ['japaneseEnglish', '日语与英语', 'Japanese and English lyrics', '日语与英语演唱'], ['koreanEnglish', '韩语与英语', 'Korean and English lyrics', '韩语与英语演唱'],
        ['spanishEnglish', '西班牙语与英语', 'Spanish and English lyrics', '西班牙语与英语演唱']
      ], { pri: 86, core: 0 }),
      field('diction', '咬字清晰度', 'Diction', 'level', [
        ['soft', '含糊松弛', 'soft, relaxed enunciation', '咬字松弛'], ['natural', '自然', 'natural diction', '咬字自然'], ['crisp', '清晰利落', 'crisp, clear enunciation', '咬字清晰利落']
      ], { pri: 55 }),
      field('sibilance', '齿音强弱', 'Sibilance', 'level', [
        ['soft', '弱', 'soft sibilants', '齿音弱'], ['medium', '中', 'moderate sibilance', '齿音适中'], ['strong', '强', 'pronounced sibilants', '齿音突出']
      ], { pri: 48, measurable: true }),
      field('accent', '口音', 'Accent', 'single', [
        ['standard', '标准', 'standard pronunciation', '标准发音'], ['regional', '地域口音', 'a regional accent'], ['foreign', '外国口音', 'foreign-accented pronunciation']
      ], { pri: 54 }),
      field('phrasing', '连音与断句', 'Phrasing', 'level', [
        ['legato', '连音 legato', 'smooth legato phrasing', '连音'], ['mixed', '连断结合', 'a mix of legato and clipped phrasing'], ['staccato', '断句 staccato', 'clipped, staccato phrasing', '断句']
      ], { pri: 57 })
    ] },
    { id: 'technique', label: '唱法与技巧', hint: '可以多选。唱还是说唱、颤音、滑音是量的或模型听的。', fields: [
      field('delivery', '唱法', 'Delivery', 'multi', DELIVERY, { pri: 88, core: 2, measurable: true }),
      field('vibrato', '颤音', 'Vibrato', 'level', [
        ['none', '无', 'straight-toned held notes', '长音直声不加颤音'], ['light', '轻', 'light vibrato on held notes', '长音带轻微颤音'],
        ['clear', '明显', 'expressive vibrato', '明显的颤音'], ['wide', '宽幅', 'wide, dramatic vibrato', '宽幅颤音']
      ], { pri: 68, control: 'slider', measurable: true }),
      field('ornaments', '技巧', 'Ornaments', 'multi', [
        ['slides', '滑音', 'smooth slides between notes', '音与音之间的滑音'], ['melisma', '转音 melisma', 'melismatic runs', '转音'],
        ['grace', '装饰音', 'grace-note ornaments', '装饰音'], ['breaths', '气口与呼吸声保留', 'audible breaths between phrases', '保留气口和呼吸声']
      ], { pri: 58, measurable: true })
    ] },
    { id: 'dynamics', label: '力度与动态', hint: '各段人声的电平差是量的；整体力度量不出（响度被母带处理过），由你来选。', fields: [
      field('power', '整体力度', 'Intensity', 'level', POWER, { pri: 66 }),
      field('dynRange', '动态范围', 'Dynamic range', 'single', [
        ['restrained', '克制', 'restrained vocal dynamics', '人声动态克制'], ['wide', '起伏大', 'wide dynamic swings in the vocal', '人声动态起伏大'], ['explosive', '爆发式副歌', 'explosive chorus vocals', '副歌人声爆发']
      ], { pri: 64, measurable: true }),
      field('contrast', '段落对比', 'Section contrast', 'single', [
        ['lift', '主歌收、副歌放', 'held-back verses, full-voiced choruses'], ['even', '全曲一致', 'even vocal intensity throughout', '全曲力度一致']
      ], { pri: 60 })
    ] },
    { id: 'persona', label: '情绪与人格', hint: '这一类测不出来，不猜：留空就不写，你选了才写。', fields: [
      field('emotion', '情绪', 'Character', 'multi', [
        ['intimate', '亲近私语', 'intimate'], ['cool', '克制冷静', 'cool, restrained'], ['passionate', '热情奔放', 'passionate'], ['melancholy', '忧郁', 'melancholic'],
        ['healing', '治愈', 'soothing'], ['rebellious', '叛逆', 'defiant'], ['narrative', '叙事感', 'storytelling'], ['stage', '舞台感', 'theatrical']
      ], { pri: 77, core: 6, compose: 'character' }),
      field('age', '年龄感', 'Vocal age', 'level', [
        ['teen', '少年', 'a youthful, teenage-sounding voice', '少年感'], ['young', '青年', 'a young adult voice', '青年感'], ['mature', '成熟', 'a mature voice', '成熟感']
      ], { pri: 59 })
    ] },
    { id: 'layers', label: '叠唱与和声', hint: '声像宽度是量的；是叠唱、和声还是加宽效果，从宽度上分不出，由你来定。', fields: [
      field('width', '叠唱宽度', 'Vocal width', 'level', [
        ['centered', '居中单轨', 'single centred lead vocal', '居中的单人主唱'], ['normal', '普通', 'lead vocal with a moderate stereo spread', '人声宽度适中'], ['wide', '铺开', 'wide, layered vocals', '铺开的叠唱人声']
      ], { pri: 62, measurable: true }),
      field('stack', '叠法', 'Layering', 'multi', STACK, { pri: 72, measurable: true }),
      field('harmonySections', '和声出现段落', 'Layered sections', 'multi', [
        ['verse', '主歌', 'verse'], ['pre', '预副歌', 'pre-chorus'], ['chorus', '副歌', 'chorus'], ['bridge', '桥段', 'bridge'], ['outro', '尾奏', 'outro']
      ], { pri: 56, measurable: true, compose: 'sections' }),
      field('harmonyGender', '和声声部', 'Backing voices', 'single', [
        ['same', '同主唱', 'backing vocals by the lead singer', '主唱自己叠的和声'], ['female', '女声', 'female backing vocals', '女声和声'],
        ['male', '男声', 'male backing vocals', '男声和声'], ['mixed', '男女混合', 'mixed male and female backing vocals', '男女混合和声']
      ], { pri: 50 })
    ] },
    { id: 'adlibs', label: '即兴与插句', hint: '可以多选。成段的哼唱模型听得出，其余由你来选。', fields: [
      field('adlibs', '插句', 'Ad-libs', 'multi', [
        ['spoken', '口语插句', 'spoken ad-libs'], ['hum', '旋律哼唱', 'hummed, wordless melodic ad-libs'], ['hype', '喊麦 / hype', 'hype shouts', '喊麦'],
        ['sfx', '拟声词', 'onomatopoeic vocal sounds'], ['laugh', '笑声 / 叹息', 'laughs and sighs', '笑声和叹息'],
        ['rap', 'rap ad-lib（yeah / uh）', 'rap ad-libs (yeah, uh)', 'rap 式插句'], ['english', '英语插句', 'English ad-libs'], ['sung', '旋律式插句', 'sung ad-libs']
      ], { pri: 60, measurable: true })
    ] },
    { id: 'production', label: '制作与空间', hint: '混响尾巴是量的；麦克风距离、音高修正、压缩和延迟量不准，由你来选。', fields: [
      field('mic', '麦克风距离', 'Mic distance', 'level', [
        ['close', '贴耳', 'close-mic, in-your-ear vocal', '贴耳的近距离收音'], ['normal', '正常', 'natural mic distance', '正常距离收音'], ['far', '远', 'distant, roomy vocal', '远距离收音']
      ], { pri: 58 }),
      field('tuning', '音高修正', 'Pitch correction', 'level', [
        ['natural', '自然', 'natural, untuned pitch', '不修音高'], ['light', '轻修', 'light pitch correction', '轻度音高修正'], ['hard', '明显 Auto-Tune', 'heavy Auto-Tune effect', '明显的 Auto-Tune']
      ], { pri: 66 }),
      field('compression', '压缩感', 'Compression', 'level', [
        ['light', '轻', 'a lightly compressed, dynamic vocal', '轻压缩'], ['medium', '中', 'an evenly compressed vocal', '中度压缩'], ['heavy', '重', 'a heavily compressed, upfront vocal', '重压缩、贴脸']
      ], { pri: 45 }),
      field('reverb', '混响', 'Reverb', 'level', [
        ['dry', '干', 'dry, close-up vocals', '很干很近的人声'], ['room', '小房间', 'small-room reverb on the vocals', '人声带小房间混响'],
        ['hall', '大厅', 'hall reverb on the vocals', '人声带大厅混响'], ['long', '长尾', 'long reverb tail on the vocals', '人声带长混响']
      ], { pri: 61, control: 'slider', measurable: true }),
      field('delay', '延迟回声', 'Delay', 'level', [
        ['none', '无', 'no delay on the vocals', '人声不带延迟'], ['slap', '短回声', 'slapback echo on the vocals', '人声带短回声'], ['echo', '明显延迟', 'tempo-synced delay throws on the vocals', '人声带明显的延迟回声']
      ], { pri: 50 }),
      field('fx', '特殊处理', 'Effects', 'multi', [
        ['telephone', '电话音', 'telephone-filtered vocal', '电话音人声'], ['lofi', 'Lo-fi 处理', 'lo-fi vocal processing', 'Lo-fi 人声处理']
      ], { pri: 63 })
    ] },
    { id: 'sections', label: '段落差异', hint: '默认继承全曲设置。主歌或副歌和全曲不一样时，在这里单独设；和全曲相同的不重复写。', fields: [
      field('verse.delivery', '主歌 · 唱法', 'Verse delivery', 'multi', DELIVERY, { part: 'verse', base: 'delivery' }),
      field('verse.power', '主歌 · 力度', 'Verse intensity', 'level', POWER, { part: 'verse', base: 'power' }),
      field('verse.stack', '主歌 · 叠唱', 'Verse layering', 'multi', STACK, { part: 'verse', base: 'stack' }),
      field('chorus.delivery', '副歌 · 唱法', 'Chorus delivery', 'multi', DELIVERY, { part: 'chorus', base: 'delivery' }),
      field('chorus.power', '副歌 · 力度', 'Chorus intensity', 'level', POWER, { part: 'chorus', base: 'power' }),
      field('chorus.stack', '副歌 · 叠唱', 'Chorus layering', 'multi', STACK, { part: 'chorus', base: 'stack' })
    ] },
    { id: 'rap', label: '说唱专项', hint: '检测到说唱（或你在唱法里选了说唱）才出现。flow、押韵量不准，由你来选。', rapOnly: true, fields: [
      field('flow', 'Flow 类型', 'Flow', 'multi', [
        ['triplet', '三连音', 'triplet flow'], ['double', '双倍速', 'double-time flow'], ['syncopated', '切分', 'syncopated flow'], ['laidback', 'laid-back', 'laid-back, behind-the-beat flow', '拖拍的松弛 flow']
      ], { pri: 75 }),
      field('rhyme', '押韵密度', 'Rhyme density', 'level', [
        ['sparse', '稀疏', 'sparse end rhymes', '押韵稀疏'], ['medium', '中等', 'steady end rhymes', '押韵适中'], ['dense', '密集', 'dense internal rhymes', '押韵密集']
      ], { pri: 52 }),
      field('pauses', '停顿与换气', 'Pauses', 'single', [
        ['tight', '紧凑少停顿', 'tight delivery with few pauses'], ['breathing', '留气口', 'audible breath pauses between bars', '句间留气口'], ['dramatic', '戏剧性停顿', 'dramatic pauses']
      ], { pri: 50 })
    ] }
  ];

  var FIELDS = [], BY_ID = {};
  SCHEMA.forEach(function (c) {
    c.fields.forEach(function (f) { f.cat = c.id; f.catLabel = c.label; FIELDS.push(f); BY_ID[f.id] = f; });
  });
  var NOTE_FIELDS = ['coreLow', 'coreHigh', 'lowNote', 'highNote'];
  var NOTE_MIN = 36, NOTE_MAX = 88;                      // C2–E6：人声能唱到的范围（不算哨音）
  var PARTS = [['verse', '主歌', 'verse'], ['chorus', '副歌', 'chorus']];
  // 核心特质：语言 → 声部 → 唱法 → 质地 → 气声 → 发声 → 情绪。按这个先后往前排，直到用完 CORE_CHARS
  var CORE_CHARS = 120;
  // 各平台留给人声画像的字符预算（短语连同分隔的逗号）。制作人描述不限
  var BUDGET = { sunoFull: 440, sunoShort: 96, udio: 400, musicful: 130 };
  var GENDER_OF = { soprano: 'female', mezzo: 'female', alto: 'female', tenor: 'male', baritone: 'male', bass: 'male' };
  // 每个声部能装下的音域（MIDI，上下再放宽 2 个半音），和 prompt.js 的 VOICE_TYPES 同一套
  var TYPE_SPAN = { alto: [53, 77], mezzo: [57, 81], soprano: [60, 84], bass: [40, 64], baritone: [45, 69], tenor: [48, 72] };

  function choiceOf(f, id) {
    if (!f.choices) return null;
    for (var i = 0; i < f.choices.length; i++) if (f.choices[i].id === id) return f.choices[i];
    return null;
  }
  function stops(f) { return f.choices.map(function (c) { return c.id; }); }

  // ---------- 2. 你的选择：校验、从旧版迁移 ----------

  /**
   * 你的选择：{ 项目 id: 取值 }。单选 / 档位是选项 id，多选是 id 数组，音高是 MIDI 数。
   * 空串 / 空数组表示“这一项不写”（把自动测量填的值清掉）；没有这个键表示“按自动测量”。
   * 不认得的项目和取值一律丢掉。
   */
  function clean(u) {
    var out = {};
    if (!u || typeof u !== 'object' || Array.isArray(u)) return out;
    FIELDS.forEach(function (f) {
      if (!hasOwn(u, f.id)) return;
      var v = u[f.id];
      if (f.type === 'note') {
        if (v === '') out[f.id] = '';
        else if (isNum(v) && v >= NOTE_MIN && v <= NOTE_MAX) out[f.id] = Math.round(v);
      } else if (f.type === 'multi') {
        if (Array.isArray(v)) out[f.id] = f.choices.filter(function (c) { return v.indexOf(c.id) >= 0; }).map(function (c) { return c.id; });
      } else if (v === '' || (typeof v === 'string' && choiceOf(f, v))) out[f.id] = v;
    });
    return out;
  }

  // 旧版“补充人声细节”的五个单选下拉 → 画像里的项目
  var LEGACY = {
    language: function (v) { return { language: v }; },
    delivery: function (v) { return { delivery: v === 'singAndRap' ? ['sung', 'rap'] : [v] }; },
    tone: function (v) {
      return { bright: { texture: ['bright', 'clear'] }, grainy: { texture: ['bright', 'grainy'] }, warm: { texture: ['warm'] }, breathy: { breathiness: 'medium' },
        nasal: { texture: ['bright'], resonance: ['nasal'] }, husky: { texture: ['husky'] } }[v] || {};
    },
    layers: function (v) { return { stack: [{ harmony: 'multi' }[v] || v] }; },
    adlibs: function (v) { return { adlibs: [v] }; }
  };
  /** 旧版的 voiceDetails（{language, delivery, tone, layers, adlibs}）→ 现在的选择 */
  function migrate(old) {
    var u = {};
    if (!old || typeof old !== 'object' || Array.isArray(old)) return u;
    Object.keys(LEGACY).forEach(function (k) {
      if (typeof old[k] !== 'string' || !hasOwn(old, k)) return;
      var add = LEGACY[k](old[k]);
      Object.keys(add).forEach(function (id) { u[id] = Array.isArray(add[id]) && Array.isArray(u[id]) ? u[id].concat(add[id]) : add[id]; });
    });
    u = clean(u);
    // 旧取值认不得（换算出来是空的）就整项丢掉：空数组 / 空串在画像里是“这一项不写”，旧记录里没有这个意思
    Object.keys(u).forEach(function (k) { if (u[k] === '' || (Array.isArray(u[k]) && !u[k].length)) delete u[k]; });
    return u;
  }
  /** 选择是不是空的（一项都没动过） */
  function isEmpty(u) { return !u || !Object.keys(u).length; }

  // ---------- 3. 自动测量 → 预填 ----------

  /**
   * 把人声轨上的结论映射成画像的取值。
   * @param {object} c
   *   byId       {结论 id: 结论}（evidence.js 的 vocal.*）
   *   S, F       分轨分析和整曲特征
   *   REF, where 参照人群的分位数和“落在第几档”
   *   rel(kind)  这一类测量在这首歌上的基础置信度
   *   ev(t0,t1,zh) 证据
   *   note, noteZh MIDI → 音名；voiceTypeOf(gender, {median, lo, hi}) → 声部
   *   gender     'male' | 'female' | null（你选的优先，其次是自动判断）；genderSure 是不是你选的
   * @returns {object} { 项目 id: {value, confidence, level, plain, text, source, evidence, measures, from} | {parts: [同上]} }
   *   plain：读数落在常见范围里，照实预填，但不写进提示词（放在哪首歌上都成立的话不写）
   */
  function auto(c) {
    var A = {}, byId = c.byId || {}, S = c.S, REF = c.REF, where = c.where;
    if (!S || !S.voice) return A;
    var V = S.voice;
    function val(value, conf, text, z, o) {
      var x = { value: value, confidence: r2(clamp(conf, 0, 1)), text: text, source: 'vocal-stem', evidence: z ? z.evidence.slice(0, 3) : [], measures: {}, from: z ? [z.id] : [] };
      x.level = levelOf(x.confidence);
      Object.keys(o || {}).forEach(function (k) { x[k] = o[k]; });
      return x;
    }
    function part(id, x) { (A[id] = A[id] || { parts: [] }).parts.push(x); }
    function pick(z, keys) { var m = {}; keys.forEach(function (k) { if (z.measures[k] != null && z.measures[k] !== '—') m[k] = z.measures[k]; }); return m; }

    // 音域、声部
    var rg = byId['vocal.range'];
    if (rg) {
      var m = rg.measures, lo = Math.round(m.lowMidi), hi = Math.round(m.highMidi), p5 = Math.round(m.p5), p95 = Math.round(m.p95);
      var rm = pick(rg, ['lowMidi', 'highMidi', 'p5', 'median', 'p95']);
      if (isNum(lo) && isNum(hi) && hi > lo) {
        A.lowNote = val(lo, rg.confidence, '人声轨上量到的最低音（比最高音更容易量错）', rg, { measures: rm, evidence: rg.evidence.slice(1, 2) });
        A.highNote = val(hi, rg.confidence, '人声轨上量到的最高音', rg, { measures: rm, evidence: rg.evidence.slice(0, 1) });
        if (isNum(p5) && isNum(p95) && p95 > p5) {
          A.coreLow = val(clamp(p5, lo, hi), rg.confidence, '按音符时长的 5% 分位', rg, { measures: rm });
          A.coreHigh = val(clamp(p95, lo, hi), rg.confidence, '按音符时长的 95% 分位', rg, { measures: rm });
        }
        var vt = c.gender && c.voiceTypeOf ? c.voiceTypeOf(c.gender, { median: m.median, lo: isNum(p5) ? p5 : lo, hi: isNum(p95) ? p95 : hi }) : null;
        var ty = byId['vocal.type'];
        if (vt && choiceOf(BY_ID.voiceType, vt.en)) {
          var gc = c.genderSure ? 1 : ty ? ty.confidence : 0.5;
          A.voiceType = val(vt.en, 0.9 * Math.min(rg.confidence, gc),
            '中位 ' + c.noteZh(m.median) + '、主要音域 ' + c.noteZh(isNum(p5) ? p5 : lo) + '–' + c.noteZh(isNum(p95) ? p95 : hi) + '，落在' + vt.zh + '的 ' + c.noteZh(vt.lo) + '–' + c.noteZh(vt.hi) +
            ' 里（上下放宽 2 个半音）；' + (c.genderSure ? '男女按你选的' : '男女是自动判断的') + '。声部只按音区分，不看音色',
            rg, { measures: rm, from: [] });
        }
      }
    }

    // 发声：真假声翻转（两帧之内跳 4–11 个半音、两边都稳住）。这项读数没有标定过，最多给到低置信度，只作线索
    var G = V.glide, sung = V.activity ? V.activity.sung : 0, flips = (G && G.flips) || [];
    if (flips.length >= 4 && sung > 0 && flips.length / sung * 10 >= 0.5) {
      A.register = val('flip', Math.min(0.45, c.rel('glide')), '量到 ' + flips.length + ' 次真假声翻转（每唱 10 秒 ' + n1(flips.length / sung * 10) + ' 次）；这项读数没有标定过，只作线索', null, {
        measures: { flips: flips.length, flipsPer10SungSec: r2(flips.length / sung * 10) },
        evidence: flips.slice(0, 3).map(function (x) { return c.ev(Math.max(0, x.t - 1), x.t + 2, '翻转：' + (x.semitones > 0 ? '+' : '−') + n1(Math.abs(x.semitones)) + ' 个半音'); })
      });
    }

    // 音色质地、气声：谐波倾斜、基频与泛音、谐噪比
    var Tm = V.timbre && V.timbre.frames >= 60 ? V.timbre : null, tone = byId['vocal.tone'], br = byId['vocal.breath'];
    var wh = Tm ? where(Tm.h1h2, REF.h1h2) : null, wt = Tm ? where(Tm.tilt, REF.tilt) : null, wn = Tm ? where(Tm.hnr, REF.hnr) : null;
    if (Tm && tone) {
      var tm = pick(tone, ['h1h2Db', 'tiltDb', 'frames']);
      if (wt >= 3) part('texture', val('bright', tone.confidence, '2.5–5 kHz 只比 150–800 Hz 低 ' + n0(-Tm.tilt) + ' dB（87 段真人声的中位低 ' + n0(-REF.tilt[2]) + ' dB）', tone, { measures: tm }));
      if (wt <= 1) part('texture', val('warm', tone.confidence, '2.5 kHz 以上比 150–800 Hz 低 ' + n0(-Tm.tilt) + ' dB（中位低 ' + n0(-REF.tilt[2]) + ' dB）' + (wh >= 3 ? '，基频比二次谐波高 ' + n0(Tm.h1h2) + ' dB' : ''), tone, { measures: tm }));
    }
    var hum = br && br.measures.hummingPeak >= 0.5 && br.measures.hummingWindows >= 2;
    if (Tm && br && wn != null) {
      var bm = pick(br, ['hnrDb']), hnrText = '谐波比噪声高 ' + n0(Tm.hnr) + ' dB（87 段真人声的中位 ' + n0(REF.hnr[2]) + ' dB，越低噪声成分越多）';
      if (wn >= 3 && !hum) part('texture', val('clear', br.confidence, hnrText, br, { measures: bm }));
      if (wn <= 1 && wh <= 1) part('texture', val('husky', br.confidence, hnrText + '；泛音强，这种噪声更像沙哑而不是气声', br, { measures: bm }));
      // 气声：噪声多而且基频突出才算气声；噪声多、泛音强的是沙哑，气声程度不下结论
      if (wn <= 1 && wh >= 2) A.breathiness = val(wn === 0 ? 'heavy' : 'medium', br.confidence * (wh >= 3 ? 1 : 0.75), hnrText + (wh >= 3 ? '；基频突出，是气声而不是沙哑' : ''), br, { measures: bm });
      else if (wn === 2) A.breathiness = val('light', br.confidence, hnrText + '：在常见范围里', br, { measures: bm, plain: true });
      else if (wn >= 3) A.breathiness = val('none', br.confidence, hnrText + '：音很干净', br, { measures: bm, plain: true });
    }
    if (br && br.measures.breaths >= 4 && br.measures.breathShare >= REF.breathShare[3]) {
      part('ornaments', val('breaths', br.confidence, br.measures.breaths + ' 个乐句前听得见换气', br, { measures: pick(br, ['breaths', 'breathShare']) }));
    }
    if (hum) part('adlibs', val('hum', br.confidence, '声音类别模型在 ' + br.measures.hummingWindows + ' 个时间窗里听出哼唱（概率最高 ' + n2(br.measures.hummingPeak) + '）', br, { measures: pick(br, ['hummingPeak', 'hummingWindows']), source: 'model' }));

    // 齿音
    var dc = byId['vocal.diction'];
    if (dc && isNum(dc.measures.sibilantsPerSec)) {
      var ws = where(dc.measures.sibilantsPerSec, REF.sibRate), st = '每唱 1 秒 ' + n2(dc.measures.sibilantsPerSec) + ' 个齿音（中位 ' + n2(REF.sibRate[2]) + '）';
      if (ws <= 1) A.sibilance = val('soft', dc.confidence, st, dc, { measures: pick(dc, ['sibilantsPerSec', 'sibilants']) });
      else if (ws >= 3) A.sibilance = val('strong', dc.confidence, st, dc, { measures: pick(dc, ['sibilantsPerSec', 'sibilants']) });
    }

    // 唱法：声音类别模型在人声轨上听的（唱 / 半说半唱 / 说唱）
    var Dl = c.F && c.F.delivery, dv = byId['vocal.delivery'];
    if (Dl && dv) {
      var dm = pick(dv, ['speechProb', 'rapProb', 'singProb', 'pitchedShare']);
      var dt = '声音类别模型在人声轨上：“说话”平均概率 ' + n2(Dl.speech) + '、“说唱” ' + n2(Dl.rap) + '、“演唱” ' + n2(Dl.sing) + (Dl.pitched == null ? '' : '；稳在音高上的时间占 ' + pct(Dl.pitched));
      part('delivery', val(Dl.kind === 'sing-rap' ? 'melodicRap' : 'rap', dv.confidence * (Dl.kind === 'spoken' ? 0.85 : 1), dt, dv, { measures: dm, source: 'model' }));
    } else if (Dl && Dl.kind === 'sung') {
      part('delivery', val('sung', 0.65, '声音类别模型把人声听成“演唱”（平均概率 ' + n2(Dl.sing) + '，“说话” ' + n2(Dl.speech) + '）', null, {
        source: 'model', plain: true, measures: { singProb: Dl.sing, speechProb: Dl.speech },
        evidence: V.activity && isNum(V.activity.first) ? [c.ev(V.activity.first, V.activity.first + 8, '第一句')] : []
      }));
    }

    // 颤音
    var vb = byId['vocal.vibrato'];
    if (vb && isNum(vb.measures.share)) {
      var sh = vb.measures.share, ext = vb.measures.extentCents;
      var vtx = n0(vb.measures.heldSec) + ' 秒长音里 ' + pct(sh) + ' 带颤音' + (sh >= 0.07 && isNum(vb.measures.rateHz) ? '（约 ' + n1(vb.measures.rateHz) + ' Hz、±' + n0(ext) + ' 音分）' : '') + '；中位 ' + pct(REF.vibShare[2]);
      var vv = sh < 0.07 ? 'none' : where(sh, REF.vibShare) >= 3 ? (isNum(ext) && ext >= 80 ? 'wide' : 'clear') : 'light';
      A.vibrato = val(vv, vb.confidence, vtx, vb, { measures: pick(vb, ['heldSec', 'share', 'rateHz', 'extentCents']) });
    }

    // 滑音
    var gl = byId['vocal.glide'];
    if (gl && isNum(gl.measures.per10SungSec)) {
      var manySlides = where(gl.measures.per10SungSec, REF.slides) >= 3;
      var sc10 = sung > 0 ? gl.measures.scoops / sung * 10 : 0, manyScoops = where(sc10, REF.scoops) >= 3 && gl.measures.scoops >= 5;
      if (manySlides || manyScoops) {
        part('ornaments', val('slides', gl.confidence, manySlides ? '每唱 10 秒 ' + n1(gl.measures.per10SungSec) + ' 次滑音（中位 ' + n1(REF.slides[2]) + '）' : gl.measures.scoops + ' 句从下方滑进第一个音', gl,
          { measures: pick(gl, ['slides', 'per10SungSec', 'scoops']) }));
      }
    }

    // 动态：各段人声的电平（按唱着的时间折算），副歌比主歌高多少、最响和最轻的段落差多少
    var secs = (c.F && c.F.secs) || [], rows = [];
    secs.forEach(function (s, i) {
      var L = S.levels && S.levels[i];
      if (L && L.sung >= 0.25 && isNum(L.vocal) && s.end - s.start >= 6) rows.push({ i: i, role: s.role, db: L.vocal - 10 * Math.log10(L.sung), t0: s.start, t1: s.end });
    });
    var mean = function (xs) { return xs.reduce(function (a, x) { return a + x.db; }, 0) / xs.length; };
    var vs = rows.filter(function (x) { return x.role === 'verse'; }), cs = rows.filter(function (x) { return x.role === 'chorus'; });
    if (rows.length >= 3) {
      var dbs = rows.map(function (x) { return x.db; }), span = Math.max.apply(null, dbs) - Math.min.apply(null, dbs);
      var lift = vs.length && cs.length ? mean(cs) - mean(vs) : null, dc0 = Math.min(0.6, 0.85 * c.rel('balance'));
      var nm = function (x) { return c.names && c.names[x.i] ? c.names[x.i].zh : ''; };
      var de = rows.slice(0, 4).map(function (x) { return c.ev(x.t0, x.t1, nm(x) + '：人声电平 ' + n1(x.db) + ' dB'); });
      var dmm = { quietestDb: r2(Math.min.apply(null, dbs)), loudestDb: r2(Math.max.apply(null, dbs)), rangeDb: r2(span), sections: rows.length };
      if (lift != null && lift >= 4) A.dynRange = val('explosive', dc0, '副歌的人声电平比主歌高 ' + n1(lift) + ' dB（按唱着的时间折算，' + cs.length + ' 段副歌、' + vs.length + ' 段主歌）', null, { evidence: de, measures: dmm });
      else if (span >= 7) A.dynRange = val('wide', dc0, '各段人声电平最高和最低相差 ' + n1(span) + ' dB（' + rows.length + ' 段）', null, { evidence: de, measures: dmm });
      else if (span <= 2.5) A.dynRange = val('restrained', dc0, '各段人声电平相差不到 ' + n1(Math.max(span, 0.1)) + ' dB（' + rows.length + ' 段）：在常见范围里', null, { evidence: de, measures: dmm, plain: true });
    }

    // 叠唱宽度、和声出现的段落
    var ly = byId['vocal.layers'];
    if (ly && isNum(ly.measures.sideVsMidDb)) {
      var ww = where(ly.measures.sideVsMidDb, REF.width), side = ly.measures.sideVsMidDb;
      var wtx = '人声轨的侧声道比中间低 ' + (side < -40 ? '40 dB 以上' : n0(-side) + ' dB') + '（中位低 ' + n0(-REF.width[2]) + ' dB）';
      A.width = val(ww >= 3 ? 'wide' : ww <= 1 ? 'centered' : 'normal', ly.confidence, wtx + (ww >= 3 ? '：叠唱、和声或加宽效果，分不出是哪一种' : ''), ly, { measures: pick(ly, ['sideVsMidDb']), plain: ww === 2 });
      if (isNum(ly.measures.chorusWiderDb)) {
        part('harmonySections', val('chorus', ly.confidence, '副歌的人声比主歌宽 ' + n1(ly.measures.chorusWiderDb) + ' dB（侧声道比中间：副歌 ' + n1(ly.measures.chorusSideDb) + '、主歌 ' + n1(ly.measures.verseSideDb) + ' dB）；是叠唱、和声还是加宽效果分不出', ly,
          { measures: pick(ly, ['chorusSideDb', 'verseSideDb', 'chorusWiderDb']) }));
      }
    }
    var hm = byId['vocal.harmony'];
    if (hm && hm.measures.share >= 0.25) {
      part('stack', val('multi', Math.min(0.45, hm.confidence), pct(hm.measures.share) + ' 的长音上找到第二条音高；这项检测和真人声轨只有弱相关，只作线索', hm, { measures: pick(hm, ['share', 'notes']) }));
    }

    // 混响：句尾衰减
    var sp = byId['vocal.space'];
    if (sp && isNum(sp.measures.rt60Sec)) {
      var rt = sp.measures.rt60Sec, wr = where(rt, REF.rt60);
      var rv = wr <= 1 ? 'dry' : wr >= 3 ? (rt >= REF.rt60[4] ? 'long' : 'hall') : 'room';
      A.reverb = val(rv, sp.confidence, '句尾衰减 60 dB 约 ' + n1(rt) + ' 秒（中位 ' + n1(REF.rt60[2]) + ' 秒；量了 ' + sp.measures.phraseEnds + ' 个句尾）' + (wr === 2 ? '：在常见范围里' : ''), sp,
        { measures: pick(sp, ['rt60Sec', 'phraseEnds']), plain: wr === 2 });
    }
    return A;
  }

  // ---------- 4. 自动测量 + 你的选择 → 一份画像 ----------

  function sameSet(a, b) { return a.length === b.length && a.every(function (x) { return b.indexOf(x) >= 0; }); }

  /**
   * 每一项的最终取值和来源。
   * origin：none 没有值 / auto 自动测量 / user 你选的 / confirmed 你选的和自动测量一致 / cleared 你清掉了自动测量的值
   * written：这一项写不写进提示词（你选的都写；自动测量的要置信度到中等、读数不在常见范围里）
   */
  function resolve(A, user, ctx) {
    A = A || {}; user = clean(user); ctx = ctx || {};
    var fields = {};
    // 声部和上面选的男声 / 女声不打架：单人主唱时只认同一性别的声部（童声、合唱不分），对不上的选择当作没选；对唱两边都可以
    var vg = voiceGender(ctx.vocal, ctx.gender);
    FIELDS.forEach(function (f) {
      var a = A[f.id] || null, has = hasOwn(user, f.id), u = has ? user[f.id] : undefined;
      if (f.id === 'voiceType' && vg) {
        if (has && GENDER_OF[u] && GENDER_OF[u] !== vg) { has = false; u = undefined; }
        if (a && GENDER_OF[a.value] && GENDER_OF[a.value] !== vg) a = null;
      }
      var r = { id: f.id, cat: f.cat, auto: a, user: u, origin: 'none', value: f.type === 'multi' ? [] : null, parts: [], written: false, overrides: false };
      if (f.type === 'multi') {
        var av = a ? a.parts.map(function (p) { return p.value; }) : [];
        var ids = has ? u : av;
        r.value = stops(f).filter(function (id) { return ids.indexOf(id) >= 0; });
        r.parts = r.value.map(function (id) {
          var p = a ? a.parts.filter(function (x) { return x.value === id; })[0] : null;
          return { value: id, auto: p || null, origin: has ? (p ? 'confirmed' : 'user') : 'auto', written: has || (!p.plain && p.level !== 'low') };
        });
        r.origin = !has ? (av.length ? 'auto' : 'none') : !u.length ? (av.length ? 'cleared' : 'none') : av.length && sameSet(u, av) ? 'confirmed' : 'user';
        // 你把量到的某个值拿掉了：那条测量和你的选择对不上
        r.overrides = has && av.some(function (id) { return u.indexOf(id) < 0; });
        r.written = r.parts.some(function (p) { return p.written; });
      } else {
        var auv = a ? a.value : null;
        r.value = has ? (u === '' ? null : u) : auv;
        r.origin = !has ? (a ? 'auto' : 'none') : u === '' ? (a ? 'cleared' : 'none') : a && auv === u ? 'confirmed' : 'user';
        r.overrides = has && !!a && auv !== u;
        r.written = r.value != null && (has || (!a.plain && a.level !== 'low'));
      }
      fields[f.id] = r;
    });
    // 说唱专项只在有说唱时生效：自动检测到，或者你在全曲 / 主歌 / 副歌的唱法里选了说唱
    var rapIn = function (id) { var v = fields[id].value; return v.indexOf('rap') >= 0 || v.indexOf('melodicRap') >= 0; };
    var rap = rapIn('delivery') || rapIn('verse.delivery') || rapIn('chorus.delivery');
    var R = { fields: fields, rap: rap, vocal: ctx.vocal || '', gender: ctx.gender || null, voiceGender: vg, user: user, measured: !!ctx.measured };
    R.entries = entriesOf(R, ctx);
    R.warnings = warningsOf(R, ctx);
    return R;
  }

  /** 单人主唱的性别（你选的优先，其次自动判断）；对唱、判断不出来是 null */
  function voiceGender(vocal, gender) {
    return vocal === 'male' || vocal === 'female' ? vocal : vocal === 'duet' ? null : gender === 'male' || gender === 'female' ? gender : null;
  }
  /** 这个性别下可选的声部 */
  function voiceTypes(vg) { return BY_ID.voiceType.choices.filter(function (c) { return !vg || !GENDER_OF[c.id] || GENDER_OF[c.id] === vg; }); }

  // ---------- 5. 画像 → 英文短语（词表映射） ----------

  /** 一项的取值 → 短语。多选按词表的先后拼 */
  function phraseOf(f, ids) {
    var cs = (Array.isArray(ids) ? ids : [ids]).map(function (id) { return choiceOf(f, id); }).filter(Boolean);
    if (!cs.length) return null;
    var words = cs.map(function (x) { return x.word; }), zhs = cs.map(function (x) { return x.zhTag; });
    if (f.compose === 'tone') return { en: words.join(', ') + ' vocal tone', zh: cs.map(function (x) { return x.zh; }).join('、') + '的嗓音' };
    if (f.compose === 'resonance') return { en: andList(words) + ' resonance', zh: cs.map(function (x) { return x.zh; }).join('、') + '共鸣' };
    if (f.compose === 'character') return { en: words.join(', ') + ' vocal character', zh: cs.map(function (x) { return x.zh; }).join('、') + '的演唱气质' };
    if (f.compose === 'sections') return { en: 'layered vocals in the ' + andList(words), zh: cs.map(function (x) { return x.zh; }).join('、') + '有叠唱或和声' };
    // 旋律演唱和节奏说唱一起选：就是旧版的“旋律演唱穿插说唱”，并成一句
    if (f.id === 'delivery' || f.base === 'delivery') {
      var ids2 = cs.map(function (x) { return x.id; });
      if (ids2.indexOf('sung') >= 0 && ids2.indexOf('rap') >= 0) {
        var rest = cs.filter(function (x) { return x.id !== 'sung' && x.id !== 'rap'; });
        return { en: ['singing interspersed with rhythmic rap verses'].concat(rest.map(function (x) { return x.en; })).join(', '), zh: ['旋律演唱穿插节奏说唱'].concat(rest.map(function (x) { return x.zhTag; })).join('、') };
      }
    }
    return { en: cs.map(function (x) { return x.en; }).join(', '), zh: zhs.join('、') };
  }
  function valueZh(f, v) {
    if (f.type === 'multi') return v.map(function (id) { var x = choiceOf(f, id); return x ? x.zh : id; }).join('、');
    var x = choiceOf(f, v);
    return x ? x.zh : '';
  }

  /** 摘要里的写法：档位和段落项前面带项目名（单写一个“中”看不出是哪一项的中） */
  function shortText(f, v) { var t = valueZh(f, v); return t && (f.type === 'level' || f.part) ? f.label + ' ' + t : t; }

  function entriesOf(R, ctx) {
    var out = [], note = ctx.note || String, noteZh = ctx.noteZh || String;
    function push(e) { e.short = e.core != null; out.push(e); }
    function provenance(f, r) {
      if (f.type === 'multi') {
        return r.parts.map(function (p) {
          var zh = choiceOf(f, p.value).zh;
          return zh + '：' + (p.origin === 'user' ? '你选的' : p.origin === 'confirmed' ? '自动测量，你保留了（' + p.auto.text + '）' : '自动测量（' + p.auto.text + (p.written ? '' : p.auto.plain ? '；常见范围，不写进提示词' : '；置信度低，不写进提示词') + '）');
        }).join('；');
      }
      var a = r.auto;
      if (r.origin === 'auto') return '自动测量：' + a.text;
      if (r.origin === 'confirmed') return '你选的，和自动测量一致（' + a.text + '）';
      return '你选的' + (a ? '；自动测量是「' + (f.type === 'note' ? noteZh(a.value) : valueZh(f, a.value)) + '」（' + a.text + '）' : '');
    }
    function autoParts(f, r) { return f.type === 'multi' ? r.parts.filter(function (p) { return p.auto; }).map(function (p) { return p.auto; }) : r.auto && r.origin !== 'user' ? [r.auto] : []; }

    FIELDS.forEach(function (f) {
      var r = R.fields[f.id];
      if (f.type === 'note' || f.part) return;
      if (BY_ID[f.id].cat === 'rap' && !R.rap) return;
      var has = f.type === 'multi' ? r.value.length > 0 : r.value != null;
      if (!has) return;
      var userSet = r.origin === 'user' || r.origin === 'confirmed';
      var written = f.type === 'multi' ? r.parts.filter(function (p) { return p.written; }).map(function (p) { return p.value; }) : r.written ? r.value : null;
      var ph = r.written ? phraseOf(f, written) : null, aps = autoParts(f, r);
      var shown = phraseOf(f, r.value);
      var confs = (f.type === 'multi' ? r.parts.filter(function (p) { return p.auto && (!r.written || p.written); }) : aps.map(function (a) { return { auto: a }; })).map(function (p) { return p.auto.confidence; });
      var conf = userSet ? 1 : confs.length ? (r.written ? Math.min.apply(null, confs) : Math.max.apply(null, confs)) : 0.5;
      var plain = !userSet && !r.written && aps.some(function (a) { return a.plain; });
      var evs = [], meas = {}, from = [];
      aps.forEach(function (a) {
        a.evidence.forEach(function (e) { if (evs.length < 4) evs.push(e); });
        Object.keys(a.measures).forEach(function (k) { meas[k] = a.measures[k]; });
        a.from.forEach(function (id) { if (from.indexOf(id) < 0) from.push(id); });
      });
      push({
        id: f.id, fields: [f.id], cat: f.cat, catLabel: f.catLabel, label: f.label, labelEn: f.en, phrase: ph, shown: shown, valueZh: valueZh(f, r.value),
        user: userSet, origin: r.origin, source: userSet ? 'user' : aps.length ? aps[0].source : 'vocal-stem', confidence: conf, written: r.written, plain: plain,
        pri: f.pri + (userSet ? 8 : 0), core: f.core, evidence: evs, measures: meas, from: from, detail: provenance(f, r)
      });
    });

    // 音域：最低 / 最高音和核心音区并成一条
    var lo = R.fields.lowNote, hi = R.fields.highNote, cl = R.fields.coreLow, chh = R.fields.coreHigh;
    if (lo.value != null && hi.value != null && hi.value > lo.value) {
      var four = [lo, hi, cl, chh], userR = four.some(function (r) { return r.origin === 'user' || r.origin === 'confirmed'; });
      var core = cl.value != null && chh.value != null && chh.value > cl.value && (cl.value > lo.value || chh.value < hi.value);
      var a0 = lo.auto || hi.auto, conf0 = userR ? 1 : a0 ? a0.confidence : 0.5;
      var en = 'vocal range ' + note(lo.value) + '-' + note(hi.value) + (core ? ', mostly ' + note(cl.value) + '-' + note(chh.value) : '');
      var zh = '人声音域 ' + noteZh(lo.value) + '–' + noteZh(hi.value) + (core ? '、主要在 ' + noteZh(cl.value) + '–' + noteZh(chh.value) : '');
      var wr = userR || (a0 && a0.level !== 'low');
      var det = four.map(function (r) {
        var f = BY_ID[r.id];
        if (r.value == null) return null;
        return f.label + ' ' + noteZh(r.value) + '：' + (r.origin === 'auto' ? '自动测量' : r.origin === 'confirmed' ? '你选的，和自动测量一致' : '你选的' + (r.auto ? '（自动测量是 ' + noteZh(r.auto.value) + '）' : ''));
      }).filter(Boolean).join('；');
      push({
        id: 'range', fields: NOTE_FIELDS, cat: 'voice', catLabel: BY_ID.lowNote.catLabel, label: '音域', labelEn: 'Range', phrase: wr ? { en: en, zh: zh } : null, shown: { en: en, zh: zh },
        valueZh: noteZh(lo.value) + '–' + noteZh(hi.value) + (core ? '，核心 ' + noteZh(cl.value) + '–' + noteZh(chh.value) : ''),
        user: userR, origin: userR ? 'user' : 'auto', source: userR ? 'user' : 'vocal-stem', confidence: conf0, written: !!wr, plain: false,
        pri: 70 + (userR ? 8 : 0), evidence: a0 && (lo.origin !== 'user' || hi.origin !== 'user') ? (hi.auto ? hi.auto.evidence : []).concat(lo.auto ? lo.auto.evidence : []) : [],
        measures: a0 && !four.every(function (r) { return r.origin === 'user'; }) ? a0.measures : {}, from: a0 ? a0.from.slice() : [], detail: det
      });
    }

    // 段落差异：主歌 / 副歌和全曲不一样的地方，各并成一条
    PARTS.forEach(function (p) {
      var en = [], zh = [];
      ['delivery', 'power', 'stack'].forEach(function (k) {
        var f = BY_ID[p[0] + '.' + k], r = R.fields[f.id], base = R.fields[k];
        var has = f.type === 'multi' ? r.value.length > 0 : r.value != null;
        if (!has) return;
        // 和全曲设置相同就不重复写
        if (f.type === 'multi' ? sameSet(r.value, base.value) : r.value === base.value) return;
        var ph = phraseOf(f, r.value);
        en.push(ph.en); zh.push(ph.zh);
      });
      if (!en.length) return;
      push({
        id: p[0], fields: ['delivery', 'power', 'stack'].map(function (k) { return p[0] + '.' + k; }), cat: 'sections', catLabel: '段落差异', label: p[1], labelEn: p[2] === 'verse' ? 'Verses' : 'Choruses',
        phrase: { en: p[2] + ' vocals: ' + en.join(', '), zh: p[1] + '人声：' + zh.join('、') }, shown: null, valueZh: zh.join('、'),
        user: true, origin: 'user', source: 'user', confidence: 1, written: true, plain: false, pri: 75, evidence: [], measures: {}, from: [], detail: '你选的（和全曲设置不同的部分）'
      });
    });
    out.forEach(function (e) { if (!e.shown) e.shown = e.phrase; });

    // 核心特质：按 core 的先后往前排，用完 CORE_CHARS 为止；排不进的照常留在后面
    var used = 0;
    out.filter(function (e) { return e.core != null && e.phrase; }).sort(function (a, b) { return a.core - b.core; }).forEach(function (e) {
      var len = e.phrase.en.length + 2;
      if (used + len <= CORE_CHARS) { used += len; e.isCore = true; } else { e.isCore = false; e.short = false; }
    });
    out.forEach(function (e) { if (!e.phrase) { e.short = false; e.isCore = false; } e.isCore = !!e.isCore; });
    return out;
  }

  /** 按字符预算从短语里取：核心特质先留，然后是你选的，再按优先级；装不下的整条不要（不在词中间截断），你选的有装不下的就不再放自动项。返回保留下来的那些（原来的先后） */
  function pick(items, limit) {
    var order = items.map(function (x, i) { return { x: x, i: i }; }).sort(function (a, b) {
      return (b.x.core ? 1 : 0) - (a.x.core ? 1 : 0) || (b.x.user ? 1 : 0) - (a.x.user ? 1 : 0) || (b.x.pri || 0) - (a.x.pri || 0) || a.i - b.i;
    });
    var used = 0, keep = [], userLeft = false;
    order.forEach(function (o) {
      var len = o.x.en.length + 2;
      // 你选的已经有装不下的了：剩下的零头不拿去放自动量到的（不让自动项挤在你选的前头）
      if (userLeft && !o.x.user && !o.x.core) return;
      if (used + len <= limit) { used += len; keep.push(o.i); }
      else if (o.x.user) userLeft = true;
    });
    return items.filter(function (_, i) { return keep.indexOf(i) >= 0; });
  }

  // 歌词框的段落标签里用的短词（方括号里地方小，用最短的说法）
  var LYRIC_WORD = {
    delivery: { sung: ['sung', '唱'], rap: ['rap', '说唱'], melodicRap: ['melodic rap', '旋律说唱'], belt: ['belted', '强声'], soft: ['soft singing', '轻声'], whisper: ['whispered', '耳语'], scream: ['screamed', '嘶吼'], cry: ['tearful', '哭腔'] },
    power: { soft: ['gentle', '轻柔'], medium: ['medium intensity', '中等力度'], strong: ['powerful', '强劲'] },
    stack: { doubled: ['doubled vocal', '叠唱'], octave: ['octave doubles', '八度叠唱'], thirds: ['third harmonies', '三度和声'], multi: ['stacked harmonies', '多声部和声'], response: ['call and response', '应答'], unison: ['gang vocals', '齐唱'] }
  };
  var LYRIC_CHARS = 40;
  /**
   * 歌词框段落标签里的人声提示：{ verse, pre, chorus, bridge, outro: {en, zh} }，没有内容的段不出。
   * 只写分得出段落的两样：主歌 / 副歌和全曲不同的唱法、力度、叠唱（段落差异），以及“和声出现的段落”。
   * 每段最多约 40 个字符，装不下的整项不要
   */
  function lyricHints(R) {
    var out = {};
    function add(part, en, zh) { (out[part] = out[part] || []).push([en, zh]); }
    PARTS.forEach(function (p) {
      ['delivery', 'power', 'stack'].forEach(function (k) {
        var f = BY_ID[p[0] + '.' + k], r = R.fields[f.id], base = R.fields[k];
        var ids = f.type === 'multi' ? r.value : r.value != null ? [r.value] : [];
        if (!ids.length || (f.type === 'multi' ? sameSet(r.value, base.value) : r.value === base.value)) return;
        ids.forEach(function (id) { var w = LYRIC_WORD[k][id]; if (w) add(p[0], w[0], w[1]); });
      });
    });
    // 和声出现的段落：这一段没有单独设叠唱时，写一个“layered vocals”
    var hs = R.fields.harmonySections;
    hs.parts.filter(function (x) { return x.written; }).forEach(function (x) {
      var has = (out[x.value] || []).some(function (w) { return /vocal|harmon|response/.test(w[0]); });
      if (!has) add(x.value, 'layered vocals', '叠唱 / 和声');
    });
    var H = {};
    Object.keys(out).forEach(function (part) {
      var keep = [], used = 0;
      out[part].forEach(function (w) { if (used + w[0].length + 2 <= LYRIC_CHARS + 2) { used += w[0].length + 2; keep.push(w); } });
      if (keep.length) H[part] = { en: keep.map(function (w) { return w[0]; }).join(', '), zh: keep.map(function (w) { return w[1]; }).join('、') };
    });
    return H;
  }

  // ---------- 6. 矛盾提示（只提示，不拦） ----------

  var CLASH = [
    ['whisper', 'belt', '耳语和强声 belting'], ['whisper', 'scream', '耳语和嘶吼'], ['soft', 'scream', '轻声吟唱和嘶吼'], ['soft', 'belt', '轻声吟唱和强声 belting']
  ];
  var TEXTURE_CLASH = [['thick', 'thin', '厚重和纤细'], ['clear', 'husky', '清澈和沙哑'], ['clear', 'gritty', '清澈和颗粒感'], ['silky', 'gritty', '丝滑和颗粒感'], ['silky', 'husky', '丝滑和沙哑'], ['clear', 'grainy', '清澈和砂感']];

  function warningsOf(R, ctx) {
    var W = [], F = R.fields, noteZh = (ctx && ctx.noteZh) || String;
    function warn(ids, zh) { W.push({ fields: ids, zh: zh }); }
    function v(id) { return F[id].value; }
    function has(id, x) { return v(id).indexOf(x) >= 0; }
    // 同一段里的唱法：全曲、主歌、副歌各看各的（主歌耳语、副歌强声不矛盾，这正是段落差异要写的）
    [['delivery', 'power', '全曲'], ['verse.delivery', 'verse.power', '主歌'], ['chorus.delivery', 'chorus.power', '副歌']].forEach(function (s) {
      CLASH.forEach(function (c) {
        if (has(s[0], c[0]) && has(s[0], c[1])) warn([s[0]], s[2] + '的唱法里同时选了' + c[2] + '：同一段里很难兼得。想一段轻、一段强，用「段落差异」把主歌和副歌分开设。');
      });
      var p = v(s[1]);
      if (p === 'soft' && (has(s[0], 'belt') || has(s[0], 'scream'))) warn([s[0], s[1]], s[2] + '的力度选了轻柔，唱法里却有' + (has(s[0], 'belt') ? '强声 belting' : '嘶吼') + '。');
      if (p === 'strong' && has(s[0], 'whisper')) warn([s[0], s[1]], s[2] + '的力度选了强劲，唱法里却有耳语。');
    });
    TEXTURE_CLASH.forEach(function (c) { if (has('texture', c[0]) && has('texture', c[1])) warn(['texture'], '音色质地里同时选了' + c[2] + '：两头往相反的方向拉，生成结果多半只听得出一头。'); });
    if (v('breathiness') === 'none' && (has('delivery', 'whisper') || has('texture', 'airy'))) warn(['breathiness'], '气声程度是“无”，却选了' + (has('delivery', 'whisper') ? '耳语' : '空灵') + '：这两样都靠气声。');
    if (v('breathiness') === 'heavy' && has('texture', 'clear')) warn(['breathiness', 'texture'], '很重的气声和清澈的音色放在一起，生成时多半只留一样。');
    if (v('tuning') === 'hard' && (v('vibrato') === 'clear' || v('vibrato') === 'wide')) warn(['tuning', 'vibrato'], '明显的 Auto-Tune 会把颤音拉平：和' + valueZh(BY_ID.vibrato, v('vibrato')) + '颤音一起写会互相抵消。');
    if (v('reverb') === 'dry' && v('mic') === 'far') warn(['reverb', 'mic'], '麦克风距离选了远，混响却是干：远距离收音自然带着房间声。');
    if ((v('reverb') === 'hall' || v('reverb') === 'long') && v('mic') === 'close') warn(['reverb', 'mic'], '贴耳的近距离收音配' + (v('reverb') === 'long' ? '长尾' : '大厅') + '混响：做得到（干声贴脸、混响另送），但提示词里两样一起写，常被读成“离得远”。');
    if (v('dynRange') === 'restrained' && v('contrast') === 'lift') warn(['dynRange', 'contrast'], '动态范围选了克制，段落对比却是主歌收、副歌放。');
    if (v('dynRange') === 'explosive' && v('contrast') === 'even') warn(['dynRange', 'contrast'], '动态范围选了爆发式副歌，段落对比却是全曲一致。');
    if (has('emotion', 'cool') && has('emotion', 'passionate')) warn(['emotion'], '情绪里同时选了克制冷静和热情奔放。');
    if (has('emotion', 'intimate') && has('emotion', 'stage')) warn(['emotion'], '情绪里同时选了亲近私语和舞台感：一个往里收、一个往外放。');
    if (v('width') === 'centered' && v('stack').length) warn(['width', 'stack'], '叠唱宽度是居中单轨，却选了叠法（' + valueZh(BY_ID.stack, v('stack')) + '）。');
    if (v('delay') === 'none' && v('reverb') === 'dry' && has('texture', 'airy')) warn(['texture', 'reverb'], '空灵的音色通常靠混响或延迟撑出来，这里两样都是干的。');
    // 声部和男女、声部和量到的音域
    // 声部和男声 / 女声对不上的选择在 resolve 里就不生效了，这里只看声部和音域
    var vt = v('voiceType');
    var lo = v('lowNote'), hi = v('highNote'), sp = TYPE_SPAN[vt];
    if (sp && lo != null && hi != null && (lo < sp[0] - 2 || hi > sp[1] + 2)) {
      warn(['voiceType', 'lowNote', 'highNote'], '音域 ' + noteZh(lo) + '–' + noteZh(hi) + ' 超出了' + valueZh(BY_ID.voiceType, vt) + '通常的 ' + noteZh(sp[0]) + '–' + noteZh(sp[1]) + '。');
    }
    if (lo != null && hi != null && lo >= hi) warn(['lowNote', 'highNote'], '最低音不低于最高音：音域这一条不写。');
    var cl = v('coreLow'), ch = v('coreHigh');
    if (cl != null && ch != null && cl >= ch) warn(['coreLow', 'coreHigh'], '核心音区的下沿不低于上沿：核心音区不写。');
    else if (lo != null && hi != null && ((cl != null && (cl < lo || cl > hi)) || (ch != null && (ch < lo || ch > hi)))) warn(['coreLow', 'coreHigh'], '核心音区落在了最低音 / 最高音之外。');
    // 你改掉了一条置信度高的测量：照你选的写，这里说一声
    FIELDS.forEach(function (f) {
      var r = F[f.id], a = r.auto;
      if (f.type === 'multi' || f.type === 'note' || !r.overrides || !a || a.level !== 'high' || r.value == null) return;
      warn([f.id], f.label + '：自动测量是「' + valueZh(f, a.value) + '」（置信度高），你改成了「' + valueZh(f, r.value) + '」。按你选的写；那条测量留在依据表里。');
    });
    return W;
  }

  // ---------- 7. 预设 ----------

  /**
   * 把这份画像存成预设：只存类目取值（你选的，和置信度到中等的自动测量），不存音高、测量值和任何音频特征。
   * 套用到另一首歌时，音域仍然按那首歌自己的测量。
   */
  function toPreset(name, R) {
    var traits = {};
    FIELDS.forEach(function (f) {
      if (f.type === 'note') return;
      var r = R.fields[f.id];
      if (f.type === 'multi') {
        var ids = r.parts.filter(function (p) { return p.origin !== 'auto' || p.auto.level !== 'low'; }).map(function (p) { return p.value; });
        if (ids.length) traits[f.id] = ids;
      } else if (r.value != null && (r.origin !== 'auto' || r.auto.level !== 'low')) traits[f.id] = r.value;
    });
    return cleanPreset({ name: name, vocal: R.vocal === 'male' || R.vocal === 'female' || R.vocal === 'duet' ? R.vocal : R.gender || '', traits: traits });
  }
  /** 预设只认：名字、男声 / 女声 / 对唱、类目取值。别的键（包括音高）一律丢掉 */
  function cleanPreset(p) {
    if (!p || typeof p !== 'object') return null;
    var name = typeof p.name === 'string' ? p.name.replace(/\s+/g, ' ').trim().slice(0, 30) : '';
    var traits = clean(p.traits);
    NOTE_FIELDS.forEach(function (k) { delete traits[k]; });
    Object.keys(traits).forEach(function (k) { if (traits[k] === '' || (Array.isArray(traits[k]) && !traits[k].length)) delete traits[k]; });
    if (!name || !Object.keys(traits).length) return null;
    return { name: name, vocal: p.vocal === 'male' || p.vocal === 'female' || p.vocal === 'duet' ? p.vocal : '', traits: traits };
  }
  /** 套用预设：预设里的项目成为你的选择；预设没提到的项目回到自动测量 */
  function applyPreset(p) {
    var c = cleanPreset(p);
    return c ? clean(c.traits) : {};
  }
  /** 把一个预设放进列表：同名的换掉，新的排最前，最多留 limit 个。返回 {list, replaced} */
  function addPreset(list, p, limit) {
    var c = cleanPreset(p), old = (Array.isArray(list) ? list : []).map(cleanPreset).filter(Boolean);
    if (!c) return { list: old, replaced: false, saved: false };
    var rest = old.filter(function (x) { return x.name !== c.name; });
    return { list: [c].concat(rest).slice(0, limit || 24), replaced: rest.length < old.length, saved: true };
  }
  /** 预设的名字建议：头两个质地 + 声部（“温暖清澈男高音”） */
  function suggestName(R) {
    var F = R.fields, tx = F.texture.value.slice(0, 2).map(function (id) { return choiceOf(BY_ID.texture, id).zh; }).join('');
    // 名字只用会存进预设的内容：置信度低的自动声部不进预设，也就不进名字
    var tv = F.voiceType, vt = tv.value && (tv.origin !== 'auto' || tv.auto.level !== 'low') ? choiceOf(BY_ID.voiceType, tv.value).zh : '';
    var who = vt || (R.vocal === 'male' || R.gender === 'male' ? '男声' : R.vocal === 'female' || R.gender === 'female' ? '女声' : R.vocal === 'duet' ? '男女对唱' : '人声');
    return (tx + who).slice(0, 30);
  }
  /** 预设的一句话摘要（列表上用） */
  function presetSummary(p) {
    var c = cleanPreset(p);
    if (!c) return '';
    return Object.keys(c.traits).map(function (id) { return shortText(BY_ID[id], c.traits[id]); }).filter(Boolean).slice(0, 6).join(' · ');
  }

  // ---------- 8. 给界面的数据 ----------

  /**
   * 界面照这份数据画：类目 → 项目（控件类型、选项、现在的取值、来源、置信度、数值说明）。
   * noteName(midi) 是这首歌的音名拼法
   */
  function view(R, noteName) {
    var nm = noteName || String, counts = { auto: 0, user: 0 };
    var cats = SCHEMA.filter(function (c) { return !c.rapOnly || R.rap; }).map(function (c) {
      return {
        id: c.id, label: c.label, hint: c.hint, fields: c.fields.map(function (f) {
          var r = R.fields[f.id], a = r.auto, o = {
            id: f.id, label: f.label, type: f.type, control: f.type === 'note' ? 'note' : f.control || (f.type === 'level' ? 'steps' : 'chips'), part: f.part || null, base: f.base || null,
            choices: f.choices ? (f.id === 'voiceType' ? voiceTypes(R.voiceGender) : f.choices).map(function (x) { return { id: x.id, zh: x.zh }; }) : null,
            value: r.value, origin: r.origin, written: r.written, measurable: !!f.measurable, auto: null, core: f.core != null ? f.core : null
          };
          if (f.type === 'multi') {
            if (a) o.auto = a.parts.map(function (p) { return { value: p.value, zh: choiceOf(f, p.value).zh, confidence: p.confidence, level: p.level, levelZh: LEVEL_ZH[p.level], plain: !!p.plain, text: p.text, sourceZh: SOURCE_ZH[p.source] }; });
          } else if (a) {
            o.auto = { value: a.value, zh: f.type === 'note' ? nm(a.value) : valueZh(f, a.value), confidence: a.confidence, level: a.level, levelZh: LEVEL_ZH[a.level], plain: !!a.plain, text: a.text, sourceZh: SOURCE_ZH[a.source] };
          }
          if (r.origin === 'auto') counts.auto++;
          else if (r.origin !== 'none') counts.user++;
          o.status = statusOf(f, r, o.auto, R.measured);
          o.summary = f.type === 'note' ? (r.value == null ? '' : nm(r.value)) : shortText(f, r.value);
          return o;
        })
      };
    });
    var notes = [];
    for (var m = NOTE_MIN; m <= NOTE_MAX; m++) notes.push({ midi: m, name: nm(m) });
    return {
      categories: cats, counts: counts, rap: R.rap, duet: R.vocal === 'duet', notes: notes, warnings: R.warnings.map(function (w) { return { fields: w.fields, zh: w.zh }; }),
      rows: R.entries.map(function (e) {
        return { id: e.id, cat: e.catLabel, label: e.label, value: e.valueZh, en: e.phrase ? e.phrase.en : '', zh: e.phrase ? e.phrase.zh : '', origin: e.origin, user: e.user, written: e.written, plain: e.plain, core: e.isCore,
          confidence: e.confidence, level: levelOf(e.confidence), detail: e.detail };
      }),
      suggestedName: suggestName(R)
    };
  }
  /** 项目下面那一行小字：来源 · 置信度 · 数值 */
  function statusOf(f, r, a, measured) {
    if (r.origin === 'none') return !f.measurable ? '未指定' : measured ? '未指定（这首歌上没有量到明显的特征）' : '未指定（没有分出人声轨，这一项量不了）';
    if (f.type === 'multi') {
      if (r.origin === 'auto') return a.map(function (p) { return p.zh + '：自动测量 · 置信度' + p.levelZh + ' ' + n2(p.confidence) + ' · ' + p.text + (p.plain ? ' · 常见范围，不写进提示词' : p.level === 'low' ? ' · 置信度低，点「确认」才写进提示词' : ''); }).join('；');
      if (r.origin === 'cleared') return '你清空了（自动测量是「' + a.map(function (p) { return p.zh; }).join('、') + '」）';
      return (r.origin === 'confirmed' ? '你确认了自动测量' : '你选的') + (a && r.origin === 'user' ? '（自动测量是「' + a.map(function (p) { return p.zh; }).join('、') + '」）' : '');
    }
    if (r.origin === 'auto') return '自动测量 · 置信度' + a.levelZh + ' ' + n2(a.confidence) + ' · ' + a.text + (a.plain ? ' · 不写进提示词，点「确认」才写' : a.level === 'low' ? ' · 置信度低，点「确认」才写进提示词' : '');
    if (r.origin === 'cleared') return '你清空了（自动测量是「' + a.zh + '」）';
    if (r.origin === 'confirmed') return '你确认了自动测量（' + a.text + '）';
    return '你选的' + (a ? '（自动测量是「' + a.zh + '」，置信度' + a.levelZh + ' ' + n2(a.confidence) + '）' : '');
  }

  var api = {
    SCHEMA: SCHEMA, FIELDS: FIELDS, BY_ID: BY_ID, NOTE_FIELDS: NOTE_FIELDS, NOTE_MIN: NOTE_MIN, NOTE_MAX: NOTE_MAX, BUDGET: BUDGET, CORE_CHARS: CORE_CHARS,
    clean: clean, migrate: migrate, isEmpty: isEmpty, auto: auto, resolve: resolve, pick: pick, phraseOf: phraseOf, view: view, lyricHints: lyricHints, voiceGender: voiceGender,
    toPreset: toPreset, cleanPreset: cleanPreset, addPreset: addPreset, valueZh: function (id, v) { return BY_ID[id] ? valueZh(BY_ID[id], v) : ''; }, applyPreset: applyPreset, suggestName: suggestName, presetSummary: presetSummary, levelOf: levelOf
  };
  T.vocalprofile = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
