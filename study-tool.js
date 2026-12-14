/*!
 * 学习计时 · Study Timer v4.3.2
 * 悬浮按钮 + 正计时 / 番茄循环 + 记录表
 *
 * 取舍：不做任务表、不做白噪音、不做通知 —— 一个「整体命名」+ 一张极简记录表代替。
 * 番茄钟是单一循环：专注 → 休息（每 N 轮长休息）→ 专注 → …，可随时提前切换。
 *
 * 单文件、零依赖、Shadow DOM 隔离：<script src=".../study-tool.js"></script>
 * 地址固定即可：加载后去镜像自检版本，有新版就原地接管，<script src> 永远不用改。
 * 图标取自 Lucide（MIT）。动效参数取自通用 UI motion 参考（expo-out 入场 / 线性进度 / 按压 0.98）。
 */
(function () {
  'use strict';

  var VERSION = '4.3.2';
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

  var CFG0 = { focus: 25, brk: 5, longOn: false, long: 15, every: 4, sound: true, dark: null };

  var S = {
    cfg: fill({}, CFG0),
    mode: 'cycle',                    /* up 正计时 | cycle 番茄循环 */
    phase: 'focus',                   /* focus | brk | long */
    run: false,
    remain: CFG0.focus * MIN,
    endAt: 0,
    elapsed: 0,
    startAt: 0,
    round: 1,
    label: '',
    recs: [],                         /* [{ t, name, focus }] 单位秒，只记专注 */
    stash: { up: null, cycle: null }, /* 两个模式各自的计时状态，切换时互不打断 */
    ui: { x: null, y: null, view: 'timer' }
  };

  function fill(t, s) {
    for (var k in s) if (Object.prototype.hasOwnProperty.call(s, k)) t[k] = s[k];
    return t;
  }

  /* ---------------------------------------------------------- 存取 */

  function load() {
    try {
      var raw = localStorage.getItem(KEY);
      if (!raw) return;
      var d = JSON.parse(raw);
      if (d.cfg) for (var k in CFG0) if (d.cfg[k] !== undefined) S.cfg[k] = d.cfg[k];
      if (d.mode === 'up' || d.mode === 'cycle') S.mode = d.mode;
      if (d.phase === 'focus' || d.phase === 'brk' || d.phase === 'long') S.phase = d.phase;
      if (typeof d.label === 'string') S.label = d.label;
      if (Array.isArray(d.recs)) S.recs = d.recs;
      if (d.stash) for (var m in S.stash) if (d.stash[m]) S.stash[m] = d.stash[m];
      if (d.ui) for (var u in S.ui) if (d.ui[u] !== undefined) S.ui[u] = d.ui[u];
      S.round = Math.max(1, d.round || 1);
      S.elapsed = Math.max(0, d.elapsed || 0);
      S.remain = Math.max(0, d.remain || total());

      if (d.run && S.mode === 'up' && d.startAt) {
        S.run = true;
        S.startAt = d.startAt;
      } else if (d.run && S.mode === 'cycle' && d.endAt) {
        if (Date.now() < d.endAt) {
          S.run = true;
          S.endAt = d.endAt;
          S.remain = d.endAt - Date.now();
        } else {
          S.remain = 0;
          overdue = true;
        }
      }
    } catch (e) {}
  }

  var saveT = 0;

  function writeState() {
    try {
      localStorage.setItem(KEY, JSON.stringify({
        cfg: S.cfg, mode: S.mode, phase: S.phase, run: S.run, remain: S.remain,
        endAt: S.endAt, elapsed: S.elapsed, startAt: S.startAt, round: S.round,
        stash: S.stash, label: S.label, recs: S.recs, ui: S.ui
      }));
    } catch (e) {}
  }

  function save() {
    clearTimeout(saveT);
    saveT = setTimeout(writeState, 180);
  }

  /* ---------------------------------------------------------- 时间 */

  function phaseMin() {
    if (S.phase === 'brk') return S.cfg.brk;
    if (S.phase === 'long') return S.cfg.long;
    return S.cfg.focus;
  }

  function total() { return Math.max(1, phaseMin()) * MIN; }

  function remainNow() {
    if (S.mode === 'up') return S.cfg.focus * MIN;      /* up 模式不使用 */
    return S.run ? Math.max(0, S.endAt - Date.now()) : S.remain;
  }

  function elapsedNow() {
    return S.elapsed + (S.run && S.mode === 'up' ? Date.now() - S.startAt : 0);
  }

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
    '.wrap .fab{position:fixed;width:46px;height:46px;border-radius:50%;display:grid;place-items:center;',
    'background:var(--fab-bg);color:var(--fab-fg);border:1.5px solid var(--fab-line);',
    /* 外圈一道对比环：浅色页面白底、深色页面黑底都能把按钮“抠”出来 */
    'box-shadow:0 0 0 1px var(--fab-rim),0 8px 22px -8px rgba(16,16,22,.34),0 1px 3px rgba(16,16,22,.14);',
    'pointer-events:auto;touch-action:none;cursor:grab;user-select:none;-webkit-user-select:none;',
    'transition:transform .18s ' + EASE + ';}',
    '.fab:hover{transform:scale(1.05);}',
    '.fab:active{transform:scale(.94);}',
    '.fab .ringwrap{position:absolute;inset:0;width:100%;height:100%;transform:rotate(-90deg);overflow:visible;',
    'transition:opacity .25s;}',
    '.fab .track{fill:none;stroke:var(--fab-dot);stroke-width:2.5;}',
    '.fab .arc{fill:none;stroke:var(--accent);stroke-width:2.5;stroke-linecap:round;',
    'transition:stroke-dashoffset .35s linear,opacity .25s;}',
    '.fab .glyph{width:21px;height:21px;fill:none;stroke:currentColor;stroke-width:2;',
    'stroke-linecap:round;stroke-linejoin:round;position:relative;transition:color .2s,opacity .2s;}',
    '.fab .t{display:none;font-size:9.5px;font-weight:500;letter-spacing:.01em;',
    'font-variant-numeric:tabular-nums;color:var(--accent);position:relative;}',
    '.fab.show-t .glyph{display:none;}',
    '.fab.show-t .t{display:block;}',
    '.fab[data-run="1"]::after{content:"";position:absolute;inset:-3px;border-radius:50%;',
    'border:1.5px solid var(--accent);opacity:0;animation:halo 2.6s ease-out infinite;}',
    '@keyframes halo{0%{transform:scale(.92);opacity:.45}70%{transform:scale(1.22);opacity:0}100%{opacity:0}}',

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
    '.body{flex:0 1 auto;min-height:0;height:346px;overflow-y:auto;overscroll-behavior:contain;padding:2px 12px 16px;}',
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
    '.stage svg{width:100%;height:100%;transform:rotate(-90deg);transition:opacity .25s;}',
    '.stage .track{fill:none;stroke:var(--field2);stroke-width:3;}',
    '.stage .arc{fill:none;stroke:var(--accent);stroke-width:3;stroke-linecap:round;',
    'transition:stroke-dashoffset .35s linear,stroke .3s;}',
    '.wrap[data-mode=up] .stage svg{opacity:0;}',
    '.wrap[data-mode=up] .fab .ringwrap{opacity:0;}',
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

    '.acts2{display:flex;gap:7px;margin-top:14px;margin-bottom:12px;}',
    '.btn{border-radius:11px;font-size:13.5px;font-weight:500;height:38px;text-align:center;',
    'transition:opacity .15s,background .15s,transform .1s;}',
    '.btn:active{transform:scale(.98);}',
    '.btn.main{flex:1;background:var(--accent);color:#fff;box-shadow:0 6px 16px -9px var(--accent);}',
    '.btn.main:hover{opacity:.93;}',
    '.btn.alt{padding:0 13px;background:var(--field);color:var(--fg);min-width:72px;opacity:.8;}',
    '.btn.alt:hover{background:var(--field2);opacity:1;}',
    '.btn.alt[disabled]{opacity:.32;cursor:default;}',
    '.btn.alt[disabled]:hover{background:var(--field);}',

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

    /* 设置 */
    '.row2{display:flex;align-items:center;justify-content:space-between;padding:8px 0;',
    'border-bottom:1px solid var(--line);font-size:12.5px;}',
    '.row2:last-of-type{border-bottom:0;}',
    '.view[data-view=settings].is-on,.view[data-view=timer].is-on{display:flex;flex-direction:column;min-height:100%;}',
    '.view[data-view=settings].no-long .long-only{display:none;}',
    /* 关掉长休息后少两行，加高行距填满固定内容区，避免底部出现大片空白 */
    '.view[data-view=settings].no-long .row2{padding:17px 0;}',
    '.step{display:flex;align-items:center;gap:1px;background:var(--field);border-radius:9px;padding:2px;}',
    '.step button{width:24px;height:24px;border-radius:7px;color:var(--sub);font-size:14px;line-height:1;',
    'display:grid;place-items:center;transition:background .15s,color .15s,transform .1s;}',
    '.step button:hover{background:var(--field2);color:var(--fg);}',
    '.step button:active{transform:scale(.9);}',
    '.step b{min-width:42px;text-align:center;font-size:12px;font-weight:500;font-variant-numeric:tabular-nums;}',
    '.sw{position:relative;width:34px;height:19px;flex:none;cursor:pointer;display:block;}',
    '.sw input{position:absolute;opacity:0;width:0;height:0;}',
    '.sw i{position:absolute;inset:0;border-radius:999px;background:var(--field2);transition:background .2s;}',
    '.sw i::after{content:"";position:absolute;top:2px;left:2px;width:15px;height:15px;border-radius:50%;',
    'background:var(--solid);box-shadow:0 1px 3px rgba(0,0,0,.22);transition:transform .22s ' + EASE + ';}',
    '.sw input:checked+i{background:var(--accent);}',
    '.sw input:checked+i::after{transform:translateX(15px);}',
    '.foot{display:flex;align-items:center;justify-content:flex-end;padding-top:12px;margin-top:auto;font-size:11px;}',
    '.mark{font-size:13px;color:var(--sub);opacity:.55;letter-spacing:.12em;user-select:none;-webkit-user-select:none;}',

    '@media (prefers-reduced-motion:reduce){',
    '.panel,.view,.row,.fab,.btn,.stage svg,.stage .arc,.fab .arc{animation:none!important;transition:none!important;}}',
    '@media (max-width:400px){.panel{width:calc(100vw - 20px);}}'
  ].join('');

  /* ---------------------------------------------------------- 图标 */

  var SV = function (d, extra) {
    return '<svg viewBox="0 0 24 24"' + (extra || '') + '>' + d + '</svg>';
  };

  var IC = {
    timer: '<svg class="glyph" viewBox="0 0 24 24"><path d="M9.6 3h4.8"/><path d="M12 3v3.1"/><circle cx="12" cy="13.7" r="7.1"/><path d="M12 13.7V10.2"/><path d="M17.3 7.9l1.6-1.6"/></svg>',
    gear: SV('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>'),
    recs: SV('<path d="M4 6h16M4 12h16M4 18h10"/>'),
    trash: SV('<path d="M4 7h16"/><path d="M9 7V5.2A1.2 1.2 0 0 1 10.2 4h3.6A1.2 1.2 0 0 1 15 5.2V7"/><path d="M6.5 7l.9 11.6A2 2 0 0 0 9.4 20.5h5.2a2 2 0 0 0 2-1.9L17.5 7"/><path d="M10.5 11v5.5"/><path d="M13.5 11v5.5"/>'),
    close: SV('<path d="M18 6L6 18M6 6l12 12"/>'),
    tag: SV('<path d="M20.6 13.4l-7.2 7.2a2 2 0 0 1-2.8 0l-7-7A2 2 0 0 1 3 12.2V5a2 2 0 0 1 2-2h7.2a2 2 0 0 1 1.4.6l7 7a2 2 0 0 1 0 2.8z"/><circle cx="8" cy="8" r="1.2"/>'),
    empty: SV('<circle cx="12" cy="12" r="9"/><path d="M12 8v4l3 2"/>')
  };

  /* ---------------------------------------------------------- 构建 */

  var root, shadow, wrap, fab, fabT, panel, arc, fabArc, ticker = 0, overdue = false;
  var visHandler = null, mqObj = null, mqHandler = null;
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
      '</svg>' + IC.timer + '<span class="t" data-role="fabTime">00:00</span>';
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

      /* 计时 */
      '<div class="view is-on" data-view="timer">',
      '<div class="seg">',
      '<button type="button" data-mode="up">正计时</button>',
      '<button type="button" data-mode="cycle">番茄循环</button>',
      '</div>',
      '<div class="stage">',
      '<svg viewBox="0 0 160 160">',
      '<circle class="track" cx="80" cy="80" r="72"/>',
      '<circle class="arc" cx="80" cy="80" r="72" stroke-dasharray="' + CIRC + '" stroke-dashoffset="0" data-role="arc"/>',
      '</svg>',
      '<div class="readout">',
      '<div class="time" data-role="time">00:00</div>',
      '<div class="st" data-role="st"><i></i><span data-role="stText">准备</span></div>',
      '</div></div>',
      '<div class="acts2">',
      '<button class="btn main" type="button" data-role="primary">开始</button>',
      '<button class="btn alt" type="button" data-role="alt">提前休息</button>',
      '</div>',
      '<label class="name">' + IC.tag +
      '<input type="text" maxlength="40" data-role="label" placeholder="给这段时间起个名…" autocomplete="off">',
      '</label>',
      '</div>',

      /* 记录 */
      '<div class="view" data-view="records">',
      '<div class="thead"><span>名称</span><span>专注</span><span></span></div>',
      '<div data-role="recList"></div>',
      '</div>',

      /* 设置 */
      '<div class="view" data-view="settings">',
      '<div class="row2"><span>专注时长</span><div class="step" data-step="focus">',
      '<button type="button" data-d="-1">−</button><b data-role="vFocus">25</b><button type="button" data-d="1">+</button></div></div>',
      '<div class="row2"><span>休息时长</span><div class="step" data-step="brk">',
      '<button type="button" data-d="-1">−</button><b data-role="vBrk">5</b><button type="button" data-d="1">+</button></div></div>',
      '<div class="row2"><span>长休息</span>',
      '<label class="sw"><input type="checkbox" data-role="longOn"><i></i></label></div>',
      '<div class="row2 long-only"><span>长休息时长</span><div class="step" data-step="long">',
      '<button type="button" data-d="-1">−</button><b data-role="vLong">15</b><button type="button" data-d="1">+</button></div></div>',
      '<div class="row2 long-only"><span>每几轮长休息</span><div class="step" data-step="every">',
      '<button type="button" data-d="-1">−</button><b data-role="vEvery">4</b><button type="button" data-d="1">+</button></div></div>',
      '<div class="row2"><span>提示音</span>',
      '<label class="sw"><input type="checkbox" data-role="sound"><i></i></label></div>',
      '<div class="row2"><span>深色模式</span>',
      '<label class="sw"><input type="checkbox" data-role="dark"><i></i></label></div>',
      '<div class="foot"><span class="mark">風</span></div>',
      '</div>',

      '</div>'
    ].join('');
    wrap.appendChild(panel);

    arc = panel.querySelector('[data-role=arc]');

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
      save();
      setTimeout(function () { renderRecords(true); }, 190);
    });

    Array.prototype.forEach.call(panel.querySelectorAll('[data-mode]'), function (b) {
      b.addEventListener('click', function () { setMode(b.getAttribute('data-mode')); });
    });

    q('[data-role=primary]').addEventListener('click', function () { S.run ? pause() : start(); });
    q('[data-role=alt]').addEventListener('click', altAction);

    var lb = q('[data-role=label]');
    lb.value = S.label;
    lb.addEventListener('input', function () { S.label = lb.value.trim(); save(); });

    Array.prototype.forEach.call(panel.querySelectorAll('[data-step]'), function (box) {
      var k = box.getAttribute('data-step');
      Array.prototype.forEach.call(box.querySelectorAll('button[data-d]'), function (b) {
        b.addEventListener('click', function () {
          var lo = k === 'every' ? 2 : 1;
          var hi = k === 'every' ? 8 : (k === 'long' ? 60 : 120);
          S.cfg[k] = Math.min(hi, Math.max(lo, S.cfg[k] + parseInt(b.getAttribute('data-d'), 10)));
          if (S.mode === 'cycle' && !S.run && fresh()) S.remain = total();
          render();
          save();
        });
      });
    });

    q('[data-role=longOn]').addEventListener('change', function () {
      S.cfg.longOn = this.checked;
      /* 关掉长休息时，若正处在长休息里，就地退回普通休息 */
      if (!S.cfg.longOn && S.phase === 'long') {
        S.phase = 'brk';
        if (!S.run) S.remain = total();
        else S.endAt = Date.now() + Math.min(S.remain, total());
      }
      renderSettings();
      render();
      save();
    });

    q('[data-role=sound]').addEventListener('change', function () {
      S.cfg.sound = this.checked;
      if (this.checked) beep(2);
      save();
    });
    q('[data-role=dark]').addEventListener('change', function () {
      S.cfg.dark = this.checked;
      applyTheme();
      renderSettings();
      save();
    });

    document.addEventListener('keydown', onKey, true);
    document.addEventListener('click', onDocClick, true);
    window.addEventListener('resize', onResize, { passive: true });
    visHandler = function () {
      if (!document.hidden) render();
    };
    document.addEventListener('visibilitychange', visHandler);
  }

  function realTarget(e) {
    var p = e.composedPath && e.composedPath();
    return (p && p.length) ? p[0] : e.target;
  }

  function onKey(e) {
    if (!isOpen()) return;
    var t = realTarget(e);
    if (t && ((t.tagName === 'INPUT' || t.tagName === 'TEXTAREA') || t.isContentEditable)) return;
    if (e.code === 'Space' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      S.run ? pause() : start();
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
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
    var w = 46, pad = 12;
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
    render();
    if (name === 'records') renderRecords(true);
    save();
  }

  /* ---------------------------------------------------------- 计时 */

  function fresh() { return S.remain >= total() - 500; }

  function start() {
    if (S.run) return;
    if (S.mode === 'up') S.startAt = Date.now();
    else {
      if (S.remain <= 500) S.remain = total();
      S.endAt = Date.now() + S.remain;
    }
    S.run = true;
    wakeAudio();
    loop(true);
    render();
    save();
  }

  function pause() {
    if (!S.run) return;
    if (S.mode === 'up') S.elapsed += Date.now() - S.startAt;
    else S.remain = Math.max(0, S.endAt - Date.now());
    S.run = false;
    loop(false);
    render();
    save();
  }

  /* 副按钮：正计时=结束入账；番茄循环=提前切换阶段 */
  function altAction() {
    if (S.mode === 'up') {
      var ms = elapsedNow();
      var going = S.run;
      S.run = false;
      loop(false);
      if (ms >= MIN_LOG) {
        addRec(S.label, Math.round(ms / SEC));
        flash('已记录 ' + mins(ms / SEC) + ' 分钟', true);
      } else {
        flash(ms > 0 ? '不足 1 分钟，未记' : '已清零');
      }
      S.elapsed = 0;
      S.startAt = 0;
      render(going);
      save();
      return;
    }

    if (S.phase === 'focus') {
      var spent = total() - remainNow();
      if (spent >= MIN_LOG) {
        addRec(S.label, Math.round(spent / SEC));
        flash('已记录 ' + mins(spent / SEC) + ' 分钟', true);
      } else {
        flash('提前进入休息');
      }
      enter(nextBreak(), S.run);
    } else {
      enter('focus', S.run);
      flash('提前开始专注');
    }
  }

  function nextBreak() {
    if (!S.cfg.longOn) return 'brk';
    return (S.round % Math.max(2, S.cfg.every) === 0) ? 'long' : 'brk';
  }

  function enter(phase, keepRunning) {
    if (phase === 'focus') S.round++;
    S.phase = phase;
    S.remain = total();
    S.run = keepRunning;
    if (keepRunning) {
      S.endAt = Date.now() + S.remain;
      loop(true);
    } else {
      S.endAt = 0;
      loop(false);
    }
    render();
    save();
  }

  function setMode(mode) {
    if (S.mode === mode) return;
    /* 两个计时器各自保留状态：切走不打断，切回来接着走 */
    S.stash[S.mode] = snapState();
    S.mode = mode;
    var keep = S.stash[mode];
    if (keep) {
      for (var k in keep) if (keep[k] !== undefined) S[k] = keep[k];
    } else {
      S.run = false; S.endAt = 0; S.elapsed = 0; S.startAt = 0;
      S.phase = 'focus'; S.remain = total();
    }
    /* 番茄在这一侧已经走到点：补一次结算，别让它停在 00:00 */
    if (S.run && mode === 'cycle' && S.endAt && S.endAt <= Date.now()) {
      S.remain = 0;
      phaseDone();
    } else {
      loop(!!S.run);
    }
    render();
    save();
  }

  /* 阶段自然结束：入账 → 切下一阶段 → 继续跑 */
  function phaseDone() {
    if (S.phase === 'focus') {
      addRec(S.label, Math.round(total() / SEC));
      var nx = nextBreak();
      enter(nx, true);
      beep(3);
      flash(nx === 'long' ? '专注完成 · 长休息 ' + S.cfg.long + ' 分钟'
        : '专注完成 · 休息 ' + S.cfg.brk + ' 分钟', true);
    } else {
      enter('focus', true);
      beep(2);
      flash('休息结束 · 开始专注');
    }
  }

  function addRec(name, sec) {
    S.recs.push({ t: Date.now(), name: name || '', focus: sec });
    if (S.recs.length > 200) S.recs = S.recs.slice(-200);
    recDirty = true;
  }

  /* 切模式时把当前计时器的状态整体存档（不结算、不清零） */
  var MODE_KEYS = ['run', 'endAt', 'remain', 'elapsed', 'startAt', 'phase'];

  function snapState() {
    var o = {};
    for (var i = 0; i < MODE_KEYS.length; i++) o[MODE_KEYS[i]] = S[MODE_KEYS[i]];
    return o;
  }

  function loop(on) {
    clearInterval(ticker);
    if (on) ticker = setInterval(tick, 250);
  }

  function tick() {
    if (!S.run) return;
    if (S.mode === 'cycle') {
      S.remain = S.endAt - Date.now();
      if (S.remain <= 0) { S.remain = 0; phaseDone(); return; }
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

  function render(pop) {
    if (!panel) return;

    var up = S.mode === 'up';
    var ms = up ? elapsedNow() : remainNow();

    var t = q('[data-role=time]');
    setText(t, fmt(ms));
    if (pop) {
      t.classList.remove('pop');
      void t.offsetWidth;
      t.classList.add('pop');
    }

    setText(q('[data-role=primary]'), S.run ? '暂停' : (idle() ? '开始' : '继续'));

    var alt = q('[data-role=alt]');
    setText(alt, up ? '结束' : (S.phase === 'focus' ? '提前休息' : '提前专注'));
    alt.disabled = up && idle();

    if (!up) {
      var ratio = Math.min(1, Math.max(0, ms / total()));
      setAttr(arc, 'stroke-dashoffset', String(CIRC * (1 - ratio)));
      setAttr(fabArc, 'stroke-dashoffset', String(FCIRC * (1 - ratio)));
    }

    Array.prototype.forEach.call(panel.querySelectorAll('[data-mode]'), function (b) {
      cls(b, 'is-on', b.getAttribute('data-mode') === S.mode);
    });

    setAttr(wrap, 'data-mode', S.mode);
    setAttr(wrap, 'data-phase', S.phase);
    setAttr(fab, 'data-run', S.run ? '1' : '0');
    cls(fab, 'show-t', S.run);
    setText(fabT, fmt(ms));

    renderStatus();
    renderRecords(false);
  }

  /* 只在值变化时写 DOM：每秒 4 次刷新也不产生多余回流 */
  function setText(el, v) {
    if (el && el.textContent !== v) el.textContent = v;
  }
  function setAttr(el, k, v) {
    if (el && el.getAttribute(k) !== v) el.setAttribute(k, v);
  }
  function cls(el, name, on) {
    if (el && el.classList.contains(name) !== !!on) el.classList.toggle(name, !!on);
  }

  function idle() {
    if (S.mode === 'up') return S.elapsed === 0 && !S.run;
    return !S.run && fresh();
  }

  function renderStatus() {
    var st = q('[data-role=st]');
    var txt = q('[data-role=stText]');
    var dot = q('[data-role=dot]');
    var want = 'st', text = '';
    cls(dot, 'pulse', S.run);

    if (flashText) {
      if (flashRec) want += ' rec';
      text = flashText;
    } else if (S.mode === 'up') {
      if (S.run) { want += ' live'; text = '计时中'; }
      else text = idle() ? '从 0 开始' : '已暂停';
    } else {
      if (S.run) want += ' live';
      if (S.phase === 'focus') text = (S.run ? '专注中' : '专注') + ' · ' + phaseMin() + ' 分钟';
      else text = (S.run ? (S.phase === 'long' ? '长休息中' : '休息中')
        : (S.phase === 'long' ? '长休息' : '休息')) + ' · ' + phaseMin() + ' 分钟';
    }
    if (st.className !== want) st.className = want;
    setText(txt, text);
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

  function renderSettings() {
    q('[data-role=vFocus]').textContent = S.cfg.focus;
    q('[data-role=vBrk]').textContent = S.cfg.brk;
    q('[data-role=vLong]').textContent = S.cfg.long;
    q('[data-role=vEvery]').textContent = S.cfg.every;
    q('[data-role=longOn]').checked = !!S.cfg.longOn;
    q('[data-role=sound]').checked = !!S.cfg.sound;
    q('[data-role=dark]').checked = isDark();
    var sv = panel.querySelector('[data-view=settings]');
    if (sv) sv.classList.toggle('no-long', !S.cfg.longOn);
  }

  /* ---------------------------------------------------------- 主题 / 声音 */

  function isDark() {
    if (S.cfg.dark === null || S.cfg.dark === undefined) {
      return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    }
    return !!S.cfg.dark;
  }

  function applyTheme() { wrap.setAttribute('data-theme', isDark() ? 'dark' : 'light'); }

  var ac = null;

  function audio() {
    if (ac) return ac;
    try {
      var C = window.AudioContext || window.webkitAudioContext;
      if (!C) return null;
      ac = new C();
    } catch (e) { return null; }
    return ac;
  }

  function wakeAudio() {
    var c = audio();
    if (c && c.state === 'suspended') c.resume();
  }

  function beep(n) {
    if (!S.cfg.sound) return;
    var c = audio();
    if (!c) return;
    wakeAudio();
    var notes = n === 3 ? [659, 880, 1046] : [880, 1174];
    var t0 = c.currentTime + 0.02;
    notes.forEach(function (f, i) {
      var o = c.createOscillator(), g = c.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      var at = t0 + i * 0.15;
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(0.11, at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0008, at + 0.26);
      o.connect(g).connect(c.destination);
      o.start(at);
      o.stop(at + 0.3);
    });
  }

  /* ---------------------------------------------------------- 启动 */

  function mount() {
    load();
    build();
    applyTheme();
    placeFab(S.ui.x, S.ui.y);
    renderSettings();
    showView(S.ui.view || 'timer');
    if (overdue) { overdue = false; phaseDone(); }
    if (S.run) loop(true);
    if (window.matchMedia) {
      try {
        mqObj = window.matchMedia('(prefers-color-scheme: dark)');
        mqHandler = function () {
          if (S.cfg.dark === null || S.cfg.dark === undefined) { applyTheme(); renderSettings(); }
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

  /* 被新版本接管前，把现场收拾干净：停表、落盘、摘监听、拆 DOM */
  function destroy() {
    clearInterval(ticker);
    clearTimeout(saveT);
    clearTimeout(flashT);
    writeState();
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('click', onDocClick, true);
    window.removeEventListener('resize', onResize);
    if (visHandler) document.removeEventListener('visibilitychange', visHandler);
    if (mqObj && mqHandler) { try { mqObj.removeEventListener('change', mqHandler); } catch (e) {} }
    if (ac) { try { ac.close(); } catch (e) {} }
    if (root && root.parentNode) root.parentNode.removeChild(root);
    root = shadow = wrap = fab = fabT = panel = arc = fabArc = null;
  }

  var api = {
    version: VERSION,
    open: open,
    close: close,
    toggle: function () { isOpen() ? close() : open(); },
    start: start,
    pause: pause,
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
