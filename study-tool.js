/*!
 * 学习计时 · Study Timer v5.2.1
 * 悬浮按钮 + 正计时 / 番茄循环 / 节拍器 + 记录表
 *
 * 三个模块，各自独立又互相联动：
 *  - 正计时（从 0 累加，结束入账）与番茄循环（专注 ↔ 休息）互斥：启动一个会自动暂停另一个，进度不丢；
 *  - 节拍器可与任意计时叠加运行，番茄在后台照样到点提示；
 *  - 悬浮按钮中央：运行中的计时优先显示时间，其次节拍器 BPM，最后才是图标；
 *    节拍器运行时每拍外圈脉冲（重拍更强），与计时文字同时呈现。
 *
 * 单文件、零依赖、Shadow DOM 隔离：<script src=".../study-tool.js"></script>
 * 地址固定即可：加载后去镜像自检版本，有新版就原地接管，<script src> 永远不用改。
 * 图标取自 Lucide（MIT）。节拍器调度：25ms 轮询 + AudioContext.currentTime 预排 120ms（抗漂移）。
 * 拍号：分子 1–16、分母 2/4/8/16。乐理上分母是「以几分音符为一拍」，只能是 2 的幂，
 *       现代记谱常用二分 / 四分 / 八分 / 十六分（全音符作一拍只存在于古代有量记谱，不作选项）。
 *       BPM 以分母音符为单位；不注册任何全局键盘快捷键。
 * 切分：每拍一套节奏型（等分 / 附点 / 切分 / 连音），按钮直接画五线谱符号，逐拍重复。
 * 节拍器音色：数字（纯正弦短音）/ 拟真（木质共鸣体 + 带通噪声敲击头）。
 */
