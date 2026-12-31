/*!
 * Pip Overlay — multi-view companion host, cross-tab leader sync, and telemetry.
 *
 * Buildless vanilla JS UMD (window.PipOverlay + module.exports).
 * Strict CSP: zero eval, zero Function, zero innerHTML, zero inline styles/scripts.
 * Views: paper, ghost, collapsed, popout, document_pip, video_pip (never ink-inversion).
 */
(function (root, factory) {
  'use strict';
  var api = factory(root);
  if (typeof module === 'object' && module !== null && typeof module.exports === 'object') {
    module.exports = api;
  }
  if (root) {
    root.PipOverlay = api;
  }
}(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  var VALID_VIEWS = ['paper', 'ghost', 'collapsed', 'popout', 'document_pip', 'video_pip'];
  var SESSION_KEY = 'pip:session:v1';
  var LEADER_STORAGE_KEY = 'pip:leader:v1';
  var PAPER_COLOR = '#ECE6D8';
  var INK_COLOR = '#1B1A17';
  var POLL_ACTIVE_MS = 15000;
  var LEADER_TTL_MS = 20000;
  var FRAME_DEFAULT_MS = 220;
  var IDLE_MS = 300000;
  var GLASS_MS = 6000;

  var activeInstance = null;

  function hasOwn(obj, key) {
    return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
  }

  function isObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function safeJsonParse(raw, fallback) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      return fallback;
    }
    try {
      return JSON.parse(raw);
    } catch (_err) {
      return fallback;
    }
  }

  function randomId() {
    return 'pip-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36);
  }

  function el(doc, tag, attrs, text) {
    var node = doc.createElement(tag);
    if (attrs) {
      for (var k in attrs) {
        if (!hasOwn(attrs, k) || attrs[k] === null || attrs[k] === undefined || attrs[k] === false) {
          continue;
        }
        if (attrs[k] === true) {
          node.setAttribute(k, '');
        } else {
          node.setAttribute(k, String(attrs[k]));
        }
      }
    }
    if (text !== undefined && text !== null) {
      node.textContent = String(text);
    }
    return node;
  }

  function readSession() {
    try {
      if (!root || !root.sessionStorage) {
        return {};
      }
      var parsed = safeJsonParse(root.sessionStorage.getItem(SESSION_KEY), {});
      return isObject(parsed) ? parsed : {};
    } catch (_err) {
      return {};
    }
  }

  function writeSession(patch) {
    try {
      if (!root || !root.sessionStorage) {
        return;
      }
      var prev = readSession();
      for (var k in patch) {
        if (hasOwn(patch, k)) {
          prev[k] = patch[k];
        }
      }
      root.sessionStorage.setItem(SESSION_KEY, JSON.stringify(prev));
    } catch (_err) {
      // Storage may be unavailable in private contexts.
    }
  }

  // One browser can hold several installations and, over time, several users. Their tabs must not hear each other.
  function channelFor(c) {
    return (typeof c.channel === 'string' && c.channel ? c.channel : 'pip:bus')
      + ':' + (typeof c.asset_base === 'string' ? c.asset_base : '') + ':' + Number(c.user_id || c.userId || 0);
  }

  function normalizeConfig(rawConfig) {
    var c = isObject(rawConfig) ? rawConfig : {};
    var ep = isObject(c.endpoints) ? c.endpoints : {};
    var isPopout = Boolean(c.is_popout || c.isPopout);
    var surface = typeof c.surface === 'string' && VALID_VIEWS.indexOf(c.surface) >= 0
      ? c.surface
      : (typeof c.default_surface === 'string' && VALID_VIEWS.indexOf(c.default_surface) >= 0 ? c.default_surface : 'paper');
    if (!isPopout && surface !== 'paper' && surface !== 'ghost' && surface !== 'collapsed') {
      surface = 'paper';
    }
    var assetBase = typeof c.asset_base === 'string' ? c.asset_base : '/plugins/Pip/Assets/';
    var charId = typeof c.character === 'string' && c.character ? c.character
      : (typeof c.character_id === 'string' && c.character_id ? c.character_id : 'pip');

    return {
      userId: c.user_id || c.userId || 0,
      projectId: c.project_id !== undefined ? c.project_id : (c.projectId !== undefined ? c.projectId : null),
      csrfToken: String(c.csrf_token || c.csrfToken || ''),
      surface: surface,
      isPopout: isPopout,
      hidden: Boolean(c.hidden),
      characterId: charId,
      characterUrl: c.character_url || c.characterUrl || (assetBase + 'characters/' + encodeURIComponent(charId) + '.json'),
      characterData: isObject(c.character_data) ? c.character_data : null,
      assetBase: assetBase,
      channel: channelFor(c),
      pollIntervalMs: typeof c.poll_interval_ms === 'number' && c.poll_interval_ms >= 3000 ? c.poll_interval_ms : POLL_ACTIVE_MS,
      initialState: isObject(c.initial_state || c.initialState) ? (c.initial_state || c.initialState) : null,
      bosunInboxUrl: typeof c.bosun_inbox_url === 'string' ? c.bosun_inbox_url : '',
      endpoints: {
        state: ep.state || c.state_url || '?controller=PipController&action=state&plugin=Pip',
        interact: ep.interact || c.interact_url || '?controller=PipController&action=interact&plugin=Pip',
        bosunSnooze: ep.bosun_snooze || ep.bosunSnooze || c.bosun_snooze_url || '?controller=PipController&action=bosunSnooze&plugin=Pip',
        bosunDismiss: ep.bosun_dismiss || ep.bosunDismiss || c.bosun_dismiss_url || '?controller=PipController&action=bosunDismiss&plugin=Pip',
        popout: ep.popout || c.popout_url || '?controller=PipController&action=popout&plugin=Pip',
        studio: ep.studio || c.studio_url || '?controller=PipController&action=show&plugin=Pip',
        rules: ep.rules || c.rules_url || '?controller=PipController&action=rules&plugin=Pip'
      }
    };
  }

  function extractFacts(payload) {
    var out = {};
    var k;
    if (!isObject(payload)) {
      return out;
    }
    var sources = [
      isObject(payload.state) && isObject(payload.state.values) ? payload.state.values : null,
      isObject(payload.values) ? payload.values : null,
      isObject(payload.snapshot) ? payload.snapshot : null,
      isObject(payload.facts) && isObject(payload.facts.values) ? payload.facts.values : (isObject(payload.facts) ? payload.facts : null)
    ];
    for (var i = 0; i < sources.length; i++) {
      var src = sources[i];
      if (!src) { continue; }
      for (k in src) {
        if (hasOwn(src, k)) {
          out[k] = src[k];
        }
      }
    }
    if (isObject(payload.profile)) {
      if (typeof payload.profile.streak_days === 'number' && !hasOwn(out, 'pet.streak_days')) {
        out['pet.streak_days'] = payload.profile.streak_days;
      }
      if (typeof payload.profile.tidy_streak === 'number' && !hasOwn(out, 'pet.tidy_streak')) {
        out['pet.tidy_streak'] = payload.profile.tidy_streak;
      }
      if (typeof payload.profile.level === 'number' && !hasOwn(out, 'pet.level')) {
        out['pet.level'] = payload.profile.level;
      }
    }
    return out;
  }

  function extractDecision(payload) {
    if (isObject(payload) && isObject(payload.decision)) {
      return payload.decision;
    }
    return {
      mode: 'idle',
      action: 'idle_groom',
      pose: 'idle',
      ghost: 'stay',
      tier: 'ambient',
      template_key: 'pet.idle_groom',
      cta: [],
      accessories: [],
      drone: 'dock',
      changed: false
    };
  }

  /** Speech parts as nodes: text stays text, and the card's title links to that card. No markup is parsed. */
  function speechNodes(doc, parts, mention, outside) {
    function linkFor(text, target) {
      var url = target && target.url;
      if (typeof url !== 'string' || !/^(?:\?|\/(?![\/\\]))/.test(url) || /[\x00-\x1f]/.test(url)) {
        return doc.createTextNode(text);
      }
      var link = doc.createElement('a');
      link.setAttribute('class', 'pip-mention');
      link.setAttribute('href', url);
      if (outside) {
        link.setAttribute('target', '_blank');
        link.setAttribute('rel', 'noopener');
      }
      link.append(text);
      return link;
    }
    var nodes = parts.map(function (part) {
      return part.slot === 'title' ? linkFor(part.text, mention) : doc.createTextNode(part.text);
    });
    if (mention && mention.project && parts.some(function (part) { return part.slot === 'title'; })) {
      nodes.unshift(linkFor(mention.project.label, mention.project), doc.createTextNode(' · '));
    }
    return nodes;
  }

  /** Buttons that do something: care and snooze always, the rest only with a page to open. */
  function usableCtas(ctas, targets, bosunInboxUrl) {
    return ctas.filter(function (key) {
      if (['snooze', 'dismiss', 'feed', 'praise'].indexOf(key) >= 0) {
        return true;
      }
      if (key === 'review_finding' || key === 'open_bosun_inbox') {
        return Boolean(targets[key] || targets.bosun_inbox || bosunInboxUrl);
      }
      return typeof targets[key] === 'string' && targets[key] !== '';
    });
  }

  function isSafeCopy(payload, facts) {
    if (isObject(payload) && hasOwn(payload, 'safe_copy')) {
      return payload.safe_copy !== false;
    }
    if (hasOwn(facts, 'veil.active')) {
      return facts['veil.active'] !== false;
    }
    // TREE-SPEC: unknown Veil status forces safe copy.
    return true;
  }

  function miniIconStateFor(decision, facts) {
    var mode = decision && decision.mode ? decision.mode : 'idle';
    if (mode === 'watch' || mode === 'pressure' || mode === 'blocked' || (facts['bosun.enabled'] && facts['bosun.open_findings'] > 0 && facts['bosun.oldest_overdue_days'] > 0)) {
      return 'alert';
    }
    if (mode === 'rest' || mode === 'pet_sit' || mode === 'recover' || mode === 'care') {
      return 'sleep';
    }
    if (mode === 'celebrate' || mode === 'proud') {
      return 'happy';
    }
    return 'idle';
  }

  // Fallback 1-bit pixel painter when window.PipRenderer is absent.
  function paintBitmap(ctx, rows, scale, offsetX, offsetY, paperColor, inkColor) {
    if (!ctx || !Array.isArray(rows) || rows.length === 0) {
      return;
    }
    var y, x, line, ch;
    for (y = 0; y < rows.length; y++) {
      line = rows[y];
      for (x = 0; x < line.length; x++) {
        ch = line.charAt(x);
        if (ch === '#') {
          ctx.fillStyle = inkColor;
          ctx.fillRect(offsetX + x * scale, offsetY + y * scale, scale, scale);
        } else if (ch === 'o') {
          ctx.fillStyle = paperColor;
          ctx.fillRect(offsetX + x * scale, offsetY + y * scale, scale, scale);
        }
      }
    }
  }

  function renderMiniIconFallback(canvas, character, stateKey) {
    if (!canvas || typeof canvas.getContext !== 'function') {
      return;
    }
    var ctx = canvas.getContext('2d');
    if (!ctx) {
      return;
    }
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (character && character.mini_icon && isObject(character.mini_icon.states)) {
      var states = character.mini_icon.states;
      var rows = states[stateKey] || states[character.mini_icon.default] || states.idle;
      if (Array.isArray(rows) && rows.length > 0) {
        var scale = Math.max(1, Math.floor(Math.min(canvas.width / rows[0].length, canvas.height / rows.length)));
        var ox = Math.floor((canvas.width - rows[0].length * scale) / 2);
        var oy = Math.floor((canvas.height - rows.length * scale) / 2);
        paintBitmap(ctx, rows, scale, ox, oy, PAPER_COLOR, INK_COLOR);
        return;
      }
    }
    // Minimal 1-bit cat silhouette fallback before character JSON finishes loading.
    ctx.fillStyle = INK_COLOR;
    ctx.fillRect(2, 3, 3, 3);
    ctx.fillRect(11, 3, 3, 3);
    ctx.fillRect(2, 5, 12, 8);
    ctx.fillStyle = PAPER_COLOR;
    ctx.fillRect(5, 8, 2, 2);
    ctx.fillRect(9, 8, 2, 2);
  }

  function roomOf(payload) {
    return isObject(payload) && isObject(payload.ui_context) ? payload.ui_context.room : null;
  }

  // Somebody new on this board's site. Moving to another board, or a first count, is not an arrival.
  function visitorsRose(before, after) {
    return isObject(before) && isObject(after) && before.project_id === after.project_id
      && typeof before.visitors === 'number' && after.visitors > before.visitors;
  }

  // Clocks to cues, in ticks. A popout never sees you type, so it cannot tell that you left.
  function roomCues(s) {
    var since = function (at) { return typeof at === 'number' ? s.tick - at : null; };
    return {
      idle: s.view === 'paper' && s.now - s.lastInputAt >= IDLE_MS,
      arrived: since(s.arrivedTick),
      back: since(s.backTick),
      glassAge: typeof s.glassFrom === 'number' ? Math.floor((s.now - s.glassFrom) / FRAME_DEFAULT_MS) : null,
      glassLeft: typeof s.glassUntil === 'number' ? Math.max(0, Math.ceil((s.glassUntil - s.now) / FRAME_DEFAULT_MS)) : null
    };
  }

  function renderHabitatFallback(canvas, character, facts, decision, frameIndex) {
    if (!canvas || typeof canvas.getContext !== 'function') {
      return;
    }
    var ctx = canvas.getContext('2d');
    if (!ctx) {
      return;
    }
    var w = canvas.width;
    var h = canvas.height;
    var paper = (character && character.palette && character.palette.paper) || PAPER_COLOR;
    var ink = (character && character.palette && character.palette.ink) || INK_COLOR;

    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = paper;
    ctx.fillRect(0, 0, w, h);

    // Subtle 1-bit shelf baseline.
    ctx.fillStyle = ink;
    ctx.fillRect(8, h - 14, w - 16, 2);

    // Weather window indicator (coarse only).
    var weather = facts['weather.condition'];
    if (weather === 'rain' || weather === 'storm') {
      var drop;
      for (drop = 0; drop < 5; drop++) {
        var dx = 18 + drop * 12;
        var dy = 12 + ((frameIndex * 5 + drop * 7) % 24);
        ctx.fillRect(dx, dy, 2, 5);
      }
    }

    if (character && root.PipEngine && typeof root.PipEngine.composeFrame === 'function') {
      var stage = typeof facts['pet.state.stage'] === 'string' && hasOwn(character.stages || {}, facts['pet.state.stage'])
        ? facts['pet.state.stage']
        : 'sprout';
      var pose = decision && typeof decision.pose === 'string' && hasOwn(character.poses || {}, decision.pose)
        ? decision.pose
        : 'idle';
      var accessories = Array.isArray(decision && decision.accessories) ? decision.accessories : [];
      try {
        var rows = root.PipEngine.composeFrame(character, {
          stage: stage,
          pose: pose,
          frame: frameIndex,
          accessories: accessories,
          strict: false
        });
        var scale = Math.max(1, Math.floor(Math.min((w - 24) / rows[0].length, (h - 24) / rows.length)));
        var ox = Math.floor((w - rows[0].length * scale) / 2);
        var oy = Math.max(4, h - 14 - rows.length * scale);
        paintBitmap(ctx, rows, scale, ox, oy, paper, ink);
        return;
      } catch (_err) {
        // Fall through to simple silhouette.
      }
    }

    ctx.fillStyle = ink;
    ctx.fillRect(Math.floor(w / 2) - 12, h - 34, 24, 20);
  }

  function renderVideoPipFallback(ctx, width, height, character, facts, decision, frameIndex) {
    // Strictly opaque redacted pixels only — NEVER titles, IDs, or project labels.
    var paper = (character && character.palette && character.palette.paper) || PAPER_COLOR;
    var ink = (character && character.palette && character.palette.ink) || INK_COLOR;
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = paper;
    ctx.fillRect(0, 0, width, height);

    ctx.strokeStyle = ink;
    ctx.lineWidth = 2;
    ctx.strokeRect(4, 4, width - 8, height - 8);
    ctx.fillStyle = ink;
    ctx.fillRect(16, height - 34, width - 32, 2);

    if (character && root.PipEngine && typeof root.PipEngine.composeFrame === 'function') {
      var stage = typeof facts['pet.state.stage'] === 'string' && hasOwn(character.stages || {}, facts['pet.state.stage'])
        ? facts['pet.state.stage']
        : 'sprout';
      var pose = decision && typeof decision.pose === 'string' && hasOwn(character.poses || {}, decision.pose)
        ? decision.pose
        : 'idle';
      var accessories = Array.isArray(decision && decision.accessories) ? decision.accessories : [];
      try {
        var rows = root.PipEngine.composeFrame(character, {
          stage: stage,
          pose: pose,
          frame: frameIndex,
          accessories: accessories,
          strict: false
        });
        var scale = Math.max(2, Math.floor(Math.min((width - 48) / rows[0].length, (height - 64) / rows.length)));
        var ox = Math.floor((width - rows[0].length * scale) / 2);
        var oy = Math.max(14, height - 34 - rows.length * scale);
        paintBitmap(ctx, rows, scale, ox, oy, paper, ink);
      } catch (_err) {
        // Keep clean frame.
      }
    }

    var mode = (decision && typeof decision.mode === 'string') ? decision.mode.toUpperCase() : 'IDLE';
    var streak = typeof facts['pet.streak_days'] === 'number' ? Math.max(0, Math.floor(facts['pet.streak_days'])) : 0;
    ctx.fillStyle = ink;
    ctx.font = 'bold 12px monospace';
    ctx.fillText('PIP // ' + mode + (streak > 0 ? ' // ' + streak + 'D' : ''), 14, height - 14);
  }

  function PipOverlayController(rootEl, config) {
    this.rootEl = rootEl;
    this.doc = rootEl.ownerDocument || root.document;
    this.config = config;
    this.tabId = randomId();
    this.destroyed = false;
    this.loggedOut = false;

    var saved = readSession();
    this.view = config.isPopout
      ? 'popout'
      : (typeof saved.view === 'string' && VALID_VIEWS.indexOf(saved.view) >= 0 && saved.view !== 'document_pip' && saved.view !== 'video_pip' && saved.view !== 'popout'
        ? saved.view
        : config.surface);
    this.lastExpandedView = this.view === 'collapsed' ? 'paper' : this.view;
    this.pos = isObject(saved.pos) && typeof saved.pos.x === 'number' && typeof saved.pos.y === 'number'
      ? saved.pos
      : null;

    this.frameIndex = typeof saved.frame === 'number' ? saved.frame : 0;
    this.lastFrameAt = 0;
    this.rafId = null;

    // What Pip notices about you. It stays in this tab: cues only pick a pose.
    this.tick = this.frameIndex;
    this.arrivedTick = null;
    this.backTick = null;
    this.glassFrom = null;
    this.gaze = null;
    this.pointer = null;

    this.character = config.characterData || null;
    this.payload = config.initialState || null;
    this.facts = extractFacts(this.payload);
    this.decision = extractDecision(this.payload);
    this.safeCopy = isSafeCopy(this.payload, this.facts);
    this.revision = isObject(this.payload) && typeof this.payload.revision === 'number' ? this.payload.revision : 0;

    // Telemetry state (permission-free only).
    this.lastInputAt = Date.now();
    this.localInteracted = false;
    this.inputEventsWindow = 0;
    this.inputRateEma = 0;
    this.eventLoopLagMs = 0;
    this.pressureState = null;
    this.pressureObserver = null;
    this.reducedMotion = Boolean(root.matchMedia && root.matchMedia('(prefers-reduced-motion: reduce)').matches);

    // Sub-surface handles.
    this.popoutWin = null;
    this.docPipWin = null;
    this.videoPipEl = null;
    this.videoPipCanvas = null;
    this.videoPipStream = null;
    this.videoPipTimer = null;
    this.ghostActive = false;
    this.ghostFallbackEl = null;

    // Cross-tab leader & polling handles.
    this.bus = null;
    this.isLeader = false;
    this.leaderRelease = null;
    this.leaderBid = 0;
    this.leaderKey = LEADER_STORAGE_KEY + ':' + config.channel;
    this.requestSeq = 0;
    this.appliedSeq = 0;
    this.pollTimer = null;
    this.lagTimer = null;
    this.noticeTimer = null;

    // DOM refs.
    this.ui = {};
    this.boundHandlers = [];
  }

  PipOverlayController.prototype.init = function () {
    this.buildDom();
    this.applyViewTransitionName();
    this.initTelemetry();
    this.initChannelAndLeader();
    this.bindGlobalEvents();
    this.loadCharacter(this.config.characterUrl);
    this.renderState();
    this.applyView(this.view, { persist: false, syncServer: false });
    this.startAnimationLoop();
    this.syncHeaderStatus();

    if (this.config.isPopout) {
      this.broadcast({ type: 'popout_open', senderId: this.tabId });
    }
    if (!this.payload) {
      this.fetchState('mount');
    } else {
      this.schedulePoll();
    }
  };

  PipOverlayController.prototype.on = function (target, type, fn, opts) {
    if (!target || typeof target.addEventListener !== 'function') {
      return;
    }
    target.addEventListener(type, fn, opts);
    this.boundHandlers.push([target, type, fn, opts]);
  };

  PipOverlayController.prototype.applyViewTransitionName = function () {
    try {
      this.rootEl.style.viewTransitionName = 'pip-pet';
    } catch (_err) {
      // Browsers without view-transition-name support ignore safely.
    }
  };

  PipOverlayController.prototype.buildDom = function () {
    var doc = this.doc;
    var self = this;

    this.rootEl.replaceChildren();

    // Main floating Paper window (or chromeless popout container).
    var win = el(doc, 'section', {
      'class': this.config.isPopout ? 'pip-window pip-window--popout' : 'pip-window pip-window--paper',
      'role': 'region',
      'aria-label': 'Pip Companion'
    });

    // Titlebar (drag handle in paper mode).
    var titlebar = el(doc, 'header', { 'class': 'pip-titlebar' });
    var titleLeft = el(doc, 'div', { 'class': 'pip-titlebar-left' });
    var titleName = el(doc, 'strong', { 'class': 'pip-title-name' }, 'Pip');
    var stageBadge = el(doc, 'span', { 'class': 'pip-badge pip-badge--stage' }, 'sprout');
    var streakBadge = el(doc, 'span', { 'class': 'pip-badge pip-badge--streak', 'title': 'Work streak' }, '0d');
    var bosunBtn = el(doc, 'button', {
      'type': 'button',
      'class': 'pip-bosun-lantern',
      'title': 'Bosun Watch',
      'aria-label': 'Bosun Watch',
      'hidden': true
    }, 'L');
    titleLeft.append(titleName, stageBadge, streakBadge, bosunBtn);

    var titleRight = el(doc, 'div', { 'class': 'pip-titlebar-right' });
    var veilBadge = el(doc, 'span', { 'class': 'pip-badge pip-badge--veil', 'hidden': true }, 'VEIL');
    titleRight.append(veilBadge);
    titlebar.append(titleLeft, titleRight);

    // Interactive body (moved cleanly into Document PiP when active).
    var body = el(doc, 'div', { 'class': 'pip-window-body' });

    var stageWrap = el(doc, 'div', { 'class': 'pip-habitat-wrap' });
    var canvas = el(doc, 'canvas', {
      'class': 'pip-habitat-canvas',
      'width': '240',
      'height': '120',
      'role': 'button',
      'tabindex': '0',
      'aria-label': 'Pat Pip'
    });
    stageWrap.append(canvas);

    // Global WIP strip (visible in popout and paper when not veiled).
    var wipStrip = el(doc, 'div', { 'class': 'pip-wip-strip' });

    // Mood / Momentum / WIP pressure bars.
    var bars = el(doc, 'div', { 'class': 'pip-bars' });
    var moodBar = this.createBar(doc, 'Mood', 'mood');
    var momBar = this.createBar(doc, 'Momentum', 'momentum');
    var wipBar = this.createBar(doc, 'WIP', 'pressure');
    bars.append(moodBar.row, momBar.row, wipBar.row);

    // Speech bubble + CTAs.
    var speechWrap = el(doc, 'div', { 'class': 'pip-speech-wrap' });
    var speech = el(doc, 'p', {
      'class': 'pip-speech',
      'role': 'status',
      'aria-live': 'polite'
    }, 'Pip is here.');
    var ctaBar = el(doc, 'div', { 'class': 'pip-cta-bar' });
    speechWrap.append(speech, ctaBar);

    // Inline notice banner (blocked popup / PiP denial).
    var notice = el(doc, 'div', { 'class': 'pip-notice', 'role': 'alert', 'hidden': true });

    // Crisp 1-bit toolbar.
    var toolbar = el(doc, 'nav', { 'class': 'pip-toolbar', 'aria-label': 'Pip controls' });
    var btnGhost = el(doc, 'button', { 'type': 'button', 'class': 'pip-tool-btn', 'data-pip-tool': 'ghost' }, 'Ghost');
    var btnCollapse = el(doc, 'button', { 'type': 'button', 'class': 'pip-tool-btn', 'data-pip-tool': 'collapsed' }, 'Collapse');
    var btnPopout = el(doc, 'button', { 'type': 'button', 'class': 'pip-tool-btn', 'data-pip-tool': 'popout' }, 'Popout');
    var btnDocPip = el(doc, 'button', { 'type': 'button', 'class': 'pip-tool-btn', 'data-pip-tool': 'document_pip' }, 'Doc PiP');
    var btnVideoPip = el(doc, 'button', { 'type': 'button', 'class': 'pip-tool-btn', 'data-pip-tool': 'video_pip' }, 'Video PiP');
    var btnStudio = el(doc, 'a', {
      'class': 'pip-tool-btn',
      'href': this.config.endpoints.studio,
      'data-pip-tool': 'studio'
    }, 'Studio');
    var btnPat = el(doc, 'button', { 'type': 'button', 'class': 'pip-tool-btn pip-tool-btn--primary', 'data-pip-tool': 'pat' }, 'Pat');

    if (this.config.isPopout) {
      toolbar.append(btnDocPip, btnVideoPip, btnPat, btnStudio);
    } else {
      toolbar.append(btnGhost, btnCollapse, btnPopout, btnDocPip, btnVideoPip, btnStudio, btnPat);
    }

    body.append(stageWrap, wipStrip, bars, speechWrap, notice, toolbar);
    win.append(titlebar, body);

    // Collapsed micro-pill.
    var pill = el(doc, 'button', {
      'type': 'button',
      'class': 'pip-collapsed-pill',
      'aria-label': 'Expand Pip',
      'hidden': true
    });
    var pillCanvas = el(doc, 'canvas', {
      'class': 'pip-mini-icon',
      'width': '16',
      'height': '16',
      'aria-hidden': 'true'
    });
    var pillStreak = el(doc, 'span', { 'class': 'pip-pill-streak' }, '0d');
    var pillDot = el(doc, 'span', { 'class': 'pip-pill-lantern', 'hidden': true, 'aria-hidden': 'true' });
    pill.append(pillCanvas, pillStreak, pillDot);

    // Document PiP placeholder shown inside host tab while body is detached.
    var detachedNote = el(doc, 'div', { 'class': 'pip-detached-pill', 'hidden': true });
    var detachedLabel = el(doc, 'span', null, 'Pip in PiP');
    var detachedReturn = el(doc, 'button', { 'type': 'button', 'class': 'pip-tool-btn' }, 'Return');
    detachedNote.append(detachedLabel, detachedReturn);

    this.rootEl.append(win, pill, detachedNote);

    this.ui = {
      win: win,
      titlebar: titlebar,
      titleName: titleName,
      stageBadge: stageBadge,
      streakBadge: streakBadge,
      bosunBtn: bosunBtn,
      veilBadge: veilBadge,
      body: body,
      canvas: canvas,
      wipStrip: wipStrip,
      bars: { mood: moodBar, momentum: momBar, pressure: wipBar },
      speech: speech,
      ctaBar: ctaBar,
      notice: notice,
      toolbar: toolbar,
      buttons: {
        ghost: btnGhost,
        collapsed: btnCollapse,
        popout: btnPopout,
        document_pip: btnDocPip,
        video_pip: btnVideoPip,
        studio: btnStudio,
        pat: btnPat
      },
      pill: pill,
      pillCanvas: pillCanvas,
      pillStreak: pillStreak,
      pillDot: pillDot,
      detachedNote: detachedNote,
      detachedReturn: detachedReturn
    };

    // Wire toolbar & interactive controls.
    this.on(btnGhost, 'click', function () { self.setView('ghost'); });
    this.on(btnCollapse, 'click', function () { self.setView('collapsed'); });
    this.on(btnPopout, 'click', function () { self.openPopout(); });
    this.on(btnDocPip, 'click', function () { self.openDocumentPip(); });
    this.on(btnVideoPip, 'click', function () { self.openVideoPip(); });
    this.on(btnPat, 'click', function () { self.interact('pat'); });
    this.on(canvas, 'click', function () { self.interact('pat'); });
    this.on(canvas, 'keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        if (!event.repeat) self.interact('pat');
      }
    });
    this.on(pill, 'click', function () { self.setView('paper'); });
    this.on(detachedReturn, 'click', function () { self.closeAllPipAndRestore(); });
    this.on(bosunBtn, 'click', function () { self.handleBosunClick(); });

    if (!this.config.isPopout) {
      this.wireDrag(titlebar, win);
    }

    if (this.pos && !this.config.isPopout) {
      this.applyPosition(this.pos.x, this.pos.y);
    }
  };

  PipOverlayController.prototype.createBar = function (doc, labelText, key) {
    var row = el(doc, 'div', { 'class': 'pip-bar-row', 'data-bar': key });
    var label = el(doc, 'span', { 'class': 'pip-bar-label' }, labelText);
    var track = el(doc, 'div', {
      'class': 'pip-bar-track',
      'role': 'progressbar',
      'aria-label': labelText,
      'aria-valuemin': '0',
      'aria-valuemax': '100',
      'aria-valuenow': '0'
    });
    var fill = el(doc, 'div', { 'class': 'pip-bar-fill' });
    var val = el(doc, 'span', { 'class': 'pip-bar-value' }, '0%');
    track.append(fill);
    row.append(label, track, val);
    return { row: row, track: track, fill: fill, val: val };
  };

  PipOverlayController.prototype.setBarValue = function (bar, pct, displayText) {
    var clamped = Math.round(clamp(isFinite(pct) ? pct : 0, 0, 100));
    bar.track.setAttribute('aria-valuenow', String(clamped));
    bar.fill.style.width = clamped + '%';
    bar.val.textContent = displayText !== undefined ? displayText : (clamped + '%');
  };

  PipOverlayController.prototype.wireDrag = function (handle, winEl) {
    var self = this;
    var dragging = false;
    var pointerId = null;
    var startX = 0;
    var startY = 0;
    var originLeft = 0;
    var originTop = 0;

    this.on(handle, 'pointerdown', function (ev) {
      if (ev.button !== 0 || (ev.target && ev.target.closest && ev.target.closest('button, a'))) {
        return;
      }
      var rect = winEl.getBoundingClientRect();
      dragging = true;
      pointerId = ev.pointerId;
      startX = ev.clientX;
      startY = ev.clientY;
      originLeft = rect.left;
      originTop = rect.top;
      winEl.classList.add('pip-window--dragging');
      if (typeof handle.setPointerCapture === 'function') {
        try { handle.setPointerCapture(pointerId); } catch (_err) {}
      }
      ev.preventDefault();
    });

    this.on(handle, 'pointermove', function (ev) {
      if (!dragging || ev.pointerId !== pointerId) {
        return;
      }
      var dx = ev.clientX - startX;
      var dy = ev.clientY - startY;
      self.applyPosition(originLeft + dx, originTop + dy);
    });

    var endDrag = function (ev) {
      if (!dragging || (ev && ev.pointerId !== pointerId)) {
        return;
      }
      dragging = false;
      winEl.classList.remove('pip-window--dragging');
      if (self.pos) {
        writeSession({ pos: self.pos });
      }
    };

    this.on(handle, 'pointerup', endDrag);
    this.on(handle, 'pointercancel', endDrag);
  };

  PipOverlayController.prototype.applyPosition = function (x, y) {
    if (!this.ui.win || this.config.isPopout) {
      return;
    }
    var vw = root.innerWidth || 1024;
    var vh = root.innerHeight || 768;
    var w = this.ui.win.offsetWidth || 280;
    var h = this.ui.win.offsetHeight || 260;
    var cx = Math.round(clamp(x, 8, Math.max(8, vw - w - 8)));
    var cy = Math.round(clamp(y, 8, Math.max(8, vh - h - 8)));
    this.pos = { x: cx, y: cy };
    this.ui.win.style.left = cx + 'px';
    this.ui.win.style.top = cy + 'px';
    this.ui.win.style.right = 'auto';
    this.ui.win.style.bottom = 'auto';
  };

  PipOverlayController.prototype.initTelemetry = function () {
    var self = this;
    var markInput = function () {
      if (Date.now() - self.lastInputAt >= IDLE_MS) {
        self.backTick = self.tick;
      }
      self.lastInputAt = Date.now();
      self.localInteracted = true;
      self.inputEventsWindow += 1;
    };

    this.on(this.doc, 'pointerdown', markInput, { passive: true });
    this.on(this.doc, 'keydown', markInput, { passive: true });
    this.on(this.doc, 'wheel', markInput, { passive: true });
    this.on(this.doc, 'pointermove', function (ev) {
      if (self.glassTimer) {
        self.pointer = { x: ev.clientX, y: ev.clientY };
      }
    }, { passive: true });

    // Gentle event-loop lag sampler (no permissions required).
    var expected = Date.now() + 2000;
    this.lagTimer = root.setInterval(function () {
      var now = Date.now();
      self.eventLoopLagMs = Math.max(0, now - expected);
      expected = now + 2000;
      var rate = Math.min(1, self.inputEventsWindow / 10);
      self.inputRateEma = Math.round((self.inputRateEma * 0.7 + rate * 0.3) * 1000) / 1000;
      self.inputEventsWindow = 0;
    }, 2000);

    // Optional Compute Pressure API (permission-free coarse CPU band).
    if (typeof root.PressureObserver === 'function') {
      try {
        this.pressureObserver = new root.PressureObserver(function (records) {
          if (Array.isArray(records) && records.length > 0) {
            var latest = records[records.length - 1];
            if (latest && typeof latest.state === 'string') {
              self.pressureState = latest.state;
            }
          }
        });
        var obs = this.pressureObserver.observe('cpu', { sampleInterval: 5000 });
        if (obs && typeof obs.catch === 'function') {
          obs.catch(function () { self.pressureObserver = null; });
        }
      } catch (_err) {
        this.pressureObserver = null;
      }
    }

    if (root.matchMedia) {
      try {
        var mq = root.matchMedia('(prefers-reduced-motion: reduce)');
        this.on(mq, 'change', function (ev) {
          self.reducedMotion = Boolean(ev.matches);
          self.startAnimationLoop();
        });
      } catch (_err) {}
    }
  };

  PipOverlayController.prototype.collectTelemetry = function () {
    var nav = root.navigator || {};
    var ua = nav.userActivation || null;
    var idleS = Math.max(0, Math.round((Date.now() - this.lastInputAt) / 1000));
    var visible = this.doc.visibilityState === 'visible';
    var focused = typeof this.doc.hasFocus === 'function' ? this.doc.hasFocus() : visible;

    return {
      visibility: visible ? 'visible' : 'hidden',
      focused: Boolean(focused),
      user_activation: Boolean(ua ? ua.isActive : false),
      has_been_active: Boolean(ua ? ua.hasBeenActive : this.localInteracted),
      online_hint: nav.onLine !== false,
      input_idle_s: idleS,
      input_rate_ema: this.inputRateEma,
      event_loop_lag_ms: this.eventLoopLagMs,
      hardware_concurrency: typeof nav.hardwareConcurrency === 'number' ? nav.hardwareConcurrency : null,
      device_memory_gb: typeof nav.deviceMemory === 'number' ? nav.deviceMemory : null,
      pressure_state: this.pressureState,
      surface: this.view,
      reduced_motion: this.reducedMotion
    };
  };

  PipOverlayController.prototype.initChannelAndLeader = function () {
    var self = this;

    if (typeof root.BroadcastChannel === 'function') {
      try {
        this.bus = new root.BroadcastChannel(this.config.channel);
        this.bus.onmessage = function (ev) {
          self.handleBusMessage(ev.data);
        };
      } catch (_err) {
        this.bus = null;
      }
    }

    try {
      // Pip 0.1.0 could leave a whole snapshot here.
      if (root.localStorage) {
        root.localStorage.removeItem('pip:bus:msg');
      }
    } catch (_err) {}

    // Fallback cross-tab notifications via storage events when BroadcastChannel is absent.
    if (!this.bus) {
      this.on(root, 'storage', function (ev) {
        if (ev.key === self.config.channel + ':msg' && ev.newValue) {
          self.handleBusMessage(safeJsonParse(ev.newValue, null));
        }
      });
    }

    this.electLeader();
  };

  PipOverlayController.prototype.broadcast = function (msg) {
    if (!isObject(msg)) {
      return;
    }
    msg.senderId = this.tabId;
    if (this.bus) {
      try {
        this.bus.postMessage(msg);
        return;
      } catch (_err) {}
    }
    try {
      if (root.localStorage) {
        root.localStorage.setItem(this.config.channel + ':msg', JSON.stringify(msg));
      }
    } catch (_err) {}
  };

  /** Whether anyone can see Pip here: a floating window stays in view when its tab does not. */
  PipOverlayController.prototype.isWatched = function () {
    return this.doc.visibilityState === 'visible' || this.view === 'document_pip' || this.view === 'video_pip';
  };

  PipOverlayController.prototype.electLeader = function () {
    var self = this;
    var nav = root.navigator || {};
    if (!this.isWatched() || this.loggedOut || this.destroyed) {
      return;
    }
    var bid = ++this.leaderBid;

    if (nav.locks && typeof nav.locks.request === 'function') {
      try {
        nav.locks.request('pip:leader:' + this.config.channel, { mode: 'exclusive' }, function () {
          // Hidden since it asked: hand the lead straight on.
          if (self.destroyed || bid !== self.leaderBid) {
            return;
          }
          self.isLeader = true;
          self.schedulePoll();
          return new Promise(function (resolve) {
            self.leaderRelease = resolve;
          });
        }).catch(function () {
          self.electLeaderFallback();
        });
        return;
      } catch (_err) {
        // Fall through to storage fallback.
      }
    }
    this.electLeaderFallback();
  };

  /** Gives the lead to a tab that is in view, or to nobody. */
  PipOverlayController.prototype.resignLeader = function () {
    this.leaderBid++;
    this.isLeader = false;
    if (typeof this.leaderRelease === 'function') {
      this.leaderRelease();
      this.leaderRelease = null;
    }
    try {
      var lease = root.localStorage && safeJsonParse(root.localStorage.getItem(this.leaderKey), null);
      if (lease && lease.id === this.tabId) {
        root.localStorage.removeItem(this.leaderKey);
      }
    } catch (_err) {}
  };

  PipOverlayController.prototype.electLeaderFallback = function () {
    var now = Date.now();
    try {
      if (root.localStorage) {
        var cur = safeJsonParse(root.localStorage.getItem(this.leaderKey), null);
        if (!cur || cur.id === this.tabId || (now - (cur.at || 0)) > LEADER_TTL_MS) {
          root.localStorage.setItem(this.leaderKey, JSON.stringify({ id: this.tabId, at: now }));
          this.isLeader = true;
        } else {
          this.isLeader = false;
        }
      } else {
        this.isLeader = true;
      }
    } catch (_err) {
      this.isLeader = true;
    }
    this.schedulePoll();
  };

  PipOverlayController.prototype.handleBusMessage = function (msg) {
    if (this.loggedOut || !isObject(msg) || msg.senderId === this.tabId) {
      return;
    }
    if (msg.type === 'logout') {
      this.handleLogout();
      return;
    }
    if (msg.type === 'invalidate') {
      if (typeof msg.revision === 'number' && msg.revision > this.revision) {
        this.fetchState('invalidate');
      } else if (msg.force) {
        this.fetchState('invalidate');
      }
      return;
    }
    if (msg.type === 'state_revision') {
      // TREE-SPEC: no state travels between tabs, only the fact that it changed. Each tab asks the server for its
      // own scoped view, and a tab nobody looks at waits until it is visible again.
      var incomingRev = typeof msg.revision === 'number' ? msg.revision : 0;
      if (incomingRev >= this.revision && this.isWatched()) {
        this.fetchState('sync');
      }
      return;
    }
    if (msg.type === 'character_changed' && typeof msg.character === 'string') {
      this.switchCharacter(msg.character, msg.url);
      return;
    }
    if (msg.type === 'popout_open' && !this.config.isPopout) {
      if (this.view === 'paper') {
        this.applyView('collapsed', { persist: false, syncServer: false });
      }
      return;
    }
    if (msg.type === 'popout_closed' && !this.config.isPopout) {
      this.popoutWin = null;
      if (this.view === 'collapsed') {
        this.applyView('paper', { persist: true, syncServer: false });
      }
    }
  };

  PipOverlayController.prototype.handleLogout = function () {
    this.loggedOut = true;
    this.config.initialState = null;
    this.rootEl.removeAttribute('data-pip-config');
    this.payload = null;
    this.facts = extractFacts(null);
    this.decision = extractDecision(null);
    this.safeCopy = true;
    this.stopPolling();
    this.teardownGhost();
    this.teardownVideoPip();
    if (this.docPipWin && !this.docPipWin.closed) {
      try { this.docPipWin.close(); } catch (_err) {}
    }
    this.renderState();
    if (this.ui.speech) {
      this.ui.speech.textContent = '';
    }
    if (this.ui.ctaBar) {
      this.ui.ctaBar.replaceChildren();
    }
    this.rootEl.setAttribute('hidden', '');
    // Harbor's header badge sits outside Pip's own element and shows the mood, streak and Bosun alert.
    this.doc.querySelectorAll('.pip-header-status').forEach(function (badge) { badge.remove(); });
  };

  PipOverlayController.prototype.bindGlobalEvents = function () {
    var self = this;

    // Refetch on focus & visibility restoration.
    this.on(root, 'focus', function () {
      if (!self.loggedOut) {
        self.fetchState('focus');
      }
    });
    this.on(root, 'pageshow', function (ev) {
      if (ev.persisted) {
        self.fetchState('pageshow');
      }
    });
    this.on(this.doc, 'visibilitychange', function () {
      if (!self.loggedOut && self.doc.visibilityState === 'visible') {
        self.fetchState('visible');
        if (!self.isLeader) {
          self.electLeader();
        }
      }
      self.schedulePoll();
    });

    // Listen for Switchboard custom events (pip:command).
    var onCommand = function (ev) {
      var detail = ev && ev.detail;
      var cmd = typeof detail === 'string'
        ? detail
        : (isObject(detail) ? (detail.command || detail.action || '') : '');
      self.handleCommand(String(cmd).toLowerCase());
    };
    this.on(this.doc, 'pip:command', onCommand);
    this.on(root, 'pip:command', onCommand);

    // Wire Harbor header status button(s).
    var headerBtns = this.doc.querySelectorAll('.pip-header-status');
    for (var i = 0; i < headerBtns.length; i++) {
      this.on(headerBtns[i], 'click', function () {
        self.handleCommand('toggle');
      });
    }

    // Clamp window on viewport resize.
    this.on(root, 'resize', function () {
      if (self.pos && self.view === 'paper') {
        self.applyPosition(self.pos.x, self.pos.y);
      }
    });

    // Clean up streams/popout signals on pagehide.
    this.on(root, 'pagehide', function () {
      if (self.config.isPopout) {
        self.broadcast({ type: 'popout_closed' });
      }
      self.teardownVideoPip();
      writeSession({ view: self.view, pos: self.pos, frame: self.frameIndex });
    });
  };

  PipOverlayController.prototype.handleCommand = function (cmd) {
    if (this.loggedOut) {
      return;
    }
    switch (cmd) {
      case 'toggle':
        if (this.view === 'collapsed') {
          this.setView('paper');
        } else if (this.view === 'ghost') {
          this.setView('paper');
        } else if (this.view === 'document_pip' || this.view === 'video_pip') {
          this.closeAllPipAndRestore();
        } else {
          this.setView('collapsed');
        }
        break;
      case 'ghost':
        this.setView(this.view === 'ghost' ? 'paper' : 'ghost');
        break;
      case 'popout':
        this.openPopout();
        break;
      case 'pip':
        if (this.canDocumentPip()) {
          this.openDocumentPip();
        } else {
          this.openVideoPip();
        }
        break;
      case 'praise':
      case 'pat':
        this.interact('pat');
        break;
      case 'snooze':
        this.interact('snooze');
        break;
      case 'paper':
      case 'show':
      case 'summon':
        this.setView('paper');
        break;
      case 'collapse':
      case 'shrink':
        this.setView('collapsed');
        break;
      default:
        break;
    }
  };

  PipOverlayController.prototype.loadCharacter = function (url) {
    var self = this;
    if (!url || typeof root.fetch !== 'function') {
      return;
    }
    root.fetch(url, { credentials: 'same-origin' })
      .then(function (res) {
        if (!res.ok) {
          throw new Error('HTTP ' + res.status);
        }
        return res.json();
      })
      .then(function (pack) {
        if (isObject(pack) && pack.character_schema === '1.0.0') {
          self.character = pack;
          if (self.ui.titleName && typeof pack.name === 'string') {
            self.ui.titleName.textContent = pack.name;
          }
          self.drawCurrentFrames();
          self.syncHeaderStatus();
        }
      })
      .catch(function () {
        // Fallback 1-bit rendering remains active.
      });
  };

  PipOverlayController.prototype.switchCharacter = function (charId, url) {
    this.config.characterId = charId;
    var nextUrl = url || (this.config.assetBase + 'characters/' + encodeURIComponent(charId) + '.json');
    this.config.characterUrl = nextUrl;
    this.loadCharacter(nextUrl);
  };

  PipOverlayController.prototype.buildStateUrl = function () {
    var base = this.config.endpoints.state;
    var telemetry = this.collectTelemetry();
    var params = new URLSearchParams();
    if (!this.config.isPopout && this.config.projectId !== null && this.config.projectId !== undefined && Number(this.config.projectId) > 0) {
      params.set('project_id', String(this.config.projectId));
    }
    params.set('surface', telemetry.surface);
    params.set('visibility', telemetry.visibility);
    params.set('focused', telemetry.focused ? '1' : '0');
    params.set('user_activation', telemetry.user_activation ? '1' : '0');
    params.set('has_been_active', telemetry.has_been_active ? '1' : '0');
    params.set('input_idle_s', String(telemetry.input_idle_s));
    params.set('event_loop_lag_ms', String(telemetry.event_loop_lag_ms));
    params.set('reduced_motion', telemetry.reduced_motion ? '1' : '0');
    if (telemetry.hardware_concurrency !== null) {
      params.set('hardware_concurrency', String(telemetry.hardware_concurrency));
    }
    if (telemetry.device_memory_gb !== null) {
      params.set('device_memory_gb', String(telemetry.device_memory_gb));
    }
    if (telemetry.pressure_state !== null) {
      params.set('pressure_state', telemetry.pressure_state);
    }

    var sep = base.indexOf('?') >= 0 ? '&' : '?';
    return base + sep + params.toString();
  };

  PipOverlayController.prototype.fetchState = function (_reason) {
    var self = this;
    if (this.destroyed || this.loggedOut || typeof root.fetch !== 'function') {
      return Promise.resolve(null);
    }
    var url = this.buildStateUrl();
    var seq = ++this.requestSeq;
    return root.fetch(url, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }
    }).then(function (res) {
      if (res.status === 401 || res.status === 403) {
        self.broadcast({ type: 'logout' });
        self.handleLogout();
        return null;
      }
      if (!res.ok) {
        throw new Error('HTTP ' + res.status);
      }
      return res.json();
    }).then(function (data) {
      if (isObject(data)) {
        var shouldBroadcast = ['sync', 'invalidate'].indexOf(_reason) < 0;
        self.applyAnswer(seq, data, shouldBroadcast);
      }
      self.schedulePoll();
      return data;
    }).catch(function () {
      self.schedulePoll();
      return null;
    });
  };

  PipOverlayController.prototype.stopPolling = function () {
    if (this.pollTimer) {
      root.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  };

  PipOverlayController.prototype.schedulePoll = function () {
    var self = this;
    this.stopPolling();
    if (this.destroyed || this.loggedOut) {
      return;
    }
    // Nobody is looking, so nothing is asked. Being looked at again fetches at once and restarts this.
    if (!this.isWatched()) {
      this.resignLeader();
      return;
    }
    // Leader polls actively (and keeps localStorage lease fresher than LEADER_TTL_MS); followers detect leader exit.
    var delay = this.isLeader ? this.config.pollIntervalMs : LEADER_TTL_MS;

    this.pollTimer = root.setTimeout(function () {
      if (self.isLeader) {
        try {
          if (root.localStorage) {
            root.localStorage.setItem(self.leaderKey, JSON.stringify({ id: self.tabId, at: Date.now() }));
          }
        } catch (_err) {}
        self.fetchState('poll');
      } else {
        self.electLeaderFallback();
      }
    }, delay);
  };

  /** Use an answer unless a later request was answered first: an old one may predate Veil. */
  PipOverlayController.prototype.applyAnswer = function (seq, data, shouldBroadcast) {
    if (seq < this.appliedSeq) {
      return false;
    }
    this.appliedSeq = seq;
    this.applyServerPayload(data, shouldBroadcast);
    return true;
  };

  PipOverlayController.prototype.applyServerPayload = function (data, shouldBroadcast) {
    if (this.loggedOut || !isObject(data)) {
      return;
    }
    if (typeof data.csrf_token === 'string' && data.csrf_token) {
      this.config.csrfToken = data.csrf_token;
    }
    var before = roomOf(this.payload);
    this.payload = data;
    this.facts = extractFacts(data);
    this.decision = extractDecision(data);
    this.safeCopy = isSafeCopy(data, this.facts);
    if (!this.safeCopy && visitorsRose(before, roomOf(data))) {
      this.arrivedTick = this.tick;
    }
    if (isObject(data.settings)) {
      if (typeof data.settings.hidden === 'boolean' && this.rootEl && !this.config.isPopout) {
        this.config.hidden = data.settings.hidden;
        if (data.settings.hidden) {
          this.rootEl.setAttribute('hidden', '');
        } else {
          this.rootEl.removeAttribute('hidden');
        }
      }
      var sv = data.settings.view;
      if (!this.config.isPopout && (sv === 'paper' || sv === 'ghost' || sv === 'collapsed') && sv !== this.view && this.view !== 'document_pip' && this.view !== 'video_pip') {
        this.setView(sv, { syncServer: false, saveSession: true });
      }
    }
    if (typeof data.revision === 'number') {
      this.revision = data.revision;
    } else if (isObject(data.profile) && typeof data.profile.revision === 'number') {
      this.revision = data.profile.revision;
    } else {
      this.revision += 1;
    }
    var serverChar = (isObject(data.profile) && typeof data.profile.character_id === 'string' && data.profile.character_id)
      || (typeof data.character === 'string' && data.character ? data.character : null);
    if (serverChar && serverChar !== this.config.characterId) {
      this.switchCharacter(serverChar, data.character_url);
    }

    this.renderState();
    this.syncHeaderStatus();
    if (this.ghostActive) {
      this.updateGhost();
    }

    if (shouldBroadcast) {
      this.broadcast({
        type: 'state_revision',
        revision: this.revision
      });
    }
  };

  PipOverlayController.prototype.renderState = function () {
    var facts = this.facts;
    var decision = this.decision;
    var safeCopy = this.safeCopy;
    var ui = this.ui;

    var stage = typeof facts['pet.state.stage'] === 'string' ? facts['pet.state.stage'] : 'sprout';
    var streak = typeof facts['pet.streak_days'] === 'number' ? Math.max(0, Math.floor(facts['pet.streak_days'])) : 0;
    var tidy = typeof facts['pet.tidy_streak'] === 'number' ? Math.max(0, Math.floor(facts['pet.tidy_streak'])) : 0;

    ui.stageBadge.textContent = stage;
    ui.streakBadge.textContent = tidy > 0 ? (streak + 'd *' + tidy) : (streak + 'd');
    ui.pillStreak.textContent = streak + 'd';

    // Veil badge.
    if (safeCopy) {
      ui.veilBadge.removeAttribute('hidden');
    } else {
      ui.veilBadge.setAttribute('hidden', '');
    }

    // Bosun lantern indicator.
    var bosunEnabled = Boolean(facts['bosun.enabled']);
    var bosunHealthy = Boolean(facts['bosun.healthy']);
    var bosunOpen = bosunEnabled && bosunHealthy ? (Number(facts['bosun.open_findings']) || 0) : 0;
    var bosunOverdue = bosunEnabled && bosunHealthy ? (Number(facts['bosun.oldest_overdue_days']) || 0) : 0;
    var bosunLit = bosunEnabled && bosunHealthy && bosunOpen > 0 && bosunOverdue > 0;

    if (bosunEnabled) {
      ui.bosunBtn.removeAttribute('hidden');
      ui.bosunBtn.classList.toggle('pip-bosun-lantern--lit', bosunLit);
      ui.bosunBtn.textContent = bosunLit ? ('L ' + bosunOpen) : 'L';
      ui.bosunBtn.setAttribute('title', bosunLit ? ('Bosun: ' + bosunOpen + ' overdue review(s)') : 'Bosun standing watch');
      ui.bosunBtn.setAttribute('aria-label', ui.bosunBtn.getAttribute('title'));
    } else {
      ui.bosunBtn.setAttribute('hidden', '');
    }
    if (bosunLit) {
      ui.pillDot.removeAttribute('hidden');
    } else {
      ui.pillDot.setAttribute('hidden', '');
    }

    // Bars: mood, momentum, WIP pressure.
    var mood = typeof facts['pet.thoughts.mood'] === 'number' ? facts['pet.thoughts.mood'] * 100 : 50;
    var momentum = typeof facts['momentum.score'] === 'number' ? facts['momentum.score'] : 50;
    var pressureRaw = typeof facts['board.current.pressure'] === 'number'
      ? facts['board.current.pressure']
      : (typeof facts['board.global.pressure'] === 'number' ? facts['board.global.pressure'] : 0);
    var pressurePct = pressureRaw * 100;

    this.setBarValue(ui.bars.mood, mood);
    this.setBarValue(ui.bars.momentum, momentum, String(Math.round(momentum)));
    this.setBarValue(ui.bars.pressure, pressurePct);

    // Global cross-project WIP summary strip (strictly redacted under Veil).
    if (safeCopy) {
      ui.wipStrip.textContent = 'Mode: ' + (decision.mode || 'idle');
    } else {
      var gOpen = typeof facts['board.global.open_tasks'] === 'number' ? facts['board.global.open_tasks'] : null;
      var gWip = typeof facts['board.global.in_progress'] === 'number' ? facts['board.global.in_progress'] : null;
      var cWip = typeof facts['board.current.in_progress'] === 'number' ? facts['board.current.in_progress'] : null;
      var parts = ['Mode: ' + (decision.mode || 'idle')];
      if (gWip !== null) {
        parts.push('Global WIP: ' + gWip + (gOpen !== null ? '/' + gOpen : ''));
      }
      if (cWip !== null && !this.config.isPopout) {
        parts.push('Board: ' + cWip);
      }
      ui.wipStrip.textContent = parts.join(' | ');
    }

    // Speech bubble via PipCopy (Veil-safe guaranteed).
    var copyVars = {};
    var mention = !safeCopy && isObject(this.payload && this.payload.mention) ? this.payload.mention : null;
    if (!safeCopy) {
      if (isObject(this.payload && this.payload.copy_vars)) {
        copyVars = Object.assign({}, this.payload.copy_vars);
      }
      // The server pairs each line with the card it names, so title, days and link are always the same task.
      if (mention) {
        copyVars.title = mention.label;
        copyVars.days = mention.days;
      }
      if (!copyVars.days && typeof facts['board.current.oldest_wip_days'] === 'number') {
        copyVars.days = Math.round(facts['board.current.oldest_wip_days']);
      } else if (!copyVars.days && typeof facts['bosun.oldest_overdue_days'] === 'number' && facts['bosun.oldest_overdue_days'] > 0) {
        copyVars.days = Math.round(facts['bosun.oldest_overdue_days']);
      }
      if (!copyVars.count && typeof facts['cadence.due_checkins'] === 'number' && facts['cadence.due_checkins'] > 0) {
        copyVars.count = facts['cadence.due_checkins'];
      }
    }
    var speech = [{ text: 'Pip is here.' }];
    if (root.PipCopy && typeof root.PipCopy.renderParts === 'function') {
      speech = root.PipCopy.renderParts(decision.template_key || 'pet.idle_groom', safeCopy, copyVars);
    } else if (!safeCopy && typeof (this.payload && this.payload.copy) === 'string') {
      speech = [{ text: this.payload.copy }];
    }
    // Rebuild only on a real change: a poll must not take focus from the link or re-announce the line.
    var outside = Boolean(this.config.isPopout || this.view === 'document_pip');
    var speechKey = JSON.stringify([speech, mention, outside]);
    if (this.speechKey !== speechKey) {
      this.speechKey = speechKey;
      ui.speech.replaceChildren.apply(ui.speech, speechNodes(this.doc, speech, mention, outside));
    }

    // CTAs (cleared immediately under Veil or when decision has none).
    ui.ctaBar.replaceChildren();
    if (!safeCopy && Array.isArray(decision.cta) && decision.cta.length > 0) {
      var self = this;
      var ctas = usableCtas(decision.cta, isObject(this.payload && this.payload.targets) ? this.payload.targets : {}, this.config.bosunInboxUrl);
      for (var i = 0; i < ctas.length; i++) {
        (function (ctaKey) {
          var label = (root.PipCopy && root.PipCopy.CTAS && root.PipCopy.CTAS[ctaKey]) || ctaKey;
          var btn = el(self.doc, 'button', {
            'type': 'button',
            'class': 'pip-cta-btn',
            'data-pip-cta': ctaKey
          }, label);
          btn.addEventListener('click', function () {
            self.handleCta(ctaKey);
          });
          ui.ctaBar.append(btn);
        }(ctas[i]));
      }
    }

    this.drawCurrentFrames();
  };

  PipOverlayController.prototype.handleCta = function (ctaKey) {
    var targets = isObject(this.payload && this.payload.targets) ? this.payload.targets : {};
    var isBosunMode = this.decision && this.decision.mode === 'watch';

    if (ctaKey === 'snooze') {
      if (isBosunMode) {
        this.postBosun('snooze');
      } else {
        this.interact('snooze');
      }
      return;
    }
    if (ctaKey === 'dismiss') {
      if (isBosunMode) {
        this.postBosun('dismiss');
      } else {
        this.interact('dismiss');
      }
      return;
    }
    if (ctaKey === 'feed') {
      this.interact('feed');
      return;
    }
    if (ctaKey === 'praise') {
      this.interact('pat');
      return;
    }
    if (ctaKey === 'review_finding' || ctaKey === 'open_bosun_inbox') {
      var bosunUrl = targets[ctaKey] || targets.bosun_inbox || this.config.bosunInboxUrl;
      if (bosunUrl && !this.safeCopy) {
        root.location.assign(bosunUrl);
      }
      return;
    }
    if (typeof targets[ctaKey] === 'string' && targets[ctaKey] && !this.safeCopy) {
      root.location.assign(targets[ctaKey]);
    }
  };

  PipOverlayController.prototype.handleBosunClick = function () {
    if (this.safeCopy) {
      this.showNotice('Bosun details hidden while Veil is active.');
      return;
    }
    var targets = isObject(this.payload && this.payload.targets) ? this.payload.targets : {};
    var url = targets.bosun_inbox || this.config.bosunInboxUrl || this.config.endpoints.studio;
    if (url) {
      root.location.assign(url);
    }
  };

  PipOverlayController.prototype.postJson = function (url, payload) {
    var self = this;
    if (this.loggedOut || typeof root.fetch !== 'function') {
      return Promise.resolve(null);
    }
    var body = Object.assign({ csrf_token: this.config.csrfToken }, payload || {});
    return root.fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'Accept': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        'X-CSRF-Token': this.config.csrfToken
      },
      body: JSON.stringify(body)
    }).then(function (res) {
      if (res.status === 401 || res.status === 403) {
        self.broadcast({ type: 'logout' });
        self.handleLogout();
        return null;
      }
      if (!res.ok) {
        return res.json().catch(function () { return {}; }).then(function (errData) {
          var code = errData && errData.error && errData.error.code ? errData.error.code : ('HTTP ' + res.status);
          var err = new Error(code);
          err.status = res.status;
          err.code = code;
          throw err;
        });
      }
      return res.json().catch(function () { return {}; });
    });
  };

  PipOverlayController.prototype.interact = function (action, extra) {
    var self = this;
    if (action === 'pat' && !this.safeCopy) {
      if (this.glassTimer) root.clearTimeout(this.glassTimer);
      // Another pat while Pip is already there only lets them stay longer.
      if (!this.glassTimer) {
        this.glassFrom = Date.now();
        this.gaze = this.pointer = null;
      }
      this.glassUntil = Date.now() + GLASS_MS;
      this.glassTimer = root.setTimeout(function () {
        self.glassTimer = null;
        self.drawCurrentFrames();
      }, GLASS_MS);
      this.drawCurrentFrames();
    }
    var mappedAction = action === 'view' ? 'set_view' : (action === 'character' ? 'set_character' : action);
    var fields = { action: mappedAction };
    if (isObject(extra)) {
      for (var k in extra) {
        if (hasOwn(extra, k)) {
          if (k === 'character' && mappedAction === 'set_character') {
            fields.character_id = extra[k];
          } else {
            fields[k] = extra[k];
          }
        }
      }
    }
    if (!this.config.isPopout && this.config.projectId) {
      fields.project_id = this.config.projectId;
    }

    var seq = ++this.requestSeq;
    return this.postJson(this.config.endpoints.interact, fields)
      .then(function (data) {
        var hasState = isObject(data) && (isObject(data.decision) || isObject(data.facts) || isObject(data.state));
        if (!hasState || !self.applyAnswer(seq, data, true)) {
          self.broadcast({ type: 'invalidate', force: true, revision: self.revision + 1 });
          self.fetchState('interact');
        }
        return data;
      })
      .catch(function (err) {
        if (err && err.status === 429) {
          self.showNotice('Pip just got that — give it a moment.');
        } else {
          self.showNotice('Could not reach Pip right now.');
        }
        return null;
      });
  };

  PipOverlayController.prototype.postBosun = function (kind, findingId) {
    var self = this;
    var url = kind === 'dismiss' ? this.config.endpoints.bosunDismiss : this.config.endpoints.bosunSnooze;
    var uiCtx = isObject(this.payload && this.payload.ui_context) ? this.payload.ui_context : {};
    var resolvedId = findingId
      || (isObject(uiCtx.bosun_top_finding) ? uiCtx.bosun_top_finding.finding_id : null)
      || uiCtx.bosun_finding_id
      || (isObject(uiCtx.bosun_finding) ? uiCtx.bosun_finding.id : null);
    var payload = resolvedId ? { finding_id: Number(resolvedId) } : {};
    var seq = ++this.requestSeq;
    return this.postJson(url, payload)
      .then(function (data) {
        if (!isObject(data) || !isObject(data.decision) || !self.applyAnswer(seq, data, true)) {
          self.broadcast({ type: 'invalidate', force: true, revision: self.revision + 1 });
          self.fetchState('bosun');
        }
        return data;
      })
      .catch(function () {
        self.showNotice('Bosun action failed.');
        return null;
      });
  };

  PipOverlayController.prototype.showNotice = function (text, linkUrl, linkLabel) {
    var notice = this.ui.notice;
    if (!notice) {
      return;
    }
    notice.replaceChildren();
    notice.append(this.doc.createTextNode(text));
    if (linkUrl && linkLabel) {
      notice.append(this.doc.createTextNode(' '));
      var a = el(this.doc, 'a', { 'href': linkUrl, 'target': '_blank', 'rel': 'noopener' }, linkLabel);
      notice.append(a);
    }
    notice.removeAttribute('hidden');
    if (this.noticeTimer) {
      root.clearTimeout(this.noticeTimer);
    }
    this.noticeTimer = root.setTimeout(function () {
      notice.setAttribute('hidden', '');
    }, 8000);
  };

  PipOverlayController.prototype.setView = function (nextView) {
    if (VALID_VIEWS.indexOf(nextView) < 0) {
      return;
    }
    if (nextView === 'popout') {
      this.openPopout();
      return;
    }
    if (nextView === 'document_pip') {
      this.openDocumentPip();
      return;
    }
    if (nextView === 'video_pip') {
      this.openVideoPip();
      return;
    }
    this.applyView(nextView, { persist: true, syncServer: true });
  };

  PipOverlayController.prototype.applyView = function (nextView, opts) {
    var persist = !opts || opts.persist !== false;
    var syncServer = Boolean(opts && opts.syncServer);

    if (this.view === 'ghost' && nextView !== 'ghost') {
      this.teardownGhost();
    }
    if (this.view === 'video_pip' && nextView !== 'video_pip') {
      this.teardownVideoPip();
    }

    this.view = nextView;
    if (nextView === 'paper' || nextView === 'ghost') {
      this.lastExpandedView = nextView;
    }
    this.rootEl.setAttribute('data-pip-view', nextView);

    if (nextView === 'paper' || nextView === 'popout') {
      this.ui.win.removeAttribute('hidden');
      this.ui.pill.setAttribute('hidden', '');
      this.ui.detachedNote.setAttribute('hidden', '');
    } else if (nextView === 'collapsed') {
      this.ui.win.setAttribute('hidden', '');
      this.ui.pill.removeAttribute('hidden');
      this.ui.detachedNote.setAttribute('hidden', '');
    } else if (nextView === 'ghost') {
      this.ui.win.setAttribute('hidden', '');
      this.ui.pill.setAttribute('hidden', '');
      this.ui.detachedNote.setAttribute('hidden', '');
      this.mountGhost();
    } else if (nextView === 'document_pip') {
      this.ui.win.setAttribute('hidden', '');
      this.ui.pill.setAttribute('hidden', '');
      this.ui.detachedNote.removeAttribute('hidden');
    } else if (nextView === 'video_pip') {
      this.ui.win.removeAttribute('hidden');
      this.ui.pill.setAttribute('hidden', '');
      this.ui.detachedNote.setAttribute('hidden', '');
    }

    if (persist && !this.config.isPopout && (nextView === 'paper' || nextView === 'ghost' || nextView === 'collapsed')) {
      writeSession({ view: nextView, pos: this.pos, frame: this.frameIndex });
    }
    if (syncServer) {
      this.interact('set_view', { view: nextView });
    }
    this.drawCurrentFrames();
  };

  // ------------------------------------------------------------------ Ghost

  PipOverlayController.prototype.ensureGhostPaths = function () {
    var self = this;
    if (Array.isArray(this.ghostPaths) && this.ghostPaths.length > 0) {
      return Promise.resolve(this.ghostPaths);
    }
    if (this.ghostPathsPromise) {
      return this.ghostPathsPromise;
    }
    if (typeof root.fetch !== 'function') {
      this.ghostPaths = [];
      return Promise.resolve(this.ghostPaths);
    }
    var url = this.config.assetBase + 'rules/packs/ghost.json';
    this.ghostPathsPromise = root.fetch(url, { credentials: 'same-origin' })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (pack) {
        self.ghostPaths = pack && Array.isArray(pack.entries) ? pack.entries : [];
        return self.ghostPaths;
      })
      .catch(function () {
        self.ghostPaths = [];
        return self.ghostPaths;
      });
    return this.ghostPathsPromise;
  };

  PipOverlayController.prototype.ghostPayload = function (includeCallbacks) {
    var self = this;
    var uiCtx = isObject(this.payload && this.payload.ui_context) ? this.payload.ui_context : {};
    var targets = {
      stale: isObject(uiCtx.stale_target) ? uiCtx.stale_target.task_id : null,
      blocked: isObject(uiCtx.blocked_target) ? uiCtx.blocked_target.task_id : null,
      ship: isObject(uiCtx.ship_target) ? uiCtx.ship_target.task_id : null
    };
    var payload = {
      character: this.character,
      facts: this.facts,
      decision: this.decision,
      safeCopy: this.safeCopy,
      reducedMotion: this.reducedMotion,
      targets: targets,
      stale_target: uiCtx.stale_target || null,
      paths: Array.isArray(this.ghostPaths) ? this.ghostPaths : []
    };
    if (includeCallbacks) {
      payload.onInteract = function (action, extra) { self.interact(action, extra); };
      payload.onExit = function () { self.setView('paper'); };
      payload.onSwitchView = function (v) { self.setView(v); };
    }
    return payload;
  };

  PipOverlayController.prototype.mountGhost = function () {
    var self = this;
    this.ghostActive = true;
    var ghost = root.PipGhost;
    if (ghost) {
      this.ensureGhostPaths().then(function () {
        if (!self.ghostActive) { return; }
        var payload = self.ghostPayload(true);
        if (typeof ghost.mount === 'function') {
          ghost.mount(payload);
        } else if (typeof ghost.enable === 'function') {
          ghost.enable(payload);
        } else if (typeof ghost.start === 'function') {
          ghost.start(payload);
        }
      });
      return;
    }

    // Graceful built-in transparent floor perch fallback with 1px Paper halo.
    if (!this.ghostFallbackEl) {
      var wrap = el(this.doc, 'div', { 'class': 'pip-ghost-fallback', 'role': 'region', 'aria-label': 'Pip Ghost mode' });
      var c = el(this.doc, 'canvas', { 'class': 'pip-ghost-canvas', 'width': '84', 'height': '72' });
      var exitBtn = el(this.doc, 'button', { 'type': 'button', 'class': 'pip-tool-btn pip-ghost-exit' }, 'Paper');
      this.on(c, 'click', function () { self.interact('pat'); });
      this.on(exitBtn, 'click', function () { self.setView('paper'); });
      wrap.append(c, exitBtn);
      this.rootEl.append(wrap);
      this.ghostFallbackEl = wrap;
      this.ui.ghostCanvas = c;
    }
    this.ghostFallbackEl.removeAttribute('hidden');
    this.drawGhostFallback();
  };

  PipOverlayController.prototype.updateGhost = function () {
    var ghost = root.PipGhost;
    var payload = this.ghostPayload(false);
    if (ghost && typeof ghost.update === 'function') {
      ghost.update(payload);
    } else if (this.ghostFallbackEl) {
      this.drawGhostFallback();
    }
  };

  PipOverlayController.prototype.teardownGhost = function () {
    this.ghostActive = false;
    var ghost = root.PipGhost;
    if (ghost) {
      if (typeof ghost.unmount === 'function') {
        ghost.unmount();
      } else if (typeof ghost.disable === 'function') {
        ghost.disable();
      } else if (typeof ghost.stop === 'function') {
        ghost.stop();
      }
    }
    if (this.ghostFallbackEl) {
      this.ghostFallbackEl.setAttribute('hidden', '');
    }
  };

  PipOverlayController.prototype.drawGhostFallback = function () {
    var canvas = this.ui.ghostCanvas;
    if (!canvas || typeof canvas.getContext !== 'function') {
      return;
    }
    var ctx = canvas.getContext('2d');
    if (!ctx) {
      return;
    }
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (this.character && root.PipEngine && typeof root.PipEngine.composeFrame === 'function') {
      var stage = typeof this.facts['pet.state.stage'] === 'string' && hasOwn(this.character.stages || {}, this.facts['pet.state.stage'])
        ? this.facts['pet.state.stage']
        : 'sprout';
      var pose = this.decision && hasOwn(this.character.poses || {}, this.decision.pose) ? this.decision.pose : 'idle';
      try {
        var rows = root.PipEngine.composeFrame(this.character, {
          stage: stage,
          pose: pose,
          frame: this.reducedMotion ? 0 : this.frameIndex,
          accessories: Array.isArray(this.decision.accessories) ? this.decision.accessories : [],
          strict: false
        });
        var haloRows = typeof root.PipEngine.halo === 'function' ? root.PipEngine.halo(rows) : rows;
        var scale = Math.max(1, Math.floor(Math.min(canvas.width / haloRows[0].length, canvas.height / haloRows.length)));
        var ox = Math.floor((canvas.width - haloRows[0].length * scale) / 2);
        var oy = Math.max(0, canvas.height - haloRows.length * scale);
        paintBitmap(ctx, haloRows, scale, ox, oy, PAPER_COLOR, INK_COLOR);
      } catch (_err) {}
    }
  };

  // ----------------------------------------------------------------- Popout

  PipOverlayController.prototype.openPopout = function () {
    var url = this.config.endpoints.popout;
    var win = null;
    try {
      win = root.open(url, 'pip-popout', 'popup=yes,width=360,height=320');
    } catch (_err) {
      win = null;
    }
    if (!win || win.closed || typeof win.closed === 'undefined') {
      this.showNotice('Popup blocked by browser.', url, 'Open Pip in tab');
      return false;
    }
    this.popoutWin = win;
    try { win.focus(); } catch (_err) {}
    this.applyView('collapsed', { persist: false, syncServer: true });
    return true;
  };

  // ----------------------------------------------------------- Document PiP

  PipOverlayController.prototype.canDocumentPip = function () {
    return Boolean(root.documentPictureInPicture && typeof root.documentPictureInPicture.requestWindow === 'function');
  };

  PipOverlayController.prototype.openDocumentPip = function () {
    var self = this;
    if (!this.canDocumentPip()) {
      this.showNotice('Document Picture-in-Picture is not supported in this browser.');
      return Promise.resolve(false);
    }
    if (this.docPipWin && !this.docPipWin.closed) {
      try { this.docPipWin.focus(); } catch (_err) {}
      return Promise.resolve(true);
    }

    return root.documentPictureInPicture.requestWindow({ width: 360, height: 320 })
      .then(function (pipWin) {
        self.docPipWin = pipWin;
        var pipDoc = pipWin.document;

        // CSP-safe: copy ONLY <link rel="stylesheet"> tags (never inline <style> or <script>).
        var links = self.doc.querySelectorAll('link[rel="stylesheet"]');
        for (var i = 0; i < links.length; i++) {
          var href = links[i].getAttribute('href');
          if (!href) {
            continue;
          }
          var copy = pipDoc.createElement('link');
          copy.setAttribute('rel', 'stylesheet');
          copy.setAttribute('href', links[i].href || href);
          var media = links[i].getAttribute('media');
          if (media) {
            copy.setAttribute('media', media);
          }
          pipDoc.head.append(copy);
        }

        pipDoc.body.className = 'pip-doc-pip-body';
        var host = pipDoc.createElement('main');
        host.className = 'pip-doc-pip-host';
        host.append(self.ui.body);
        pipDoc.body.append(host);

        self.applyView('document_pip', { persist: false, syncServer: true });

        pipWin.addEventListener('pagehide', function () {
          self.restoreFromDocumentPip();
        }, { once: true });

        return true;
      })
      .catch(function () {
        self.showNotice('Document Picture-in-Picture was blocked; staying in Paper view.');
        self.applyView('paper', { persist: true, syncServer: false });
        return false;
      });
  };

  PipOverlayController.prototype.restoreFromDocumentPip = function () {
    if (this.ui.body && this.ui.win && this.ui.body.parentNode !== this.ui.win) {
      this.ui.win.append(this.ui.body);
    }
    this.docPipWin = null;
    if (!this.destroyed && !this.loggedOut) {
      this.applyView(this.config.isPopout ? 'popout' : 'paper', { persist: true, syncServer: true });
    }
  };

  // -------------------------------------------------------------- Video PiP

  PipOverlayController.prototype.canVideoPip = function () {
    return Boolean(
      this.doc.pictureInPictureEnabled &&
      typeof root.HTMLCanvasElement === 'function' &&
      typeof root.HTMLCanvasElement.prototype.captureStream === 'function'
    );
  };

  PipOverlayController.prototype.openVideoPip = function () {
    var self = this;
    if (!this.canVideoPip()) {
      this.showNotice('Video Picture-in-Picture is not supported in this browser.');
      return Promise.resolve(false);
    }
    this.teardownVideoPip();

    var canvas = el(this.doc, 'canvas', {
      'class': 'pip-video-pip-canvas',
      'width': '320',
      'height': '180',
      'hidden': true
    });
    var video = el(this.doc, 'video', {
      'class': 'pip-video-pip-el',
      'muted': true,
      'playsinline': true,
      'aria-hidden': 'true'
    });
    video.muted = true;
    video.playsInline = true;
    this.rootEl.append(canvas, video);

    this.videoPipCanvas = canvas;
    this.videoPipEl = video;

    var drawRedactedFrame = function () {
      var ctx = canvas.getContext('2d');
      if (!ctx) {
        return;
      }
      var fIdx = self.reducedMotion ? 0 : self.frameIndex;
      if (root.PipRenderer && typeof root.PipRenderer.renderVideoPipFrame === 'function') {
        try {
          root.PipRenderer.renderVideoPipFrame(ctx, {
            width: canvas.width,
            height: canvas.height,
            character: self.character,
            facts: self.facts,
            decision: self.decision,
            frame: fIdx,
            safeCopy: true
          });
          return;
        } catch (_err) {}
      }
      renderVideoPipFallback(ctx, canvas.width, canvas.height, self.character, self.facts, self.decision, fIdx);
    };

    drawRedactedFrame();

    var stream;
    try {
      stream = canvas.captureStream(6);
    } catch (_err) {
      this.teardownVideoPip();
      this.showNotice('Video PiP stream could not start; staying in Paper view.');
      return Promise.resolve(false);
    }

    this.videoPipStream = stream;
    video.srcObject = stream;

    this.videoPipTimer = root.setInterval(drawRedactedFrame, Math.round(1000 / 6));

    video.addEventListener('leavepictureinpicture', function () {
      self.teardownVideoPip();
      if (!self.destroyed && !self.loggedOut) {
        self.applyView(self.config.isPopout ? 'popout' : 'paper', { persist: true, syncServer: true });
      }
    }, { once: true });

    var playPromise = video.play();
    return Promise.resolve(playPromise)
      .then(function () {
        if (typeof video.requestPictureInPicture !== 'function') {
          throw new Error('requestPictureInPicture unavailable');
        }
        return video.requestPictureInPicture();
      })
      .then(function () {
        self.applyView('video_pip', { persist: false, syncServer: true });
        return true;
      })
      .catch(function () {
        self.teardownVideoPip();
        self.showNotice('Video Picture-in-Picture was denied; staying in Paper view.');
        self.applyView(self.config.isPopout ? 'popout' : 'paper', { persist: true, syncServer: false });
        return false;
      });
  };

  PipOverlayController.prototype.teardownVideoPip = function () {
    if (this.videoPipTimer) {
      root.clearInterval(this.videoPipTimer);
      this.videoPipTimer = null;
    }
    if (this.videoPipStream) {
      try {
        var tracks = this.videoPipStream.getTracks();
        for (var i = 0; i < tracks.length; i++) {
          tracks[i].stop();
        }
      } catch (_err) {}
      this.videoPipStream = null;
    }
    if (this.videoPipEl) {
      try {
        if (this.doc.pictureInPictureElement === this.videoPipEl && typeof this.doc.exitPictureInPicture === 'function') {
          this.doc.exitPictureInPicture().catch(function () {});
        }
      } catch (_err) {}
      try { this.videoPipEl.srcObject = null; } catch (_err) {}
      if (this.videoPipEl.parentNode) {
        this.videoPipEl.parentNode.removeChild(this.videoPipEl);
      }
      this.videoPipEl = null;
    }
    if (this.videoPipCanvas) {
      if (this.videoPipCanvas.parentNode) {
        this.videoPipCanvas.parentNode.removeChild(this.videoPipCanvas);
      }
      this.videoPipCanvas = null;
    }
  };

  PipOverlayController.prototype.closeAllPipAndRestore = function () {
    if (this.docPipWin && !this.docPipWin.closed) {
      try { this.docPipWin.close(); } catch (_err) {}
      this.restoreFromDocumentPip();
    }
    this.teardownVideoPip();
    this.applyView(this.config.isPopout ? 'popout' : 'paper', { persist: true, syncServer: true });
  };

  // ------------------------------------------------------------- Animation

  PipOverlayController.prototype.startAnimationLoop = function () {
    var self = this;
    if (this.rafId && typeof root.cancelAnimationFrame === 'function') {
      root.cancelAnimationFrame(this.rafId);
    }
    this.rafId = null;
    if (this.reducedMotion) {
      // One still frame. State changes redraw it, so no clock has to run.
      this.drawCurrentFrames();
      return;
    }
    var step = function (ts) {
      if (self.destroyed || self.reducedMotion) {
        return;
      }
      var interval = (self.character && typeof self.character.frame_ms === 'number') ? self.character.frame_ms : FRAME_DEFAULT_MS;
      if (!self.lastFrameAt || (ts - self.lastFrameAt) >= interval) {
        self.lastFrameAt = ts;
        self.frameIndex = (self.frameIndex + 1) % 256;
        self.tick += 1;
        self.followPointer();
        self.drawCurrentFrames();
      }
      if (typeof root.requestAnimationFrame === 'function') {
        self.rafId = root.requestAnimationFrame(step);
      }
    };
    if (typeof root.requestAnimationFrame === 'function') {
      this.rafId = root.requestAnimationFrame(step);
    }
  };

  // Eyes ease toward the pointer, a part of the way each tick.
  PipOverlayController.prototype.followPointer = function () {
    var canvas = this.ui.canvas;
    if (!this.glassTimer || !this.pointer || !canvas || canvas.ownerDocument !== this.doc) {
      return;
    }
    var box = canvas.getBoundingClientRect();
    var aim = {
      x: clamp((this.pointer.x - box.left - box.width / 2) / Math.max(1, box.width), -1, 1),
      y: clamp((this.pointer.y - box.top - box.height * 0.4) / Math.max(1, box.height), -1, 1)
    };
    var from = this.gaze || { x: 0, y: 0 };
    this.gaze = { x: from.x + (aim.x - from.x) * 0.4, y: from.y + (aim.y - from.y) * 0.4 };
  };

  PipOverlayController.prototype.drawCurrentFrames = function () {
    var fIdx = this.reducedMotion ? 0 : this.frameIndex;
    var renderer = root.PipRenderer;

    // Habitat canvas.
    if (this.ui.canvas && (this.view === 'paper' || this.view === 'popout' || this.view === 'document_pip' || this.view === 'video_pip')) {
      if (renderer && typeof renderer.renderHabitat === 'function') {
        try {
          var cues = roomCues({
            tick: this.tick, now: Date.now(), lastInputAt: this.lastInputAt, view: this.view,
            arrivedTick: this.arrivedTick, backTick: this.backTick,
            glassFrom: this.glassTimer ? this.glassFrom : null, glassUntil: this.glassTimer ? this.glassUntil : null
          });
          var rendered = renderer.renderHabitat(this.ui.canvas, {
            tick: this.tick,
            minute: new Date().getMinutes(),
            idle: cues.idle,
            arrived: cues.arrived,
            back: cues.back,
            glassAge: cues.glassAge,
            glassLeft: cues.glassLeft,
            gaze: this.gaze,
            character: this.character,
            facts: this.facts,
            decision: this.decision,
            frame: fIdx,
            safeCopy: this.safeCopy,
            room: !this.safeCopy && this.payload && this.payload.ui_context && this.payload.ui_context.room,
            atGlass: Boolean(this.glassTimer),
            reducedMotion: this.reducedMotion
          });
          var room = rendered.model.room;
          var label = 'Pat Pip';
          if (room && room.curtain) label += '. Curtains closed.';
          else if (room) {
            label += room.atGlass ? '. Paws against the glass.' : '. ' + room.identity.furniture + ', ' + room.load + ' room.';
            label += ' ' + (room.night ? 'Night' : 'Day') + (room.weather === 'local' ? '.' : ', ' + room.weather + '.');
            if (room.visitors != null) label += ' Active visitors here: ' + room.visitors + '.';
            if (room.away != null) label += ' Active visitors elsewhere: ' + room.away + '.';
            if (room.status) label += ' Site status: ' + room.status + '.';
            if (room.awayDown) label += ' A site on another board is down.';
          }
          if (this.ui.canvas.getAttribute('aria-label') !== label) {
            this.ui.canvas.setAttribute('aria-label', label);
            this.ui.canvas.title = label;
          }
        } catch (_err) {
          renderHabitatFallback(this.ui.canvas, this.character, this.facts, this.decision, fIdx);
        }
      } else if (renderer && typeof renderer.render === 'function') {
        try {
          renderer.render(this.ui.canvas, this.character, this.facts, this.decision, fIdx);
        } catch (_err) {
          renderHabitatFallback(this.ui.canvas, this.character, this.facts, this.decision, fIdx);
        }
      } else {
        renderHabitatFallback(this.ui.canvas, this.character, this.facts, this.decision, fIdx);
      }
    }

    // Collapsed mini-icon.
    if (this.ui.pillCanvas && this.view === 'collapsed') {
      var miniState = miniIconStateFor(this.decision, this.facts);
      if (renderer && typeof renderer.renderMiniIcon === 'function') {
        try {
          renderer.renderMiniIcon(this.ui.pillCanvas, this.character, miniState);
        } catch (_err) {
          renderMiniIconFallback(this.ui.pillCanvas, this.character, miniState);
        }
      } else {
        renderMiniIconFallback(this.ui.pillCanvas, this.character, miniState);
      }
    }

    if (this.ghostActive && this.ghostFallbackEl && !this.ghostFallbackEl.hasAttribute('hidden')) {
      this.drawGhostFallback();
    }
  };

  PipOverlayController.prototype.syncHeaderStatus = function () {
    var btns = this.doc.querySelectorAll('.pip-header-status');
    if (!btns || btns.length === 0) {
      return;
    }
    var mood = (this.decision && this.decision.mode) || 'idle';
    var streak = typeof this.facts['pet.streak_days'] === 'number' ? Math.max(0, Math.floor(this.facts['pet.streak_days'])) : 0;
    var bosunAlert = Boolean(this.facts['bosun.enabled'] && this.facts['bosun.healthy'] && (this.facts['bosun.open_findings'] || 0) > 0 && (this.facts['bosun.oldest_overdue_days'] || 0) > 0);
    var miniState = miniIconStateFor(this.decision, this.facts);
    var label = streak > 0
      ? ('Pip (' + mood + ', ' + streak + '-day streak) — toggle companion')
      : ('Pip (' + mood + ') — toggle companion');

    for (var i = 0; i < btns.length; i++) {
      var btn = btns[i];
      btn.setAttribute('data-pip-mood', mood);
      btn.setAttribute('data-pip-streak', String(streak));
      btn.setAttribute('aria-label', label);
      btn.setAttribute('title', label);
      btn.classList.toggle('pip-header-status--alert', bosunAlert);

      var streakEl = btn.querySelector('.pip-header-status-streak');
      if (streakEl) {
        streakEl.textContent = streak > 0 ? String(streak) : '';
      }
      var iconCanvas = btn.querySelector('.pip-header-status-icon');
      if (iconCanvas) {
        if (root.PipRenderer && typeof root.PipRenderer.renderMiniIcon === 'function') {
          try {
            root.PipRenderer.renderMiniIcon(iconCanvas, this.character, miniState);
          } catch (_err) {
            renderMiniIconFallback(iconCanvas, this.character, miniState);
          }
        } else {
          renderMiniIconFallback(iconCanvas, this.character, miniState);
        }
      }
    }
  };

  PipOverlayController.prototype.destroy = function () {
    this.destroyed = true;
    if (this.glassTimer) root.clearTimeout(this.glassTimer);
    this.stopPolling();
    if (this.rafId && typeof root.cancelAnimationFrame === 'function') {
      root.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.lagTimer) {
      root.clearInterval(this.lagTimer);
      this.lagTimer = null;
    }
    if (this.noticeTimer) {
      root.clearTimeout(this.noticeTimer);
      this.noticeTimer = null;
    }
    if (this.pressureObserver && typeof this.pressureObserver.disconnect === 'function') {
      try { this.pressureObserver.disconnect(); } catch (_err) {}
    }
    this.teardownGhost();
    this.teardownVideoPip();
    if (this.docPipWin && !this.docPipWin.closed) {
      try { this.docPipWin.close(); } catch (_err) {}
    }
    if (this.bus && typeof this.bus.close === 'function') {
      try { this.bus.close(); } catch (_err) {}
    }
    if (typeof this.leaderRelease === 'function') {
      this.leaderRelease();
      this.leaderRelease = null;
    }
    for (var i = 0; i < this.boundHandlers.length; i++) {
      var h = this.boundHandlers[i];
      if (h[0] && typeof h[0].removeEventListener === 'function') {
        h[0].removeEventListener(h[1], h[2], h[3]);
      }
    }
    this.boundHandlers = [];
    if (activeInstance === this) {
      activeInstance = null;
    }
  };

  function mount(rootEl, configOverride) {
    if (!rootEl) {
      return null;
    }
    if (activeInstance) {
      activeInstance.destroy();
    }
    var rawAttr = safeJsonParse(rootEl.getAttribute('data-pip-config'), {});
    var merged = isObject(configOverride) ? Object.assign({}, rawAttr, configOverride) : rawAttr;
    var config = normalizeConfig(merged);
    var instance = new PipOverlayController(rootEl, config);
    activeInstance = instance;
    instance.init();
    return instance;
  }

  function autoMount() {
    if (!root || !root.document) {
      return;
    }
    var elRoot = root.document.querySelector('#pip-root[data-pip-config]');
    if (elRoot) {
      mount(elRoot);
    }
  }

  if (root && root.document) {
    if (root.document.readyState === 'loading') {
      root.document.addEventListener('DOMContentLoaded', autoMount);
    } else {
      autoMount();
    }
  }

  return {
    VALID_VIEWS: VALID_VIEWS,
    mount: mount,
    getInstance: function () { return activeInstance; },
    normalizeConfig: normalizeConfig,
    Controller: PipOverlayController,
    isSafeCopy: isSafeCopy,
    speechNodes: speechNodes,
    usableCtas: usableCtas,
    roomCues: roomCues,
    visitorsRose: visitorsRose,
    miniIconStateFor: miniIconStateFor
  };
}));
