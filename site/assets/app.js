/* ============================================================
   Dr_Wunderkammer · 万象陈列室
   纯静态前端：hash 路由 + 客户端 Markdown / KaTeX 渲染
   ============================================================ */

(function () {
  'use strict';

  var view = document.getElementById('view');
  var searchEl = document.getElementById('search');
  var searchInput = document.getElementById('search-input');
  var searchResults = document.getElementById('search-results');
  var progressBar = document.getElementById('progress-bar');
  var root = document.documentElement;

  var state = {
    data: null,
    byPath: new Map(),
    notes: [],
    notesById: new Map(),
    notesByPost: new Map(),
    search: null,
    searchPromise: null,
    results: [],
    cursor: 0,
    terms: [],
    route: null,
    currentEntry: null,
    currentNote: null,
    noteNav: null,
    cleanupScroll: null,
    postToken: 0,
    searchToken: 0
  };

  /* ---------------- utils ---------------- */

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // Markdown / KaTeX 产物统一过白名单，禁止脚本、事件处理器与表单控件。
  // DOMPurify 未加载时退回纯文本，避免把未清洗的 HTML 直接插入页面。
  function sanitizeHtml(html) {
    if (!window.DOMPurify) {
      return '<pre>' + esc(html) + '</pre>';
    }
    return window.DOMPurify.sanitize(html, {
      ADD_TAGS: ['details', 'summary'],
      ADD_ATTR: ['target', 'rel', 'align', 'data-tex', 'data-display'],
      FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'option'],
      ALLOW_DATA_ATTR: true
    });
  }

  function fmtNum(n) {
    return Number(n || 0).toLocaleString('zh-CN');
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function readingTime(words) {
    return Math.max(1, Math.round((words || 0) / 400));
  }

  function escapeReg(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function plainTitle(t) {
    return String(t || '').replace(/\$/g, '');
  }

  function titleHTML(t) {
    var text = String(t || '');
    if (!/\$[^$]+\$/.test(text) || !window.katex || !window.DOMPurify) return esc(text);
    var out = '';
    var last = 0;
    text.replace(/\$([^$]+)\$/g, function (m, tex, idx) {
      out += esc(text.slice(last, idx));
      try {
        out += window.katex.renderToString(tex, { throwOnError: false, displayMode: false });
      } catch (e) {
        out += esc(tex);
      }
      last = idx + m.length;
      return m;
    });
    out += esc(text.slice(last));
    return sanitizeHtml(out);
  }

  function displayTitle(e) {
    if (!e) return '';
    if (e.w && e.a) return e.a;
    if (e.w) return '第' + e.w + '周';
    return e.t;
  }

  // 编年/归档统一：周次 + 该周札记标题
  function postDisplayTitle(e) {
    if (!e) return '';
    if (e.w) {
      var notes = state.notesByPost.get(e.p) || [];
      var titles = notes.map(function (n) { return n.t; }).filter(Boolean);
      return '第' + e.w + '周' + (titles.length ? '｜' + titles.join('、') : '');
    }
    return displayTitle(e);
  }

  function weekBadge(e) {
    if (e.w) return 'W' + pad2(e.w);
    if (e.ds) return e.ds.slice(5).replace('-', '.');
    return '—';
  }

  function metaLine(e) {
    var parts = [];
    if (e.d) parts.push(esc(e.d));
    parts.push(fmtNum(e.wc) + ' 字');
    if (e.ic) parts.push(e.ic + ' 图');
    parts.push('约 ' + readingTime(e.wc) + ' 分钟');
    return parts.map(function (p) { return '<span>' + p + '</span>'; }).join('');
  }

  function setNav(name) {
    var links = document.querySelectorAll('[data-nav]');
    for (var i = 0; i < links.length; i++) {
      links[i].classList.toggle('active', links[i].getAttribute('data-nav') === name);
    }
  }

  function setTitle(t) {
    document.title = t ? t + ' · Dr_Wunderkammer' : 'Dr_Wunderkammer · 万象陈列室';
  }

  /* ---------------- theme & reading size ---------------- */

  var storedTheme = localStorage.getItem('dw-theme');
  var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  root.setAttribute('data-theme', storedTheme || (prefersDark ? 'dark' : 'light'));

  document.getElementById('theme-toggle').addEventListener('click', function () {
    var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    localStorage.setItem('dw-theme', next);
  });

  var storedSize = parseInt(localStorage.getItem('dw-size'), 10);
  if (storedSize >= 15 && storedSize <= 21) {
    root.style.setProperty('--reading-size', storedSize + 'px');
  }

  function changeSize(delta) {
    var now = parseInt(getComputedStyle(root).getPropertyValue('--reading-size'), 10) || 17;
    var next = Math.min(21, Math.max(15, now + delta));
    root.style.setProperty('--reading-size', next + 'px');
    localStorage.setItem('dw-size', String(next));
  }

  var kbdEl = document.getElementById('search-kbd');
  if (kbdEl && /Mac|iPhone|iPad/.test(navigator.platform)) kbdEl.textContent = '⌘K';

  /* ---------------- routing ---------------- */

  function parseRoute() {
    var h = location.hash || '#/';
    var p = h.replace(/^#\/?/, '');
    if (p.indexOf('p/') === 0) {
      var raw = p.slice(2);
      try { raw = decodeURIComponent(raw); } catch (e) { /* keep */ }
      return { view: 'post', path: raw };
    }
    if (p.indexOf('zj/') === 0) {
      var rest = p.slice(3);
      var slash = rest.indexOf('/');
      var postPath = rest;
      var noteTitle = '';
      if (slash >= 0) {
        postPath = rest.slice(0, slash);
        noteTitle = rest.slice(slash + 1);
      }
      try { postPath = decodeURIComponent(postPath); } catch (e) { /* keep */ }
      try { noteTitle = decodeURIComponent(noteTitle); } catch (e) { /* keep */ }
      return { view: 'note', path: postPath, title: noteTitle };
    }
    if (p === 'n' || p === 'notes') return { view: 'notes' };
    if (p === 'a' || p === 'archive') return { view: 'archive' };
    if (p.indexOf('y/') === 0) {
      var y = p.slice(2);
      try { y = decodeURIComponent(y); } catch (e) { /* keep */ }
      return { view: 'chronicle', year: y };
    }
    if (p === 'y' || p === 'chronicle') return { view: 'chronicle', year: '' };
    return { view: 'home' };
  }

  function render() {
    if (!state.data) return;
    var prevRoute = state.route;
    var route = parseRoute();
    state.route = route;

    if (state.cleanupScroll) {
      state.cleanupScroll();
      state.cleanupScroll = null;
    }
    if (progressBar) progressBar.style.width = '0%';
    state.currentEntry = null;
    state.currentNote = null;
    state.noteNav = null;
    closeSearch();

    // 仅编年年份筛选变化时保留滚动位置，避免点击年份导航跳回页面顶部
    var keepScroll = !!(prevRoute && prevRoute.view === 'chronicle' && route.view === 'chronicle');
    if (!keepScroll) window.scrollTo(0, 0);

    if (route.view === 'post') {
      setNav('');
      renderPost(route.path);
    } else if (route.view === 'note') {
      setNav('notes');
      renderNote(route.path, route.title);
    } else if (route.view === 'notes') {
      setNav('notes');
      setTitle('札记');
      renderNotes();
    } else if (route.view === 'archive') {
      setNav('archive');
      setTitle('归档');
      renderArchive();
    } else if (route.view === 'chronicle') {
      setNav('chronicle');
      renderChronicle(route.year);
    } else {
      setNav('home');
      setTitle('');
      renderHome();
    }
  }

  function contentEntries() {
    return state.data.entries.filter(function (e) { return !e.idx; });
  }

  function notesDesc() {
    return state.notes.slice().sort(function (a, b) {
      return (b.y || 0) - (a.y || 0) || (b.s || 0) - (a.s || 0) || (b.i || 0) - (a.i || 0);
    });
  }

  /* ---------------- home & chronicle ---------------- */

  function realYears() {
    // 编年只展示真实年份，专题等非年份集合仍保留在归档与搜索中
    return (state.data.years || []).filter(function (y) { return y.key !== 'misc'; });
  }

  function recentPosts(limit) {
    return contentEntries().slice().sort(function (a, b) {
      return (b.y || 0) - (a.y || 0) ||
        (b.s || 0) - (a.s || 0) ||
        String(b.ds || '').localeCompare(String(a.ds || ''));
    }).slice(0, limit);
  }

  function heroHTML(years) {
    var stats = state.data.stats;
    var yearSpan = yearRange(years);

    return '' +
      '<section class="hero">' +
        '<span class="hero-mark" aria-hidden="true">萬</span>' +
        '<div class="hero-inner">' +
          '<p class="overline">A Cabinet of Curiosities · ' + yearSpan + '</p>' +
          '<h1>记录自我，<br><em>留存活过的痕迹。</em></h1>' +
          '<p class="hero-desc">人总想留下痕迹，证明自己活过。信息时代里，被数字化的东西只会越来越多——数字不会风化，也不会被遗忘。人有两次死亡：第一次是肉体，第二次是被遗忘。把日记与思考搬来这里，只为让第二次死亡来得晚一些。</p>' +
          '<p class="hero-desc">篇章按「周记 / 月记」逐篇统计：同一合集下的每条周记、月记各计一篇，一篇文章即一个日记单元。</p>' +
          '<div class="stats">' +
            '<div class="stat"><b>' + fmtNum(stats.years) + '</b><span>年份</span></div>' +
            '<div class="stat"><b>' + fmtNum(stats.posts) + '</b><span>篇章</span></div>' +
            '<div class="stat"><b>' + (stats.words / 10000).toFixed(1) + ' 万</b><span>字数</span></div>' +
            '<div class="stat"><b>' + fmtNum(stats.images) + '</b><span>插图</span></div>' +
            '<div class="stat"><b>' + fmtNum(stats.notes) + '</b><span>札记</span></div>' +
          '</div>' +
        '</div>' +
      '</section>';
  }

  function renderHome() {
    var years = realYears();
    var notes = notesDesc().slice(0, 6);
    var recent = recentPosts(6);
    var html = heroHTML(years);

    if (notes.length) {
      html += '<section class="section">' +
        '<div class="section-head"><h2>最新札记</h2><a class="more" href="#/n">全部札记 →</a></div>' +
        '<div class="notes-grid">' + notes.map(noteCardHTML).join('') + '</div>' +
      '</section>';
    }

    if (recent.length) {
      html += '<section class="section section-recent">' +
        '<div class="section-head"><h2>最近篇章</h2><a class="more" href="#/y">进入编年 →</a></div>' +
        '<div class="recent-list">' + recent.map(postCardHTML).join('') + '</div>' +
      '</section>';
    }

    setTitle('');
    view.innerHTML = html;
  }

  function renderChronicle(yearKey) {
    var years = realYears();
    if (!years.length) {
      view.innerHTML = '<div class="page"><div class="empty">还没有文章。</div></div>';
      return;
    }

    var valid = years.some(function (y) { return y.key === yearKey; });
    if (!valid) yearKey = years[0].key;
    var yearInfo = years.find(function (y) { return y.key === yearKey; }) || years[0];

    var list = contentEntries().filter(function (e) { return e.yk === yearKey; });
    list.sort(function (a, b) {
      return (b.s || 0) - (a.s || 0) || String(b.ds || '').localeCompare(String(a.ds || ''));
    });

    var yearNav = years.map(function (y) {
      return '<a class="year-item' + (y.key === yearKey ? ' active' : '') + '" href="#/y/' + encodeURIComponent(y.key) + '">' +
        '<span>' + esc(y.label) + '</span><b>' + y.count + '</b></a>';
    }).join('');

    var cards = list.map(postCardHTML).join('');
    if (!cards) cards = '<div class="empty">这个年份还没有篇章。</div>';

    var html = '<div class="layout chronicle-layout">' +
      '<aside class="aside">' +
        '<p class="aside-title">编年</p>' +
        '<nav class="year-list" aria-label="按年份浏览">' + yearNav + '</nav>' +
        '<a class="aside-link" href="#/a">全部文章归档 →</a>' +
      '</aside>' +
      '<section class="list-panel">' +
        '<div class="list-head">' +
          '<h2>' + esc(yearInfo.label) + '<small>' + yearInfo.count + ' 篇</small></h2>' +
          '<span class="lh-meta">' + fmtNum(yearInfo.words) + ' 字</span>' +
        '</div>' +
        '<div class="post-list">' + cards + '</div>' +
      '</section>' +
    '</div>';

    setTitle(yearInfo.label + ' · 编年');
    view.innerHTML = html;
  }

  function yearRange(years) {
    var nums = years.filter(function (y) { return y.key !== 'misc'; }).map(function (y) { return parseInt(y.key, 10); });
    if (!nums.length) return '2002—2026';
    return Math.min.apply(null, nums) + '—' + Math.max.apply(null, nums);
  }

  function postCardHTML(e) {
    return '<a class="post-card" href="#/p/' + encodeURIComponent(e.p) + '">' +
      '<span class="pc-week">' + weekBadge(e) + '</span>' +
      '<div>' +
        '<h3 class="pc-title">' + titleHTML(postDisplayTitle(e)) + '</h3>' +
        '<p class="pc-excerpt">' + esc(e.ex || '') + '</p>' +
        '<div class="pc-meta">' + metaLine(e) + '</div>' +
      '</div>' +
      '<span class="pc-arrow" aria-hidden="true">→</span>' +
    '</a>';
  }

  function noteHref(n) {
    return '#/zj/' + encodeURIComponent(n.p) + '/' + encodeURIComponent(n.t);
  }

  function noteCardHTML(n) {
    return '<a class="note-card" href="' + noteHref(n) + '">' +
      '<span class="nc-week">' + (n.w ? '第' + n.w + '周 · ' : '') + esc(n.yl) + '</span>' +
      '<h3 class="nc-anchor">' + titleHTML(n.t) + '</h3>' +
      '<span class="nc-meta">' + fmtNum(n.wc) + ' 字 · 约 ' + readingTime(n.wc) + ' 分钟</span>' +
    '</a>';
  }

  /* ---------------- notes ---------------- */

  function renderNotes() {
    var notes = notesDesc();

    if (!notes.length) {
      view.innerHTML = '<div class="page"><div class="empty">还没有札记。</div></div>';
      return;
    }

    var groups = [];
    var map = {};
    notes.forEach(function (n) {
      var key = n.yl;
      if (!map[key]) {
        map[key] = { label: key, items: [] };
        groups.push(map[key]);
      }
      map[key].items.push(n);
    });

    var html = '<div class="page">' +
      '<header class="page-head">' +
        '<p class="overline">Notes &amp; Curiosities</p>' +
        '<h1>札记</h1>' +
        '<p>周记标题日期后的每个主题各为一篇，分号分隔的多篇已独立拆分。点击卡片只展示札记本身，页面底部可进入整篇周记：' + notes.length + ' 篇。</p>' +
      '</header>';

    groups.forEach(function (g) {
      html += '<section class="notes-year">' +
        '<h2>' + esc(g.label) + '<span>' + g.items.length + ' 篇</span></h2>' +
        '<div class="note-grid">' + g.items.map(noteCardHTML).join('') + '</div>' +
      '</section>';
    });

    html += '</div>';
    view.innerHTML = html;
  }

  /* ---------------- single note ---------------- */

  function findNote(path, title) {
    var list = state.notesByPost.get(path) || [];
    if (title) {
      for (var i = 0; i < list.length; i++) {
        if (list[i].t === title) return list[i];
      }
    }
    return list.length ? list[0] : null;
  }

  function renderNote(path, title) {
    var note = findNote(path, title);
    if (!note) {
      view.innerHTML = '<div class="post-error">没有找到这篇札记。' +
        '<br><br><a href="#/p/' + encodeURIComponent(path) + '">阅读整篇周记 →</a>' +
        '<br><br><a href="#/n">← 返回札记列表</a></div>';
      return;
    }

    state.currentNote = note;
    setTitle(plainTitle(note.t));

    var ordered = notesDesc();
    var idx = -1;
    for (var i = 0; i < ordered.length; i++) {
      if (ordered[i].id === note.id) { idx = i; break; }
    }
    var newer = idx > 0 ? ordered[idx - 1] : null;
    var older = idx >= 0 && idx < ordered.length - 1 ? ordered[idx + 1] : null;
    state.noteNav = { prev: newer, next: older };

    var overline = '札记';
    if (note.yl) overline += ' · ' + note.yl;
    if (note.w) overline += ' · 第' + note.w + '周';

    var bodyHtml = note.md
      ? renderMarkdown(note.md)
      : '<p class="note-missing">这篇札记尚未匹配到正文。可以阅读本周全文，定位对应段落。</p>';

    view.innerHTML = '<div class="post-wrap">' +
      '<header class="post-head">' +
        '<a class="back" href="#/n">← 返回札记</a>' +
        '<p class="post-overline">' + esc(overline) + '</p>' +
        '<h1 class="post-title">' + titleHTML(note.t) + '</h1>' +
        '<div class="post-meta">' +
          (note.d ? '<span>' + esc(note.d) + '</span>' : '') +
          '<span>' + fmtNum(note.wc) + ' 字</span>' +
          '<span>约 ' + readingTime(note.wc) + ' 分钟</span>' +
          '<a class="note-link" href="#/p/' + encodeURIComponent(note.p) + '">阅读本周全文 →</a>' +
          '<span class="font-ctrl">字号' +
            '<button type="button" data-size="-1" aria-label="缩小字号">A−</button>' +
            '<button type="button" data-size="1" aria-label="放大字号">A+</button>' +
          '</span>' +
        '</div>' +
      '</header>' +
      '<div class="post-cols">' +
        '<article class="post-content" id="post-content">' + bodyHtml + '</article>' +
        '<aside class="toc" id="toc" hidden></aside>' +
      '</div>' +
      '<nav class="post-nav" aria-label="上一篇与下一篇札记">' +
        (newer ? '<a class="pn-item" href="' + noteHref(newer) + '"><span class="pn-dir">上一篇札记</span><span class="pn-title">' + titleHTML(newer.t) + '</span></a>' : '<span></span>') +
        (older ? '<a class="pn-item pn-next" href="' + noteHref(older) + '"><span class="pn-dir">下一篇札记</span><span class="pn-title">' + titleHTML(older.t) + '</span></a>' : '<span></span>') +
      '</nav>' +
    '</div>';

    var content = document.getElementById('post-content');
    enhanceContent(content);
    setupTOC(content);
    setupPostScroll();
    bindSizeButtons();
  }

  function bindSizeButtons() {
    var sizeBtns = view.querySelectorAll('[data-size]');
    for (var i = 0; i < sizeBtns.length; i++) {
      sizeBtns[i].addEventListener('click', function () {
        changeSize(parseInt(this.getAttribute('data-size'), 10));
      });
    }
  }

  /* ---------------- archive ---------------- */

  function collectionName(e) {
    if (e.c.indexOf('Diary-') === 0) return 'Diary ' + e.c.slice(6).replace('-', '–');
    return e.c.replace(/-/g, ' ');
  }

  function renderArchive() {
    var all = contentEntries().slice().sort(function (a, b) {
      if ((b.y || 0) !== (a.y || 0)) return (b.y || 0) - (a.y || 0);
      if (a.l !== b.l) return String(a.l).localeCompare(String(b.l));
      return (a.s || 0) - (b.s || 0);
    });

    var groups = [];
    var map = {};
    all.forEach(function (e) {
      if (!map[e.l]) {
        map[e.l] = { entry: e, items: [] };
        groups.push(map[e.l]);
      }
      map[e.l].items.push(e);
    });

    var html = '<div class="page">' +
      '<header class="page-head">' +
        '<p class="overline">Archive · ' + all.length + ' Pieces</p>' +
        '<h1>归档</h1>' +
        '<p>全部篇章按合集与时间排列。' + fmtNum(state.data.stats.words) + ' 字，' + fmtNum(state.data.stats.images) + ' 张插图。</p>' +
      '</header>';

    groups.forEach(function (g) {
      var words = g.items.reduce(function (s, e) { return s + e.wc; }, 0);
      html += '<section class="archive-group">' +
        '<h2>' + esc(collectionName(g.entry)) + '<span>' + g.items.length + ' 篇 · ' + fmtNum(words) + ' 字</span></h2>' +
        g.items.map(function (e) {
          return '<a class="archive-row" href="#/p/' + encodeURIComponent(e.p) + '">' +
            '<span class="ar-title">' + titleHTML(postDisplayTitle(e)) + '</span>' +
            '<span class="ar-date">' + esc(e.d || '—') + '</span>' +
            '<span class="ar-wc">' + fmtNum(e.wc) + ' 字</span>' +
          '</a>';
        }).join('') +
      '</section>';
    });

    html += '</div>';
    view.innerHTML = html;
  }

  /* ---------------- markdown ---------------- */

  var mathBlocks = [];
  var detailsBlocks = [];
  var noteBlocks = [];
  var fnDefs = {};
  var fnOrder = [];
  // 与 GitHub issue 评论区保持一致：段落内单个换行也保留为换行
  var MARKED_OPTS = { gfm: true, breaks: true };

  function registerMarkedExtensions() {
    if (!window.marked) return;
    window.marked.use({
      extensions: [
        {
          name: 'fnRef',
          level: 'inline',
          start: function (src) { return src.indexOf('[^'); },
          tokenizer: function (src) {
            var m = /^\[\^([^\]]+)\]/.exec(src);
            if (!m) return undefined;
            return { type: 'fnRef', raw: m[0], id: m[1] };
          },
          renderer: function (token) {
            var n = fnOrder.indexOf(token.id) + 1;
            if (n <= 0) return token.raw;
            return '<sup class="fn-ref"><a href="#fn-' + n + '" id="fnref-' + n + '">' + n + '</a></sup>';
          }
        },
        {
          name: 'fnDef',
          level: 'block',
          start: function (src) { return src.match(/^\[\^[^\]]+\]:/) ? 0 : -1; },
          tokenizer: function (src) {
            var m = /^\[\^([^\]]+)\]:[ \t]*(.*(?:(?:\n(?!\n|\s*\[\^)[^\n]*)*))/.exec(src);
            if (!m) return undefined;
            var id = m[1];
            var content = m[2].trim();
            if (content) {
              if (!(id in fnDefs)) fnOrder.push(id);
              fnDefs[id] = content;
            }
            return { type: 'fnDef', raw: m[0], id: id };
          },
          renderer: function () { return ''; }
        }
      ]
    });
  }

  registerMarkedExtensions();

  function protectMath(md) {
    md = md.replace(/\$\$([\s\S]+?)\$\$/g, function (m, tex) {
      mathBlocks.push({ tex: tex, display: true });
      return '\u00A7\u00A7M' + (mathBlocks.length - 1) + '\u00A7\u00A7';
    });
    md = md.replace(/\\\(([\s\S]*?)\\\)/g, function (m, tex) {
      mathBlocks.push({ tex: tex, display: false });
      return '\u00A7\u00A7M' + (mathBlocks.length - 1) + '\u00A7\u00A7';
    });
    md = md.replace(/\$([^\n$]+)\$/g, function (m, tex) {
      mathBlocks.push({ tex: tex, display: false });
      return '\u00A7\u00A7M' + (mathBlocks.length - 1) + '\u00A7\u00A7';
    });
    return md;
  }

  function restoreMath(html) {
    return html.replace(/\u00A7\u00A7M(\d+)\u00A7\u00A7/g, function (m, idx) {
      var b = mathBlocks[+idx] || { tex: m, display: false };
      var tex = b.tex.replace(/\uFF1D/g, '=');
      if (!window.katex) return b.display ? '<pre>' + esc(tex) + '</pre>' : esc(tex);
      var h = window.katex.renderToString(tex, { displayMode: b.display, throwOnError: false });
      return b.display ? '<div class="math-display">' + h + '</div>' : h;
    });
  }

  // GitHub 常见写法允许脚注定义紧贴上一段；marked 需要独立块。
  // 扫描时跳过代码围栏，避免改动代码块里的 [^id]: 文本。
  function normalizeFootnoteBlocks(md) {
    var lines = String(md).split('\n');
    var out = [];
    var fenceChar = '';
    var fenceLen = 0;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var fence = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fence) {
        var token = fence[1];
        if (!fenceChar) {
          fenceChar = token.charAt(0);
          fenceLen = token.length;
        } else if (token.charAt(0) === fenceChar && token.length >= fenceLen) {
          fenceChar = '';
          fenceLen = 0;
        }
      }
      if (!fenceChar && /^\[\^[^\]]+\]:/.test(line) && out.length && out[out.length - 1].trim() !== '') {
        out.push('');
      }
      out.push(line);
    }
    return out.join('\n');
  }

  function renderMarkdown(md) {
    mathBlocks = [];
    detailsBlocks = [];
    noteBlocks = [];
    fnDefs = {};
    fnOrder = [];

    md = normalizeFootnoteBlocks(md);

    md = protectMath(md);

    // 自定义 <note title="...">…</note> 札记标签：先占位，渲染时转为独立札记区块
    md = md.replace(/<note\b([^>]*)>([\s\S]*?)<\/note>/gi, function (m0, attrs, inner) {
      var tm = /title\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
      var title = tm ? (tm[1] !== undefined ? tm[1] : (tm[2] || '')) : '';
      noteBlocks.push({ title: title.trim(), body: inner });
      return '%%NOTE_' + (noteBlocks.length - 1) + '%%';
    });

    md = md.replace(/<details>([\s\S]*?)<\/details>/gi, function (m0, inner) {
      detailsBlocks.push(inner);
      return '%%DETAILS_' + (detailsBlocks.length - 1) + '%%';
    });

    var html;
    if (window.marked) {
      html = window.marked.parse(md, MARKED_OPTS);
    } else {
      html = '<pre>' + esc(md) + '</pre>';
    }

    html = html.replace(/%%DETAILS_(\d+)%%/g, function (m0, idx) {
      var inner = detailsBlocks[+idx] || '';
      var sum = '';
      var sumMatch = inner.match(/<summary>[\s\S]*?<\/summary>/i);
      if (sumMatch) {
        sum = sumMatch[0];
        inner = inner.slice(sumMatch.index + sumMatch[0].length);
      }
      var body = window.marked ? window.marked.parse(inner, MARKED_OPTS) : '<pre>' + esc(inner) + '</pre>';
      return '<details>' + sum + body + '</details>';
    });

    function noteSection(idx) {
      var block = noteBlocks[idx] || { title: '', body: '' };
      var body = window.marked ? window.marked.parse(block.body, MARKED_OPTS) : '<pre>' + esc(block.body) + '</pre>';
      var label = '札记' + (block.title ? ' · ' + esc(block.title) : '');
      return '<section class="note-block"><div class="note-label">' + label + '</div>' + body + '</section>';
    }

    html = html.replace(/<p>\s*%%NOTE_(\d+)%%\s*<\/p>/g, function (m0, idx) {
      return noteSection(+idx);
    });

    html = html.replace(/%%NOTE_(\d+)%%/g, function (m0, idx) {
      return noteSection(+idx);
    });

    if (fnOrder.length) {
      var fnHtml = '<section class="footnotes"><ol>';
      for (var i = 0; i < fnOrder.length; i++) {
        var id = fnOrder[i];
        var def = window.marked ? window.marked.parseInline(fnDefs[id] || '') : esc(fnDefs[id] || '');
        fnHtml += '<li id="fn-' + (i + 1) + '">' + def +
          '<a class="fn-back" href="#fnref-' + (i + 1) + '" title="返回">↩</a></li>';
      }
      fnHtml += '</ol></section>';
      html += fnHtml;
    }

    return sanitizeHtml(restoreMath(html));
  }

  /* ---------------- post ---------------- */

  function postUrl(path) {
    return 'posts/' + path.split('/').map(encodeURIComponent).join('/');
  }

  function renderPost(path) {
    var entry = state.byPath.get(path);
    if (!entry) {
      view.innerHTML = '<div class="post-error">没有找到这篇文章。<br><br><a href="#/">← 返回首页</a></div>';
      return;
    }

    var token = ++state.postToken;
    state.currentEntry = entry;
    setTitle(plainTitle(postDisplayTitle(entry)));
    view.innerHTML = '<div class="post-loading"><span class="boot-mark">萬</span><p>正在取出这一页…</p></div>';

    fetch(postUrl(path))
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then(function (md) {
        if (token !== state.postToken) return;
        renderPostHTML(entry, md);
      })
      .catch(function (err) {
        if (token !== state.postToken) return;
        view.innerHTML = '<div class="post-error">文章加载失败：' + esc(err.message) +
          '<br><br><a href="#/">← 返回首页</a></div>';
      });
  }

  function renderPostHTML(entry, md) {
    md = md.replace(/^\s*#\s+[^\n]*\n/, '');
    var html = renderMarkdown(md);

    var overline = [];
    overline.push(entry.g === 'my-diary' ? 'Diary' : (entry.g === 'the-lore' ? 'The Lore' : '未分类'));
    if (entry.y) overline.push(entry.yl);
    if (entry.w) overline.push('第' + entry.w + '周');

    var prev = entry.prev ? state.byPath.get(entry.prev) : null;
    var next = entry.next ? state.byPath.get(entry.next) : null;

    var postNotes = state.notesByPost.get(entry.p) || [];
    var notesHtml = '';
    if (postNotes.length === 1) {
      notesHtml = '<a class="note-link" href="' + noteHref(postNotes[0]) + '">查看札记 →</a>';
    } else if (postNotes.length > 1) {
      notesHtml = '<div class="post-notes"><span class="post-notes-label">本篇札记</span>' +
        postNotes.map(function (n) {
          return '<a class="note-chip" href="' + noteHref(n) + '">' + titleHTML(n.t) + '</a>';
        }).join('') +
      '</div>';
    }

    view.innerHTML = '<div class="post-wrap">' +
      '<header class="post-head">' +
        '<a class="back" href="#/y/' + encodeURIComponent(entry.yk) + '">← 返回 ' + esc(entry.yl) + '</a>' +
        '<p class="post-overline">' + overline.map(esc).join(' · ') + '</p>' +
        '<h1 class="post-title">' + titleHTML(postDisplayTitle(entry)) + '</h1>' +
        '<div class="post-meta">' + metaLine(entry) +
          '<span class="font-ctrl">字号' +
            '<button type="button" data-size="-1" aria-label="缩小字号">A−</button>' +
            '<button type="button" data-size="1" aria-label="放大字号">A+</button>' +
          '</span>' +
        '</div>' + notesHtml +
      '</header>' +
      '<div class="post-cols">' +
        '<article class="post-content" id="post-content">' + html + '</article>' +
        '<aside class="toc" id="toc" hidden></aside>' +
      '</div>' +
      '<nav class="post-nav" aria-label="上一篇与下一篇">' +
        (prev ? '<a class="pn-item" href="#/p/' + encodeURIComponent(prev.p) + '"><span class="pn-dir">上一篇</span><span class="pn-title">' + titleHTML(postDisplayTitle(prev)) + '</span></a>' : '<span></span>') +
        (next ? '<a class="pn-item pn-next" href="#/p/' + encodeURIComponent(next.p) + '"><span class="pn-dir">下一篇</span><span class="pn-title">' + titleHTML(postDisplayTitle(next)) + '</span></a>' : '<span></span>') +
      '</nav>' +
    '</div>';

    var content = document.getElementById('post-content');
    enhanceContent(content);
    setupTOC(content);
    setupPostScroll();
    bindSizeButtons();
  }

  function enhanceContent(content) {
    var links = content.querySelectorAll('a[href]');
    for (var i = 0; i < links.length; i++) {
      var a = links[i];
      var href = a.getAttribute('href') || '';
      if (href.charAt(0) === '#') {
        (function (node, id) {
          node.addEventListener('click', function (ev) {
            ev.preventDefault();
            var target = document.getElementById(id);
            if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          });
        })(a, href.slice(1));
        continue;
      }
      var internal = toInternalPath(href);
      if (internal) {
        a.setAttribute('href', '#/p/' + encodeURIComponent(internal));
        continue;
      }
      if (/^https?:/i.test(href)) {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
      }
    }

    var imgs = content.querySelectorAll('img');
    for (var j = 0; j < imgs.length; j++) {
      imgs[j].setAttribute('loading', 'lazy');
      imgs[j].setAttribute('decoding', 'async');
      imgs[j].addEventListener('error', function () {
        this.classList.add('img-broken');
      }, { once: true });
    }
  }

  function extractPostPath(url) {
    if (!url) return '';
    try { url = decodeURIComponent(url); } catch (e) { /* keep */ }
    var m = url.match(/\/posts\/([^?#]+)/);
    return m ? m[1] : '';
  }

  function toInternalPath(href) {
    try {
      var u = new URL(href, location.href);
      if (/\/viewer\.html$/.test(u.pathname)) {
        return extractPostPath(u.searchParams.get('src'));
      }
      if (u.hostname === 'raw.githubusercontent.com') {
        return extractPostPath(u.href);
      }
    } catch (e) { /* ignore */ }
    return '';
  }

  function setupTOC(content) {
    var toc = document.getElementById('toc');
    if (!toc) return;
    var heads = content.querySelectorAll('h2, h3');
    if (!heads.length) return;

    var html = '<p class="toc-title">目录</p>';
    for (var i = 0; i < heads.length; i++) {
      var id = 'h-' + (i + 1);
      heads[i].id = id;
      var level = heads[i].tagName === 'H3' ? ' lv3' : '';
      html += '<a class="toc-link' + level + '" href="#' + id + '" data-target="' + id + '">' +
        esc(heads[i].textContent) + '</a>';
    }
    toc.innerHTML = html;
    toc.hidden = false;

    var links = toc.querySelectorAll('a[data-target]');
    for (var k = 0; k < links.length; k++) {
      (function (link) {
        link.addEventListener('click', function (ev) {
          ev.preventDefault();
          var target = document.getElementById(link.getAttribute('data-target'));
          if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      })(links[k]);
    }

    var cols = view.querySelector('.post-cols');
    if (cols) cols.classList.add('has-toc');
  }

  function setupPostScroll() {
    var content = document.getElementById('post-content');
    if (!content) return;

    var heads = content.querySelectorAll('h2, h3');
    var tocLinks = view.querySelectorAll('.toc a[data-target]');

    function update() {
      var doc = document.documentElement;
      var max = doc.scrollHeight - window.innerHeight;
      var pct = max > 0 ? Math.min(100, (window.scrollY / max) * 100) : 0;
      progressBar.style.width = pct.toFixed(2) + '%';

      if (!tocLinks.length) return;
      var activeId = '';
      for (var i = 0; i < heads.length; i++) {
        if (heads[i].getBoundingClientRect().top <= 150) activeId = heads[i].id;
        else break;
      }
      for (var j = 0; j < tocLinks.length; j++) {
        tocLinks[j].classList.toggle('active', tocLinks[j].getAttribute('data-target') === activeId);
      }
    }

    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    state.cleanupScroll = function () {
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      progressBar.style.width = '0%';
    };
    update();
  }

  /* ---------------- search ---------------- */

  function openSearch() {
    searchEl.hidden = false;
    document.body.classList.add('search-open');
    searchInput.value = '';
    state.terms = [];
    state.cursor = 0;
    renderRecent();
    setTimeout(function () { searchInput.focus(); }, 30);
    ensureSearchData();
  }

  function closeSearch() {
    if (searchEl.hidden) return;
    searchEl.hidden = true;
    document.body.classList.remove('search-open');
  }

  function ensureSearchData() {
    if (state.search || state.searchPromise) return state.searchPromise;
    searchResults.innerHTML = '<p class="search-empty">正在取出检索索引…</p>';
    state.searchPromise = fetch('data/search.json')
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (data) {
        state.search = data;
        if (searchInput.value.trim()) runSearch(searchInput.value);
        else renderRecent();
      })
      .catch(function () {
        searchResults.innerHTML = '<p class="search-empty">检索索引加载失败，请刷新页面重试。</p>';
      });
    return state.searchPromise;
  }

  function latestEntries(n) {
    return contentEntries().slice().sort(function (a, b) {
      return (b.y || 0) - (a.y || 0) || (b.s || 0) - (a.s || 0);
    }).slice(0, n);
  }

  function renderRecent() {
    if (!state.data) return;
    state.results = latestEntries(6).map(function (e) {
      return { e: e, esc: function () { return ''; } };
    });
    state.cursor = 0;
    var items = state.results.map(function (r, i) { return resultHTML(r.e, i, []); }).join('');
    searchResults.innerHTML = '<p class="search-empty">最近更新</p>' + items;
  }

  function countOccurrences(text, term) {
    var count = 0;
    var idx = 0;
    while (count < 15) {
      idx = text.indexOf(term, idx);
      if (idx < 0) break;
      count++;
      idx += term.length;
    }
    return count;
  }

  function runSearch(q) {
    q = q.trim();
    if (!state.search) return;
    if (!q) { renderRecent(); return; }

    var terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    state.terms = terms;
    var out = [];

    for (var i = 0; i < state.search.entries.length; i++) {
      var e = state.search.entries[i];
      var hay = (e.t + ' ' + (e.a || '')).toLowerCase();
      var body = (e.x || '').toLowerCase();
      var score = 0;
      var ok = true;

      for (var t = 0; t < terms.length; t++) {
        var term = terms[t];
        var inTitle = hay.indexOf(term) >= 0;
        var bodyIdx = body.indexOf(term);
        if (!inTitle && bodyIdx < 0) { ok = false; break; }
        if (inTitle) score += 80;
        if (e.a && e.a.toLowerCase().indexOf(term) >= 0) score += 30;
        if (bodyIdx >= 0) score += Math.min(12, countOccurrences(body, term));
      }

      if (!ok) continue;
      score += (e.y || 0) * 0.5 + (e.s || 0) * 0.02;
      out.push({ e: e, score: score, idx: body.indexOf(terms[0]) });
    }

    out.sort(function (a, b) { return b.score - a.score; });
    state.results = out.slice(0, 40);
    state.cursor = 0;

    if (!state.results.length) {
      searchResults.innerHTML = '<p class="search-empty">没有找到「' + esc(q) + '」</p>';
      return;
    }

    var meta = state.byPath;
    var html = state.results.map(function (r, idx) {
      var full = meta.get(r.e.p);
      return resultHTML(full || r.e, idx, terms, r.idx);
    }).join('');
    searchResults.innerHTML = html;
  }

  function makeSnippet(text, terms, idx) {
    if (!text) return '';
    var pos = idx;
    if (!(pos >= 0)) pos = 0;
    var start = Math.max(0, pos - 46);
    var end = Math.min(text.length, pos + 96);
    var s = (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
    return s;
  }

  function highlight(text, terms) {
    var out = esc(text);
    terms.forEach(function (term) {
      if (!term) return;
      try {
        out = out.replace(new RegExp(escapeReg(term), 'gi'), function (m) { return '<mark>' + m + '</mark>'; });
      } catch (e) { /* ignore */ }
    });
    return out;
  }

  function resultHTML(e, idx, terms, textIdx) {
    var title = postDisplayTitle(e) || e.a || e.t;
    var meta = [];
    if (e.yl) meta.push(e.yl);
    if (e.w) meta.push('第' + e.w + '周');
    if (e.wc) meta.push(fmtNum(e.wc) + ' 字');
    var snippetSource = '';
    if (state.search) {
      for (var i = 0; i < state.search.entries.length; i++) {
        if (state.search.entries[i].p === e.p) {
          snippetSource = state.search.entries[i].x || '';
          break;
        }
      }
    }
    var snippet = snippetSource ? makeSnippet(snippetSource, terms, textIdx || 0) : (e.ex || '');
    return '<button type="button" class="sr-item" data-idx="' + idx + '">' +
      '<span class="sr-meta">' + esc(meta.join(' · ')) + '</span>' +
      '<span class="sr-title">' + highlight(title, terms) + '</span>' +
      '<span class="sr-snippet">' + highlight(snippet, terms) + '</span>' +
    '</button>';
  }

  function moveCursor(delta) {
    var items = searchResults.querySelectorAll('.sr-item');
    if (!items.length) return;
    state.cursor = Math.max(0, Math.min(items.length - 1, state.cursor + delta));
    for (var i = 0; i < items.length; i++) {
      items[i].classList.toggle('active', i === state.cursor);
    }
    items[state.cursor].scrollIntoView({ block: 'nearest' });
  }

  function openResult(idx) {
    var item = state.results[idx];
    if (!item) return;
    var e = item.e;
    closeSearch();
    location.hash = '#/p/' + encodeURIComponent(e.p);
  }

  searchResults.addEventListener('click', function (ev) {
    var btn = ev.target.closest ? ev.target.closest('.sr-item') : null;
    if (!btn) return;
    openResult(parseInt(btn.getAttribute('data-idx'), 10));
  });

  document.getElementById('search-open').addEventListener('click', openSearch);

  var backdrops = document.querySelectorAll('[data-search-close]');
  for (var b = 0; b < backdrops.length; b++) {
    backdrops[b].addEventListener('click', closeSearch);
  }

  var searchTimer = null;
  searchInput.addEventListener('input', function () {
    var val = searchInput.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () { runSearch(val); }, 120);
  });

  /* ---------------- keyboard ---------------- */

  document.addEventListener('keydown', function (ev) {
    var tag = (ev.target.tagName || '').toLowerCase();
    var typing = tag === 'input' || tag === 'textarea' || ev.target.isContentEditable;

    if (!searchEl.hidden) {
      if (ev.key === 'Escape') { ev.preventDefault(); closeSearch(); return; }
      if (ev.key === 'ArrowDown') { ev.preventDefault(); moveCursor(1); return; }
      if (ev.key === 'ArrowUp') { ev.preventDefault(); moveCursor(-1); return; }
      if (ev.key === 'Enter') {
        ev.preventDefault();
        if (state.results.length) openResult(state.cursor);
        return;
      }
    }

    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
      ev.preventDefault();
      openSearch();
      return;
    }

    if (!typing && ev.key === '/') {
      ev.preventDefault();
      openSearch();
      return;
    }

    if (!typing && state.route && state.route.view === 'post' && state.currentEntry) {
      if (ev.key === 'ArrowLeft' && state.currentEntry.prev) {
        ev.preventDefault();
        location.hash = '#/p/' + encodeURIComponent(state.currentEntry.prev);
      } else if (ev.key === 'ArrowRight' && state.currentEntry.next) {
        ev.preventDefault();
        location.hash = '#/p/' + encodeURIComponent(state.currentEntry.next);
      }
    }

    if (!typing && state.route && state.route.view === 'note' && state.noteNav) {
      if (ev.key === 'ArrowLeft' && state.noteNav.prev) {
        ev.preventDefault();
        location.hash = noteHref(state.noteNav.prev);
      } else if (ev.key === 'ArrowRight' && state.noteNav.next) {
        ev.preventDefault();
        location.hash = noteHref(state.noteNav.next);
      }
    }
  });

  /* ---------------- boot ---------------- */

  window.addEventListener('hashchange', render);

  fetch('data/posts.json')
    .then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then(function (data) {
      state.data = data;
      state.byPath = new Map();
      data.entries.forEach(function (e) { state.byPath.set(e.p, e); });
      state.notes = data.notes || [];
      state.notesById = new Map();
      state.notesByPost = new Map();
      state.notes.forEach(function (n) {
        state.notesById.set(n.id, n);
        if (!state.notesByPost.has(n.p)) state.notesByPost.set(n.p, []);
        state.notesByPost.get(n.p).push(n);
      });
      state.notesByPost.forEach(function (list) {
        list.sort(function (a, b) { return a.i - b.i; });
      });
      render();
    })
    .catch(function (err) {
      view.innerHTML = '<div class="post-error">站点数据加载失败：' + esc(err.message) +
        '<br><br>请刷新页面重试。</div>';
    });
})();
