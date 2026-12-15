/*!
 * 学习计时 · Study Timer v5.4.3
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
 * 切分：每拍一套节奏型（等分 / 附点 / 切分 / 连音），按钮按当前分母画严格五线谱符号
 *       （x/2 以二分音符为一拍、x/4 四分、x/8 八分、x/16 十六分；细分音自动降级加符杠/符尾）。
 * 节拍器音色：数字（正弦 + 白噪瞬态，合成）/ 拟真（APK 内置 Traditional 采样，44.1kHz 原速内嵌）。
 * 设置持久化：localStorage 主存档 + 独立设置快照 + Cookie 镜像按时间戳取最新；隐藏/离开即落盘；跨标签页同步。
 */
(function () {
  'use strict';

  var VERSION = '5.4.3';
  var KEY = 'wbStudyTimer.v4';
  var CFGKEY = 'wbStudyTimer.cfg';     /* 设置快照（防旧版覆盖主存档） */
  var CKEY = 'wbst1';                  /* Cookie 设置镜像（防平台清 localStorage） */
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
     从 jsDelivr 等带缓存的分发点加载时，靠它把版本顶上来；
     镜像冷启动偶发 502 时再换回 jsDelivr 带时间戳兜底。 */
  var MIRROR = 'https://study-tool-06309.app.workbuddy.host/study-tool.js?sharecode=D5FNCE567N';
  var ORIGIN = 'https://cdn.jsdelivr.net/gh/feng-419/iirose-ai-parse@main/study-tool.js';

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
  function cutOf(id) { return CUT_MAP[id] || CUT_MAP.q; }

  /* 乐理换算：分母 den 为一拍时，占 f 拍的音符需要几层符杠/符尾。
     -1 = 空心符头（二分），0 = 四分，1 = 八分，2 = 十六分，3 = 三十二分，4 = 六十四分。 */
  function noteBeams(den, f) {
    var base = Math.round(Math.log(den / 4) / Math.LN2);   /* x/2=-1, x/4=0, x/8=1, x/16=2 */
    if (Math.abs(f - 1) < 1e-6) return base;
    if (Math.abs(f - 0.5) < 1e-6) return base + 1;
    if (Math.abs(f - 0.25) < 1e-6) return base + 2;
    if (Math.abs(f - 0.75) < 1e-6) return base + 1;
    if (Math.abs(f - 1 / 3) < 1e-6) return base + 1;
    if (Math.abs(f - 0.2) < 1e-6) return base + 2;
    return base + 1;
  }
  function noteWord(beams) {
    return beams < 0 ? '二分音符' : beams === 0 ? '四分音符' : beams === 1 ? '八分音符'
      : beams === 2 ? '十六分音符' : beams === 3 ? '三十二分音符' : '六十四分音符';
  }
  function cutTip(id, den) {
    var c = cutOf(id), i, seg = [];
    for (i = 0; i < c.parts.length; i++) {
      var f = c.parts[i];
      var w = (Math.abs(f - 0.75) < 1e-6 ? '附点' : '') + noteWord(noteBeams(den, f));
      if (seg.length && seg[seg.length - 1].w === w) seg[seg.length - 1].n++;
      else seg.push({ w: w, n: 1 });
    }
    var txt = seg.map(function (q) { return q.n > 1 ? q.w + ' × ' + q.n : q.w; }).join(' + ');
    if (c.num) txt = c.num + ' 连音（' + txt + '）';
    return txt + ' · 每拍';
  }

  /* 节奏符号：按当前拍号分母把一拍切分画成严格的五线谱记谱。
     den=4 时一拍是四分音符：e=两个八分（1 层符杠），s=四个十六分（2 层），d16=附点八分+十六分；
     den=8 时一拍是八分音符：q=带符尾的八分，e=两个十六分（2 层），s=四个三十二分（3 层）；
     den=2 时一拍是二分音符：q=空心符头，e=两个四分（不带符杠），t=四分三连音；
     全 SVG 随 currentColor 着色，几何统一在 56×34 视框内。 */
  function rhythmSVG(parts, opt) {
    opt = opt || {};
    var W = 56, H = 34, L = 8, span = 42;
    var yHead = 27.2, rx = 3.1, ry = 2.25, stemW = 1.45;
    var top = 6.6, gap = 3.15, bh = 2.0, stub = 5.6;
    var den = +opt.den || 4;
    var n = parts.length, i, k, acc = 0;
    var xs = [], sx = [], beams = [], dotted = [];
    for (i = 0; i < n; i++) {
      xs.push(L + acc * span);
      sx.push(+(xs[i] + rx - 0.35).toFixed(2));
      beams.push(noteBeams(den, parts[i]));
      dotted.push(Math.abs(parts[i] - 0.75) < 1e-6);
      acc += parts[i];
    }
    var out = '<svg class="rn" viewBox="0 0 ' + W + ' ' + H + '" aria-hidden="true">';

    /* 符头 + 符干 */
    for (i = 0; i < n; i++) {
      var px = +xs[i].toFixed(2), s0 = sx[i];
      out += '<ellipse cx="' + px + '" cy="' + yHead + '" rx="' + rx + '" ry="' + ry +
        '" transform="rotate(-20 ' + px + ' ' + yHead + ')"' + (beams[i] < 0 ? ' class="hollow"' : '') + '/>';
      out += '<path d="M' + s0 + ' ' + (yHead - 0.5) + 'V' + top + '" stroke-width="' + stemW + '"/>';
      if (dotted[i]) out += '<circle cx="' + (px + rx + 2.35).toFixed(2) + '" cy="' + (yHead - 0.7) + '" r="1.12"/>';
    }

    /* 符尾（孤立音符） */
    function flag(sx0, cnt) {
      for (var j = 0; j < cnt; j++) {
        var fy = top + j * gap + 0.35;
        out += '<path d="M' + sx0 + ' ' + fy.toFixed(2) + 'c3.3 1.0 4.2 3.3 2.6 6.6" stroke-width="' + stemW + '"/>';
      }
    }
    /* 符杠：可连杠的音符（beams >= 1）按连续段分组；段内逐层画主杠与局部副杠 */
    var runs = [], cur = null;
    for (i = 0; i < n; i++) {
      if (beams[i] >= 1) { if (!cur) { cur = []; runs.push(cur); } cur.push(i); } else cur = null;
    }
    for (var r = 0; r < runs.length; r++) {
      var run = runs[r];
      if (run.length === 1) { flag(sx[run[0]], beams[run[0]]); continue; }
      var maxB = 0;
      for (i = 0; i < run.length; i++) if (beams[run[i]] > maxB) maxB = beams[run[i]];
      for (k = 1; k <= maxB; k++) {
        var y = +(top + (k - 1) * gap).toFixed(2);
        var j = 0;
        while (j < run.length) {
          if (beams[run[j]] < k) { j++; continue; }
          var a = j;
          while (j < run.length && beams[run[j]] >= k) j++;
          var len = j - a;
          if (len >= 2) {
            var xa = sx[run[a]], xb = sx[run[j - 1]];
            out += '<rect x="' + xa + '" y="' + y + '" width="' + (xb - xa + 1.45).toFixed(2) + '" height="' + bh + '" rx="' + (bh / 2) + '"/>';
          } else {
            var idx = run[a];
            var beforeLast = idx !== run[run.length - 1];
            var x0 = beforeLast ? sx[idx] : sx[idx] - stub;
            out += '<rect x="' + x0.toFixed(2) + '" y="' + y + '" width="' + stub + '" height="' + bh + '" rx="' + (bh / 2) + '"/>';
          }
        }
      }
    }

    /* 连音数字（三连 / 五连） */
    if (opt.num) {
      var cx = (sx[0] + sx[n - 1]) / 2;
      out += '<text x="' + cx.toFixed(2) + '" y="4.9" text-anchor="middle" font-size="6.4" font-weight="600">' + opt.num + '</text>';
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
      var nv = +c[k];
      if (!isFinite(nv)) nv = CFG0[k];
      c[k] = clamp(Math.round(nv), LIMITS[k][0], LIMITS[k][1]);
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
    if (!S.cfg.longOn && S.cy.phase === 'long') {
      S.cy.phase = 'brk';
      if (S.cy.run && S.cy.endAt) S.cy.endAt = Math.min(S.cy.endAt, Date.now() + cyTotal());
      else if (!S.cy.run && S.cy.remain > cyTotal()) S.cy.remain = cyTotal();
    }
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

  /* ---------- 本地持久化 ----------
     localStorage 主存档（v5 全量）+ 独立设置快照 + Cookie 设置镜像。
     平台清 localStorage、配额写满、或旧版本把主存档写回老结构时，都能从较新的一份恢复设置。
     Cookie 只放设置/标签/界面模式（约几百字节），记录表仍只在 localStorage。 */
  function readStore(k) {
    try { var raw = localStorage.getItem(k); return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
  }
  function readCk() {
    try {
      var m = document.cookie.match(new RegExp('(?:^|;\\s*)' + CKEY + '=([^;]+)'));
      return m ? JSON.parse(decodeURIComponent(m[1])) : null;
    } catch (e) { return null; }
  }
  function writeCk(obj) {
    try {
      var v = encodeURIComponent(JSON.stringify(obj));
      if (v.length > 3600) return;
      document.cookie = CKEY + '=' + v + '; path=/; max-age=31536000; SameSite=Lax';
    } catch (e) {}
  }
  function mergeSnap(d, snap) {
    if (!snap || typeof snap !== 'object' || !snap.cfg || typeof snap.cfg !== 'object') return;
    d.cfg = d.cfg && typeof d.cfg === 'object' ? d.cfg : {};
    for (var k in CFG0) {
      if (!Object.prototype.hasOwnProperty.call(CFG0, k)) continue;
      if (snap.cfg[k] === undefined) continue;
      if (snap.cfg[k] === null && k !== 'dark') continue;
      d.cfg[k] = snap.cfg[k];
    }
    if (typeof snap.label === 'string') d.label = snap.label;
    if (snap.mode === 'up' || snap.mode === 'cycle' || snap.mode === 'metro') d.mode = snap.mode;
  }

  function load() {
    try {
      var d = readStore(KEY);
      var sk = readStore(CFGKEY);
      var ck = readCk();
      if (!d && !sk && !ck) return;
      if (!d || typeof d !== 'object' || Array.isArray(d)) d = {};
      /* 三份快照按时间戳取最新设置；旧版无 ts 的主存档不会压过新写下的设置键/Cookie */
      var snaps = [d, sk, ck], best = null, bts = -1;
      for (var si = 0; si < snaps.length; si++) {
        var sn = snaps[si];
        if (!sn || typeof sn !== 'object' || !sn.cfg || typeof sn.cfg !== 'object') continue;
        var sts = +sn.ts || 0;
        if (sts > bts) { bts = sts; best = sn; }
      }
      if (best && best !== d) mergeSnap(d, best);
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
      if (S.ui.view !== 'timer' && S.ui.view !== 'records' && S.ui.view !== 'settings') S.ui.view = 'timer';
      if (typeof S.ui.x !== 'number' || !isFinite(S.ui.x)) S.ui.x = null;
      if (typeof S.ui.y !== 'number' || !isFinite(S.ui.y)) S.ui.y = null;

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

  var saveT = 0, saveDirty = false, lastSync = 0;

  function writeState() {
    saveDirty = false;
    var ts = Date.now();
    var payload = {
      v: 5, ts: ts, cfg: S.cfg, mode: S.mode,
      up: S.up, cy: S.cy, mt: S.mt,
      label: S.label, recs: S.recs, ui: S.ui
    };
    try {
      localStorage.setItem(KEY, JSON.stringify(payload));
    } catch (e) {
      /* 配额不足 / 被禁用：裁掉旧记录再试一次主存档 */
      try {
        var slim = fill({}, payload);
        slim.recs = S.recs.slice(-20);
        localStorage.setItem(KEY, JSON.stringify(slim));
      } catch (e2) {}
    }
    var snap = { ts: ts, cfg: S.cfg, mode: S.mode, label: S.label };
    try { localStorage.setItem(CFGKEY, JSON.stringify(snap)); } catch (e3) {}
    writeCk(snap);
  }

  function save() {
    saveDirty = true;
    clearTimeout(saveT);
    saveT = setTimeout(writeState, 120);
  }

  /* 页面隐藏 / 离开时同步落盘，避免改完设置立刻重进平台丢掉防抖窗口内的修改 */
  function flush() {
    clearTimeout(saveT);
    saveT = 0;
    if (saveDirty) writeState();
  }

  /* 另一个标签页 / iframe 改了设置：同步内存与界面，避免旧实例再用过期配置写回 */
  function syncFromStorage(raw) {
    try {
      var d = JSON.parse(raw);
      if (!d || typeof d !== 'object' || !d.cfg || typeof d.cfg !== 'object') return;
      if (typeof d.ts === 'number') {
        if (d.ts < lastSync) return;
        lastSync = d.ts;
      }
      var k, v, apply = null;
      for (k in CFG0) {
        if (!Object.prototype.hasOwnProperty.call(CFG0, k)) continue;
        v = d.cfg[k];
        if (v === undefined) continue;
        if (v === null && k !== 'dark') continue;
        if (S.cfg[k] !== v) { if (!apply) apply = {}; apply[k] = v; }
      }
      var lblDiff = typeof d.label === 'string' && d.label !== S.label;
      var modeDiff = (d.mode === 'up' || d.mode === 'cycle' || d.mode === 'metro') && S.mode !== d.mode;
      if (!apply && !lblDiff && !modeDiff) return;
      if (apply) for (k in apply) if (Object.prototype.hasOwnProperty.call(apply, k)) S.cfg[k] = apply[k];
      sanitize();
      if (typeof d.label === 'string') {
        S.label = d.label;
        setInput(q('[data-role=label]'), S.label);
      }
      if (d.mode === 'up' || d.mode === 'cycle' || d.mode === 'metro') S.mode = d.mode;
      applyTheme();
      applyFabSize();
      applyVolume();
      placeFab(S.ui.x, S.ui.y);
      if (isOpen()) placePanel(true);
      renderCfg();
      render();
    } catch (e) {}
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
    /* 拍号：分子 1–16 步进 / 直接输入，分母 2-4-8-16 四档 */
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
    '.bpmunit{position:absolute;right:2px;bottom:6px;font-size:9px;font-weight:500;line-height:1;letter-spacing:.07em;',
    'color:var(--sub);pointer-events:none;opacity:.85;}',
    '.mcut{display:block;margin-top:5px;}',
    '.cuthead{display:flex;align-items:baseline;gap:8px;margin-bottom:4px;font-size:11.5px;color:var(--sub);}',
    '.cuthead>.lab{flex:none;width:24px;}',
    '.cutgrid{display:grid;grid-template-columns:repeat(5,1fr);gap:3px;}',
    '.cutgrid button{height:33px;padding:2px 3px;border-radius:7px;background:var(--field);color:var(--sub);',
    'display:grid;place-items:center;transition:background .15s,color .15s,transform .1s;}',
    '.cutgrid .rn{width:100%;height:100%;display:block;overflow:visible;}',
    '.cutgrid .rn ellipse,.cutgrid .rn rect,.cutgrid .rn circle{fill:currentColor;}',
    '.cutgrid .rn ellipse.hollow{fill:none;stroke:currentColor;stroke-width:1.5;}',
    '.cutgrid .rn path{fill:none;stroke:currentColor;stroke-linecap:round;}',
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
  var visHandler = null, mqObj = null, mqHandler = null, unlockHandler = null;
  var saveVisHandler = null, storageHandler = null;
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
      '<div class="bpmwrap"><input class="time bpmval" type="text" inputmode="numeric" maxlength="3" data-num="bpm" aria-label="速度 BPM" value="96"><span class="bpmunit" data-role="bpmUnit">BPM</span></div>',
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

  function q(s) { return panel ? panel.querySelector(s) : null; }

  /* ---------------------------------------------------------- 事件 */

  var drag = null, fabPtr = false, holdEnds = [], recLockT = 0, probeT = 0;

  function bind() {
    fab.addEventListener('pointerdown', onDown);
    fab.addEventListener('click', function () {
      /* 指针点击已由 pointerup 处理；这里只接键盘 / 读屏激活 */
      if (fabPtr) { fabPtr = false; return; }
      isOpen() ? close() : open();
    });

    q('[data-role=close]').addEventListener('click', close);
    q('[data-role=recsBtn]').addEventListener('click', function () {
      showView(S.ui.view === 'records' ? 'timer' : 'records');
    });
    q('[data-role=gear]').addEventListener('click', function () {
      showView(S.ui.view === 'settings' ? 'timer' : 'settings');
    });

    /* 记录行右侧垃圾桶：先滑出，再重排（重排会更新当天合计） */
    var recLock = false;                 /* 滑出动画期间锁住删除，避免旧下标误删下一条 */
    q('[data-role=recList]').addEventListener('click', function (e) {
      if (recLock) return;
      var b = e.target.closest && e.target.closest('[data-del]');
      if (!b) return;
      var i = parseInt(b.getAttribute('data-del'), 10);
      if (isNaN(i) || i < 0 || i >= S.recs.length) return;
      recLock = true;
      b.parentNode.classList.add('gone');
      S.recs.splice(i, 1);
      recDirty = true;
      sfx('del');
      save();
      recLockT = setTimeout(function () { recLock = false; renderRecords(true); }, 190);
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
      holdEnds.push(end);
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
    /* 刷新后计时仍在跑时，浏览器可能拦截自动播放：首次触碰页面时解锁音频 */
    unlockHandler = function () {
      document.removeEventListener('pointerdown', unlockHandler, true);
      if (anyRunning()) wakeAudio();
    };
    document.addEventListener('pointerdown', unlockHandler, true);
    window.addEventListener('resize', onResize, { passive: true });
    visHandler = function () {
      if (!document.hidden) render();
    };
    document.addEventListener('visibilitychange', visHandler);
    saveVisHandler = function () { if (document.hidden) flush(); };
    document.addEventListener('visibilitychange', saveVisHandler);
    window.addEventListener('pagehide', flush);
    storageHandler = function (e) {
      if ((e.key === KEY || e.key === CFGKEY) && e.newValue) syncFromStorage(e.newValue);
    };
    window.addEventListener('storage', storageHandler);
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
    fabPtr = true;                       /* 紧随其后的合成 click 需要跳过 */
    setTimeout(function () { fabPtr = false; }, 80);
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
    if (!c) return;
    S.mt.run = true;
    mtBeatIdx = 0;
    mtEvtIdx = 0;
    mtBeat = -1;
    mtBeatStart = c.currentTime + 0.06;
    mtTimer = setInterval(metroSched, 25);
    metroSched();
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
      for (var u = 0; u < mtUi.length; u++) clearTimeout(mtUi[u]);
      mtUi = [];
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
    } else if (S.mode === 'metro') {
      if (S.mt.run) { want += ' live'; text = '节拍器运行中'; } else text = '节拍器';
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
      var gk = id + '@' + c.den;
      if (b.getAttribute('data-glyph') !== gk) {
        b.innerHTML = rhythmSVG(ct.parts, { num: ct.num, den: c.den });
        b.setAttribute('data-glyph', gk);
      }
      var tip = cutTip(id, c.den);
      if (b.title !== tip) { b.title = tip; b.setAttribute('aria-label', tip); }
      cls(b, 'is-on', id === c.cut);
    });
    Array.prototype.forEach.call(panel.querySelectorAll('[data-mtsnd]'), function (b) {
      cls(b, 'is-on', b.getAttribute('data-mtsnd') === c.mtSound);
    });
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
        comp.threshold.value = -3;
        comp.knee.value = 2;
        comp.ratio.value = 20;
        comp.attack.value = 0.001;
        comp.release.value = 0.12;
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
    if (c && c.state === 'suspended') {
      try {
        var p = c.resume();
        if (p && p.catch) p.catch(function () {});
      } catch (e) {}
    }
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
     real 拟真：APK SoundFont 的 Traditional 原始采样（woodClick），重拍用 forte 铃木音、
       次重/普通拍/切分用 weak 木鱼音，只在播放速率与小音量上做乐理区分。 */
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

  /* 拟真音色：APK 内置 SoundFont（metronome_soundfont_3.sf2）的 Traditional 预设原采样：
     forte（重拍，带铃尾）与 weak（普通拍）。保留原始 44.1kHz 采样率，仅裁剪首尾、余弦淡出并
     归一到 0.70 峰值（默认音量下峰值 < 0dBFS，不触发限幅失真），播放时再做 -4dB 高架柔化。 */
  var REAL_SND = {
    hi: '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Tv9R/zD/Sf+8/0gAqQDgAB8BYQFaAfMAaQAcAA0A9/+h/0X/F/8Y/wv/8/4V/5n/SwC/ANsA2wD3ABEB+ACzAIYAfQBdAOr/Sv/f/tf+/P4a/z3/kf8IAF0AawBmAJwA+wA0ARYBxwCDAEUA3P9R//D+8/4p/0b/Nv83/3X/1/8YAEUAkQACAUoBLQHCAGAAKwABALD/Xv8+/0v/Qv8P/+f+Gv+b/yAAbAChAOQAFAEFAbYAdABmAG8APwDN/13/KP8S//z+7v4q/6v/KwBjAGYAfAC8APIA9gDSAMEAsgBxAOf/XP8e/yr/P/8//0v/iP/d/xIAHwBBAKYAEQE8ARUB0gCfAGQAAwCU/1z/a/9//2b/MP8u/2//yf8LAEwAqAAOATUBAgGrAHoAcQBVAAkAuv+N/3H/Pv/8/vH+QP/D/yIATwBzALEA3wDeALoArAC+ALYAYQDe/3b/Sv81/x3/GP9R/7H//P8NABoAVAC1APkABwH1AOwA0gB+APr/j/9t/3f/cv9R/0f/bf+l/8X/5f80AK8AGAEtAQIB0gC0AIkAOADp/8L/uv+Y/0z/B/8N/1X/qv/o/y0AiADYAOwAxwCmALAAwACfAEkA7v+u/3b/MP/y/vr+Sf+l/9b/6v8UAF0AnACyALcA0ADqAMkAYwDp/5n/df9W/y7/HP88/3H/if+M/63/CQB4AMIA1QDVANQAuQBnAAMAw/+1/6n/eP8z/xD/I/9F/2T/mP/5/3AAugDAAKIAngCoAJcAXwAjAP3/1v+M/yv/8v4G/0f/gP+n/9//KgBrAIEAfgCTAMIA2gCuAFcABgDM/4//SP8W/yL/Wf+E/4v/k//F/xcAXgCFAKUA1ADoAL0AWgD+/8//uP+S/1z/P/9G/1P/Tv9U/43/+f9kAJoApwCvALkApwBuADEAEgAFAN3/if83/xf/KP9G/2L/mP/y/0wAeQB5AHsAnAC9ALYAhgBRACQA7P+V/z7/HP85/2j/gv+V/8D/BQA8AFsAdACqAOMA7QC2AGQAIgDx/7n/ev9W/1//ef96/2z/ef+8/xcAYQCPALYA3wDiAK4AYgAuABsABADO/4n/Xf9Q/0v/Rf9c/6f/DQBcAHkAhACaALQAsACNAGkAVAAzAO3/jf9F/zL/Qv9T/2f/lP/c/x0APABJAG0AqQDOAMUAmABoADgA9/+g/1v/Sf9d/2v/Z/9p/5H/z/8IADMAaQCsAN8A2ACfAF8ANwAUAOH/o/99/2//Y/9G/zb/U/+j//r/OABhAIsAsQC2AJgAcQBeAFMALADf/5D/Xv9I/zr/Mv9O/5L/4P8RACcAQwBwAJwAqQCbAIYAcwBHAPX/mf9f/1D/Uv9P/0//bf+g/8v/5v8JAEkAkwC5ALAAjABoAEEABwDA/47/ff94/2L/Qf83/1r/lf/N////PQB+AKQAmwB3AF8AVABAAA0A0f+i/4H/Xf83/yv/Tv+S/8//9v8ZAEYAcQCFAH8AeQB+AHYARgD5/7T/iv9x/1r/Tv9h/5D/vv/X/+j/EQBMAIAAlgCXAJEAggBVAA0Ayv+o/5//kf96/2n/dP+Q/6z/yP/6/0AAgQCbAJAAewBtAFsAMwADAOH/zf+x/4X/XP9X/3j/qP/P//j/KgBcAHcAdQBsAHIAegBqADsABQDa/7f/jv9q/2X/g/+x/9H/4////ysAVgBvAHoAiQCWAIkAWAAWAOP/xv+y/5r/iv+S/6n/uv/D/9n/CwBMAHsAjQCQAI8AgwBeACwABADy/+P/xf+d/4X/if+d/7T/0v8DAD8AawB5AHQAcwB5AHIAVwAyABQA9//P/57/fP99/5n/t//P/+v/FAA7AFIAWgBnAH0AiQB3AEoAGwD0/9L/rP+O/4v/oP+z/7r/wv/d/woANwBVAGsAgACKAHcATAAeAAEA7v/Y/7n/oP+Z/5z/n/+m/8T/+f8wAFIAXwBnAHAAbQBZADsAJgAWAPz/0f+m/4//kf+c/6r/wf/o/xUAMwA9AEYAWABsAG4AWwBBACgACADe/7D/mP+a/6j/sv+4/8n/5v8FABwAMQBOAG0AeQBnAEQAJQANAPP/1P+7/7P/s/+u/6T/p//C/+z/EgAsAEMAWQBkAFoAQgAvACUAGAD9/9n/vP+t/6T/n/+j/7z/5P8IABwAKAA5AEwAVQBQAEYAPgAxABUA6//G/7T/sv+y/7X/wv/a//T/BQAQACQAQgBcAGIAWABHADUAHQD7/93/zv/O/8z/w/+8/8X/2v/z/wkAIQA/AFgAXgBQAD4AMgAoABcA/v/p/9z/0P/B/7X/uv/S//H/CAAZACsAPgBIAEUAPQA6ADkALgAUAPX/3f/P/8X/vv/C/9T/7f///wcAEQAjADgARABGAEMAQAAzABkA+f/j/9r/2f/U/8//0v/d/+r/9P8BABkANQBGAEgAQAA3AC0AHgAJAPj/7//q/9//0P/I/8//4P/x/wEAFQArADoAPAA1AC8ALwArAB4ACwD6/+z/3v/O/8b/zP/e//D//P8GABMAIQArAC0ALwAzADQAKAAQAPj/6P/f/9b/0P/S/9z/5v/s//D//P8QACQALwAyADIALwAkABAA/f/y/+3/5//d/9P/0v/Y/9//6P/2/woAHwAqACoAJwAlACMAGgANAAIA+v/w/+H/0v/N/9P/3//p//T/AgASABwAHgAeACMAKAAnABwADQD///P/5f/Z/9T/2v/k/+r/7v/0////DQAYAB4AJQArACoAHwAOAAAA+P/y/+n/4v/f/+H/4//j/+j/9f8GABUAHAAfACIAIgAcABEACAADAP//9v/p/9//3f/f/+L/6P/y/wEADQATABQAFgAbAB0AGgAUAA0ABgD7/+7/4//g/+T/6f/t//H/+P8BAAgADAASABoAIQAgABgADgAGAP7/9v/u/+v/7P/u/+3/7P/v//n/AwALABEAGAAdABwAFQANAAgABgABAPr/8//v/+3/6//q/+7/9/8CAAoADQAQABMAFQATABAADQALAAcA///1/+7/7P/t/+7/8f/3//7/AwAFAAcACwARABQAEwAPAAsABgD///b/8f/x//L/8//y//P/9//8/wAABAAKABAAEwASAA0ACAAFAAIA/f/5//f/9v/0//L/8f/0//r/AQAFAAgADAAPAA4ACwAIAAgABwADAP7/+f/2//T/8v/y//X/+/8AAAMABAAGAAkACwALAAsACgAJAAUA///5//b/9v/2//b/9//5//z//v///wIABwALAAwACwAJAAcABAAAAPz/+v/6//n/+P/2//b/+P/8//7/AQAFAAkACgAJAAYABQAFAAMAAQD+//z/+v/4//b/9v/5//z///8BAAMABQAHAAcABgAGAAcABgADAP///f/7//r/+f/5//r//f/+////AAACAAQABgAHAAcABwAGAAMAAAD+//3//f/8//v/+//8//3//f///wEABAAGAAYABgAFAAQAAwACAAAA//////7//P/7//v//P/+////AAACAAQABAAEAAMABAAEAAMAAgAAAP///v/9//z//P/9//7//////wAAAQACAAMAAwADAAQAAwACAAAA//////7//v/+//7//v////////8AAAEAAgADAAMAAwACAAEAAAAAAAAAAAD///7//v/+//7//////wAAAQACAAIAAQABAAEAAQABAAEAAAAAAP/////+//7/////////AAAAAAEAAQABAAEAAQABAAEAAQAAAAAA/////////////////////wAAAAAAAAAAAQABAAEAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    lo: 'AAAAAAAAAAAAAAAAAAAAAAAAAQAAAAEAAQABAAEAAQAAAAEAAQABAAEAAQABAAEAAQACAAIAAQADAAEABAABAAQAAQADAAEAAQACAAYAAQD3/+//4P/T/9z/6P/u//P/9f/y//T/8//m/+j/CwAvACoAEwA/AHgAVQDu/8v/5//1/z8ApwCtAGEAbwBtAP//x/8RABYA6f8IADEANQCoAPcAWQCB/5D/FAB+AG4Alf/G/mv/ggAqAA3/jP49/jr+Q/9JAOr/Q//c/6AArACwACQBqwERAl8CVALfAf4A8P9q/5j/tv+I/xgAQgE0AYj/Kv57/kn/e/9I/+v+bP6B/lz/qf8M/9H+Vv+N/1z/af/0//gAoAGxANv+Xf4I/2H/fP+//5v/g/8sAGAACACOACkBrAAaAUYDmQSxBCIFnAQGArH/bv43/Sj9fP5g/34AVwEP/978wf55/6z8mv2/AKH9cfnU/bQDSgLL/ir9qfta/UAA7PwA+xICJgbmBcgNpgrE4925dLd/y7Lbw/dzJKFEiU6QTRg/1SgnHxgW8vtq75oBhwsIBrMRQBku/V7j1ODp0iPGv+ELApT9L/Nj9dPszeHp5iXmS9cB2CvuKQRsEn4cxyQGLTkt/iBbE5sCUudS19fjjvfeBIwSdhe9EdgZJSwMJxIP6AfvEw8cYx7sHucJ+toEu8XAe83q0JXhrv65Du8LkvlC29THdM8S4efrbfOf/I8I3hZCHtsXORCNFHkcqx44IG8daQ7xAzgIBAe4AQcR7iV7JoUhrx0RBS3hHNH604Tdm++OBHgOSg/WE0AY5Ait6UzUec2Yz1rhwvWR+QYBVxkbKFAknxcI+5XXIclY0DThGfsVGiE6eVWZWcZCDB8U8tDGdbmezaHsuAheHtMoWiLHC3P0qORH03HGlc1/3B3m6/PzAcEBcfyN/g4DrANU/Vjtw9nP0GPbOvN7DjouIEqCTFA72yyuGUL8R+vN6qbvxwXiKzxBNDuqJ/EJ7+gA11PTF8+HzR/ar+3p+WoAJAR9/VnvOuiS6RPwUv4CDJAOARDMGXAkhyppKu8e8g83C74KFgXEARMCg/0u+ub5pO5w5Ibxy/wa8W/vmQCkAvn8EQa/Bqv4XPp0C/cWYB32H0AaKA3899/gqtQY03XZregZ+fAHwBRcEzcJTwdY/4PqXuT37sP1LAAvETgXGRPGCkD8GPWs+Tj3Oe5+6lPlv+Bi6in4GPlT86r00/3WBvkLSQ4jC1QGCwmWC0MHDg06HewhuSCMJVYhvxNMDnIJ8f2u+Ur7kPmK/HEF0wzoFsYfWhfaAPrqXNZaxKLAZ8wH3MXoXPMc/NcAuPxG8Arqj/PO/nYBMgcvFCsfKCizLM8icRIBClEFAQHJANf++ftZBb8Wqh9lH/0aDA5u+BLnpORj6qvsg+6E9Lv2Y/RL9jL51Pc+9vjxWOk161v9xg8LF8sVMhAECiIGXwPNAOz9rPdh8OrvWPWE9uPun+SS4HvlLe8g+OH7l/jx9Mz54gREDT0OoQjyAQ0AwwHfBZINIxJxDssLmg7kDosNPQ7kCgIGCwnBDVwNtw0CCwwA0fko/ukAEgC5/8b6TPfXAbgPZhHXDAoKowTp+qrxAOy857TgnNs14eTqEPDR+VkJXA2yBVACdwGi+3r4Pvqw+rr9Iwh3FGofICYSIg4YvhIdDzgISwRQBLcDAQecD4US1wyGBgD/CPPZ6SDneeTg4XDlV+vf6+LpcuuQ7dvr3eqf72j1cffd+wAH9hClEiYQCA5ACzgGTf/5+d36QgB8BLMHWgytDzoQExDrDrgLAAn4B0oF8/159XvyNPZt+z/+j/+UAtgF2wEM9jnvYfPu+CL7Gf9xA1cFUQjMCYAErP0P+ov3S/jm+xj7r/vLBrIOXgcBAYYGMAo8BqYE/Qb8BSoBCv6R/wQC/gDL//D/efqy8vP00fyb/pz/jAQZBZcDlgieCysEP/v8+D/8GwR9ClQHbf7k92b0svPU9pT7Wf+N/wv9gf3t/Vv00eq78YT+SwIbBNQFx/8U+xkAPgSfA8wDdAFP/Vf+yP6G+dv2p/j5+yMEEQyODOgMkA3tBIP7W/zi/oAB8wm8DcsJAgwbD3cHEwI4BH39qe9L66fuCPNn+lYBiQIAAaIAywK7Bf8D2P3z+Df2IviCA48O8gzOBgEHeQfLAY77u/n2+Db2+/bp/lgD6vym90n6B/vz+C76/Plv+Of9EAUzBr8HpAsSDG4LsgkWApj6NPln+L34R/4EAxEEiAbAB/wE8gDj+Y3yX/U3/WD9r/ty/vz9m/u2/94C8f3L+hEAHgcyCr0IywQ0AggDCgYOCeAIjQJU+cL0Yfcz+kb3u/QH+uQBVAYkCkcMhwdpAQsDxwgQCssG9gOiAez5h+616zjzTfcW9a333/+BBNMEOQaiCUcJGQMYAVcIaAo6AiMAogT8ASkCpw2NDqj+kPcr/AT5h/Lp9tD+UAGYAncEAQPg/A7zyer869D03Pmu+NP7QQW8CBAE1AJfAyj9T/qJAs8GywKJA9MGTQUaBocGOv97/lAJyQtDBGgBuP8i/3kJfhB9Bh7+cgBh/ur5xPyD/WH4qvYb96z1A/UE9M/yMPSO8nLuofNX/sABDQL0A6AAsPukAEsMyxNXE+IN+wizBs4HNg9hFm4SvAycEQcWyRFgDGMDfPXr8WD47fji9tj4yfWN7/PugO3i6T3tkPHx8Ebzj/Yq9Ir0sfmW+gH9qgazDDQMLwzeCbAFrQksEy4WyBHmCtsDlv+t/tb+Tf7I+9T4ufnx/AD+cf1o+vHzX/Fw+DYD/ArZDp4NgQaR/Bb3H/pN/Xr4afTZ+J78IP2/AREEsvxj9hb3QPd69uL4n/ywAroKug0HDNkKLgibBYgI/AlyBFMB+wOxBBIESwVEAsH52vQP9vz2wvXI91D92f+Z/kH+oP1j/CIAjAVWBEABBgH2/t7/EAkfDo0JpwUzATT5Q/pJBAIImgWgAhP8//ju/r8BLv8nAa4BPPzS/NwCbQO9AtYCfvyt9qD5OvwW+oL54/gy90P5hPvB+Pn2KfrC/fv/PgIdBjoMuBGTFHgW2RUzEWcNGAy2COoDBwHx/nL8VPkq9iP2A/hG9uTyyPCb7WLtjfOv9lv2Z/1gBOv/XPvd/aD9mPzTAQAFoQJeArQDwAVZDLoQDQ3nCeAJ6AfDBjEH3wQRBLgFwgBm+UL6l/2d/ML8hP2X+2/8hv7a+Xj1/fvTBG0EtP9W/zEBVwAf/sD9Z/44/24CCQe7CcoJEwc4A2kC8gET/Oz23PgG+vr3qfvCAY4BaQENBV0D6/70Ad4GbgT8/3r+Pf0S/MT8Y/0+/Nn6pPo0/Kb9Kfy8+Kz3O/xaBJ8JcAn6B6oGEgQJA70FIAcJBd8DrQSfBKEDEgL8/kP7//iX+Xn88Pxh+X74Z/0gALP8q/lN+ov7n/yj/pMAPAL4A1YErAKtALD/JgBHARoBAwAEAfoCDgH0+0z5d/nx9+z1Uvj9/csBIAQ4COIKgQjvBcIHDQh2Ain+HwDrAtICuAEk/3z7LfuR/Jz6zvdS+M35avue/k4BBgPnBWQGhgMOBCcH3ARnAegD2QXAA6YFQwoKCAgCff+g/Kb3bvam+Hn5XvsCAC8Bkf3f+kj52fYQ+cYAeQTzAxgJow9QCyICMgCYAcAAygEAAywAnv8MA2wBevz5/dMBugF3Ao4Dw/5X+xsBdgVaAUL/vgMwBYEAWPtA9/HzpvIW8dTtY+5r9Vz8C//EAGMDkgTvA6YD/gR/CBQN5A+jDzEObw3/DDEKQgSa/woAKAFi/hD7f/qz+jf7f/zu+5j6x/tw/Bb6Y/na+nD7T/5mAyoDnf+RAVMGDAhaB4cCp/oU++8EzQlsBtADEwMXAKH7yveG91/7DP6I/iwCAgZTBesFxglBCY8EyAH/AO8B7QMjAuj/TAS0CFMG4gNyA6r/Ifxb+0z32vIy9eb5yPzaAOcCJwBS/5oAMfwy9m34mv8TA9wCgwL3AqsDtAII/tf4c/gB+hH4+/dm/vEBYv1X+8H+ZABUAg8HMwaPAGD/XgBXAOkCLwTeARkDIQOO+mn3of8gAiz+sQGSBdIBuQE0BiwFYwFu/wn+2wDzBSgFiQQ0CSAILAF/ADIBIPtQ9wr6c/wo/hYA5/6a/aD+sv0z/Hn9z/wW+nn7mP4C/5n//gDNAM8BGARbAhP+i/2qAF8DfQRiBJQDogIxAfD+7fzU/DP/NwJjA+8Bqf/W/zMDlwVQBNgBPwB2/8L/FP8T/NL7gf+W/zP8W/3JAKgARwC/AIn9TfnH+Rb9OP+u/ln8RvxK/zcA7f7K/44AIP4u/Hr90QCiBDIHUghxCUIJBwhJCOQGTQGM/nYAaf/a/Dv/YALWAeYACACf/aL7l/rn+av6pvvt+3n9j/42/tD/fwHi/5L/dAA5/bf8ggNpBZEAZALwCMkICQUWA3EB0gH0BHEEGQAf/ngBUAfJCOgDdAHvA5sCMP7t/Sz+t/xq/nP/yvt4+kL9wf5gAJsBOf/n/hECkf9M+gv8cv/Q/S38kfxe/Fj7f/lI+r4AXwTSAOz/mgFi/vz9CQM6AAz54PsaAS8AXwLcBikEhwCXAQAAlv1QAfIERAPRAQ0CXwEkAocEuAS+A2sEFwQi/1n5wPje+w/9hPy4/Gn89/ts/WP+Tf2+/Kb84Pwq/1QAyP5kAbMGkwQt/lT9zP9jAVgC0P9+/Mf/ggNBAFj+IQESADP99P50/4v9bACLBAkD9ADzAe4BMQH5AfIBygBrAVACEQBs/XT/AAQ+BAcBMgGKA68CdwAy/3j8Nvqy++38JvtC+gf8i/6C/2P8Gvcs9bH2RPm6/YwAbv47/oED8QX2A7kEXwfsBsMESAKD//n+XAD6ALgBVwNEBA4FKgWYAZj8avs5/Vv9lPoc+Xn8bwBZ/8f87f2L/67/xADmAIL/bQCbAdv/NACKA18D/AAKAbMBRwKpA/gC1AGqA/kCyf54AO4F9wRbAfQAwf63+/T91wDj/ob8c/vD+WL62f1w/+b/lwHHAaMA8ALYBuIGIwVcBbAECQKSAm4FxwJg/ED7z/3G/Pn5cfnk+dP69vvZ+tf5x/zR/+j/ev+j/VT6UPsaAO8BGwJNBBYFhAPeA5MFiQWPA4sBUAKOBeYEZACo/wgB//yg90H4xPug/fn+dwA6AkEEWQSwAlgClAJ6AUYBiAJLAkkBVwIHAzQA4fyD/bz/z/5s/Jf8l/18/Qj+z/7q/dL8NPyo+v35lvug/YMAngMjAz8B4wGjASoAsQL+BDABHv6g/8f/yv/zAqAD0gDq/y7/3P1LACoCgP7E/Oj/wwEmA9AFigREAbkB/QCn/GL7lPxm+/r70/67/dP7r//ZAxMDsAGWANr8g/or/bT/Av8Y/+r/W/5q/S3/Yv7v+tn6KvvO9qL1Gf1BAy0DpwO6BDcBM/3i/V0A+AEbA5ADsAOZBCIF3wSgBMkESQXiBNkBiP49/wMDnQV8BLMAOv6t/o/+J/2O/Tj+WPzI+if6o/hr+ZH88ftt+Y/7l/6u/Zf9OwD/AJj/a/++AAACMAILAqADxgWnBnMHUwdsBL0CgAQ9BNwAuv5d/Rj8+f1hADT/nf1t/lr/nP8+/8/9KP46AKIAiwHdBIMF6gLcAXgAR/3n/Hf+0/35/X3/WP7q/CL+6/0v/bP/gwB//Jb6uvxJ/sH+jP/8/wsCHgYMCBAH1wUABHIBFgFDAwsF0wRgA6QBHQAs/0r/Vv/p/Yf8/Pv4+T/3EPgW+4b8cP3P/mP/jgAHA20DSAGH/2f+KP6hAEsDbQOhA3sFpAUOA5kAwv+R/0r/s//aAAkAi/xx+6D+AgH6ABICqwJz/xH8+Pts/Cj8SP4fAisETAR4BCkE0wKKAigDXgHQ/Hv5Hfmu+t/9TgGSArMCsQLuANP+J/+//kb7mPlT+0n81/zK/rP+5/uJ+9H9yv7m/nMAyQKTBG4ETwJuAQQD8QMGAy4C2wDh/vv+NwDv/iz9K/9ZAtIBu/7s/L39R//8/m/8+PoE/F39T/5yAMoBwgBLAaAEQgVCAg8BIAKLAfv+ffz++0v/kgL8AML+CwHpAY791voI/Gn8RPyk/Yn9hvxm/hABTgHSAEQALv/P/3oBngDg/pT/swByAC0B+QK0A9cD0AMWAjT/rf3Q/Zr+xACcAwwEWQL8AbACFwEc/vP8B/1z/dT+7f87/3r+6/7G/9IA4QDa/pH9Cf/G/9f9sfze/S//oP8gAA4CMAW7BmMFLgN2ALj8rPp9+3H82Pzc/YP+Hf8eAfABhwCu/w3/R/3M/TcBwgJwAkED4gOGA/sDpwMYAaf/OwFwA5QE9wOLArYC+QLh/zT8Gfw3/b39KP+Z/zf9mvz3/jz/7vw9/Cz9jv2x/Wr9L/2j/7IClwHY/10CqgR+Au4A/AEGARD/LwCnAU0BTALpA20CdwCuANIAZwDsAGQAC/+3//YAhAAtAC//6/sS+8j+ygBD/2n/bgAZ/vr6Gvue/DP9af1O/bn8Mf2Y/0MCnQKSALT+/v6+AGAC/gJ9AhECAwMNBZQGpgaBBYsEKgQjA20B0/8v/pP8pPz7/UD/FgHOApoBOv4u/NP7yvsB/HP7WPlA+Ob5sfwM/4IANgDf/o3+Jv/3/oz+Lf/RACYCUAIQAtYCMgTzAwICWQACAOz/sf8JAe8DQgUyA84A5gAgAq8CfgLzAF7+7vys/Bn87PxCABMC6ADkAC8CRgGw/xQA1/9N/uT+DwBp/nn9IgAjAhkBL//X/AL7k/ye/+D/Ov/K/0f/xP1b/or/rP5j/RP9Yv06/7ABogE6/6H92v0WANsDsAXwAxwCPgLLApMDdAVRBtAE0AL/AWcC4gN/BPEBFv7f/Nf+tABCAN/9uPty+3r8vv0Z/+f/z/7s/Gv8jvwi/FH8mP1J/o/+KgDHAZIBUgFaAngCPwGNAQwE6QV+BcYD0wGIACAAbwAOAZwBkQF0AeIB+gETARAAGf+6/W79wf7P/yQAPgDZ/Uv5T/hG/Ob+Af55/X7+QP+A/wQAqQCWAQ4CFgJ5AyQFKgTUAUIBLQF7ADcBUAOvA6sBIf+D/gMBhwNXAr3/rv/MAI4B2AKaAoT+U/o2+oT89P7gAOwA+/7L/ff9FP7d/gIBSQKvAbgBygLJAh0Bk//x/jr/hAAGAqwCawKKAb4A1wCWAaoBBgGCAN//7v4a/jv9BPwC+7T6zPqe+0/97P5u/+T+P/5q/rL/UAHkAcgA7v9dAZoDZwRCBVIHpAegBVQEkgN4AXoAUgJuA0YCkAGRAYkAov7k/GT7BPvX++P8N/3o/P38VP6M/2j/kP9fAEv/v/zu+8T8aP39/Rz//QDwA3oFMgMsAM7/VwDU//D/NgF6At8DPgWiBT4FVwThAZr+vfxt/JP88f1nAOABRwFmAL8ACALLAg8CDgAZ/ij94f1AABoCxACc/cr7n/tM/Ev+WwBbAD7/Mv+n/yEAKAFkAsMCqwGc/yL/SAE5AnkABACLATABAwDTACIBe//y/vL/TgCtAGMBHAHsABYCmgIyAZz/Of8n/wH+afww/en/8gBLAF8BagPXA18DZgI7AA7/LABZAXcBWgF9AET/YP+W//f+aP/BAEAA4/6I/5gB0gJQAmsAsv4J/vf8Uvvk+3D+r/9z/1cAqAEjAfH/QADuAMEAAAHKAQsBe//N/ycBNgGEAFkA6v+S/6T/ff6H/EL9hAAcAm8BTQFMAej/iv6q/vL+0v75/tr+e/6K/1ABOgEUAIoA/wGgAvECWQNUAuD/8P37/fv+0/+eALMAq/6m/NL9UP85/YD7Qv7UABEAX/8wAI8A0ADZAKn/tv8MAt8C+gBj/y//vv+dAO//iP6m/1ABVwBv/7AAxgCS/5j/nv8D/7H/CQAX/s/8Dv6U/0AASwCq/5D/ggB7AUICewIxAYgATwLhAmEAgv6S/mf+y/4OAP//m//oACICNgIuAu4A8v6n/7ABSgE6AcQDCgRsAKj+4f9JAJj/5/+TAAQBOgFTALT+PP5O/tj9w/37/WP9mPyE/G783Pyv/jYARwBwACoB5gDW/7P/0ACHAcYADwB+AbcDTQQBBIwDogFT/wv/uv8BACQBaAG6/uD8Cv+QAaABFAEsAAf+sfyR/Tf+cP2W/Az9ef5K/zH/bP9sAOcAnwBdAMkAmgJzBNIDoAHRAGQAwf56/kQAHAFNAOL/SgDQAO4Anv8L/lb+S/9C/1P/3//D/67/7f+m/uD8of3+/1MBsALDBEkFqANpAkYCoQEaAMT+T/7Z/g0ACAETAcMAWADk/9T/8/9S/4D+OP84AEn/3v1v/hgALwEAAqsCuwJnApMBmP/P/ZH9If6h/n7/YACNACAAev/T/lb+Zv0G/An8Of2h/br9J/8qAMT/fwA3AvcB3gBeAUAB0f9OAF0CCwODA9kEEQRHAYb/W/7K/Gf9jv9i///9Y/4u/yj/5v8zADL+svzu/Uj/5P4p/sv9sf2Y/lAAUgGHAW4BCgHzANwBwgJpAsQB1wFSArsC+wJYAv8AewDSAFcAgv+u//L/S/+L/i7+//2q/pT/I/9a/kf/UAD6/zkAYgH3ALL+3fyA/IP9gf+BAPr/CAAhARcBff/z/Sn9Kf32/eH+ev/PAG8C0gIUAnACgwMyA1MBoAAAAmcDjQO7A2oEJgQpAt7/fv5b/rP+M/5M/b79P/8//7P9xvzD/Gr80Pur+wv8z/zG/Xv+XP/YAK0BTgHcAPcAwQB9AMAAtgB3ANIBigS+Bc0E6QN3A0wC6ABYAHAAbAASAIv/cv/3/xQAdv/N/rH98PtU+0f8C/3M/T//Xv8g/sH+RAHiARwBbQGoASIBrgFKAs0ARP/9/2IB0wE6AWn/v/3w/aL+SP6m/iIAcACK//j+dP4E/hv/igB5ABcAEwFUAkADwwP5AvwABgC2ANEBwwJKA4cCTAEiAU8BrADB/+L+sP1X/e3+lwDQAHwACQCU/nT9bP62/wj/8/1G/kv/+v9iALf/NP4c/rz/0gB6ACYATACHAAQBUgHyADgAoP8O/8T+5/70/l//iACpALz+M/1K/sgAYAJwAnkBgwBnAJ4ARwCb/8/+9v3f/X7/jQFBAoEBggC6/9T+4v1s/bL9c/6v/4wBdAMrBE8DUAHI/nb8gPtq/BD+/v5q/1EA0wExA90DMQPiACn+rPyc/EH9p/6PANoBSgLtAn0DsgLXAGj/aP4f/Tr8w/yM/m0AZgEHASwA3P+Y/37+M/0q/T/+dv9nAGsBrgJLA74CmQHmAHYA4/9R///+XP+9AO0BJwE4/1f+zv6Q/9b/o/4y/Ab7SvxG/qr/2ABYAZ4Ac/+3/tr+JgCHAW8B/QDqATMDgwONA2wDXgIgAdcAmgB9/3v+Tf6D/n3+p/5K/77/D//k/Z/97v0s/qv+Wv86///+8f9AAYsBIQGjAEgAiQBKAWEBygD9/zr/Dv9+/4//Q/8GAHYBDwLzAaYBygAXAHsAoQDL/2v/CQAEABD/gf6W/uj+vf9KAY0CfQJZAV8ADQCh/+7+kP4o/3AAjwGDAVMAKP8R/tH88fwe/wMB7gBpAJAAPQBe/wP/kf6J/T39gf7o/6sATwGaAZ0B9gEYAgYBOQAmAUsC3QHuAOYAcAEXAk0CQQGT//P+7f4t/h796/xz/X/+vf9tAE4AAQB3/5/+gP5b/x4ANgDx/yT/iP5x/+gAfgDA/if+kv5r/jH+4v6R/63/FgCEAPv/Wv/u/80A9gBGAfgB0QFBAVsBcQGuAJ8AzAEAAk4ADP8z/wD/u/1L/W3+Uv8j/wv/wf/b///+c/6I/kP+1P0U/tf+k/9bAF0Aqf+z/8QA/ACXAO8AQwHJABABOgIrAjABPwH4ATICaALtAvkCIgKtACv/i/6W/nr+ev7B/oD+NP7K/g//Af6T/T/+Ev4m/Sb9Xv0g/Rb+kAARAvYBjwFGAaAA3/9C/yj/QwAEAv4CgANNBKsEjwODAWT/5v1p/Y797P29/qH/4f8AAGQANgBt/7r+p/12/MP8Af5q/gL/bgCdAJv/v/8xADL/sP69/9v/w/5A/1YBwALSAh8CUAHDADgAwP8oAPYA3wCbAPEA1AA0AEYAXwBX/zT+wP0X/W38j/wA/dH9YP+gAJgANAAUAEAAMQF9AksCIQHvAD4BtgBMAOQAcwFnAVIB+gAtAHb/0v4v/ij+8/72/9YAbgFOAfwA8ACaANP//P/ZACgBBwFPAYQBVAE5AcsAgv9w/pn+Lv+q/08AZAAT//L9sv4ZAAIAcv/S/1kA+/9C/5L+wf2p/bj+UACOAfsBaAGgACkARv+H/h//sP9I/vP8Mv4jAIMAVwC/ADMBkAEfAgcCKgF0AHgAigCyAIwBOQNOBMQDEgKmAL3/6f4X/sb9Af54/t3+iv9CAAYAsP6+/er93P17/Q7+U/+b/0f/1v/dAPwAfQALAMr/5P+BAKEATwCuAHsByAFPAm0DWgP8ATQBGwGxANgAmwFQAUQASQDHAEcAuP/k/wsAvP9y/wP/ZP4L/jv+q/63/gH+Vv3P/f3+hv+C/7j/GgAAAML/EQByAAoAZP+u/0sAPgA5AKAAnwDs/6f/1P/f/xwAqgCzAJ8AHgGiASwBaADa/2n/Rv+g/6D/mv+IAKsBZAGAADwA1//e/qH+7P5W/nj9fv2v/XT9Fv6Q/1MAQQBTAHsAAQCy/3cAgAG0AesBEgMhBJoDDAKgAJ7/Z/+0/8D/jv8PAMIAmADS/2r/J/+2/jr+AP4w/s3+Sf96/6j/LgALAb0BUAE4AOH/cwBwAI7/Zv9kAGQBiAE2AYwA2v9W/xr/cP7q/Rr/SgHkAc0AEwBfAJwArgCvACYAkv/L/ycAnv8b/73/xgC4ABsA9v8eAPH/6/8RAML/fv8TAHgAEwA0ABMBnADG/qL9wf0a/nn+Ef9d/2j/1v9kACYAaP+H/6gA3QFcAjACkgH6AP4AOwFJAfkAhgCBAGgBLAKLAREAEf9g/kr+Hv/W/4j/Lf8k/6H+Pf7+/rD/bP8u/3f/0f9SAOAA5wDIAO8A3wB9AGsASAC7/7L/SgBsAFAAwQDDAMj/Nv+W/9T/OwBbAbgBewCe/xwAmQCHAGQALgAAAJgAMgECAYMAHAB8/wb/D//p/sP+mv/MABEBeQDc/zP/ff4G/lH+YP+LAMcAbQBgAGkAqv/k/sf+rP4O/kD+T/+z/4b/qQBHAroCcwI2AgABof/H/38AhwD7AAsCMAK3Ab4BQAEJAB3/g/7m/Tf+TP92//L+4/4O/wT/4P6o/ln+Uv5Q/lT+3v6t/+H/wf+d/0P/vf7X/k7/f/93/6L/PQA3AfMBCwIkAnECeQJOAo4CmAKmAaoAYAAtAPH/FgD9/z3/1P7u/uH+D/+n/3v/pv6z/lT/b/9z/5j/Vv9N/w0AsQDPAPAA+wC9AOQAIwHtALMATwBT/9f+b/+2/yf/A/9C/y//UP/T/9j/Yf89/5T/GwD8ANoBHQKxAeYAAwBU/2L/IwCzAKYAkQDoAAMBwADDANoAegD8/y8ApACrADAAjf8a/zb/nP/K/23/xv5m/k3+I/4Z/sT+0f8nAM7/5P+sAOkALABX/wn/3P7X/hj/oP9JAA8BhwGuAd4B2gFEAbgAqQDXAIgBjQKqAo0BuQDrAFYBUgHcANj/+P4O/+3/sgAPAR8BxADU/wn/4v60/r39Dv1s/R7+ov5a/8r/nv+T/6//fv/I/7oA9wDYAJoBWwLYASIBEAH0AK0AigBPAE4AuQB3AGj/H//7/5MAnQC2AK0AUAAiAEEABwBj/yj/bv98/8n+Pf5v/jP/kf9T/0T/yP8PAKD/Jv9K/8f/jQCIAegBUwF4AKH/wv44/rb+Yf++/0cAAgE9AdIAnQB+APv/ZP83/z//YP+y/5L/B/8u/wMAXwCRAIYBUAJPAj4C7QH/AI0ACQEIAW0AYwCZAFsAbADTAKIAq/8K/xP/iP++/3D/z/6M/q3+z/6z/on+Xv4N/mn99Pzj/Eb9k/6BAHoBIwHtABgBvwBkAJsAxwCWAOQArgFyAsECgAL+AacBDAEtAAIAiwBxAAwAWACQAAQA1P86AOz/7P6d/s3+dv7p/cf98v0t/qv+I/92/6P/yf+z/6T/8/9YAFQAEQA0AN8ADAEcAHT/AQCtAF8AJgCAAO8AEwHSAGcArwCUAYQBkgAeAMz/vf4n/ln+O/4T/tn+iP9u/6D/WQC8AKoAfQAtACMAqgCIAUQCgwI8AucBlwEDAX0AWQAjAND/p/99/yH/J/9j/zz/lv7a/Zf9Qv5b/6f/b/+P/9z/CwBJAEsAvf+Z/0EAKwHvAYgCdAIWAhoCCwITAdj/Qf9S//j/8wA2AYkA/P/I/yr/d/56/uD++v7z/tb+0P5R/9n/uP8+/+3+iP52/g3/Sf/q/v/+uf8kAIQAzgBCAID/ZP+C/z3/LP+H/1YAbwHkAUwB2QDTAJwAgQDKAJwA9/+w/4f/Nv+O/ysAy/++/nv+C/+I/47/iP/r/zkALACQAH4BpAHcAHgAegDW/+/+1/5E/3L/f/8IALIAwQAfAMb/7P8WADAAXgBfAFcAtgAcAeQAawARAJ3/V/+u/9z/GP9W/kb+QP7g/UD+Qf/B/6v/wf/J/4j/p/+NAKgBSAJIAg4CGwLeAfQAhgAmAYwB5AAAAHn/bv+L/1f/e/64/ST91PxE/f796P10/ar98v04/hb/OACTAF4A0f92/+j/lgBLAOL/NAA3AN//WQDfAH8ATAC+AMoAiAD5AH0BWAE6AQ0BsgCXAN8AngADANP/0v+C/zb/DP+k/qf+nv9/AE4Azv/M//b/8P/v/+//RACxAKEA3v+w//f/vP9G/47/DQAfACsAdABmAL//6v6P/tb+PP9j/17/R/8f/1D//P9dAC8A+v8GAOv/wf9IADwBbAHNAKwALQEwAb8ASgB6/4D+nv5N/5P/q/83AKoA/gADAW8Ao/90/4j/hv+r/8D/TP8b/1f/PP/M/pT+Zv4T/tD9k/3B/a/+zf9QAKcACgEgAdIATgDZ/7j/OwC+AP4AYgHwAQ8CxwF3AQ0BXgDM/17/2P6t/pP/zQDaAOT/I/9O/9r/0/8m/6D+3f5I/8T/RAA6AL3/k/9c/5D+QP7b/hb/xv7Z/vH+1v7c/1MBMgEKAPL/jQDhAEYBpwFQAfAAUQGGAR8BCgEyAbMAGQBEAEYAcP/a/tz+uP6y/kv/gv9z/9v/CAAe/67+Fv+7/tH9Mv59/y0AZwCpAHsAQAASANL/s/9bAOYAugBUADkATABtAF8A4P8s/wH/YP/Y/zYAmAC9AMEAwgCdABsAuP+K/zj/Bv9//xwALgBPAF4A2v9D/3f/3v/4/0gAxgDKAI8AgQCaAHoAJACx/7P/IQBHAPj/0/8ZAI0A8QDCAMb/x/6H/rH+4/5h/yIAhgCHAI4AjgBNACMAAgCv/2//uv9gAAkBcwE9AXEABgBCAGQAewCQAGcA8/+v/7n/JwANAV0BeQC///L/DQDi/zsAkgBGAOf/BgBGAG4AVgCe/5/+Lv5d/s7+Rv+y//r/NgBmAI4AiQAEAFf/O//r/64AzgCRAF0AQQDr/8r/DQBOAP7/zf8gAJ0AqwBXAPb/7f9WAMEAzQBUANH/1v8oACQA5v9HAO4AvQAgAA8AWgAWALf/1/8sADoAGAAHANn/k/9B/yf/hP8EAAMAvf8AAFYACACf/7v/7P9CAPgAQAG7AHkAhwANAIz/wf/T/3H/hP/c/7v/jP/G/+f/4f8nAI4AlwCTAJcAsgDIAM4AwADUAPoA2ACGACYA9v8bAFkAGwCN/w3/FP9i/6//ZP++/lz+jP7t/kj/h/+K/0n/P/+E/9H/BgBTALYA3wDYAJ8AbQA/AAYA2P/p/0QAbQAsAPH/7f8NADIACwCi/3b/yf8OAA4A7f/N//D/egDRAHwAEwAZAN3/ZP+I/yEAaQBdAKEACAHdAIQANgDT/z3/If+c/+3/8f/9/xoA9P/d/8//ZP8U/2L/AgAXAO3/FwCOAAcBDwHEAFQASgAtAOH/e/+i/woAeACpAN4A0gB9AAIAvv+Y/5z/tP/U/+H/xv+G/0D/XP+6/8P/Z/8+/4H/8f87AHcAmwB4AEcARgBSAFEAhADOAOkA2ADcALwAjQCkAKoAVAAJAA0A///t/xMAHwBJAK0ADAGiAEcAOQAdANf/FgCXAM0A6AAfAe8AfQAfAMv/a/9i/7H/CgChAAgBdgBo/w//J//k/uL+Zv/0/ygATwAAAG7/eP/x/w0ABwCIAPwA8wDnAFoBqwF5AfwApwCjAMoA8QABAfEAAAEyAT8BCwG6AHwA7/9S/zj/mP/c/9P/5P8hAAYAsv/B/xcA+P9//1L/gv+S/8D/AQDU/17/Tv95/6f/DACyAPoA8ADXANQA8gA0ASYBoQB0APwAnwHPAYIB9ACXAHcAUQDr/4b/Nv83/9//lACWAEoAUgAxAMf/n//N/8H/4/8bAAcA3/9RAKcAeABZAF8ACACY/6//7v8LABsARAByAM0A/gD9ADABRwGqAMn/jP/X/ycAlgDbAK0AUABYAHwAPwCL/8D+gP7f/n///f8sABQAzf/J/+r/6//t//v////6/zEAjAC0AL8A3wAbATcBAgGkAEYA4v9o/yr/e//X/xQAIQAeAAMA/P/z/6z/V/8y/3r/IwDYABkBBgExAW8BeQE6Af8AuwBuAD8AKABWAJcAmAAoAMr/v//m//v/+v++/5P/n//M/9//6f/x/9r/sf+a/3z/V/9g/3r/iv+E/7D/JwCmAK4ALACx/7b/6/8ZACcAJAAUAFMAnQDBAM4A0wCpAHIAiACcAJ0ApwCpAJ0AoQC4AGkAFgD7/77/RP8W/13/tv///zQAKQDT/6T/sv/R//f/MABOAD8ALwB2AKMASgDc/+r/PgBLABgAGQAsAD0ATwBsAF8AcwDMAN0AUgDT/7v/vf+q/8r/BAAPAAQAAAAHABoALgD//9v//f9BAEkAJAAnAGIAkAB7AFgAjQDRAMIAfgA8AOL/zf8NAGcAdwA9AOj/q//B/8P/b/85/0T/RP8c/w3/Lv9X/03/G/8X/3j/zv/G/8n/KQCBAHoASwBGAFMAhgCcAIcAXwBnAI0AfABiAH0AugDmAAAB/QDCAH0AXgBNABoA4f/b/xMALwAUAPb/CAApACgAGgDT/6f/lv95/2b/u/8iACgAAwD4/9H/e/95/7b/LwCKAIgAUgCEALwAYgACAP//DwATAGsAjABNAAkA///G/1z/B//G/rz+A/9p/5P/V/8R/xP/c/+9/7r/of9//43/zP9AAI8AqQBdAP3/1v/Y/7z/of+7//3/QwCeAL0AjgA+AAAAtv+N/87/GwAcAPP//f8JAOz/CwA8ACgA8//y//H/8P/3//T///9WAJsAdwA6ACIAMQB7AK8AcgAuAEoAPAAOAC0AXAAQANj/7P/c/9D/5P+I//f+Df+D/2//Kv9d/8j/0P+S/0v/M/93/9D/+v8HAEwAfABIABkAPgBCAPv/FgB3AHIAPgA3ADwABgD7/ycAcwDSABABpgAdAM//nv9P/zz/aP+///z/3/9o/x7/I/8e/+3+1/4f/4H/vf/E/5n/ef+e/wQAKQD0/9b/AABbAJIAgQA3AB8AYAC0APYAEgHuAMQAigAxANj/7v8RAOz/pP+D/5v/0v/y/83/kv9Q/wj/EP94/5T/VP9k/7z/9P8JAAwA/v8HAAcAov9L/4n/3v/W/+L/KwBXAD4AJAAcAM//iv+H/6f/m/97/5L/qP+Y/5j/nf9y/yn/4P6p/r7+O//W/2MAvQDKAJYAjABqAAsAzf+v/6b/y/9UAKYAiQBPABsAwP9d/zn/Of9N/3b/jv+q/7//6v/r/9//4v///+7/4v/k/8b/uf/m/xMA4v+x/4j/Yv9k/3f/bP9n/5//qP+H/5n/2v/W/4r/K//7/nv/MgCIAH0AmgCkAFYACAABAAwA4f+5/8v/FAAhAPv/5//q/8P/k/+I/3b/hv+A/1T/Uf+A/2f/9P7h/hv/Hf8k/4j/5P/m/+7/GgBTAIYA0QDhAKsAhwCsALcAgQBQAEYAFADG/43/kP+//+f/xv9g/x7/D/8f/0H/X/9z/4j/tP/s/zMAXAA2AOn/8P86AHcAqgDOANMAmgBKABAA8f/U/77/u//Y/xAAXABbAPr/ov+A/37/n/+t/3//Yf+c/5T/bf+a/+7/yf+B/3n/jf+6/wYA9P+y/+b/RABWAE4AbAA0ANL/zP/9//r/BABJAEoAGgAjAFYALADw//f/8f/O/9j/KgAZAO3/+v8hADQAMQAmAPD/z//Q/9v/8v/6/+j/6v8iAEgAXgByAEwAxP8//w3/Gv9Y/8r/IQAmABgAPgBSACcA/f/9/yAAbgDcAAgB5ADSANAAkgA8AOT/c/9D/53////r/6r/jP9q/1n/Tf8+/zf/ZP+W/6P/zv8OADEALgDz/7z/rf/G/+D/7/8MABQAHwBnANEA8wCMANj/VP8v/zP/ZP+S/6z/r//N/+3/0v+X/3H/YP92/6n/AQA+AH4ArwCzAGgABwDN/4b/aP+S/8//7/9iAPIAEQGkAFcADADZ//j/XABkABYAx//B/+z/LgAuAOb/wf+9/9n/+v8rAEQAQgBDAEcAdwDCAN4AjgAfAOD/+f82AGMAYAAqAN//sP/U/ycAXABDAPr/uv/L/yQAbAB+AHAARgDc/5P/s//6/+f/sv+5/woASQBgACwAuP93/4r/yv/j/9n/vP+o/5L/f/+Z/9T/2P/I/+H/KQBCAGIAhgBsACsAFAAUAAoA9/+8/2H/Rv9w/4T/gP+R/6f/rv/B/9b/7P8KAAwAyv+y/+b/8v/g/+//IgAkADAAXgCBAGQANAAGAA8ALABCADsAaQCSAHQATgBnAHgAUgA+AE4AQAARAP7/EwBGAGkAZwAaAMv/m/+J/3P/Z/93/97/TQBiADEA7P+3/4T/dP9q/2b/tP8xAKgA4AABAb4ALgDE/7r/3v/3/wsABAD6/ysAcQBUAOb/Z/8q/0v/pv/I/6f/f/9j/xP/0P7m/hn/Av8L/z7/Vv9+/+n/UABhAHAAiwCOAIYAkwCOAJQAtACMADQAKQB/AHAAKAALABsAAADA/4f/N/8j/0n/ef9y/0z/JP8U/yD/S/+E/8z/5//U/+D/AwACANT/1//y/wcAGwArAB8A/f/8/wcADQAkADQA7f96/0L/jf/2/ywAWgBzAGsAMAAuAFAANwDh/5T/kv/J/w0AHgDw/7H/X/8M//D+I/9I/2r/dP9w/3L/1/8pAAEAtv+k/6z/rv8DAFoAcQCEAIIASQD//w0AGwAJACcAUAAoAPr/8//O/4P/ev+6//b/EAALAP7/AgDx/4r/Bv/e/hT/if8QAGkATQDz/73/jP9u/3T/tv8ZAGkAkAB5AGkAbQBZACsAGwAbAAMA/f///+b/iv9f/3L/n/+c/5//0f/y/9H/jP+G/8L/8/8kAH0AzQDPAL4AsQB/APj/mf9p/2T/h//W/9j/jf9z/4z/of+h/8L/s/+T/5r/wf/o/w8AJgD4/83/7f8oAG0AlwB3ABQA+v8RAOP/qv+t/8v/rf+6/+D/7v/y/w8A8v+h/5H/vf/g/+L/8f/+/yIAYgBYAAwA2v/H/5f/aP+O/7//tv/A/+3/CwD0//f/6f+p/4H/nv/e//z/KwBXAEkA+P/L/7X/rv/M//3/6f+o/5H/x//c/87/wf/j/x4ATgA4APj/wP+2/6P/hf9//7j/HgBsAG4AVABVADUA7v+1/7f/0P8PAGYAnQB0ADIAKgALAKL/Lf8S/0X/ef+1//v/IwAlACIAIAATABkADgD3/97/GwA1ABQA1v/w/xUAKAApACIADQACABkAHQAQAPb/8f/q////HAApAAgA2v+1/6v/of+P/5z/5v82AGEAfwCeAJoAfQCLAJwAYAAJANP/2P/t/x4ALQABALX/jv9k/1//kv/X/+H/z//k//j/FAAtAFQASQApAAMA7P8EACMACwDM/8j/1f/M/+v/NQBKACsAHgAWANH/lf+L/4L/qv8YAG0AXAAvAB0AGgAXABkA//8MAEsAdQBEAAsA1v/F/9f/5f/A/6H/4f8qADYADADn/8f/4P/1//X//v84AG8AgQBtADIA8v/Q/8D/qv/K/+3/AAAFACcAQgBTAF0AOQDt/8f/2//2/wkAEgAOADAANwANAMf/s/+M/0b/V/+6/+v/+f89AHMAMADX/8L/0v/y/zoAcQBeAEAAWAB1AGMAKAAMAPL/3P/q/woAJwAYAA0A1P+x/9j/IwALAMn/sv/Q/8T/4v8HAB4AJABlAHwAZQAtAA8A9f8MABcA6P/J/w0AXgBJACkAKQAsACUABQCz/3L/lP/H/8j/sv+o/5r/r//a/9b/sP/M/+7/+v89AKMAvwCjAJwAgAAuABMAQABNACUAGgA3AEEAMQAZAAwABwAcADMAJwAkADQATAA0AAgAAQAVAAcA5v/0/xUAEwAFAAQAAQAKACUAQwBDAEUAUwBaAEUAOQAtAB8AIwA7AFIAZgBcADEAGABVAJIAlQCDAG8AWgBGAGMAfABSABgA+/8GAAUAAAACACMAQAA5AAoA7P/r/9//0P/J/9n/9v8mAEgATwAnAAMA6f/z//z/5v++/9P/JABPAFIASwA8AAAA3P/9/wAA/f8JACUADQAYAEgAUQA6ADEAIwD+//7/CwDy/9X/zf/F/8n/4f/m/8X/tf/G/+T/8//v/+L/7P8AAPj/MwCYALQAZAAZACAAOABJADkACwDx//j////q/+P/6//k/9T/0v/4/x0ANQApAC4APwBKAEoARwA6ACsAIwAbAPz/AQASAAQA4f/N/97/9P8gAF8AdgBPABIA7v/q/+X/5f/y/yUAUABVADkADQD4/+D/4f/p/+v/2//V/wEAKQA2ABwABwAHAAIAAADu/+3/BQAYAAsA7v/2/xcAOQBNAEMAEgDZ/9D/5P/z/w4AJwAzACcAEgDz/8T/qP+g/7z/4P/3/wMAGwArABoA7v/E/6f/pf/A/9//4v///ycAPgA8ADoAMwAZAP3/9//y//D/EQBPAGYATAAmABkABQDw/wkAHgASAAwAJgAvACsANgBCACEA//8EAB8AHQALAPj/AgATACMAJQAbAAsA9/8IADQAWgBjAFYAOQAdABkAHQAXAAIABQD//+r/4v8EAC4AKwAZAB8ALwAqACgALgBUAHUAeQBeAEcAPQA3ACkAHQABAP7/GgBBADwAHgAfACoAKAAPAAQA/f/o/9P/yP/O/9v/8f/7/wYAGAAeAAAA7P8NADQAQgBRAF8AWABQAE0ANgATAP3//P8IACcAKwAoADoAOgALAPL////3/93/6f/k/8f/0f/6//b/4f/m/9z/1P/8/x4AAgDU/8j/1f8FAEEAVQA+ACsAEgDy//P/EAAmACIAHgAeACMALAAtACUAKAAoABYAEQAPABYAAgDs/8//z//k/wYAHgAmAB4ABAD0//r//P/x/+X/9/8QAA0A+v/5/wkA/f/w//H/+P8FAA0ABADv//L/AQADAP7/AAD+//L/6//f/9D/y//X/+L/8P/9/woADQADAOX/z//b//3/DAAZABUABwACAAEA8v/X/9v/2v/J/8n/5P/3/wYAGQAgAAsABAAAAAEA/v/7/+H/1//0/w4AAADh/8//vv/A/8v/4//3//3//P8CABEABwDw/+D/4//0/wsACQD///7/DQD7/+r/7v/6/wQAEAAYAP//7f/r//T/8f/i/9v/6f8FABEADQAEAPH/6P/0/wQA+f/t//T/AgAJABYAHAANAP7/+/8FAPz/9//l/9z/1//n//b/BAAaACMAHAAKAA0ABgD2//P/+f/p/93/6P/3/+3/3//R/8L/zv/n//z//v/5//L/+v8WABUA9f/n/+7/6v/o//H/BAAbACgAFwD6//3/CQD9//D/8P/w//n/DgARAP//6P/h/+L/5P/p/+b/7//2//T/7v/t/+T/4P/d/9b/1f/l//z//v8CABAACQD3/+f/7f/7/wwABwD4//j/BQAFAPn/7f/n/+H/5v/l/9v/2//r//n/+v/1/+b/2//k//n/AwACAP7/+P/o/+j/6P/q/9//2f/X/+X/7v/r/93/0v/U/+H/7v/w/+7/+v8CAPL/3v/a/93/4P/r//X/+f/7/wIA/P/t/+n/8P/3//v//P/0/+//8//z/+v/4v/h/+r/+P8FAP7/9v/v/+7/7P/w/+//6f/k/+b/6f/q/+X/y/+z/7v/2//p/+P/3f/b/9T/2f/k/+3/+/8IAAcABAACAAEA9//s/+T/4v/x/wYAEgAXABMAAQD2//r////7//7//P/u/+X/7P/q/+L/2//Q/8v/1//o/+r/5v/h/93/5v/7//z/7v/i/+H/4f/o/+//9P/6/wIAAgABAAsACAD6//H/9f/8/wIACgAMAAEA9P/u/+7/7//1////+v/y/+n/8v/4//z/+f/4//j/AAALABMADwAAAPT/7P/n/+T/5//w//T/+P/8//3//P/2/+3/5//s//P/9f/5/wMAAQD3//P/+P/8/wIAAAD9//v/AQAGAAkACAD///f/9//3//b//P8FAAYA///3//P/8v/1//b/9f/5//3/+v/2//n/+P/2//f//f/+//z/+//7//7//P/6//f/+f/8/wIABgADAPr/9//8/wEAAQD5//P/9P/7//7//P/7//7/AAAEAAQAAAD//wAA/f/6//r/+v/5//3/AwAHAAYAAwD5//X/+f/7//v//P8AAP//AAAEAAUAAAD7//f/+v/8//n/9//+/wcABwAFAAIA/P/5//z//f/7//r//P/+/wEAAQD///z/+//6//n/+//9/wAABAAFAAQAAgAAAP3//f////7//f///wAA/v/9//z/+v/7//7//v/+/wEAAAD///7//v/+/wEAAwABAP7////8//v/+f/5//r/+//8//3///8AAP3/+//7//n/+P/7////AgADAAIAAQADAAQAAgAAAP///f/9////AAACAAIAAQD+//3///8AAAEAAAAAAP//AgADAAIAAgADAAAA/v///wAA//8AAAIAAgABAAEAAQABAAAA/v/9/wAAAgACAAEAAgACAAEAAQD///3//P/9/wAAAgADAAIAAAD/////AAABAAIAAwAEAAUABgAGAAQAAgAAAAAAAQADAAUABAADAAIAAgACAAAA///9//3//v8AAAAAAAD///7//v////////////////8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
  };
  var REAL_RATE = 44100, realBufs = null;

  function ensureReal() {
    if (realBufs) return realBufs;
    if (!ac) return null;
    realBufs = {};
    for (var k in REAL_SND) {
      if (!Object.prototype.hasOwnProperty.call(REAL_SND, k)) continue;
      try {
        var bin = atob(REAL_SND[k]);
        var n = bin.length >> 1;
        var buf = ac.createBuffer(1, n, REAL_RATE);
        var data = buf.getChannelData(0);
        for (var i = 0; i < n; i++) {
          var v = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8);
          if (v >= 32768) v -= 65536;
          data[i] = v / 32768;
        }
        realBufs[k] = buf;
      } catch (e) {}
    }
    return realBufs;
  }

  function woodClick(c, t, beat, si) {
    var bufs = ensureReal();
    if (!bufs || !bufs.lo) return;
    var m = meterOf();
    var src = c.createBufferSource();
    var rate = 1, gain = 0.54, cut = 0.185;
    if (si === 0) {
      var acc = m.accents[beat] || 0.58;
      if (acc === 1) { src.buffer = bufs.hi || bufs.lo; rate = 1.0; gain = 0.72; cut = 0.32; }
      else if (acc >= 0.8) { src.buffer = bufs.lo; rate = 0.92; gain = 0.64; cut = 0.185; }
      else { src.buffer = bufs.lo; rate = 1.0; gain = 0.54; cut = 0.185; }
    } else {
      src.buffer = bufs.lo; rate = 1.12; gain = 0.28; cut = 0.185;
    }
    try { src.playbackRate.value = rate; } catch (e) {}
    /* 高架轻微衰减 4dB（6kHz 以上）：保留木质敲击的颗粒感，但去掉刺耳的金属亮边 */
    var hs = c.createBiquadFilter();
    hs.type = 'highshelf';
    hs.frequency.value = 6000;
    hs.gain.value = -4;
    var g = c.createGain();
    g.gain.value = gain;
    src.connect(hs).connect(g).connect(master);
    src.start(t);
    src.stop(t + cut / rate);
    mtVoices.push(src);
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
    probeT = setTimeout(probe, 1200);
  }

  /* 拉一份最新副本（带 _st 时间戳，绕过缓存）。
     镜像冷启动 / 网络抖动 / CDN 滞后时自动重试（最多 4 次，间隔递增）：
     前两次走云端镜像，后两次换 jsDelivr 源站带时间戳兜底；
     加载成功的副本会在 window.__studyTimerLastLoad 留下回执，避免无谓重试。 */
  var probeTries = 0;
  function probe() {
    if (IS_PROBE || window.__studyTimerProbed) return;
    if (onMirror(SELFSRC)) return;         /* 本身就来自最新镜像，没什么可比的 */
    window.__studyTimerProbed = true;
    var me = window.__studyTimer;
    (function attempt() {
      if (window.__studyTimer !== me || probeTries >= 4) return;
      probeTries++;
      var t0 = Date.now();
      var base = probeTries <= 2 ? MIRROR : ORIGIN;
      var s = document.createElement('script');
      s.src = base + (base.indexOf('?') > -1 ? '&' : '?') + '_st=' + Date.now() + '&_pn=' + probeTries;
      s.async = true;
      var settled = false;
      function next() {
        if (settled) return;
        settled = true;
        if (s.parentNode) s.parentNode.removeChild(s);
        setTimeout(function () {
          if (window.__studyTimer !== me) return;        /* 已被新版接管 */
          var last = window.__studyTimerLastLoad;
          if (last && last.at >= t0) return;             /* 最新副本已执行（同版本无需接管） */
          attempt();
        }, 700 * probeTries);
      }
      s.onload = next;
      s.onerror = next;
      (document.head || document.documentElement).appendChild(s);
    })();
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
    clearTimeout(probeT); probeT = 0;
    clearTimeout(recLockT); recLockT = 0;
    for (var h = 0; h < holdEnds.length; h++) { try { holdEnds[h](); } catch (e) {} }
    holdEnds = [];
    writeState();
    document.removeEventListener('click', onDocClick, true);
    if (unlockHandler) document.removeEventListener('pointerdown', unlockHandler, true);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('pagehide', flush);
    if (saveVisHandler) document.removeEventListener('visibilitychange', saveVisHandler);
    if (storageHandler) window.removeEventListener('storage', storageHandler);
    if (visHandler) document.removeEventListener('visibilitychange', visHandler);
    if (mqObj && mqHandler) { try { mqObj.removeEventListener('change', mqHandler); } catch (e) {} }
    if (ac) { try { ac.close(); } catch (e) {} }
    ac = null; master = null; comp = null; noiseBuf = null; realBufs = null;
    if (root && root.parentNode) root.parentNode.removeChild(root);
    root = shadow = wrap = fab = fabT = panel = arc = fabArc = null;
    timerStage = metroStage = tActs = mActs = dotsEl = miniEl = nameEl = cyLongRow = cyExtra = null;
    if (window.__studyTimer === api) { window.__studyTimer = null; window.StudyTimer = null; }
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

  /* 执行回执：自更新探针据此判断“已拉到并执行了新副本”，同版本时不再重试 */
  window.__studyTimerLastLoad = { version: VERSION, at: Date.now() };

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