(function () {
  'use strict';

  var VERSION = '5.2.1';
  var KEY = 'wbStudyTimer.v4';
  var SEC = 1000;
  var MIN = 60000;
  var MIN_LOG = MIN;                  /* 不足 1 分钟不入账 */

  /* ---------------------------------------------------------- 同址自更新 */
  /* 页面加载后偷偷拉一份自己的最新文件；版本不同就销毁旧实例、原地接管。
     这样 <script src> 永远不用改（也就没有 ?v= 的事）。 */

  var SELFSRC = (function () {
    var el = document.currentScript;
    return (el && el.src) || '';
  })();
  if (!SELFSRC) SELFSRC = window.__studyTimerSrc || '';
  else if (!/[?&]_st=\d+/.test(SELFSRC)) window.__studyTimerSrc = SELFSRC;

  var IS_PROBE = /[?&]_st=\d+/.test(SELFSRC);   /* 探针副本：只负责比对，不再往下探 */

  /* 更新源：云端镜像没有强缓存，永远是刚刚部署的那份。
     从 jsDelivr 等带缓存的分发点加载时，靠它把版本顶上来。 */
  var MIRROR = 'https://study-tool-06309.app.workbuddy.host/study-tool.js?sharecode=D5FNCE567N';

  function onMirror(src) { return !!src && src.indexOf('//study-tool-06309.app.workbuddy.host/') > -1; }

  function vparts(v) {
    return String(v || '').split('.').map(function (n) { return parseInt(n, 10) || 0; });
  }

  function isNewer(a, b) {
    var x = vparts(a), y = vparts(b), n = Math.max(x.length, y.length);
    for (var i = 0; i < n; i++) {
      var p = x[i] || 0, q = y[i] || 0;
      if (p !== q) return p > q;
    }
    return false;
  }

  /* ---------------------------------------------------------- 常量 / 状态 */

  var CFG0 = {
    focus: 25, brk: 5, longOn: false, long: 15, every: 4,
    sound: true, dark: null,
    vol: 70,                          /* 全局音量 0–100（1.5 次幂映射到 0–3.0 增益 + 限幅） */
    fabSize: 56,                      /* 悬浮按钮直径 px：小 48 / 中 56 / 大 66 */
    bpm: 96, num: 4, den: 4, cut: 'q',/* 节拍器：速度 / 分子 / 分母 / 每拍切分型 */
    mtSound: 'digital'                /* 节拍器音色：digital 数字 / real 拟真 */
  };
  var LIMITS = {
    focus: [1, 120], brk: [1, 120], long: [1, 60], every: [2, 8],
    bpm: [40, 240], vol: [0, 100], num: [1, 16]
  };
  var FAB_SIZES = [48, 56, 66];
  var FAB_OLD = { 40: 48, 46: 56, 54: 66 };
  var DENS = [2, 4, 8, 16];

  /* 拍号重音：复合拍子（x/8 且分子为 >=6 的 3 的倍数：6/8、9/8、12/8…）每 3 拍一组，
     第 1 拍重音（1）、组头次重音（0.82）、其余弱拍（0.58）；其余按单拍子，仅第 1 拍重音。 */
  function buildAccents(num, den) {
    var acc = [], compound = den >= 8 && num >= 6 && num % 3 === 0;
    for (var i = 0; i < num; i++) {
      acc.push(i === 0 ? 1 : (compound && i % 3 === 0 ? 0.82 : 0.58));
    }
    return acc;
  }
  var METER_CACHE = {};
  function getMeter(num, den) {
    num = clamp(Math.round(+num || 4), 1, 16);
    den = DENS.indexOf(+den) > -1 ? +den : 4;
    var k = num + '/' + den;
    if (!METER_CACHE[k]) METER_CACHE[k] = { num: num, den: den, label: k, accents: buildAccents(num, den) };
    return METER_CACHE[k];
  }

  /* 切分型：把一拍（分母音符）分成若干份；parts 是每份占一拍的比例，onsets 由它累加得出。
     覆盖等分（2/3/4/5）、附点长短、切分（16-8-16）与不规则组合（8+16+16）。 */
  var CUTS = [
    { id: 'q',    parts: [1] },
    { id: 'e',    parts: [0.5, 0.5] },
    { id: 't',    parts: [1 / 3, 1 / 3, 1 / 3], num: '3' },
    { id: 's',    parts: [0.25, 0.25, 0.25, 0.25] },
    { id: 'd16',  parts: [0.75, 0.25] },
    { id: '16d',  parts: [0.25, 0.75] },
    { id: 'e16',  parts: [0.5, 0.25, 0.25] },
    { id: '16e',  parts: [0.25, 0.25, 0.5] },
    { id: 'sync', parts: [0.25, 0.5, 0.25] },
    { id: 'five', parts: [0.2, 0.2, 0.2, 0.2, 0.2], num: '5' }
  ];
  var CUT_MAP = {};
  CUTS.forEach(function (c) {
    var acc = 0;
    c.onsets = c.parts.map(function (p) { var at = acc; acc += p; return at; });
    CUT_MAP[c.id] = c;
  });
  var SUB_OLD = { 1: 'q', 2: 'e', 3: 't', 4: 's' };
  var CUT_OLD = { dot: 'd16', dot2: '16d' };
  var CUT_TIP = {
    q: '四分', e: '八分 x 2', t: '三连音', s: '十六分 x 4',
    d16: '附点八分 + 十六分', '16d': '十六分 + 附点八分',
    e16: '八分 + 两个十六分', '16e': '两个十六分 + 八分',
    sync: '十六分 + 八分 + 十六分', five: '五连音'
  };
  function cutOf(id) { return CUT_MAP[id] || CUT_MAP.q; }

  /* 节奏符号：把一拍切分画成五线谱记谱（符头 / 符干 / 符杠 / 附点 / 连音数字）。
     纯 SVG、随 currentColor 着色，不依赖字体里的音乐符号。 */
  function rhythmSVG(parts, opt) {
    opt = opt || {};
    var W = 56, H = 30, L = 8, span = W - L - 6;
    var yHead = 24.4, rx = 3.15, ry = 2.35;
    var n = parts.length, x = [], i, acc = 0;
    for (i = 0; i < n; i++) { x.push(L + acc * span); acc += parts[i]; }
    var top = 7.2, stemTop = n > 1 ? top : 5.4;
    var xs = [];
    var out = '<svg class="rn" viewBox="0 0 ' + W + ' ' + H + '" aria-hidden="true">';
    for (i = 0; i < n; i++) {
      var px = +x[i].toFixed(2), sx = +(px + rx - 0.15).toFixed(2);
      xs.push(sx);
      out += '<ellipse cx="' + px + '" cy="' + yHead + '" rx="' + rx + '" ry="' + ry +
        '" transform="rotate(-20 ' + px + ' ' + yHead + ')"/>';
      out += '<path d="M' + sx + ' ' + (yHead - 0.4) + 'V' + stemTop + '"/>';
      if (parts[i] >= 0.74) out += '<circle cx="' + (px + 5.5).toFixed(2) + '" cy="' + (yHead - 0.6) + '" r="1.15"/>';
    }
    if (n > 1) {
      var x0 = xs[0], x1 = xs[n - 1];
      out += '<rect x="' + x0 + '" y="' + top + '" width="' + (x1 - x0 + 1.45).toFixed(2) + '" height="2.05" rx="1.02"/>';
      var groups = [], cur = null;
      for (i = 0; i < n; i++) {
        if (parts[i] <= 0.26) { if (!cur) { cur = []; groups.push(cur); } cur.push(i); } else cur = null;
      }
      for (var g = 0; g < groups.length; g++) {
        var grp = groups[g];
        if (grp.length >= 2) {
          var a = xs[grp[0]], b = xs[grp[grp.length - 1]];
          out += '<rect x="' + a + '" y="' + (top + 3.7) + '" width="' + (b - a + 1.45).toFixed(2) + '" height="1.95" rx="0.97"/>';
        } else {
          i = grp[0];
          var sx0 = i === n - 1 ? xs[i] - 4.9 : xs[i];
          out += '<rect x="' + sx0.toFixed(2) + '" y="' + (top + 3.7) + '" width="6.05" height="1.95" rx="0.97"/>';
        }
      }
      if (opt.num) {
        out += '<text x="' + ((x0 + x1) / 2).toFixed(2) + '" y="5.4" text-anchor="middle" font-size="6.4" font-weight="600">' + opt.num + '</text>';
      }
    }
    return out + '</svg>';
  }

  /* BPM 单位音符：按分母画全 / 二分 / 四分 / 八分 / 十六分音符 */
  function unitNoteSVG(den) {
    var hollow = den <= 2;
    var flags = den === 8 ? 1 : (den === 16 ? 2 : 0);
    var out = '<svg class="unote" viewBox="0 0 16 24" aria-hidden="true">';
    out += '<ellipse cx="6.2" cy="18.6" rx="3.7" ry="2.7" transform="rotate(-20 6.2 18.6)"' +
      (hollow ? ' fill="none" stroke="currentColor" stroke-width="1.5"' : ' fill="currentColor"') + '/>';
    if (den >= 2) {
      out += '<path d="M9.3 18V3.6" stroke="currentColor" stroke-width="1.5" fill="none"/>';
      for (var i = 0; i < flags; i++) {
        var y = 3.6 + i * 4.3;
        out += '<path d="M9.3 ' + y + 'c3.1 1.4 3.9 4.2 2.6 7.1" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round"/>';
      }
    }
    return out + '</svg>';
  }

  function fill(t, s) {
    for (var k in s) if (Object.prototype.hasOwnProperty.call(s, k)) t[k] = s[k];
    return t;
  }
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  var S = {
    cfg: fill({}, CFG0),
    mode: 'cycle',                    /* 界面当前展示：up | cycle | metro */
    up: { run: false, elapsed: 0, startAt: 0 },
    cy: { run: false, phase: 'focus', remain: CFG0.focus * MIN, endAt: 0, round: 1 },
    mt: { run: false },               /* 节拍器运行态；节拍由音频时钟驱动 */
    label: '',
    recs: [],                         /* [{ t, name, focus }] 单位秒，只记专注 */
    ui: { x: null, y: null, view: 'timer' }
  };

  var overdue = false;

  /* ---------------------------------------------------------- 存取 */

  function sanitize() {
    var c = S.cfg;
    for (var k in LIMITS) {
      if (!Object.prototype.hasOwnProperty.call(LIMITS, k)) continue;
      c[k] = clamp(Math.round(+c[k] || CFG0[k]), LIMITS[k][0], LIMITS[k][1]);
    }
    if (DENS.indexOf(+c.den) < 0) c.den = (+c.den === 1 ? 2 : CFG0.den); else c.den = +c.den;
    if (!CUT_MAP[c.cut]) c.cut = CUT_OLD[c.cut] || CFG0.cut;
    if (c.mtSound !== 'real') c.mtSound = 'digital';
    delete c.beats;
    if (FAB_SIZES.indexOf(c.fabSize) < 0) {
      var mapped = FAB_OLD[c.fabSize];
      c.fabSize = mapped && FAB_SIZES.indexOf(mapped) > -1 ? mapped : CFG0.fabSize;
    }
    if (c.dark !== null) c.dark = !!c.dark;
    c.longOn = !!c.longOn;
    c.sound = !!c.sound;
  }

  /* 折叠暂停：只改状态，不碰 DOM / 存储（load 阶段也能安全调用） */
  function foldPause(name) {
    if (name === 'up') {
      if (S.up.run) {
        S.up.elapsed += Date.now() - S.up.startAt;
        S.up.startAt = 0;
        S.up.run = false;
      }
    } else if (S.cy.run) {
      S.cy.remain = Math.max(0, S.cy.endAt - Date.now());
      S.cy.endAt = 0;
      S.cy.run = false;
    }
  }

  function normalizeRuntime() {
    if (!S.cfg.longOn && S.cy.phase === 'long') S.cy.phase = 'brk';
    if (S.cy.remain <= 0 && !S.cy.run) S.cy.remain = cyTotal();
    if (S.up.run && !S.up.startAt) S.up.run = false;
    if (S.cy.run) {
      if (!S.cy.endAt) S.cy.run = false;
      else if (Date.now() >= S.cy.endAt) { S.cy.remain = 0; overdue = true; }
      else S.cy.remain = S.cy.endAt - Date.now();
    }
    /* 计时互斥：旧数据可能两个都在跑，只保留当前界面那个 */
    if (S.up.run && S.cy.run) foldPause(S.mode === 'up' ? 'cycle' : 'up');
  }

  function load() {
    try {
      var raw = localStorage.getItem(KEY);
      if (!raw) return;
      var d = JSON.parse(raw);
      if (d.cfg && d.cfg.cut === undefined && d.cfg.sub !== undefined) {
        d.cfg.cut = SUB_OLD[+d.cfg.sub] || 'q';
      }
      if (d.cfg && d.cfg.beats !== undefined && d.cfg.num === undefined) {
        if (+d.cfg.beats === 6) { d.cfg.num = 6; d.cfg.den = 8; }
        else { d.cfg.num = clamp(+d.cfg.beats || 4, 1, 16); d.cfg.den = 4; }
      }
      if (d.cfg) {
        for (var k in CFG0) {
          if (!Object.prototype.hasOwnProperty.call(CFG0, k)) continue;
          if (d.cfg[k] === undefined) continue;
          if (d.cfg[k] === null && k !== 'dark') continue;
          S.cfg[k] = d.cfg[k];
        }
      }
      sanitize();
      if (d.mode === 'up' || d.mode === 'cycle' || d.mode === 'metro') S.mode = d.mode;
      if (typeof d.label === 'string') S.label = d.label;
      if (Array.isArray(d.recs)) S.recs = d.recs;
      if (d.ui) for (var u in S.ui) if (d.ui[u] !== undefined) S.ui[u] = d.ui[u];

      if (d.v >= 5) {
        if (d.up) {
          S.up.run = !!d.up.run;
          S.up.elapsed = Math.max(0, +d.up.elapsed || 0);
          S.up.startAt = +d.up.startAt || 0;
        }
        if (d.cy) {
          S.cy.run = !!d.cy.run;
          if (d.cy.phase === 'focus' || d.cy.phase === 'brk' || d.cy.phase === 'long') S.cy.phase = d.cy.phase;
          S.cy.remain = Math.max(0, +d.cy.remain || 0);
          S.cy.endAt = +d.cy.endAt || 0;
          S.cy.round = Math.max(1, +d.cy.round || 1);
        }
        if (d.mt) S.mt.run = !!d.mt.run;
      } else {
        /* v4 旧结构迁移：活动模式在顶层，另一个在 stash */
        var upSrc = d.mode === 'up' ? d : (d.stash && d.stash.up);
        var cySrc = d.mode === 'cycle' ? d : (d.stash && d.stash.cycle);
        if (upSrc) {
          S.up.run = !!upSrc.run;
          S.up.elapsed = Math.max(0, +upSrc.elapsed || 0);
          S.up.startAt = +upSrc.startAt || 0;
        }
        if (cySrc) {
          S.cy.run = !!cySrc.run;
          if (cySrc.phase === 'focus' || cySrc.phase === 'brk' || cySrc.phase === 'long') S.cy.phase = cySrc.phase;
          S.cy.remain = Math.max(0, +cySrc.remain || 0);
          S.cy.endAt = +cySrc.endAt || 0;
        }
        S.cy.round = Math.max(1, +d.round || 1);
      }
      normalizeRuntime();
    } catch (e) {}
  }

  var saveT = 0;

  function writeState() {
    try {
      localStorage.setItem(KEY, JSON.stringify({
        v: 5, cfg: S.cfg, mode: S.mode,
        up: S.up, cy: S.cy, mt: S.mt,
        label: S.label, recs: S.recs, ui: S.ui
      }));
    } catch (e) {}
  }

  function save() {
    clearTimeout(saveT);
    saveT = setTimeout(writeState, 180);
  }

  /* ---------------------------------------------------------- 时间 */

  function phaseMin() {
    if (S.cy.phase === 'brk') return S.cfg.brk;
    if (S.cy.phase === 'long') return S.cfg.long;
    return S.cfg.focus;
  }

  function cyTotal() { return Math.max(1, phaseMin()) * MIN; }

  function cyRemain() {
    return S.cy.run ? Math.max(0, S.cy.endAt - Date.now()) : S.cy.remain;
  }

  function upElapsed() {
    return S.up.elapsed + (S.up.run ? Date.now() - S.up.startAt : 0);
  }

  function fresh() { return S.cy.remain >= cyTotal() - 500; }

  function p2(n) { return (n < 10 ? '0' : '') + n; }

  function fmt(ms) {
    var s = Math.max(0, Math.round(ms / SEC));
    var h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
    return h ? h + ':' + p2(m) + ':' + p2(x) : p2(m) + ':' + p2(x);
  }

  function mins(sec) { return Math.max(1, Math.round(sec / 60)); }

  function dayKey(ts) {
    var d = new Date(ts);
    return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate();
  }

  function dayLabel(ts) {
    var t = new Date();
    t.setHours(0, 0, 0, 0);
    var d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    var diff = Math.round((t.getTime() - d.getTime()) / 86400000);
    if (diff === 0) return '今天';
    if (diff === 1) return '昨天';
    return (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日';
  }

  /* ---------------------------------------------------------- 样式 */

  var EASE = 'cubic-bezier(.16,1,.3,1)';

  var CSS = [
    '.wrap{position:fixed;inset:0;z-index:2147483647;pointer-events:none;',
    'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;',
    'font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased;}',
    '.wrap *{box-sizing:border-box;margin:0;padding:0;font:inherit;color:inherit;}',
    '.wrap [hidden]{display:none!important;}',
    '.wrap button{background:none;border:0;cursor:pointer;}',
    '.wrap ul{list-style:none;}',

    '.wrap{--bg:rgba(255,255,255,.94);--solid:#fff;--fg:#17171b;--sub:#8d8d95;--line:rgba(20,20,25,.09);',
    '--field:rgba(20,20,25,.05);--field2:rgba(20,20,25,.1);--accent:#e2604d;--soft:rgba(226,96,77,.13);',
    '--fab-bg:#ffffff;--fab-fg:#17171b;--fab-line:rgba(20,20,25,.32);--fab-dot:rgba(20,20,25,.2);',
    '--fab-rim:rgba(20,20,25,.14);',
    '--shadow:0 20px 54px -16px rgba(19,19,26,.26),0 2px 8px rgba(19,19,26,.06);}',
    '.wrap[data-theme=dark]{--bg:rgba(24,24,27,.95);--solid:#1b1b1f;--fg:#f1f1f4;--sub:#86868f;',
    '--line:rgba(255,255,255,.1);--field:rgba(255,255,255,.07);--field2:rgba(255,255,255,.14);',
    '--accent:#ef6d59;--soft:rgba(239,109,89,.17);',
    '--fab-bg:#202024;--fab-fg:#f4f4f7;--fab-line:rgba(255,255,255,.30);--fab-dot:rgba(255,255,255,.24);',
    '--fab-rim:rgba(0,0,0,.5);',
    '--shadow:0 22px 58px -14px rgba(0,0,0,.62),0 2px 8px rgba(0,0,0,.35);}',

    /* 悬浮按钮：不透明实底 + 明确描边，保证浅色页面/浅色主题下也有对比 */
    '.wrap .fab{position:fixed;width:var(--fab-size,56px);height:var(--fab-size,56px);border-radius:50%;display:grid;place-items:center;',
    'background:var(--fab-bg);color:var(--fab-fg);border:1.5px solid var(--fab-line);',
    /* 外圈一道对比环：浅色页面白底、深色页面黑底都能把按钮“抠”出来 */
    'box-shadow:0 0 0 1px var(--fab-rim),0 8px 22px -8px rgba(16,16,22,.34),0 1px 3px rgba(16,16,22,.14);',
    'pointer-events:auto;touch-action:none;cursor:grab;user-select:none;-webkit-user-select:none;',
    'transition:transform .18s ' + EASE + ';}',
    '.fab:hover{transform:scale(1.05);}',
    '.fab:active{transform:scale(.94);}',
    '.fab .ringwrap{position:absolute;inset:0;width:100%;height:100%;transform:rotate(-90deg);overflow:visible;',
    'transition:opacity .25s;}',
    '.fab[data-ring="0"] .ringwrap{opacity:0;}',
    '.fab .track{fill:none;stroke:var(--fab-dot);stroke-width:2.5;}',
    '.fab .arc{fill:none;stroke:var(--accent);stroke-width:2.5;stroke-linecap:round;',
    'transition:stroke-dashoffset .35s linear,opacity .25s;}',
    '.fab .glyph{width:calc(var(--fab-size,56px) * .456);height:calc(var(--fab-size,56px) * .456);fill:none;',
    'stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;position:relative;',
    'transition:color .2s,opacity .2s;}',
    '.fab .g-metro{display:none;}',
    '.fab .t{display:none;font-size:calc(var(--fab-size,56px) * .206);font-weight:500;letter-spacing:.01em;',
    'font-variant-numeric:tabular-nums;color:var(--accent);position:relative;}',
    '.fab.show-t .glyph{display:none;}',
    '.fab.show-t .t{display:block;}',
    '.wrap[data-mode=metro] .fab .g-timer{display:none;}',
    '.wrap[data-mode=metro] .fab .g-metro{display:block;}',
    '.wrap[data-mode=metro] .fab.show-t .g-metro{display:none;}',
    '.fab[data-run="1"]::after{content:"";position:absolute;inset:-3px;border-radius:50%;',
    'border:1.5px solid var(--accent);opacity:0;animation:halo 2.6s ease-out infinite;}',
    '@keyframes halo{0%{transform:scale(.92);opacity:.45}70%{transform:scale(1.22);opacity:0}100%{opacity:0}}',
    /* 节拍脉冲：独立元素，不和投影/光晕打架（重拍更亮更大） */
    '.fab .pulse{position:absolute;inset:-2px;border-radius:50%;border:1.5px solid var(--accent);opacity:0;pointer-events:none;}',
    '.fab.beat-a .pulse{animation:beatA .3s ease-out;}',
    '.fab.beat-b .pulse{animation:beatB .24s ease-out;}',
    '@keyframes beatA{0%{transform:scale(1);opacity:.8;border-width:2px}100%{transform:scale(1.52);opacity:0}}',
    '@keyframes beatB{0%{transform:scale(1);opacity:.55}100%{transform:scale(1.34);opacity:0}}',

    /* 面板 */
    '.panel{position:fixed;width:284px;max-width:calc(100vw - 24px);max-height:calc(100vh - 24px);',
    'display:flex;flex-direction:column;background:var(--bg);color:var(--fg);',
    'border:1px solid var(--line);border-radius:18px;box-shadow:var(--shadow);overflow:hidden;',
    '-webkit-backdrop-filter:blur(22px) saturate(1.5);backdrop-filter:blur(22px) saturate(1.5);',
    'pointer-events:none;opacity:0;transform:translateY(10px) scale(.97);',
    'transition:opacity .26s ' + EASE + ',transform .26s ' + EASE + ';}',
    '.panel[data-open="1"]{opacity:1;transform:none;pointer-events:auto;}',
    /* 不支持毛玻璃的浏览器（多数安卓 WebView）：改全不透明，避免面板透出底下的字 */
    '@supports not ((-webkit-backdrop-filter:blur(4px)) or (backdrop-filter:blur(4px))){',
    '.panel{background:var(--solid);}',
    '}',
    '.panel[data-open="0"]{transition-duration:.16s;transition-timing-function:cubic-bezier(.4,0,1,1);}',

    '.head{flex:none;display:flex;align-items:center;justify-content:space-between;padding:12px 12px 4px;}',
    '.brand{display:flex;align-items:center;gap:7px;font-size:12.5px;font-weight:600;letter-spacing:.02em;}',
    '.brand i{width:5px;height:5px;border-radius:50%;background:var(--accent);display:block;',
    'transition:background .2s;}',
    '.brand i.pulse{animation:dot 1.6s ease-in-out infinite;}',
    '@keyframes dot{0%,100%{opacity:1}50%{opacity:.25}}',
    '.acts{display:flex;align-items:center;gap:1px;}',
    '.iconbtn{width:26px;height:26px;border-radius:8px;display:grid;place-items:center;color:var(--sub);',
    'transition:background .15s,color .15s;}',
    '.iconbtn:hover{background:var(--field);color:var(--fg);}',
    '.iconbtn:active{transform:scale(.94);}',
    '.iconbtn.is-on{background:var(--soft);color:var(--accent);}',
    '.iconbtn svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.7;',
    'stroke-linecap:round;stroke-linejoin:round;}',

    /* 固定高度的内容区：三个视图共用，杜绝切换时面板跳动 */
    '.body{flex:0 1 auto;min-height:0;height:428px;overflow-y:auto;overscroll-behavior:contain;padding:2px 12px 16px;}',
    '.body::-webkit-scrollbar{width:0;height:0;}',
    '.view{display:none;}',
    '.view.is-on{display:block;animation:viewIn .22s ' + EASE + ' both;}',
    '@keyframes viewIn{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:none}}',

    '.seg{display:flex;gap:2px;padding:3px;background:var(--field);border-radius:10px;}',
    '.seg button{flex:1;padding:6px 0;border-radius:8px;font-size:12.5px;color:var(--sub);text-align:center;',
    'transition:background .16s,color .16s;}',
    '.seg button:hover{color:var(--fg);}',
    '.seg button.is-on{background:var(--solid);color:var(--fg);font-weight:500;box-shadow:0 1px 3px rgba(19,19,26,.1);}',
    '.wrap[data-theme=dark] .seg button.is-on{background:var(--field2);box-shadow:none;}',

    '.stage{position:relative;width:156px;height:156px;margin:10px auto 0;}',
    '.mstage{margin-top:8px;}',
    '.stage svg{width:100%;height:100%;transform:rotate(-90deg);transition:opacity .25s;}',
    '.stage .track{fill:none;stroke:var(--field2);stroke-width:3;}',
    '.stage .arc{fill:none;stroke:var(--accent);stroke-width:3;stroke-linecap:round;',
    'transition:stroke-dashoffset .35s linear,stroke .3s;}',
    '.wrap[data-mode=up] .stage svg{opacity:0;}',
    '.wrap[data-phase=brk] .arc,.wrap[data-phase=long] .arc{stroke:var(--fg);opacity:.5;}',
    '.wrap[data-phase=brk] .fab .t,.wrap[data-phase=long] .fab .t{color:var(--sub);}',
    '.readout{position:absolute;inset:0;display:grid;place-content:center;justify-items:center;gap:4px;}',
    '.time{font-size:36px;font-weight:300;line-height:1.06;letter-spacing:.005em;',
    'font-variant-numeric:tabular-nums;font-feature-settings:"tnum";}',
    '.time.pop{animation:pop .42s ' + EASE + ';}',
    '@keyframes pop{0%{transform:scale(1)}35%{transform:scale(1.07)}100%{transform:scale(1)}}',
    '.st{display:flex;align-items:center;gap:5px;font-size:11px;color:var(--sub);letter-spacing:.05em;}',
    '.st i{width:5px;height:5px;border-radius:50%;border:1px solid var(--sub);display:block;flex:none;',
    'transition:background .2s,border-color .2s;}',
    '.st.live i{background:var(--accent);border-color:var(--accent);animation:dot 1.6s ease-in-out infinite;}',
    '.wrap[data-phase=brk] .st.live i,.wrap[data-phase=long] .st.live i{background:var(--sub);border-color:var(--sub);}',
    '.st.rec{color:var(--accent);}',
    '.st.rec i{background:var(--accent);border-color:var(--accent);}',

    /* 节拍器舞台 */
    '.mstage .marc{fill:none;stroke:var(--accent);stroke-width:3;stroke-linecap:round;opacity:.85;}',
    '.bpmval{font-size:38px;}',
    '.mstage .badj{position:absolute;top:50%;width:30px;height:30px;margin-top:-15px;border-radius:50%;',
    'background:var(--field);color:var(--sub);font-size:16px;line-height:1;display:grid;place-items:center;',
    'transition:background .15s,color .15s,transform .1s;user-select:none;-webkit-user-select:none;touch-action:manipulation;}',
    '.mstage .badj.left{left:-44px;}',
    '.mstage .badj.right{right:-44px;}',
    '.mstage .badj:hover{background:var(--field2);color:var(--fg);}',
    '.mstage .badj:active{transform:scale(.92);}',
    '@keyframes stageA{0%{transform:rotate(-90deg) scale(.93);opacity:.5}100%{transform:rotate(-90deg) scale(1);opacity:1}}',
    '@keyframes stageB{0%{transform:rotate(-90deg) scale(.96);opacity:.68}100%{transform:rotate(-90deg) scale(1);opacity:1}}',
    '.mstage.beat-a svg{animation:stageA .3s ease-out;}',
    '.mstage.beat-b svg{animation:stageB .24s ease-out;}',
    '.mstage.beat-a .time{animation:pop .28s ' + EASE + ';}',
    '.dots{display:flex;justify-content:center;align-items:center;gap:8px;height:18px;margin-top:2px;}',
    '.dots i{display:block;width:7px;height:7px;border-radius:50%;background:var(--field2);',
    'transition:background .1s,transform .12s,box-shadow .12s;}',
    '.dots i.acc{width:9px;height:9px;}',
    '.dots i.sec{width:8px;height:8px;}',
    '.dots i.is-on{background:var(--accent);transform:scale(1.3);}',
    '.dots i.acc.is-on{transform:scale(1.45);box-shadow:0 0 0 3px var(--soft);}',
    '.dots i.sec.is-on{box-shadow:0 0 0 2px var(--soft);}',
    /* 拍号：分子 1–16 步进 / 直接输入，分母 1-2-4-8-16 五档 */
    '.mts{display:flex;align-items:center;gap:7px;margin-top:6px;font-size:11.5px;color:var(--sub);}',
    '.mts>.lab{flex:none;width:24px;}',
    '.tsnum{display:flex;align-items:center;gap:1px;background:var(--field);border-radius:8px;padding:1px;width:72px;flex:none;}',
    '.tsnum button{width:21px;height:24px;border-radius:6px;color:var(--sub);font-size:13px;line-height:1;',
    'display:grid;place-items:center;transition:background .15s,color .15s,transform .1s;}',
    '.tsnum button:hover{background:var(--field2);color:var(--fg);}',
    '.tsnum button:active{transform:scale(.9);}',
    '.tsnum .numbox input{width:26px;height:24px;font-size:12px;}',
    '.tslash{flex:none;color:var(--sub);font-size:13px;opacity:.8;margin:0 -1px;}',
    '.tden{flex:1;display:flex;gap:2px;background:var(--field);border-radius:8px;padding:2px;min-width:0;}',
    '.tden button{flex:1;min-width:0;height:22px;border-radius:6px;color:var(--sub);font-size:10.5px;font-weight:500;',
    'line-height:22px;text-align:center;font-variant-numeric:tabular-nums;transition:background .15s,color .15s,transform .1s;}',
    '.tden button:hover{color:var(--fg);}',
    '.tden button:active{transform:scale(.95);}',
    '.tden button.is-on{background:var(--solid);color:var(--fg);box-shadow:0 1px 3px rgba(19,19,26,.1);}',
    '.wrap[data-theme=dark] .tden button.is-on{background:var(--field2);box-shadow:none;}',

    /* 节拍器：BPM 可直接输入；切分型 5×2 网格 */
    '.bpmwrap{position:relative;display:inline-block;line-height:1.06;}',
    '.bpmval{width:94px;padding:0;border:0;outline:none;background:none;text-align:center;font:inherit;',
    'font-size:38px;font-weight:300;line-height:1.06;letter-spacing:.005em;font-variant-numeric:tabular-nums;',
    'color:inherit;border-radius:10px;-webkit-appearance:none;appearance:none;transition:background .15s;}',
    '.bpmval:focus{background:var(--field);}',
    '.bpmunit{position:absolute;right:0;bottom:7px;font-size:13px;line-height:1;color:var(--sub);pointer-events:none;display:flex;align-items:flex-end;}',
    '.bpmunit .unote{width:11px;height:17px;display:block;}',
    '.mcut{display:block;margin-top:5px;}',
    '.cuthead{display:flex;align-items:baseline;gap:8px;margin-bottom:4px;font-size:11.5px;color:var(--sub);}',
    '.cuthead>.lab{flex:none;width:24px;}',
    '.cutgrid{display:grid;grid-template-columns:repeat(5,1fr);gap:3px;}',
    '.cutgrid button{height:31px;padding:2px 4px;border-radius:7px;background:var(--field);color:var(--sub);',
    'display:grid;place-items:center;transition:background .15s,color .15s,transform .1s;}',
    '.cutgrid .rn{width:100%;height:100%;display:block;overflow:visible;}',
    '.cutgrid .rn ellipse,.cutgrid .rn rect,.cutgrid .rn circle{fill:currentColor;}',
    '.cutgrid .rn path{fill:none;stroke:currentColor;stroke-width:1.45;stroke-linecap:round;}',
    '.cutgrid .rn text{fill:currentColor;stroke:none;}',
    '.cutgrid button:hover{background:var(--field2);color:var(--fg);}',
    '.cutgrid button:active{transform:scale(.95);}',
    '.cutgrid button.is-on{background:var(--soft);color:var(--accent);font-weight:500;}',

    '.acts2{display:flex;gap:7px;margin-top:12px;margin-bottom:10px;}',
    '.btn{border-radius:11px;font-size:13.5px;font-weight:500;height:38px;text-align:center;',
    'transition:opacity .15s,background .15s,transform .1s;}',
    '.btn:active{transform:scale(.98);}',
    '.btn.main{flex:1;background:var(--accent);color:#fff;box-shadow:0 6px 16px -9px var(--accent);}',
    '.btn.main:hover{opacity:.93;}',
    '.btn.alt{padding:0 13px;background:var(--field);color:var(--fg);min-width:72px;opacity:.8;}',
    '.btn.alt:hover{background:var(--field2);opacity:1;}',
    '.btn.alt[disabled]{opacity:.32;cursor:default;}',
    '.btn.alt[disabled]:hover{background:var(--field);}',

    /* 番茄同界面配置条：专注 / 休息 / 长休息（数值可直接输入） */
    '.mini{display:flex;align-items:center;gap:6px;margin:0 0 8px;}',
    '.mini-g{display:flex;align-items:center;gap:5px;flex:1;min-width:0;font-size:11.5px;color:var(--sub);}',
    '.mini-g>span{flex:none;}',
    '.mini-step{flex:1;display:flex;align-items:center;justify-content:space-between;gap:1px;',
    'background:var(--field);border-radius:8px;padding:1px;min-width:0;}',
    '.mini-step button{width:20px;height:22px;border-radius:6px;color:var(--sub);font-size:13px;line-height:1;',
    'flex:none;display:grid;place-items:center;transition:background .15s,color .15s,transform .1s;}',
    '.mini-step button:hover{background:var(--field2);color:var(--fg);}',
    '.mini-step button:active{transform:scale(.9);}',
    '.numbox{flex:1;min-width:0;display:flex;align-items:baseline;justify-content:center;gap:1px;}',
    '.numbox input{width:23px;height:22px;border:0;border-radius:5px;background:none;outline:none;padding:0;',
    'text-align:center;font-size:11.5px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--fg);',
    '-webkit-appearance:none;appearance:none;transition:background .15s,box-shadow .15s;}',
    '.numbox input:focus{background:var(--solid);box-shadow:0 0 0 1px var(--accent);}',
    '.numbox i{font-style:normal;font-size:10.5px;color:var(--sub);flex:none;}',
    '.cy-longrow{display:flex;align-items:center;justify-content:space-between;height:24px;margin:0 0 2px;',
    'font-size:11.5px;color:var(--sub);}',
    '.cy-longrow .sw{transform:scale(.9);transform-origin:right center;}',
    '.cy-extra{overflow:hidden;max-height:0;opacity:0;transition:max-height .24s ' + EASE + ',opacity .18s;}',
    '.view[data-view=timer].has-long .cy-extra{max-height:38px;opacity:1;}',
    '.cy-extra .mini{margin:6px 0 0;}',

    '.name{display:flex;align-items:center;gap:6px;margin-top:auto;padding:8px 10px;border-radius:10px;',
    'background:var(--field);transition:background .15s;}',
    '.name:focus-within{background:var(--field2);}',
    '.name svg{width:13px;height:13px;flex:none;fill:none;stroke:var(--sub);stroke-width:1.7;stroke-linecap:round;}',
    '.name input{flex:1;min-width:0;border:0;background:none;outline:none;font-size:12.5px;}',
    '.name input::placeholder{color:var(--sub);}',

    /* 记录表 */
    '.thead{display:grid;grid-template-columns:1fr 52px 22px;gap:8px;padding:6px 8px 5px;',
    'font-size:10.5px;color:var(--sub);letter-spacing:.06em;border-bottom:1px solid var(--line);}',
    '.thead span:nth-child(n+2){text-align:right;}',
    '.day{margin-top:10px;}',
    '.dayh{display:flex;align-items:baseline;justify-content:space-between;padding:0 8px 4px;',
    'font-size:10.5px;color:var(--sub);letter-spacing:.05em;}',
    '.dayh b{font-weight:500;color:var(--fg);font-size:10.5px;}',
    '.row{display:grid;grid-template-columns:1fr 52px 22px;gap:8px;align-items:center;',
    'padding:7px 8px;border-radius:8px;font-size:12px;font-variant-numeric:tabular-nums;',
    'animation:rowIn .28s ' + EASE + ' both;animation-delay:calc(var(--i,0) * 22ms);}',
    '.row:hover{background:var(--field);}',
    '.row .del{width:22px;height:22px;display:grid;place-items:center;border-radius:6px;',
    'color:var(--sub);opacity:.5;transition:opacity .15s,color .15s,background .15s;}',
    '.row .del svg{width:13px;height:13px;fill:none;stroke:currentColor;stroke-width:1.6;',
    'stroke-linecap:round;stroke-linejoin:round;}',
    '.row:hover .del{opacity:.9;}',
    '.row .del:hover{opacity:1;color:var(--accent);background:var(--soft);}',
    '.row .del:active{transform:scale(.9);}',
    '.row.gone{animation:rowOut .2s ' + EASE + ' forwards;}',
    '@keyframes rowOut{to{opacity:0;transform:translateX(8px);}}',
    '@keyframes rowIn{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:none}}',
    '.row u{text-decoration:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.row b{font-weight:400;text-align:right;color:var(--sub);}',
    '.row b.on{color:var(--fg);}',
    '.none{display:flex;flex-direction:column;align-items:center;justify-content:center;height:250px;gap:6px;',
    'color:var(--sub);font-size:12px;text-align:center;}',
    '.none svg{width:22px;height:22px;fill:none;stroke:currentColor;stroke-width:1.3;opacity:.5;',
    'stroke-linecap:round;stroke-linejoin:round;}',

    /* 设置：行距固定，不随内容压缩 */
    '.row2{display:flex;align-items:center;justify-content:space-between;padding:11px 0;',
    'border-bottom:1px solid var(--line);font-size:12.5px;}',
    '.row2:last-of-type{border-bottom:0;}',
    '.view[data-view=settings].is-on,.view[data-view=timer].is-on{display:flex;flex-direction:column;min-height:100%;}',
    '.setwrap{flex:1;display:flex;flex-direction:column;}',
    '.setsec{font-size:10px;color:var(--sub);letter-spacing:.14em;opacity:.85;padding:12px 0 3px;}',
    '.setsec:first-child{padding-top:2px;}',
    '.step{display:flex;align-items:center;gap:1px;background:var(--field);border-radius:9px;padding:1px;}',
    '.step button{width:22px;height:22px;border-radius:7px;color:var(--sub);font-size:13px;line-height:1;',
    'display:grid;place-items:center;transition:background .15s,color .15s,transform .1s;}',
    '.step button:hover{background:var(--field2);color:var(--fg);}',
    '.step button:active{transform:scale(.9);}',
    '.step b{min-width:40px;text-align:center;font-size:12px;font-weight:500;font-variant-numeric:tabular-nums;}',
    '.sw{position:relative;width:34px;height:19px;flex:none;cursor:pointer;display:block;}',
    '.sw input{position:absolute;opacity:0;width:0;height:0;}',
    '.sw i{position:absolute;inset:0;border-radius:999px;background:var(--field2);transition:background .2s;}',
    '.sw i::after{content:"";position:absolute;top:2px;left:2px;width:15px;height:15px;border-radius:50%;',
    'background:var(--solid);box-shadow:0 1px 3px rgba(0,0,0,.22);transition:transform .22s ' + EASE + ';}',
    '.sw input:checked+i{background:var(--accent);}',
    '.sw input:checked+i::after{transform:translateX(15px);}',
    '.vol{display:flex;align-items:center;gap:8px;}',
    '.vol b{min-width:24px;text-align:right;font-size:11.5px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--sub);}',
    '.vol input{-webkit-appearance:none;appearance:none;width:104px;height:16px;background:none;cursor:pointer;outline:none;}',
    '.vol input::-webkit-slider-runnable-track{height:4px;border-radius:2px;',
    'background:linear-gradient(to right,var(--accent) var(--p,70%),var(--field2) var(--p,70%));}',
    '.vol input::-webkit-slider-thumb{-webkit-appearance:none;width:14px;height:14px;border-radius:50%;',
    'background:var(--solid);border:2px solid var(--accent);margin-top:-5px;box-shadow:0 1px 3px rgba(0,0,0,.2);}',
    '.vol input::-moz-range-track{height:4px;border-radius:2px;background:var(--field2);}',
    '.vol input::-moz-range-progress{height:4px;border-radius:2px;background:var(--accent);}',
    '.vol input::-moz-range-thumb{width:12px;height:12px;border-radius:50%;background:var(--solid);',
    'border:2px solid var(--accent);box-shadow:0 1px 3px rgba(0,0,0,.2);}',
    '.seg.size{padding:2px;border-radius:9px;width:104px;flex:none;}',
    '.seg.size button{padding:0;height:22px;line-height:22px;font-size:11px;border-radius:7px;}',
    '.foot{flex:none;display:flex;align-items:center;justify-content:flex-end;padding-top:6px;margin-top:auto;font-size:11px;}',
    '.mark{font-size:13px;color:var(--sub);opacity:.55;letter-spacing:.12em;user-select:none;-webkit-user-select:none;}',

    '@media (prefers-reduced-motion:reduce){.wrap *{animation:none!important;transition:none!important;}}',
    '@media (max-width:400px){.panel{width:calc(100vw - 20px);}}'
  ].join('');

  /* ---------------------------------------------------------- 图标 */

  var SV = function (d, extra) {
    return '<svg viewBox="0 0 24 24"' + (extra || '') + '>' + d + '</svg>';
  };

  var IC = {
    timer: '<svg class="glyph g-timer" viewBox="0 0 24 24"><path d="M9.6 3h4.8"/><path d="M12 3v3.1"/><circle cx="12" cy="13.7" r="7.1"/><path d="M12 13.7V10.2"/><path d="M17.3 7.9l1.6-1.6"/></svg>',
    metro: '<svg class="glyph g-metro" viewBox="0 0 24 24"><path d="M10 3h4l4 18H6z"/><path d="M12 5.6l4 11.6"/><circle cx="16.4" cy="18" r="1.1"/></svg>',
    gear: SV('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>'),
    recs: SV('<path d="M4 6h16M4 12h16M4 18h10"/>'),
    trash: SV('<path d="M4 7h16"/><path d="M9 7V5.2A1.2 1.2 0 0 1 10.2 4h3.6A1.2 1.2 0 0 1 15 5.2V7"/><path d="M6.5 7l.9 11.6A2 2 0 0 0 9.4 20.5h5.2a2 2 0 0 0 2-1.9L17.5 7"/><path d="M10.5 11v5.5"/><path d="M13.5 11v5.5"/>'),
    close: SV('<path d="M18 6L6 18M6 6l12 12"/>'),
    tag: SV('<path d="M20.6 13.4l-7.2 7.2a2 2 0 0 1-2.8 0l-7-7A2 2 0 0 1 3 12.2V5a2 2 0 0 1 2-2h7.2a2 2 0 0 1 1.4.6l7 7a2 2 0 0 1 0 2.8z"/><circle cx="8" cy="8" r="1.2"/>'),
    empty: SV('<circle cx="12" cy="12" r="9"/><path d="M12 8v4l3 2"/>')
  };

  /* ---------------------------------------------------------- 构建 */

  var root, shadow, wrap, fab, fabT, panel, arc, fabArc, ticker = 0;
  var visHandler = null, mqObj = null, mqHandler = null;
  var timerStage, metroStage, tActs, mActs, dotsEl, miniEl, nameEl, cyLongRow, cyExtra;
  var recDirty = true;                /* 记录只在数据变化时重建，避免计时刷新导致列表跳动 */
  var CIRC = 2 * Math.PI * 72;
  var FCIRC = 2 * Math.PI * 20.5;

  function build() {
    root = document.createElement('div');
    root.setAttribute('data-study-timer', VERSION);
    shadow = root.attachShadow ? root.attachShadow({ mode: 'open' }) : root;

    var style = document.createElement('style');
    style.textContent = CSS;
    shadow.appendChild(style);

    wrap = document.createElement('div');
    wrap.className = 'wrap';
    shadow.appendChild(wrap);

    fab = document.createElement('button');
    fab.className = 'fab';
    fab.type = 'button';
    fab.setAttribute('aria-label', '学习计时');
    fab.innerHTML =
      '<svg class="ringwrap" viewBox="0 0 46 46">' +
      '<circle class="track" cx="23" cy="23" r="20.5"/>' +
      '<circle class="arc" cx="23" cy="23" r="20.5" stroke-dasharray="' + FCIRC + '" stroke-dashoffset="0"/>' +
      '</svg>' +
      '<span class="pulse" aria-hidden="true"></span>' +
      IC.timer + IC.metro +
      '<span class="t" data-role="fabTime">00:00</span>';
    fabArc = fab.querySelector('.arc');
    fabT = fab.querySelector('[data-role=fabTime]');
    wrap.appendChild(fab);

    panel = document.createElement('section');
    panel.className = 'panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', '学习计时');
    panel.setAttribute('data-open', '0');
    panel.innerHTML = [
      '<header class="head">',
      '<div class="brand"><i data-role="dot"></i>学习计时</div>',
      '<div class="acts">',
      '<button class="iconbtn" type="button" data-role="recsBtn" title="记录">' + IC.recs + '</button>',
      '<button class="iconbtn" type="button" data-role="gear" title="设置">' + IC.gear + '</button>',
      '<button class="iconbtn" type="button" data-role="close" title="收起">' + IC.close + '</button>',
      '</div></header>',

      '<div class="body">',

      /* 计时（含节拍器） */
      '<div class="view is-on" data-view="timer">',
      '<div class="seg">',
      '<button type="button" data-mode="up">正计时</button>',
      '<button type="button" data-mode="cycle">番茄循环</button>',
      '<button type="button" data-mode="metro">节拍器</button>',
      '</div>',

      '<div class="stage" data-role="timerStage">',
      '<svg viewBox="0 0 160 160">',
      '<circle class="track" cx="80" cy="80" r="72"/>',
      '<circle class="arc" cx="80" cy="80" r="72" stroke-dasharray="' + CIRC + '" stroke-dashoffset="0" data-role="arc"/>',
      '</svg>',
      '<div class="readout">',
      '<div class="time" data-role="time">00:00</div>',
      '<div class="st" data-role="st"><i></i><span data-role="stText">准备</span></div>',
      '</div></div>',

      '<div class="stage mstage" data-role="metroStage" hidden>',
      '<svg viewBox="0 0 160 160">',
      '<circle class="track" cx="80" cy="80" r="72"/>',
      '<circle class="marc" cx="80" cy="80" r="72" stroke-dasharray="' + CIRC + '" stroke-dashoffset="0"/>',
      '</svg>',
      '<button class="badj left" type="button" data-bpm="-1" aria-label="降低速度">−</button>',
      '<button class="badj right" type="button" data-bpm="1" aria-label="提高速度">+</button>',
      '<div class="readout">',
      '<div class="bpmwrap"><input class="time bpmval" type="text" inputmode="numeric" maxlength="3" data-num="bpm" aria-label="速度 BPM" value="96"><span class="bpmunit" data-role="bpmUnit">♩</span></div>',
      '<div class="st"><i></i><span data-role="mSt">4/4 · 四分</span></div>',
      '</div></div>',

      '<div class="dots" data-role="dots" hidden></div>',

      '<div class="acts2" data-role="tActs">',
      '<button class="btn main" type="button" data-role="primary">开始</button>',
      '<button class="btn alt" type="button" data-role="alt">提前休息</button>',
      '</div>',

      '<div class="acts2" data-role="mActs" hidden>',
      '<button class="btn main" type="button" data-role="mPrimary">开始</button>',
      '</div>',

      /* 番茄同界面配置 */
      '<div class="mini" data-role="cyCfg" hidden>',
      '<div class="mini-g"><span>专注</span><div class="mini-step" data-step="focus">',
      '<button type="button" data-d="-1" aria-label="减少专注时长">−</button>',
      '<span class="numbox"><input type="text" inputmode="numeric" maxlength="3" data-num="focus" aria-label="专注分钟" value="25"><i>分</i></span>',
      '<button type="button" data-d="1" aria-label="增加专注时长">+</button></div></div>',
      '<div class="mini-g"><span>休息</span><div class="mini-step" data-step="brk">',
      '<button type="button" data-d="-1" aria-label="减少休息时长">−</button>',
      '<span class="numbox"><input type="text" inputmode="numeric" maxlength="3" data-num="brk" aria-label="休息分钟" value="5"><i>分</i></span>',
      '<button type="button" data-d="1" aria-label="增加休息时长">+</button></div></div>',
      '</div>',
      '<div class="cy-longrow" data-role="cyLongRow" hidden>',
      '<span>长休息</span>',
      '<label class="sw"><input type="checkbox" data-role="longOn"><i></i></label>',
      '</div>',
      '<div class="cy-extra" data-role="cyExtra" hidden>',
      '<div class="mini">',
      '<div class="mini-g"><span>长休</span><div class="mini-step" data-step="long">',
      '<button type="button" data-d="-1" aria-label="减少长休息时长">−</button>',
      '<span class="numbox"><input type="text" inputmode="numeric" maxlength="2" data-num="long" aria-label="长休息分钟" value="15"><i>分</i></span>',
      '<button type="button" data-d="1" aria-label="增加长休息时长">+</button></div></div>',
      '<div class="mini-g"><span>每</span><div class="mini-step" data-step="every">',
      '<button type="button" data-d="-1" aria-label="减少轮数">−</button>',
      '<span class="numbox"><input type="text" inputmode="numeric" maxlength="1" data-num="every" aria-label="每几轮长休息" value="4"><i>轮</i></span>',
      '<button type="button" data-d="1" aria-label="增加轮数">+</button></div></div>',
      '</div>',
      '</div>',

      /* 节拍器配置 */
      '<div class="mts" data-role="mCfg1" hidden>',
      '<span class="lab">拍号</span>',
      '<div class="tsnum" data-step="num">',
      '<button type="button" data-d="-1" aria-label="减少分子">-</button>',
      '<span class="numbox"><input type="text" inputmode="numeric" maxlength="2" data-num="num" aria-label="拍号分子" value="4"></span>',
      '<button type="button" data-d="1" aria-label="增加分子">+</button>',
      '</div>',
      '<span class="tslash">/</span>',
      '<div class="tden" data-role="denSeg">',
      '<button type="button" data-den="2" title="二分音符">2</button>',
      '<button type="button" data-den="4" title="四分音符">4</button>',
      '<button type="button" data-den="8" title="八分音符">8</button>',
      '<button type="button" data-den="16" title="十六分音符">16</button>',
      '</div></div>',
      '<div class="mcut" data-role="mCfg2" hidden>',
      '<div class="cuthead"><span class="lab">切分</span></div>',
      '<div class="cutgrid" data-role="cutGrid">',
      '<button type="button" data-cut="q"></button>',
      '<button type="button" data-cut="e"></button>',
      '<button type="button" data-cut="t"></button>',
      '<button type="button" data-cut="s"></button>',
      '<button type="button" data-cut="d16"></button>',
      '<button type="button" data-cut="16d"></button>',
      '<button type="button" data-cut="e16"></button>',
      '<button type="button" data-cut="16e"></button>',
      '<button type="button" data-cut="sync"></button>',
      '<button type="button" data-cut="five"></button>',
      '</div></div>',

      '<label class="name" data-role="nameField">' + IC.tag +
      '<input type="text" maxlength="40" data-role="label" placeholder="给这段时间起个名…" autocomplete="off">',
      '</label>',
      '</div>',

      /* 记录 */
      '<div class="view" data-view="records">',
      '<div class="thead"><span>名称</span><span>专注</span><span></span></div>',
      '<div data-role="recList"></div>',
      '</div>',

      /* 设置：只留通用项；番茄全部配置在番茄循环界面 */
      '<div class="view" data-view="settings">',
      '<div class="setwrap">',
      '<div class="setsec">声音</div>',
      '<div class="row2"><span>音量</span><div class="vol">',
      '<input type="range" min="0" max="100" step="5" data-role="vol" aria-label="音量"><b data-role="vVol">70</b></div></div>',
      '<div class="row2"><span>提示音</span>',
      '<label class="sw"><input type="checkbox" data-role="sound"><i></i></label></div>',
      '<div class="row2"><span>节拍器音色</span><div class="seg size" data-role="mtSndSeg">',
      '<button type="button" data-mtsnd="digital">数字</button>',
      '<button type="button" data-mtsnd="real">拟真</button>',
      '</div></div>',
      '<div class="setsec">外观</div>',
      '<div class="row2"><span>悬浮按钮</span><div class="seg size" data-role="sizeSeg">',
      '<button type="button" data-size="48">小</button>',
      '<button type="button" data-size="56">中</button>',
      '<button type="button" data-size="66">大</button>',
      '</div></div>',
      '<div class="row2"><span>深色模式</span>',
      '<label class="sw"><input type="checkbox" data-role="dark"><i></i></label></div>',
      '</div>',
      '<div class="foot"><span class="mark">風</span></div>',
      '</div>',

      '</div>'
    ].join('');
    wrap.appendChild(panel);

    arc = panel.querySelector('[data-role=arc]');
    timerStage = panel.querySelector('[data-role=timerStage]');
    metroStage = panel.querySelector('[data-role=metroStage]');
    tActs = panel.querySelector('[data-role=tActs]');
    mActs = panel.querySelector('[data-role=mActs]');
    dotsEl = panel.querySelector('[data-role=dots]');
    miniEl = panel.querySelector('[data-role=cyCfg]');
    nameEl = panel.querySelector('[data-role=nameField]');
    cyLongRow = panel.querySelector('[data-role=cyLongRow]');
    cyExtra = panel.querySelector('[data-role=cyExtra]');

    bind();
    (document.body || document.documentElement).appendChild(root);
  }

  function q(s) { return panel.querySelector(s); }

  /* ---------------------------------------------------------- 事件 */

  var drag = null;

  function bind() {
    fab.addEventListener('pointerdown', onDown);

    q('[data-role=close]').addEventListener('click', close);
    q('[data-role=recsBtn]').addEventListener('click', function () {
      showView(S.ui.view === 'records' ? 'timer' : 'records');
    });
    q('[data-role=gear]').addEventListener('click', function () {
      showView(S.ui.view === 'settings' ? 'timer' : 'settings');
    });

    /* 记录行右侧垃圾桶：先滑出，再重排（重排会更新当天合计） */
    q('[data-role=recList]').addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('[data-del]');
      if (!b) return;
      var i = parseInt(b.getAttribute('data-del'), 10);
      if (isNaN(i) || i < 0 || i >= S.recs.length) return;
      b.parentNode.classList.add('gone');
      S.recs.splice(i, 1);
      recDirty = true;
      sfx('del');
      save();
      setTimeout(function () { renderRecords(true); }, 190);
    });

    /* 分段：切换界面展示的模块（不打断任何正在运行的东西） */
    Array.prototype.forEach.call(panel.querySelectorAll('[data-mode]'), function (b) {
      b.addEventListener('click', function () { setMode(b.getAttribute('data-mode')); });
    });

    /* 计时按钮 */
    q('[data-role=primary]').addEventListener('click', toggleTimerActive);
    q('[data-role=alt]').addEventListener('click', altAction);
    q('[data-role=mPrimary]').addEventListener('click', toggleMetro);

    /* BPM 加减：单击 ±1，按住连发 */
    Array.prototype.forEach.call(panel.querySelectorAll('[data-bpm]'), function (b) {
      var d = +b.getAttribute('data-bpm');
      var holdT = 0, repT = 0, held = false;
      function once() { setBpm(S.cfg.bpm + d); }
      b.addEventListener('pointerdown', function (e) {
        if (e.button != null && e.button !== 0) return;
        held = false;
        holdT = setTimeout(function () {
          held = true;
          repT = setInterval(once, 70);
        }, 380);
      });
      function end() { clearTimeout(holdT); clearInterval(repT); holdT = repT = 0; }
      b.addEventListener('pointerup', end);
      b.addEventListener('pointerleave', end);
      b.addEventListener('pointercancel', end);
      b.addEventListener('contextmenu', function (e) { e.preventDefault(); });
      b.addEventListener('click', function () {
        if (held) { held = false; return; }
        once();
      });
    });

    Array.prototype.forEach.call(panel.querySelectorAll('[data-den]'), function (b) {
      b.addEventListener('click', function () { setDen(+b.getAttribute('data-den')); });
    });
    Array.prototype.forEach.call(panel.querySelectorAll('[data-cut]'), function (b) {
      b.addEventListener('click', function () { setCut(b.getAttribute('data-cut')); });
    });
    Array.prototype.forEach.call(panel.querySelectorAll('[data-mtsnd]'), function (b) {
      b.addEventListener('click', function () {
        var v = b.getAttribute('data-mtsnd');
        if ((v !== 'digital' && v !== 'real') || S.cfg.mtSound === v) return;
        S.cfg.mtSound = v;
        wakeAudio();
        if (S.mt.run) metroResync();
        var c = audio();
        if (c) metroClick(c.currentTime + 0.04, 0, 0);
        renderCfg();
        save();
      });
    });

    /* 悬浮按钮大小 */
    Array.prototype.forEach.call(panel.querySelectorAll('[data-size]'), function (b) {
      b.addEventListener('click', function () {
        var v = +b.getAttribute('data-size');
        if (FAB_SIZES.indexOf(v) < 0 || S.cfg.fabSize === v) return;
        S.cfg.fabSize = v;
        applyFabSize();
        placeFab(S.ui.x, S.ui.y);
        if (isOpen()) placePanel(true);
        renderCfg();
        save();
      });
    });

    var lb = q('[data-role=label]');
    lb.value = S.label;
    lb.addEventListener('input', function () { S.label = lb.value.trim(); save(); });

    /* 步进器（番茄同界面配置） */
    Array.prototype.forEach.call(panel.querySelectorAll('[data-step]'), function (box) {
      var k = box.getAttribute('data-step');
      Array.prototype.forEach.call(box.querySelectorAll('button[data-d]'), function (b) {
        b.addEventListener('click', function () {
          bumpCfg(k, parseInt(b.getAttribute('data-d'), 10));
        });
      });
    });

    /* 数值直接输入：专注 / 休息 / 长休 / 轮数 / BPM。
       Enter 或失焦提交，Esc 还原，↑↓ 步进；只接受数字并即时过滤。 */
    Array.prototype.forEach.call(panel.querySelectorAll('[data-num]'), function (inp) {
      var key = inp.getAttribute('data-num');
      inp.addEventListener('focus', function () {
        setTimeout(function () { try { inp.select(); } catch (e) {} }, 0);
      });
      inp.addEventListener('input', function () {
        var v = String(inp.value).replace(/[^\d]/g, '').slice(0, 3);
        if (v !== inp.value) inp.value = v;
      });
      inp.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); inp.blur(); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); syncNum(inp, key); inp.blur(); }
        else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          changeCfg(key, (+S.cfg[key] || 0) + (e.key === 'ArrowUp' ? 1 : -1));
          syncNum(inp, key);
          try { inp.select(); } catch (x) {}
        }
      });
      inp.addEventListener('blur', function () {
        var raw = String(inp.value).replace(/[^\d]/g, '');
        if (raw === '') { syncNum(inp, key); return; }
        changeCfg(key, parseInt(raw, 10));
        syncNum(inp, key);
      });
    });

    q('[data-role=vol]').addEventListener('input', function () {
      S.cfg.vol = clamp(Math.round(+this.value), 0, 100);
      applyVolume();
      setText(q('[data-role=vVol]'), String(S.cfg.vol));
      this.style.setProperty('--p', S.cfg.vol + '%');
      save();
    });

    q('[data-role=longOn]').addEventListener('change', function () {
      S.cfg.longOn = this.checked;
      /* 关掉长休息时，若正处在长休息里，就地退回普通休息 */
      if (!S.cfg.longOn && S.cy.phase === 'long') {
        S.cy.phase = 'brk';
        if (!S.cy.run) S.cy.remain = cyTotal();
        else S.cy.endAt = Date.now() + Math.min(Math.max(0, S.cy.endAt - Date.now()), cyTotal());
      }
      renderCfg();
      render();
      save();
    });

    q('[data-role=sound]').addEventListener('change', function () {
      S.cfg.sound = this.checked;
      if (this.checked) { wakeAudio(); sfx('check'); }
      save();
    });
    q('[data-role=dark]').addEventListener('change', function () {
      S.cfg.dark = this.checked;
      applyTheme();
      renderCfg();
      save();
    });

    document.addEventListener('click', onDocClick, true);
    window.addEventListener('resize', onResize, { passive: true });
    visHandler = function () {
      if (!document.hidden) render();
    };
    document.addEventListener('visibilitychange', visHandler);
  }

  function onDocClick(e) {
    if (!isOpen()) return;
    var p = e.composedPath ? e.composedPath() : [];
    if (p.indexOf(root) > -1) return;
    close();
  }

  function onResize() {
    placeFab(S.ui.x, S.ui.y);
    if (isOpen()) placePanel(true);
  }

  /* ---------------------------------------------------------- 拖拽 / 定位 */

  function onDown(e) {
    if (e.button != null && e.button !== 0) return;
    var r = fab.getBoundingClientRect();
    drag = { sx: e.clientX, sy: e.clientY, ox: r.left, oy: r.top, moved: false };
    try { fab.setPointerCapture(e.pointerId); } catch (x) {}
    fab.addEventListener('pointermove', onMove);
    fab.addEventListener('pointerup', onUp);
    fab.addEventListener('pointercancel', onUp);
  }

  function onMove(e) {
    if (!drag) return;
    var dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 5) drag.moved = true;
    if (!drag.moved) return;
    placeFab(drag.ox + dx, drag.oy + dy);
    if (isOpen()) placePanel(true);
  }

  function onUp() {
    fab.removeEventListener('pointermove', onMove);
    fab.removeEventListener('pointerup', onUp);
    fab.removeEventListener('pointercancel', onUp);
    if (drag && !drag.moved) { isOpen() ? close() : open(); } else save();
    drag = null;
  }

  function placeFab(x, y) {
    var w = (fab && fab.offsetWidth) || S.cfg.fabSize || 46;
    var pad = 12;
    if (x == null) x = window.innerWidth - w - 22;
    if (y == null) y = window.innerHeight - w - 22;
    x = Math.min(Math.max(pad, x), Math.max(pad, window.innerWidth - w - pad));
    y = Math.min(Math.max(pad, y), Math.max(pad, window.innerHeight - w - pad));
    fab.style.left = x + 'px';
    fab.style.top = y + 'px';
    S.ui.x = Math.round(x);
    S.ui.y = Math.round(y);
  }

  /* 贴边锚定：面板只朝一个方向生长，高度变化不会引起位置跳动 */
  var anchor = null;

  function placePanel(remeasure) {
    var pw = panel.offsetWidth || 284;                 /* 窄屏下面板会变成 100vw-20 */
    if (!anchor || remeasure) {
      var f = fab.getBoundingClientRect();
      var h = panel.offsetHeight || 352;              /* 面板高度固定，实测一次即可 */
      var above = f.top - h - 12 >= 10;
      anchor = {
        above: above,
        fabTop: f.top,
        fabBottom: f.top + f.height,
        left: f.left + f.width / 2 - pw / 2
      };
    }
    var a = anchor;
    var pad = 10;
    var left = Math.min(Math.max(pad, a.left), Math.max(pad, window.innerWidth - pw - pad));
    panel.style.left = left + 'px';
    if (a.above) {
      var bottom = Math.max(pad, window.innerHeight - a.fabTop + 12);
      panel.style.top = '';
      panel.style.bottom = bottom + 'px';
      panel.style.maxHeight = Math.max(180, window.innerHeight - bottom - pad) + 'px';
    } else {
      var top = Math.min(a.fabBottom + 12, Math.max(pad, window.innerHeight - 160));
      panel.style.bottom = '';
      panel.style.top = top + 'px';
      panel.style.maxHeight = Math.max(180, window.innerHeight - top - pad) + 'px';
    }
  }

  /* ---------------------------------------------------------- 视图 */

  function isOpen() { return panel.getAttribute('data-open') === '1'; }

  function open() {
    panel.style.visibility = 'hidden';
    panel.setAttribute('data-open', '1');
    panel.setAttribute('aria-hidden', 'false');
    anchor = null;
    renderCfg();
    render();
    placePanel(true);
    panel.style.visibility = '';
  }

  function close() {
    panel.setAttribute('data-open', '0');
    panel.setAttribute('aria-hidden', 'true');
    anchor = null;
    save();
  }

  function showView(name) {
    S.ui.view = name;
    Array.prototype.forEach.call(panel.querySelectorAll('[data-view]'), function (v) {
      v.classList.toggle('is-on', v.getAttribute('data-view') === name);
    });
    q('[data-role=gear]').classList.toggle('is-on', name === 'settings');
    q('[data-role=recsBtn]').classList.toggle('is-on', name === 'records');
    renderCfg();
    render();
    if (name === 'records') renderRecords(true);
    save();
  }

  /* ---------------------------------------------------------- 计时 */

  function toggleTimerActive() {
    if (S.mode === 'up') S.up.run ? pauseTimer('up') : startTimer('up');
    else if (S.mode === 'cycle') S.cy.run ? pauseTimer('cycle') : startTimer('cycle');
  }

  function startTimer(name) {
    var t = name === 'up' ? S.up : S.cy;
    if (t.run) return;
    if (name === 'up') {
      t.startAt = Date.now();
    } else {
      if (t.remain <= 500) t.remain = cyTotal();
      t.endAt = Date.now() + t.remain;
    }
    t.run = true;
    /* 计时互斥：启动一个会先暂停另一个（进度保留、不丢） */
    foldPause(name === 'up' ? 'cycle' : 'up');
    cdSec = 0;
    wakeAudio();
    sfx('start');
    syncTicker();
    render();
    save();
  }

  function pauseTimer(name, silent) {
    var t = name === 'up' ? S.up : S.cy;
    if (!t.run) return;
    foldPause(name);
    cdSec = 0;
    if (!silent) sfx('pause');
    syncTicker();
    render();
    save();
  }

  function finishUp() {
    var ms = upElapsed();
    var wasRun = S.up.run;
    foldPause('up');
    if (ms >= MIN_LOG) {
      addRec(S.label, Math.round(ms / SEC));
      sfx('finish');
      flash('已记录 ' + mins(ms / SEC) + ' 分钟', true);
    } else {
      flash(ms > 0 ? '不足 1 分钟，未记' : '已清零');
    }
    S.up.elapsed = 0;
    S.up.startAt = 0;
    syncTicker();
    render(wasRun);
    save();
  }

  /* 副按钮：正计时=结束入账；番茄循环=提前切换阶段 */
  function altAction() {
    if (S.mode === 'up') return finishUp();
    if (S.mode !== 'cycle') return;

    if (S.cy.phase === 'focus') {
      var spent = cyTotal() - cyRemain();
      if (spent >= MIN_LOG) {
        addRec(S.label, Math.round(spent / SEC));
        flash('已记录 ' + mins(spent / SEC) + ' 分钟', true);
      } else {
        flash('提前进入休息');
      }
      sfx('skip');
      enterPhase(nextBreak(), S.cy.run);
    } else {
      sfx('skip');
      enterPhase('focus', S.cy.run);
      flash('提前开始专注');
    }
  }

  function nextBreak() {
    if (!S.cfg.longOn) return 'brk';
    return (S.cy.round % Math.max(2, S.cfg.every) === 0) ? 'long' : 'brk';
  }

  function enterPhase(phase, keepRunning) {
    if (phase === 'focus') S.cy.round++;
    S.cy.phase = phase;
    S.cy.remain = cyTotal();
    S.cy.run = !!keepRunning;
    if (keepRunning) {
      S.cy.endAt = Date.now() + S.cy.remain;
    } else {
      S.cy.endAt = 0;
    }
    cdSec = 0;
    syncTicker();
    render();
    save();
  }

  /* 阶段自然结束：入账 → 切下一阶段 → 继续跑 */
  function phaseDone() {
    if (S.cy.phase === 'focus') {
      addRec(S.label, Math.round(cyTotal() / SEC));
      var nx = nextBreak();
      enterPhase(nx, true);
      sfx('focus');
      flash(nx === 'long' ? '专注完成 · 长休息 ' + S.cfg.long + ' 分钟'
        : '专注完成 · 休息 ' + S.cfg.brk + ' 分钟', true);
    } else {
      enterPhase('focus', true);
      sfx('rest');
      flash('休息结束 · 开始专注');
    }
  }

  function addRec(name, sec) {
    S.recs.push({ t: Date.now(), name: name || '', focus: sec });
    if (S.recs.length > 200) S.recs = S.recs.slice(-200);
    recDirty = true;
  }

  function changeCfg(k, v) {
    var lim = LIMITS[k];
    if (!lim) return;
    v = clamp(Math.round(+v || 0), lim[0], lim[1]);
    if (k === 'num') { setTimeSig(v, S.cfg.den); return; }
    if (v === S.cfg[k]) { renderCfg(); return; }
    if (k === 'bpm') {
      S.cfg.bpm = v;
      if (S.mt.run) metroResync();
      renderCfg();
      render();
      save();
      return;
    }
    var wasFresh = !S.cy.run && fresh();      /* 必须在改 cfg 之前判断 */
    S.cfg[k] = v;
    if (wasFresh) S.cy.remain = cyTotal();
    renderCfg();
    render();
    save();
  }

  function bumpCfg(k, d) {
    var lim = LIMITS[k];
    if (!lim) return;
    changeCfg(k, (+S.cfg[k] || 0) + d);
  }

  function setMode(mode) {
    if (mode !== 'up' && mode !== 'cycle' && mode !== 'metro') return;
    if (S.mode === mode) return;
    /* 只换界面展示的模块：计时器与节拍器的运行状态都不受影响 */
    S.mode = mode;
    renderCfg();
    render();
    save();
  }

  /* ---------------------------------------------------------- 节拍器 */

  /* 刻度模型：BPM 以拍号分母音符为一拍；切分型把一拍分成若干份（onsets 是每份在拍内的起点 0–1）。
     mtBeatStart 是当前拍在 AudioContext 时钟上的起点；事件时间 = mtBeatStart + onset × 拍长。 */
  var mtTimer = 0, mtBeatStart = 0, mtBeatIdx = 0, mtEvtIdx = 0, mtBeat = -1, mtUi = [], mtVoices = [];

  function meterOf() { return getMeter(S.cfg.num, S.cfg.den); }

  function metroStatusText() {
    return meterOf().label;
  }

  function setBpm(v) { changeCfg('bpm', v); }

  function setTimeSig(num, den) {
    num = clamp(Math.round(+num || 4), 1, 16);
    if (DENS.indexOf(+den) < 0) den = S.cfg.den; else den = +den;
    if (S.cfg.num === num && S.cfg.den === den) { renderCfg(); return; }
    S.cfg.num = num;
    S.cfg.den = den;
    if (S.mt.run) metroResync();
    renderCfg();
    render();
    save();
  }

  function setDen(v) { setTimeSig(S.cfg.num, v); }

  function setCut(id) {
    if (!CUT_MAP[id] || S.cfg.cut === id) return;
    S.cfg.cut = id;
    if (S.mt.run) metroResync();
    renderCfg();
    render();
    save();
  }

  function toggleMetro() {
    if (S.mt.run) metroStop(); else metroStart();
  }

  /* 停掉已排进 lookahead 的声音与视觉定时器，节拍网格从下一拍重新起算 */
  function metroResync() {
    for (var i = 0; i < mtUi.length; i++) clearTimeout(mtUi[i]);
    mtUi = [];
    for (var j = 0; j < mtVoices.length; j++) { try { mtVoices[j].stop(0); } catch (e) {} }
    mtVoices = [];
    mtBeatIdx = 0;
    mtEvtIdx = 0;
    mtBeat = -1;
    var c = audio();
    mtBeatStart = (S.mt.run && c) ? c.currentTime + 0.05 : 0;
    if (fab) fab.classList.remove('beat-a', 'beat-b');
    if (metroStage) metroStage.classList.remove('beat-a', 'beat-b');
    updateMetroBeat(false);
  }

  function metroStart() {
    if (S.mt.run) return;
    wakeAudio();
    var c = audio();
    S.mt.run = true;
    mtBeatIdx = 0;
    mtEvtIdx = 0;
    mtBeat = -1;
    if (c) {
      mtBeatStart = c.currentTime + 0.06;
      mtTimer = setInterval(metroSched, 25);
      metroSched();
    }
    renderCfg();
    render();
    save();
  }

  function metroStop(silent) {
    if (!S.mt.run) return;
    S.mt.run = false;
    clearInterval(mtTimer);
    mtTimer = 0;
    for (var i = 0; i < mtUi.length; i++) clearTimeout(mtUi[i]);
    mtUi = [];
    for (var j = 0; j < mtVoices.length; j++) { try { mtVoices[j].stop(0); } catch (e) {} }
    mtVoices = [];
    mtBeatIdx = 0;
    mtEvtIdx = 0;
    mtBeatStart = 0;
    mtBeat = -1;
    if (fab) fab.classList.remove('beat-a', 'beat-b');
    if (metroStage) metroStage.classList.remove('beat-a', 'beat-b');
    if (!silent) sfx('pause');
    renderCfg();
    render();
    save();
  }

  function metroSched() {
    if (!S.mt.run) return;
    var c = audio();
    if (!c) return;
    var bd = 60 / S.cfg.bpm;              /* 一拍的时长（分母音符） */
    var m = meterOf();
    var onsets = cutOf(S.cfg.cut).onsets;
    var ahead = document.hidden ? 1.2 : 0.12;
    var now = c.currentTime;              /* 本次轮询固定一个“现在”，避免循环中被时间追着跑 */
    /* 休眠 / 切后台回来：下一个事件已落后 0.2s 以上，就从干净拍头重新起算，不补放过去拍。
       注意只能按“下一个事件时间”判断，不能按拍头判断——否则拍内子切分还没到点就会被误重置。 */
    var nextT = mtBeatStart + onsets[mtEvtIdx] * bd;
    if (nextT < now - 0.2) {
      mtBeatStart = now + 0.04;
      mtBeatIdx = 0;
      mtEvtIdx = 0;
      mtBeat = -1;
    }
    var guard = 0;
    while (guard++ < 128) {
      var t = mtBeatStart + onsets[mtEvtIdx] * bd;
      if (t >= now + ahead) break;
      if (t >= now - 0.045) {
        metroClick(t, mtBeatIdx, mtEvtIdx);
        if (mtEvtIdx === 0) queueBeat(t, mtBeatIdx);
      }
      mtEvtIdx++;
      if (mtEvtIdx >= onsets.length) {
        mtEvtIdx = 0;
        mtBeatIdx++;
        if (mtBeatIdx >= m.num) mtBeatIdx = 0;
        mtBeatStart += bd;
      }
    }
  }

  function queueBeat(time, beat) {
    var c = audio();
    if (!c) return;
    var ms = Math.max(0, (time - c.currentTime) * 1000);
    var id = setTimeout(function () {
      if (!S.mt.run) return;
      mtBeat = beat;
      updateMetroBeat(true);
    }, ms);
    mtUi.push(id);
    if (mtUi.length > 48) mtUi.shift();
  }

  /* 面板节拍点 + 状态文字 + 悬浮按钮舞台脉冲 */
  function updateMetroBeat(pulse) {
    var m = meterOf();
    var on = (S.mt.run && mtBeat >= 0 && mtBeat < m.num) ? mtBeat : -1;
    if (dotsEl) {
      for (var i = 0; i < dotsEl.children.length; i++) cls(dotsEl.children[i], 'is-on', i === on);
    }
    var mSt = q('[data-role=mSt]');
    if (mSt) setText(mSt, metroStatusText());
    if (pulse) {
      var strong = on === 0;
      retrigger(fab, strong);
      if (metroStage) retrigger(metroStage, strong);
    }
  }

  function retrigger(el, strong) {
    if (!el) return;
    el.classList.remove('beat-a', 'beat-b');
    void el.offsetWidth;
    el.classList.add(strong ? 'beat-a' : 'beat-b');
  }

  /* ---------------------------------------------------------- 心跳 */

  function anyRunning() { return S.up.run || S.cy.run || S.mt.run; }

  function syncTicker() {
    clearInterval(ticker);
    ticker = 0;
    if (anyRunning()) ticker = setInterval(tick, 220);
  }

  var cdSec = 0;

  function cdCheck() {
    if (!S.cfg.sound) { cdSec = 0; return; }
    var r = S.cy.endAt - Date.now();
    if (r > 3100 || r < 0) { if (r > 3100) cdSec = 0; return; }
    var s = Math.ceil(r / 1000);
    if (s >= 1 && s <= 3 && s !== cdSec) {
      cdSec = s;
      sfx('tick');
    }
  }

  function tick() {
    if (!anyRunning()) { syncTicker(); return; }
    if (S.cy.run) {
      if (Date.now() >= S.cy.endAt) { S.cy.remain = 0; phaseDone(); return; }
      S.cy.remain = S.cy.endAt - Date.now();
      cdCheck();
    }
    render();
  }

  /* ---------------------------------------------------------- 渲染 */

  var flashText = '', flashRec = false, flashT = 0;

  function flash(text, rec) {
    flashText = text;
    flashRec = !!rec;
    clearTimeout(flashT);
    flashT = setTimeout(function () { flashText = ''; renderStatus(); }, 2600);
    renderStatus();
  }

  function toggleEl(el, hide) {
    if (el && el.hidden !== !!hide) el.hidden = !!hide;
  }

  function render(pop) {
    if (!panel) return;
    var mode = S.mode;
    var mt = mode === 'metro', up = mode === 'up', cy = mode === 'cycle';

    Array.prototype.forEach.call(panel.querySelectorAll('[data-mode]'), function (b) {
      cls(b, 'is-on', b.getAttribute('data-mode') === mode);
    });
    setAttr(wrap, 'data-mode', mode);
    setAttr(wrap, 'data-phase', S.cy.phase);

    toggleEl(timerStage, mt);
    toggleEl(metroStage, !mt);
    toggleEl(tActs, mt);
    toggleEl(mActs, !mt);
    toggleEl(dotsEl, !mt);
    toggleEl(miniEl, !cy);
    toggleEl(cyLongRow, !cy);
    toggleEl(cyExtra, !cy);
    toggleEl(nameEl, mt);
    toggleEl(q('[data-role=mCfg1]'), !mt);
    toggleEl(q('[data-role=mCfg2]'), !mt);

    if (!mt) {
      var ms = cy ? cyRemain() : upElapsed();
      var t = q('[data-role=time]');
      setText(t, fmt(ms));
      if (pop) {
        t.classList.remove('pop');
        void t.offsetWidth;
        t.classList.add('pop');
      }

      var run = cy ? S.cy.run : S.up.run;
      var isIdle = up ? (!S.up.run && S.up.elapsed === 0) : (!S.cy.run && fresh());
      setText(q('[data-role=primary]'), run ? '暂停' : (isIdle ? '开始' : '继续'));

      var alt = q('[data-role=alt]');
      setText(alt, up ? '结束' : (S.cy.phase === 'focus' ? '提前休息' : '提前专注'));
      alt.disabled = up && isIdle;

      if (cy) {
        var ratio = clamp(ms / cyTotal(), 0, 1);
        setAttr(arc, 'stroke-dashoffset', String(CIRC * (1 - ratio)));
      }
    } else {
      setInput(q('[data-num=bpm]'), String(S.cfg.bpm));
      setText(q('[data-role=mPrimary]'), S.mt.run ? '停止' : '开始');
    }

    renderFab();
    renderStatus();
    renderDots();
    renderRecords(false);
  }

  /* 悬浮按钮：运行中的计时 > 节拍器 BPM > 图标；节拍脉冲独立叠加 */
  function renderFab() {
    if (!fab) return;
    var txt = '';
    if (S.up.run) txt = fmt(upElapsed());
    else if (S.cy.run) txt = fmt(cyRemain());
    else if (S.mt.run) txt = String(S.cfg.bpm);
    if (txt) setText(fabT, txt);
    cls(fab, 'show-t', !!txt);
    setAttr(fab, 'data-run', anyRunning() ? '1' : '0');

    var showRing = S.cy.run || (S.mode === 'cycle' && !S.up.run);
    setAttr(fab, 'data-ring', showRing ? '1' : '0');
    if (showRing) {
      var ratio = clamp(cyRemain() / cyTotal(), 0, 1);
      setAttr(fabArc, 'stroke-dashoffset', String(FCIRC * (1 - ratio)));
    }
  }

  /* 只在值变化时写 DOM：每秒 4 次刷新也不产生多余回流 */
  function setText(el, v) {
    if (el && el.textContent !== v) el.textContent = v;
  }
  /* 输入框：正在输入（聚焦）时不覆盖用户的内容 */
  function setInput(el, v) {
    if (!el) return;
    var focused = (shadow && shadow.activeElement === el) || document.activeElement === el;
    if (focused) return;
    if (el.value !== v) el.value = v;
  }
  function syncNum(inp, key) {
    if (inp) inp.value = String(S.cfg[key]);
  }
  function setAttr(el, k, v) {
    if (el && el.getAttribute(k) !== v) el.setAttribute(k, v);
  }
  function cls(el, name, on) {
    if (el && el.classList.contains(name) !== !!on) el.classList.toggle(name, !!on);
  }

  function renderStatus() {
    var st = q('[data-role=st]');
    var txt = q('[data-role=stText]');
    var dot = q('[data-role=dot]');
    var want = 'st', text = '';
    cls(dot, 'pulse', S.up.run || S.cy.run || S.mt.run);

    if (flashText) {
      if (flashRec) want += ' rec';
      text = flashText;
    } else if (S.mode === 'up') {
      if (S.up.run) { want += ' live'; text = '计时中'; }
      else text = S.up.elapsed === 0 && !S.up.run ? '从 0 开始' : '已暂停';
    } else {
      if (S.cy.run) want += ' live';
      if (S.cy.phase === 'focus') text = (S.cy.run ? '专注中' : '专注') + ' · ' + phaseMin() + ' 分钟';
      else text = (S.cy.run ? (S.cy.phase === 'long' ? '长休息中' : '休息中')
        : (S.cy.phase === 'long' ? '长休息' : '休息')) + ' · ' + phaseMin() + ' 分钟';
    }
    if (st.className !== want) st.className = want;
    setText(txt, text);
  }

  var dotKey = '';
  function renderDots() {
    if (!dotsEl) return;
    var m = meterOf();
    var key = m.label;
    if (dotKey !== key) {
      dotKey = key;
      var h = '';
      for (var i = 0; i < m.num; i++) {
        var cl = i === 0 ? ' class="acc"' : (m.accents[i] > 0.7 ? ' class="sec"' : '');
        h += '<i' + cl + '></i>';
      }
      dotsEl.innerHTML = h;
      dotsEl.style.gap = m.num > 10 ? '5px' : '';
    }
    updateMetroBeat(false);
  }

  /* force=true 用于切到记录页；平时只在 recDirty 时重建，避免列表在休息期间反复入场 */
  function renderRecords(force) {
    var box = q('[data-role=recList]');
    if (!box) return;
    if (!force && !recDirty) return;
    recDirty = false;

    if (!S.recs.length) {
      box.innerHTML = '<div class="none">' + IC.empty + '<span>开始第一段专注后<br>这里会出现记录</span></div>';
      return;
    }

    var groups = [], map = {};
    for (var i = S.recs.length - 1; i >= 0; i--) {
      var r = S.recs[i];
      var k = dayKey(r.t);
      if (!map[k]) { map[k] = { t: r.t, rows: [] }; groups.push(map[k]); }
      map[k].rows.push(r);
    }

    var html = '', seq = 0;
    groups.forEach(function (g) {
      var fsum = g.rows.reduce(function (a, r) { return a + (r.focus || 0); }, 0);
      html += '<div class="day"><div class="dayh"><span>' + dayLabel(g.t) + '</span>' +
        '<b>' + mins(fsum) + ' 分钟</b></div>';
      g.rows.forEach(function (r) {
        var idx = seq++ % 14;
        html += '<div class="row" style="--i:' + idx + '">' +
          '<u>' + esc(r.name || '未命名') + '</u>' +
          '<b class="on">' + mins(r.focus || 0) + '′</b>' +
          '<button class="del" type="button" data-del="' + S.recs.indexOf(r) + '" title="删除">' + IC.trash + '</button>' +
          '</div>';
      });
      html += '</div>';
    });
    box.innerHTML = html;
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function renderCfg() {
    if (!panel) return;
    var c = S.cfg;
    var m = meterOf();

    setInput(q('[data-num=num]'), String(c.num));
    setInput(q('[data-num=focus]'), String(c.focus));
    setInput(q('[data-num=brk]'), String(c.brk));
    setInput(q('[data-num=long]'), String(c.long));
    setInput(q('[data-num=every]'), String(c.every));
    setInput(q('[data-num=bpm]'), String(c.bpm));

    var lo = q('[data-role=longOn]');
    if (lo && lo.checked !== !!c.longOn) lo.checked = !!c.longOn;
    var so = q('[data-role=sound]');
    if (so && so.checked !== !!c.sound) so.checked = !!c.sound;
    var dk = q('[data-role=dark]');
    var wantDark = isDark();
    if (dk && dk.checked !== wantDark) dk.checked = wantDark;

    var tv = panel.querySelector('[data-view=timer]');
    if (tv) tv.classList.toggle('has-long', !!c.longOn);

    var vol = q('[data-role=vol]');
    if (vol) {
      if (+vol.value !== c.vol) vol.value = c.vol;
      vol.style.setProperty('--p', c.vol + '%');
    }
    setText(q('[data-role=vVol]'), String(c.vol));

    Array.prototype.forEach.call(panel.querySelectorAll('[data-size]'), function (b) {
      cls(b, 'is-on', +b.getAttribute('data-size') === c.fabSize);
    });
    Array.prototype.forEach.call(panel.querySelectorAll('[data-den]'), function (b) {
      cls(b, 'is-on', +b.getAttribute('data-den') === c.den);
    });
    Array.prototype.forEach.call(panel.querySelectorAll('[data-cut]'), function (b) {
      var id = b.getAttribute('data-cut');
      var ct = cutOf(id);
      if (!b.getAttribute('data-glyph')) {
        b.innerHTML = rhythmSVG(ct.parts, { num: ct.num });
        b.setAttribute('data-glyph', id);
      }
      var tip = CUT_TIP[id] || '';
      if (b.title !== tip) { b.title = tip; b.setAttribute('aria-label', tip); }
      cls(b, 'is-on', id === c.cut);
    });
    Array.prototype.forEach.call(panel.querySelectorAll('[data-mtsnd]'), function (b) {
      cls(b, 'is-on', b.getAttribute('data-mtsnd') === c.mtSound);
    });
    var bu = q('[data-role=bpmUnit]');
    if (bu && bu.getAttribute('data-den') !== String(m.den)) {
      bu.innerHTML = unitNoteSVG(m.den);
      bu.setAttribute('data-den', String(m.den));
    }
    var mSt = q('[data-role=mSt]');
    if (mSt) setText(mSt, metroStatusText());
  }

  /* ---------------------------------------------------------- 主题 / 声音 */

  function isDark() {
    if (S.cfg.dark === null || S.cfg.dark === undefined) {
      return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    }
    return !!S.cfg.dark;
  }

  function applyTheme() { wrap.setAttribute('data-theme', isDark() ? 'dark' : 'light'); }

  function applyFabSize() {
    if (wrap) wrap.style.setProperty('--fab-size', (S.cfg.fabSize || 56) + 'px');
  }

  var ac = null, master = null, comp = null, noiseBuf = null;

  /* 音量映射：0–100 → 0–3.0 增益（+9.5 dB），后级压缩器当限幅用，避免削波。
     100 时比旧版（0.9 增益上限）大一倍以上。 */
  function applyVolume() {
    if (!master) return;
    var v = clamp(S.cfg.vol, 0, 100);
    master.gain.value = Math.pow(v / 100, 1.5) * 3.0;
  }

  function audio() {
    if (ac) return ac;
    try {
      var C = window.AudioContext || window.webkitAudioContext;
      if (!C) return null;
      ac = new C();
      master = ac.createGain();
      try {
        comp = ac.createDynamicsCompressor();
        comp.threshold.value = -2;
        comp.knee.value = 4;
        comp.ratio.value = 12;
        comp.attack.value = 0.002;
        comp.release.value = 0.15;
        master.connect(comp);
        comp.connect(ac.destination);
      } catch (e2) {
        comp = null;
        master.connect(ac.destination);
      }
      applyVolume();
      /* 白噪瞬态（节拍器 click 的“咔”头） */
      var len = Math.floor(ac.sampleRate * 0.03);
      noiseBuf = ac.createBuffer(1, len, ac.sampleRate);
      var data = noiseBuf.getChannelData(0);
      for (var i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    } catch (e) { ac = null; master = null; comp = null; return null; }
    return ac;
  }

  function wakeAudio() {
    var c = audio();
    if (c && c.state === 'suspended') { try { c.resume(); } catch (e) {} }
  }

  /* 单音：短促正弦，带指数衰减 */
  function pluck(c, t, freq, decay, vol) {
    var o = c.createOscillator(), g = c.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(freq, t);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, t + decay);
    o.connect(g).connect(master);
    o.start(t);
    o.stop(t + decay + 0.05);
  }

  /* 和弦铃音：基频 + 二三次泛音，比纯正弦更“亮”而不刺耳 */
  function chime(c, t, notes, vol, decay) {
    notes.forEach(function (n) {
      var at = t + n[1];
      var partials = [[n[0], vol], [n[0] * 2, vol * 0.16], [n[0] * 3, vol * 0.05]];
      partials.forEach(function (p, i) {
        var o = c.createOscillator(), g = c.createGain();
        o.type = 'sine';
        o.frequency.setValueAtTime(p[0], at);
        g.gain.setValueAtTime(0.0001, at);
        g.gain.exponentialRampToValueAtTime(Math.max(0.0002, p[1]), at + 0.012);
        g.gain.exponentialRampToValueAtTime(0.0001, at + decay * (i ? 0.55 : 1));
        o.connect(g).connect(master);
        o.start(at);
        o.stop(at + decay + 0.08);
      });
    });
  }

  /* 低频“啵”：删除记录 */
  function pop(c, t) {
    var o = c.createOscillator(), g = c.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(260, t);
    o.frequency.exponentialRampToValueAtTime(110, t + 0.09);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.12, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.13);
    o.connect(g).connect(master);
    o.start(t);
    o.stop(t + 0.16);
  }

  /* 全部提示音走这里（受“提示音”开关控制；总音量由 master 控制） */
  function sfx(name) {
    if (!S.cfg.sound) return;
    var c = audio();
    if (!c || !master) return;
    wakeAudio();
    var t = c.currentTime + 0.02;
    if (name === 'focus') chime(c, t, [[659, 0], [880, 0.13], [1046, 0.26]], 0.15, 0.36);
    else if (name === 'rest') chime(c, t, [[880, 0], [1174, 0.13]], 0.14, 0.3);
    else if (name === 'finish') chime(c, t, [[1046, 0], [1319, 0.1], [1568, 0.2]], 0.14, 0.28);
    else if (name === 'check') { chime(c, t, [[880, 0], [1174, 0.1]], 0.12, 0.26); }
    else if (name === 'start') { pluck(c, t, 660, 0.12, 0.08); pluck(c, t + 0.055, 880, 0.13, 0.07); }
    else if (name === 'pause') pluck(c, t, 520, 0.16, 0.08);
    else if (name === 'skip') pluck(c, t, 740, 0.12, 0.07);
    else if (name === 'tick') pluck(c, t, 900, 0.07, 0.065);
    else if (name === 'del') pop(c, t);
  }

  /* 节拍器 click：按设置分两种音色。
     digital 数字：高频正弦 + 高通白噪瞬态（清脆、短促、无文件）
       重拍(1.0) 1568Hz；次重(>=.8) 1318Hz；普通拍 1046Hz；切分音 880Hz 更轻。
     real 拟真：木质机械节拍器——带音高下坠的三角波木质共鸣体 + 正弦泛音 + 带通噪声敲击头，
       重拍更亮更长，次重稍低，普通拍短而干，切分音更高更轻。 */
  function metroClick(t, beat, si) {
    var c = audio();
    if (!c || !master) return;
    if (S.cfg.mtSound === 'real') { woodClick(c, t, beat, si); return; }
    var m = meterOf();
    var level, freq;
    if (si === 0) {
      var acc = m.accents[beat] || 0.62;
      level = acc;
      freq = acc === 1 ? 1568 : (acc >= 0.8 ? 1318 : 1046);
    } else {
      level = 0.34;
      freq = 880;
    }
    var out = c.createGain();
    out.gain.value = level * 0.5;
    out.connect(master);

    var o = c.createOscillator(), g = c.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(freq, t);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(1, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.055);
    o.connect(g).connect(out);
    o.start(t);
    o.stop(t + 0.07);
    mtVoices.push(o);

    if (noiseBuf) {
      var ns = c.createBufferSource();
      ns.buffer = noiseBuf;
      var hp = c.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.setValueAtTime(3000, t);
      var ng = c.createGain();
      ng.gain.setValueAtTime(0.0001, t);
      ng.gain.exponentialRampToValueAtTime(0.5, t + 0.002);
      ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.018);
      ns.connect(hp).connect(ng).connect(out);
      ns.start(t);
      ns.stop(t + 0.03);
      mtVoices.push(ns);
    }
    if (mtVoices.length > 16) mtVoices.splice(0, mtVoices.length - 16);
  }

  function woodClick(c, t, beat, si) {
    var m = meterOf();
    var base, dur, lvl;
    if (si === 0) {
      var acc = m.accents[beat] || 0.58;
      lvl = acc === 1 ? 1 : (acc >= 0.8 ? 0.86 : 0.64);
      base = acc === 1 ? 1180 : (acc >= 0.8 ? 1040 : 920);
      dur = acc === 1 ? 0.095 : (acc >= 0.8 ? 0.075 : 0.058);
    } else {
      lvl = 0.34; base = 1680; dur = 0.036;
    }
    var out = c.createGain();
    out.gain.value = lvl * 0.62;
    out.connect(master);

    /* 木质共鸣体：起音瞬间音高上冲再落回，衰减极快 */
    var o = c.createOscillator(), g = c.createGain();
    o.type = 'triangle';
    o.frequency.setValueAtTime(base * 1.55, t);
    o.frequency.exponentialRampToValueAtTime(base, t + 0.018);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(1, t + 0.0018);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(out);
    o.start(t); o.stop(t + dur + 0.03);
    mtVoices.push(o);

    /* 二次泛音：木头“板”的清脆边缘，衰减更快 */
    var o2 = c.createOscillator(), g2 = c.createGain();
    o2.type = 'sine';
    o2.frequency.setValueAtTime(base * 2.02, t);
    g2.gain.setValueAtTime(0.0001, t);
    g2.gain.exponentialRampToValueAtTime(0.42, t + 0.0015);
    g2.gain.exponentialRampToValueAtTime(0.0001, t + dur * 0.55);
    o2.connect(g2).connect(out);
    o2.start(t); o2.stop(t + dur + 0.03);
    mtVoices.push(o2);

    /* 敲击瞬态：带通噪声（中心频率随重/轻变化），给“咔”的木质感 */
    if (noiseBuf) {
      var ns = c.createBufferSource();
      ns.buffer = noiseBuf;
      var bp = c.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(si === 0 ? 2600 : 3400, t);
      bp.Q.setValueAtTime(1.1, t);
      var ng = c.createGain();
      ng.gain.setValueAtTime(0.0001, t);
      ng.gain.exponentialRampToValueAtTime(0.85, t + 0.0016);
      ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.016);
      ns.connect(bp).connect(ng).connect(out);
      ns.start(t); ns.stop(t + 0.03);
      mtVoices.push(ns);
    }
    if (mtVoices.length > 16) mtVoices.splice(0, mtVoices.length - 16);
  }

  /* ---------------------------------------------------------- 启动 */

  function mount() {
    load();
    build();
    applyTheme();
    applyFabSize();
    renderCfg();
    showView(S.ui.view || 'timer');
    placeFab(S.ui.x, S.ui.y);
    if (overdue) { overdue = false; S.cy.remain = 0; phaseDone(); }
    syncTicker();
    if (window.matchMedia) {
      try {
        mqObj = window.matchMedia('(prefers-color-scheme: dark)');
        mqHandler = function () {
          if (S.cfg.dark === null || S.cfg.dark === undefined) { applyTheme(); renderCfg(); }
        };
        mqObj.addEventListener('change', mqHandler);
      } catch (e) {}
    }
    setTimeout(probe, 1200);
  }

  /* 拉一份最新副本（带 _st 时间戳，绕过浏览器缓存） */
  function probe() {
    if (IS_PROBE || window.__studyTimerProbed) return;
    if (onMirror(SELFSRC)) return;         /* 本身就来自最新镜像，没什么可比的 */
    window.__studyTimerProbed = true;
    var s = document.createElement('script');
    s.src = MIRROR + '&_st=' + Date.now();
    s.async = true;
    s.onerror = function () {};
    (document.head || document.documentElement).appendChild(s);
  }

  /* 被新版本接管前，把现场收拾干净：停表、停节拍器、落盘、摘监听、拆 DOM */
  function destroy() {
    clearInterval(ticker); ticker = 0;
    clearInterval(mtTimer); mtTimer = 0;
    for (var i = 0; i < mtUi.length; i++) clearTimeout(mtUi[i]);
    mtUi = [];
    for (var j = 0; j < mtVoices.length; j++) { try { mtVoices[j].stop(0); } catch (e) {} }
    mtVoices = [];
    clearTimeout(saveT);
    clearTimeout(flashT);
    writeState();
    document.removeEventListener('click', onDocClick, true);
    window.removeEventListener('resize', onResize);
    if (visHandler) document.removeEventListener('visibilitychange', visHandler);
    if (mqObj && mqHandler) { try { mqObj.removeEventListener('change', mqHandler); } catch (e) {} }
    if (ac) { try { ac.close(); } catch (e) {} }
    ac = null; master = null; comp = null; noiseBuf = null;
    if (root && root.parentNode) root.parentNode.removeChild(root);
    root = shadow = wrap = fab = fabT = panel = arc = fabArc = null;
    timerStage = metroStage = tActs = mActs = dotsEl = miniEl = nameEl = cyLongRow = cyExtra = null;
  }

  var api = {
    version: VERSION,
    open: open,
    close: close,
    toggle: function () { isOpen() ? close() : open(); },
    start: function () {
      if (S.mode === 'metro') { if (!S.mt.run) metroStart(); }
      else if (S.mode === 'up') { if (!S.up.run) startTimer('up'); }
      else if (!S.cy.run) startTimer('cycle');
    },
    pause: function () {
      if (S.mode === 'up') pauseTimer('up');
      else if (S.mode === 'cycle') pauseTimer('cycle');
      else if (S.mt.run) metroStop();
    },
    destroy: destroy,
    state: function () { return S; }
  };

  /* 同页面被加载第二次：新版本就接管，旧版本/同版本直接退场 */
  var prev = window.__studyTimer;
  if (prev) {
    if (!isNewer(VERSION, prev.version)) return;
    try { prev.destroy(); } catch (e) {}
  }
  window.__studyTimer = api;
  window.StudyTimer = api;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
})();
