/*!
 * Pip Studio — Live 243-parameter inspector, interactive scenario simulator,
 * JSON rule override editor, multi-character switcher, and PiP launcher.
 *
 * Buildless vanilla JS UMD (window.PipStudio + module.exports).
 * Strict CSP: zero eval, zero Function, zero innerHTML.
 */
(function (root, factory) {
  'use strict';
  var api = factory(root);
  if (typeof module === 'object' && module !== null && typeof module.exports === 'object') {
    module.exports = api;
  }
  if (root) {
    root.PipStudio = api;
  }
}(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  var NAMESPACES = [
    'all',
    'board.global',
    'board.current',
    'momentum',
    'streak',
    'bosun',
    'agents',
    'deps',
    'veil',
    'timeblock',
    'weather',
    'cadence',
    'pet.*',
    'client',
    'host',
    'time'
  ];

  var PAPER_COLOR = '#ECE6D8';
  var INK_COLOR = '#1B1A17';
  var activeStudio = null;

  var SESSION_CHECK_MS = 15000;

  function hasOwn(obj, key) {
    return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
  }

  function isObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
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

  function namespaceOf(paramKey) {
    if (paramKey.indexOf('board.global.') === 0) { return 'board.global'; }
    if (paramKey.indexOf('board.current.') === 0) { return 'board.current'; }
    if (paramKey.indexOf('pet.') === 0) { return 'pet.*'; }
    var dot = paramKey.indexOf('.');
    return dot > 0 ? paramKey.slice(0, dot) : paramKey;
  }

  function formatValue(val) {
    if (val === null || val === undefined) {
      return 'null';
    }
    if (typeof val === 'boolean') {
      return val ? 'true' : 'false';
    }
    if (typeof val === 'number') {
      return Number.isInteger(val) ? String(val) : String(Math.round(val * 10000) / 10000);
    }
    return String(val);
  }

  function formatRange(param) {
    if (!param || !Array.isArray(param.range)) {
      return '';
    }
    if (param.type === 'enum') {
      return param.range.join(' | ');
    }
    if (param.type === 'bool') {
      return 'false | true';
    }
    return '[' + param.range[0] + ', ' + param.range[1] + ']';
  }

  function paintCanvas(canvas, character, facts, decision, frameIndex, safeCopy) {
    if (!canvas || typeof canvas.getContext !== 'function') {
      return;
    }
    if (root.PipRenderer && typeof root.PipRenderer.renderHabitat === 'function') {
      try {
        root.PipRenderer.renderHabitat(canvas, {
          character: character,
          facts: facts,
          decision: decision,
          frame: frameIndex,
          safeCopy: safeCopy,
          reducedMotion: false
        });
        return;
      } catch (_err) {}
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
    ctx.fillStyle = ink;
    ctx.fillRect(8, h - 14, w - 16, 2);

    if (character && root.PipEngine && typeof root.PipEngine.composeFrame === 'function') {
      var stage = typeof facts['pet.state.stage'] === 'string' && hasOwn(character.stages || {}, facts['pet.state.stage'])
        ? facts['pet.state.stage']
        : 'sprout';
      var pose = decision && typeof decision.pose === 'string' && hasOwn(character.poses || {}, decision.pose)
        ? decision.pose
        : 'idle';
      try {
        var rows = root.PipEngine.composeFrame(character, {
          stage: stage,
          pose: pose,
          frame: frameIndex,
          accessories: Array.isArray(decision && decision.accessories) ? decision.accessories : [],
          strict: false
        });
        var scale = Math.max(1, Math.floor(Math.min((w - 24) / rows[0].length, (h - 24) / rows.length)));
        var ox = Math.floor((w - rows[0].length * scale) / 2);
        var oy = Math.max(4, h - 14 - rows.length * scale);
        for (var y = 0; y < rows.length; y++) {
          for (var x = 0; x < rows[y].length; x++) {
            var ch = rows[y].charAt(x);
            if (ch === '#') {
              ctx.fillStyle = ink;
              ctx.fillRect(ox + x * scale, oy + y * scale, scale, scale);
            } else if (ch === 'o') {
              ctx.fillStyle = paper;
              ctx.fillRect(ox + x * scale, oy + y * scale, scale, scale);
            }
          }
        }
      } catch (_err) {}
    }
  }

  function PipStudioController(rootEl, config, characters) {
    this.rootEl = rootEl;
    this.doc = rootEl.ownerDocument || root.document;
    this.config = config;
    this.characters = Array.isArray(characters) ? characters : [];

    this.baseRules = null;
    this.packs = {};
    this.rules = null;
    this.character = null;

    this.livePayload = isObject(config.initial_state) ? config.initial_state : {};
    this.liveFacts = isObject(this.livePayload.facts) ? this.livePayload.facts : {};
    this.liveDecision = isObject(this.livePayload.decision) ? this.livePayload.decision : { mode: 'idle', action: 'idle_groom', pose: 'idle', template_key: 'pet.idle_groom', accessories: [] };
    this.liveTrace = isObject(this.livePayload.trace) ? this.livePayload.trace : null;
    this.safeCopy = hasOwn(this.livePayload, 'safe_copy') ? (this.livePayload.safe_copy !== false) : (config.safe_copy !== false);

    // Inspector state.
    this.activeNamespace = 'all';
    this.searchTerm = '';
    this.changedOnly = false;

    // Simulator state.
    this.simState = null;
    this.simFacts = {};
    this.simEvents = [];
    this.simEventSeq = 1;
    this.simDecision = null;
    this.simTrace = null;
    this.simFrame = 0;
    this.liveFrame = 0;
    this.animTimer = null;

    this.bus = null;
    this.loggedOut = false;
    this.sessionTimer = null;
    this.boundHandlers = [];
    this.els = {};
  }

  PipStudioController.prototype.init = function () {
    this.cacheDom();
    this.bindControls();
    this.initBus();
    this.watchSession();
    this.loadAssets();
    this.startAnim();
  };

  PipStudioController.prototype.cacheDom = function () {
    var r = this.rootEl;
    this.els = {
      notice: r.querySelector('[data-studio-notice]'),
      stageBadge: r.querySelector('[data-studio-stage]'),
      levelBadge: r.querySelector('[data-studio-level]'),
      modeBadge: r.querySelector('[data-studio-mode]'),
      liveCanvas: r.querySelector('#pip-studio-canvas'),
      liveSpeech: r.querySelector('[data-studio-speech]'),
      liveExplain: r.querySelector('[data-studio-explain]'),
      charSelect: r.querySelector('[data-pip-character-select]'),

      // Simulator.
      simScenario: r.querySelector('[data-sim-scenario]'),
      simDt: r.querySelector('[data-sim-dt]'),
      simSeed: r.querySelector('[data-sim-seed]'),
      simStepBtn: r.querySelector('[data-sim-step]'),
      simResetBtn: r.querySelector('[data-sim-reset]'),
      simCanvas: r.querySelector('#pip-sim-canvas'),
      simCopy: r.querySelector('[data-sim-copy]'),
      simExplain: r.querySelector('[data-sim-explain]'),
      simMeta: r.querySelector('[data-sim-meta]'),
      simParamPicker: r.querySelector('[data-sim-param-picker]'),
      simParamAdd: r.querySelector('[data-sim-param-add]'),
      simSliders: r.querySelector('[data-sim-sliders]'),
      simModes: r.querySelector('[data-sim-modes]'),
      simActions: r.querySelector('[data-sim-actions]'),

      // Inspector.
      nsTabs: r.querySelector('[data-inspector-namespaces]'),
      searchInput: r.querySelector('[data-inspector-search]'),
      changedCheckbox: r.querySelector('[data-inspector-changed]'),
      inspectorCount: r.querySelector('[data-inspector-count]'),
      inspectorBody: r.querySelector('[data-inspector-body]'),

      // Rule Override Editor.
      rulesTextarea: r.querySelector('[data-rules-textarea]'),
      rulesValidate: r.querySelector('[data-rules-validate]'),
      rulesSave: r.querySelector('[data-rules-save]'),
      rulesReset: r.querySelector('[data-rules-reset]'),
      rulesStatus: r.querySelector('[data-rules-status]')
    };
  };

  PipStudioController.prototype.showNotice = function (msg) {
    if (!this.els.notice) {
      return;
    }
    this.els.notice.textContent = msg;
    this.els.notice.removeAttribute('hidden');
  };

  /** The overlay's channel: one per installation and user. Keep in step with channelFor() in pip-overlay.js. */
  function channelFor(c) {
    return (typeof c.channel === 'string' && c.channel ? c.channel : 'pip:bus')
      + ':' + (typeof c.asset_base === 'string' ? c.asset_base : '') + ':' + Number(c.user_id || c.userId || 0);
  }

  PipStudioController.prototype.initBus = function () {
    var self = this;
    var channelName = channelFor(this.config || {});
    if (typeof root.BroadcastChannel === 'function') {
      try {
        this.bus = new root.BroadcastChannel(channelName);
        this.bus.onmessage = function (ev) {
          self.handleBusMessage(ev.data);
        };
      } catch (_err) {
        this.bus = null;
      }
    }
    if (!this.bus) {
      // The overlay falls back to storage events too.
      this.on(root, 'storage', function (ev) {
        if (ev.key === channelName + ':msg' && ev.newValue) {
          self.handleBusMessage(safeJsonParse(ev.newValue, null));
        }
      });
    }
  };

  PipStudioController.prototype.on = function (target, type, fn) {
    if (target && typeof target.addEventListener === 'function') {
      target.addEventListener(type, fn);
      this.boundHandlers.push([target, type, fn]);
    }
  };

  /** No overlay runs on this page, so it asks the server itself; a refusal signs the page out. */
  PipStudioController.prototype.watchSession = function () {
    var self = this;
    var check = function () {
      if (self.doc.visibilityState === 'visible') {
        self.refreshLiveState();
      }
    };
    this.on(root, 'focus', check);
    this.on(root, 'pageshow', function (ev) {
      if (ev.persisted) { check(); }
    });
    this.on(this.doc, 'visibilitychange', check);
    this.sessionTimer = root.setInterval(check, SESSION_CHECK_MS);
  };

  PipStudioController.prototype.handleBusMessage = function (msg) {
    if (this.loggedOut || !isObject(msg)) {
      return;
    }
    if (msg.type === 'logout') {
      this.handleLogout();
    } else if (msg.type === 'state_revision' || msg.type === 'invalidate') {
      this.refreshLiveState();
    }
  };

  /** Final for this page, like the overlay's: nothing it showed or was still waiting for may stay readable. */
  PipStudioController.prototype.handleLogout = function () {
    if (this.loggedOut) {
      return;
    }
    this.loggedOut = true;
    this.config.initial_state = null;
    this.livePayload = {};
    this.liveFacts = {};
    this.liveDecision = {};
    this.liveTrace = null;
    this.simFacts = {};
    this.simState = this.simDecision = this.simTrace = null;
    this.safeCopy = true;
    this.destroy();
    this.rootEl.removeAttribute('data-pip-studio');
    var note = this.doc.createElement('p');
    note.textContent = 'You are signed out. Sign in and reload to open Pip Studio.';
    this.rootEl.replaceChildren(note);
    this.doc.querySelectorAll('.pip-header-status').forEach(function (badge) { badge.remove(); });
  };

  /** True when the server no longer knows this viewer; the page is cleared and other tabs are told. */
  PipStudioController.prototype.refused = function (res) {
    if (res.status !== 401 && res.status !== 403) {
      return false;
    }
    if (!this.loggedOut) {
      this.broadcast({ type: 'logout' });
      this.handleLogout();
    }
    return true;
  };

  PipStudioController.prototype.broadcast = function (msg) {
    if (this.bus) {
      try { this.bus.postMessage(msg); return; } catch (_err) {}
    }
    try {
      if (root.localStorage) {
        root.localStorage.setItem(channelFor(this.config || {}) + ':msg', JSON.stringify(Object.assign({ at: Date.now() }, msg)));
      }
    } catch (_err) {}
  };

  PipStudioController.prototype.bindControls = function () {
    var self = this;
    var r = this.rootEl;

    // Popout / Document PiP / Video PiP launchers.
    var launchBtns = r.querySelectorAll('[data-pip-launch]');
    for (var i = 0; i < launchBtns.length; i++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          var mode = btn.getAttribute('data-pip-launch');
          self.launchSurface(mode);
        });
      }(launchBtns[i]));
    }

    // Live care interaction buttons.
    var careBtns = r.querySelectorAll('[data-studio-interact]');
    for (var j = 0; j < careBtns.length; j++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          var action = btn.getAttribute('data-studio-interact');
          self.sendInteract(action);
        });
      }(careBtns[j]));
    }

    // Bosun watch snooze / dismiss buttons.
    var bosunBtns = r.querySelectorAll('[data-bosun-action]');
    for (var b = 0; b < bosunBtns.length; b++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          var kind = btn.getAttribute('data-bosun-action');
          self.sendBosun(kind);
        });
      }(bosunBtns[b]));
    }

    // Character switcher.
    if (this.els.charSelect) {
      this.els.charSelect.addEventListener('change', function () {
        self.selectCharacter(self.els.charSelect.value);
      });
    }

    // Simulator controls.
    if (this.els.simScenario) {
      this.els.simScenario.addEventListener('change', function () {
        self.loadScenario(self.els.simScenario.value);
      });
    }
    if (this.els.simStepBtn) {
      this.els.simStepBtn.addEventListener('click', function () {
        self.runSimulationTick(false);
      });
    }
    if (this.els.simResetBtn) {
      this.els.simResetBtn.addEventListener('click', function () {
        self.simState = null;
        self.simEvents = [];
        self.runSimulationTick(true);
      });
    }
    var eventBtns = r.querySelectorAll('[data-sim-event]');
    for (var e = 0; e < eventBtns.length; e++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          var thought = btn.getAttribute('data-sim-event');
          self.simEvents.push({ seq: self.simEventSeq++, thought: thought });
          self.runSimulationTick(false);
        });
      }(eventBtns[e]));
    }
    if (this.els.simParamAdd && this.els.simParamPicker) {
      this.els.simParamAdd.addEventListener('click', function () {
        var key = self.els.simParamPicker.value;
        if (key && self.rules && hasOwn(self.rules.parameters, key)) {
          if (!hasOwn(self.simFacts, key)) {
            var p = self.rules.parameters[key];
            self.simFacts[key] = p.default !== null ? p.default : (p.type === 'bool' ? true : (p.type === 'enum' ? p.range[0] : p.range[0]));
          }
          self.renderSimSliders();
          self.runSimulationTick(true);
        }
      });
    }

    // Inspector filters.
    if (this.els.searchInput) {
      this.els.searchInput.addEventListener('input', function () {
        self.searchTerm = self.els.searchInput.value.trim().toLowerCase();
        self.renderInspectorTable();
      });
    }
    if (this.els.changedCheckbox) {
      this.els.changedCheckbox.addEventListener('change', function () {
        self.changedOnly = Boolean(self.els.changedCheckbox.checked);
        self.renderInspectorTable();
      });
    }

    // Rule override editor.
    if (this.els.rulesValidate) {
      this.els.rulesValidate.addEventListener('click', function () {
        self.validateOverrideEditor();
      });
    }
    if (this.els.rulesSave) {
      this.els.rulesSave.addEventListener('click', function () {
        self.saveRuleOverrides();
      });
    }
    if (this.els.rulesReset) {
      this.els.rulesReset.addEventListener('click', function () {
        self.resetRuleOverrides();
      });
    }
  };

  PipStudioController.prototype.launchSurface = function (mode) {
    var overlay = root.PipOverlay && typeof root.PipOverlay.getInstance === 'function'
      ? root.PipOverlay.getInstance()
      : null;

    if (overlay) {
      if (mode === 'popout') { overlay.openPopout(); return; }
      if (mode === 'document_pip') { overlay.openDocumentPip(); return; }
      if (mode === 'video_pip') { overlay.openVideoPip(); return; }
    }

    if (mode === 'popout') {
      var url = this.config.endpoints && this.config.endpoints.popout;
      if (!url) { return; }
      var win = root.open(url, 'pip-popout', 'popup=yes,width=360,height=320');
      if (!win || win.closed || typeof win.closed === 'undefined') {
        this.showNotice('Popup blocked by browser. Allow popups for this site or open Pip Popout in a new tab.');
      }
      return;
    }

    this.showNotice('Open the floating Pip overlay on this page to launch ' + mode + '.');
  };

  PipStudioController.prototype.postJson = function (url, payload) {
    var self = this;
    if (this.loggedOut) {
      return Promise.reject(new Error('signed out'));
    }
    var body = Object.assign({ csrf_token: String(this.config.csrf_token || '') }, payload || {});
    return root.fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'Accept': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        'X-CSRF-Token': String(this.config.csrf_token || '')
      },
      body: JSON.stringify(body)
    }).then(function (res) {
      if (self.refused(res)) {
        throw new Error('signed out');
      }
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var code = (data && data.error && (data.error.code || data.error.message)) || (data && (data.error || data.message)) || ('HTTP ' + res.status);
          throw new Error(String(code));
        }
        return data;
      });
    });
  };

  PipStudioController.prototype.sendInteract = function (action, extra) {
    var self = this;
    var mappedAction = action === 'character' ? 'set_character' : (action === 'view' ? 'set_view' : action);
    var fields = Object.assign({ action: mappedAction }, extra || {});
    if (mappedAction === 'set_character' && fields.character && !fields.character_id) {
      fields.character_id = fields.character;
      delete fields.character;
    }
    return this.postJson(this.config.endpoints.interact, fields)
      .then(function (data) {
        if (isObject(data) && typeof data.csrf_token === 'string') {
          self.config.csrf_token = data.csrf_token;
        }
        self.broadcast({ type: 'invalidate', force: true });
        return self.refreshLiveState();
      })
      .catch(function (err) {
        self.showNotice('Action failed: ' + err.message);
      });
  };

  PipStudioController.prototype.sendBosun = function (kind) {
    var self = this;
    var url = kind === 'dismiss' ? this.config.endpoints.bosun_dismiss : this.config.endpoints.bosun_snooze;
    var uiCtx = isObject(this.livePayload && this.livePayload.ui_context) ? this.livePayload.ui_context : {};
    var findingId = (isObject(uiCtx.bosun_top_finding) ? uiCtx.bosun_top_finding.finding_id : null)
      || uiCtx.bosun_finding_id
      || (isObject(uiCtx.bosun_finding) ? uiCtx.bosun_finding.id : null);
    var payload = findingId ? { finding_id: Number(findingId) } : {};
    return this.postJson(url, payload)
      .then(function () {
        self.broadcast({ type: 'invalidate', force: true });
        self.showNotice(kind === 'dismiss' ? 'Bosun alert dismissed.' : 'Bosun watch snoozed.');
        return self.refreshLiveState();
      })
      .catch(function (err) {
        self.showNotice('Bosun action failed: ' + err.message);
      });
  };

  PipStudioController.prototype.refreshLiveState = function () {
    var self = this;
    if (this.loggedOut || !this.config.endpoints || !this.config.endpoints.state || typeof root.fetch !== 'function') {
      return Promise.resolve();
    }
    var seq = this.liveSeq = (this.liveSeq || 0) + 1;
    return root.fetch(this.config.endpoints.state, {
      credentials: 'same-origin',
      headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }
    })
      .then(function (res) { return !self.refused(res) && res.ok ? res.json() : null; })
      .then(function (data) {
        if (self.loggedOut || !isObject(data) || seq !== self.liveSeq) {
          return;
        }
        self.livePayload = data;
        self.liveFacts = isObject(data.facts && data.facts.values)
          ? data.facts.values
          : (isObject(data.facts) ? data.facts : (isObject(data.snapshot) ? data.snapshot : self.liveFacts));
        if (isObject(data.decision)) {
          self.liveDecision = data.decision;
        }
        if (isObject(data.trace)) {
          self.liveTrace = data.trace;
        }
        if (hasOwn(data, 'safe_copy')) {
          self.safeCopy = data.safe_copy !== false;
        } else if (hasOwn(self.liveFacts, 'veil.active')) {
          self.safeCopy = self.liveFacts['veil.active'] !== false;
        }
        self.renderLivePanel();
        self.renderInspectorTable();
      })
      .catch(function () {});
  };

  PipStudioController.prototype.loadAssets = function () {
    var self = this;
    var fetchJson = function (url) {
      if (!url) { return Promise.resolve(null); }
      return root.fetch(url, { credentials: 'same-origin' })
        .then(function (res) { return res.ok ? res.json() : null; })
        .catch(function () { return null; });
    };

    var packUrls = isObject(this.config.pack_urls) ? this.config.pack_urls : {};
    var activeCharId = this.config.character || 'pip';
    var charEntry = this.findCharacterMeta(activeCharId);
    var charUrl = (charEntry && charEntry.url) || (this.config.asset_base + 'characters/' + encodeURIComponent(activeCharId) + '.json');

    Promise.all([
      fetchJson(this.config.rules_url),
      fetchJson(packUrls.scenarios),
      fetchJson(packUrls.thoughts),
      fetchJson(packUrls.drones),
      fetchJson(packUrls.ghost),
      fetchJson(charUrl)
    ]).then(function (results) {
      self.baseRules = results[0];
      var packs = {};
      if (results[1]) { packs.scenarios = results[1]; }
      if (results[2]) { packs.thoughts = results[2]; }
      if (results[3]) { packs.drones = results[3]; }
      if (results[4]) { packs.ghost = results[4]; }
      self.packs = packs;

      if (self.baseRules && root.PipEngine && typeof root.PipEngine.validateAndAssembleRules === 'function') {
        try {
          self.rules = root.PipEngine.validateAndAssembleRules(self.baseRules, packs, {
            onReject: function () {}
          });
        } catch (err) {
          self.showNotice('Rules assembly error: ' + err.message);
        }
      }

      if (isObject(results[5])) {
        self.character = results[5];
      }

      self.buildInspectorNamespaces();
      self.renderInspectorTable();
      self.populateScenarios();
      self.populateParamPicker();
      self.renderLivePanel();
      if (self.rules && self.rules.scenarios.length > 0) {
        self.loadScenario(self.rules.scenarios[0].id);
      }
      self.refreshLiveState();
    });
  };

  PipStudioController.prototype.findCharacterMeta = function (id) {
    for (var i = 0; i < this.characters.length; i++) {
      if (this.characters[i] && this.characters[i].id === id) {
        return this.characters[i];
      }
    }
    return null;
  };

  PipStudioController.prototype.selectCharacter = function (charId) {
    var self = this;
    var meta = this.findCharacterMeta(charId);
    var url = (meta && meta.url) || (this.config.asset_base + 'characters/' + encodeURIComponent(charId) + '.json');

    root.fetch(url, { credentials: 'same-origin' })
      .then(function (res) {
        if (!res.ok) { throw new Error('Character pack not found'); }
        return res.json();
      })
      .then(function (pack) {
        if (self.rules && root.PipEngine && typeof root.PipEngine.validateCharacter === 'function') {
          root.PipEngine.validateCharacter(pack, self.rules);
        }
        self.character = pack;
        self.config.character = charId;
        self.renderLivePanel();
        self.renderSimCanvas();
        return self.sendInteract('set_character', { character_id: charId }).then(function () {
          self.broadcast({ type: 'character_changed', character: charId, url: url });
          self.showNotice('Switched character to ' + (pack.name || charId) + '.');
        });
      })
      .catch(function (err) {
        self.showNotice('Invalid character pack: ' + err.message);
      });
  };

  PipStudioController.prototype.renderLivePanel = function () {
    var facts = this.liveFacts;
    var decision = this.liveDecision;
    var safeCopy = this.safeCopy;

    if (this.els.stageBadge && typeof facts['pet.state.stage'] === 'string') {
      this.els.stageBadge.textContent = facts['pet.state.stage'];
    }
    if (this.els.levelBadge && typeof facts['pet.level'] === 'number') {
      this.els.levelBadge.textContent = 'Lv ' + facts['pet.level'];
    }
    if (this.els.modeBadge && decision && decision.mode) {
      this.els.modeBadge.textContent = decision.mode;
    }

    if (this.els.liveSpeech && root.PipCopy) {
      var vars = !safeCopy && isObject(this.livePayload.copy_vars) ? this.livePayload.copy_vars : {};
      this.els.liveSpeech.textContent = root.PipCopy.renderCopy(decision.template_key || 'pet.idle_groom', safeCopy, vars);
    }
    if (this.els.liveExplain && root.PipCopy) {
      this.els.liveExplain.textContent = root.PipCopy.explainTrace(this.liveTrace || {}, decision, safeCopy);
    }

    paintCanvas(this.els.liveCanvas, this.character, facts, decision, this.liveFrame, safeCopy);
  };

  // ------------------------------------------------ 243-Parameter Inspector

  PipStudioController.prototype.buildInspectorNamespaces = function () {
    var self = this;
    var tabs = this.els.nsTabs;
    if (!tabs || !this.rules) {
      return;
    }
    tabs.replaceChildren();
    var counts = { all: 0 };
    var key, ns;
    for (key in this.rules.parameters) {
      if (!hasOwn(this.rules.parameters, key)) { continue; }
      counts.all += 1;
      ns = namespaceOf(key);
      counts[ns] = (counts[ns] || 0) + 1;
    }

    for (var i = 0; i < NAMESPACES.length; i++) {
      (function (name) {
        if (name !== 'all' && !counts[name]) { return; }
        var btn = el(self.doc, 'button', {
          'type': 'button',
          'role': 'tab',
          'class': 'pip-ns-tab' + (self.activeNamespace === name ? ' is-active' : ''),
          'aria-selected': self.activeNamespace === name ? 'true' : 'false',
          'data-ns': name
        }, name + ' (' + (counts[name] || 0) + ')');
        btn.addEventListener('click', function () {
          self.activeNamespace = name;
          var allBtns = tabs.querySelectorAll('.pip-ns-tab');
          for (var j = 0; j < allBtns.length; j++) {
            var active = allBtns[j].getAttribute('data-ns') === name;
            allBtns[j].classList.toggle('is-active', active);
            allBtns[j].setAttribute('aria-selected', active ? 'true' : 'false');
          }
          self.renderInspectorTable();
        });
        tabs.append(btn);
      }(NAMESPACES[i]));
    }
  };

  PipStudioController.prototype.renderInspectorTable = function () {
    var tbody = this.els.inspectorBody;
    if (!tbody || !this.rules) {
      return;
    }
    var params = this.rules.parameters;
    var keys = Object.keys(params).sort();
    var frag = this.doc.createDocumentFragment();
    var shown = 0;
    var total = keys.length;

    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var p = params[k];
      if (this.activeNamespace !== 'all' && namespaceOf(k) !== this.activeNamespace) {
        continue;
      }
      if (this.searchTerm && k.toLowerCase().indexOf(this.searchTerm) < 0) {
        continue;
      }

      var masked = this.safeCopy && (p.tier === 'member' || k.indexOf('bosun.') === 0);
      var liveVal = masked ? null : (hasOwn(this.liveFacts, k) ? this.liveFacts[k] : p.default);
      var isChanged = !masked && liveVal !== p.default;
      if (this.changedOnly && !isChanged) {
        continue;
      }

      shown += 1;
      var tr = el(this.doc, 'tr', { 'class': isChanged ? 'pip-param-changed' : '' });
      tr.append(
        el(this.doc, 'td', { 'class': 'pip-mono' }, k),
        el(this.doc, 'td', { 'class': 'pip-mono' }, masked ? '[veil]' : formatValue(liveVal)),
        el(this.doc, 'td', null, p.type),
        el(this.doc, 'td', { 'class': 'pip-mono' }, formatRange(p)),
        el(this.doc, 'td', { 'class': 'pip-mono' }, formatValue(p.default)),
        el(this.doc, 'td', null, p.tier)
      );
      frag.append(tr);
    }

    tbody.replaceChildren(frag);
    if (this.els.inspectorCount) {
      this.els.inspectorCount.textContent = shown + ' / ' + total + ' parameters';
    }
  };

  // ----------------------------------------- Interactive Scenario Simulator

  PipStudioController.prototype.populateScenarios = function () {
    var select = this.els.simScenario;
    if (!select || !this.rules) {
      return;
    }
    select.replaceChildren();
    var scenarios = this.rules.scenarios || [];
    for (var i = 0; i < scenarios.length; i++) {
      var sc = scenarios[i];
      select.append(el(this.doc, 'option', { 'value': sc.id }, sc.id + ' [' + sc.mode + ']'));
    }
  };

  PipStudioController.prototype.populateParamPicker = function () {
    var picker = this.els.simParamPicker;
    if (!picker || !this.rules) {
      return;
    }
    picker.replaceChildren();
    var keys = Object.keys(this.rules.parameters).sort();
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var p = this.rules.parameters[k];
      if (p.tier === 'admin' || p.tier === 'render') {
        continue;
      }
      picker.append(el(this.doc, 'option', { 'value': k }, k + ' (' + p.type + ')'));
    }
  };

  PipStudioController.prototype.loadScenario = function (scenarioId) {
    if (!this.rules) {
      return;
    }
    var sc = null;
    for (var i = 0; i < this.rules.scenarios.length; i++) {
      if (this.rules.scenarios[i].id === scenarioId) {
        sc = this.rules.scenarios[i];
        break;
      }
    }
    this.simState = null;
    this.simEvents = [];
    this.simFacts = {};
    if (sc && isObject(sc.facts)) {
      for (var k in sc.facts) {
        if (hasOwn(sc.facts, k)) {
          this.simFacts[k] = sc.facts[k];
        }
      }
    }
    this.renderSimSliders();
    this.runSimulationTick(true);
  };

  PipStudioController.prototype.renderSimSliders = function () {
    var self = this;
    var box = this.els.simSliders;
    if (!box || !this.rules) {
      return;
    }
    box.replaceChildren();
    var keys = Object.keys(this.simFacts).sort();
    if (keys.length === 0) {
      box.append(el(this.doc, 'p', { 'class': 'pip-muted' }, 'No overrides set — using defaults.'));
      return;
    }

    for (var i = 0; i < keys.length; i++) {
      (function (k) {
        var p = self.rules.parameters[k];
        if (!p) { return; }
        var row = el(self.doc, 'div', { 'class': 'pip-sim-slider-row' });
        var label = el(self.doc, 'label', { 'class': 'pip-mono' }, k);
        var valSpan = el(self.doc, 'span', { 'class': 'pip-mono pip-sim-val' }, formatValue(self.simFacts[k]));
        var control;

        if (p.type === 'bool') {
          control = el(self.doc, 'input', { 'type': 'checkbox' });
          control.checked = self.simFacts[k] === true;
          control.addEventListener('change', function () {
            self.simFacts[k] = Boolean(control.checked);
            valSpan.textContent = formatValue(self.simFacts[k]);
            self.runSimulationTick(true);
          });
        } else if (p.type === 'enum') {
          control = el(self.doc, 'select');
          for (var e = 0; e < p.range.length; e++) {
            var opt = el(self.doc, 'option', { 'value': p.range[e] }, p.range[e]);
            if (p.range[e] === self.simFacts[k]) {
              opt.selected = true;
            }
            control.append(opt);
          }
          control.addEventListener('change', function () {
            self.simFacts[k] = control.value;
            valSpan.textContent = formatValue(self.simFacts[k]);
            self.runSimulationTick(true);
          });
        } else {
          var min = p.range[0];
          var max = Math.min(p.range[1], p.type === 'unit' ? 1 : (p.range[1] > 1000 ? 100 : p.range[1]));
          var step = p.type === 'unit' ? '0.01' : (p.type === 'int' ? '1' : '0.1');
          var cur = typeof self.simFacts[k] === 'number' ? self.simFacts[k] : min;
          if (cur > max) { max = cur; }
          control = el(self.doc, 'input', {
            'type': 'range',
            'min': String(min),
            'max': String(max),
            'step': step,
            'value': String(cur)
          });
          control.addEventListener('input', function () {
            var num = p.type === 'int' ? parseInt(control.value, 10) : parseFloat(control.value);
            self.simFacts[k] = isFinite(num) ? num : min;
            valSpan.textContent = formatValue(self.simFacts[k]);
            self.runSimulationTick(true);
          });
        }

        var removeBtn = el(self.doc, 'button', { 'type': 'button', 'class': 'pip-btn pip-btn--xs', 'aria-label': 'Remove ' + k }, 'x');
        removeBtn.addEventListener('click', function () {
          delete self.simFacts[k];
          self.renderSimSliders();
          self.runSimulationTick(true);
        });

        row.append(label, control, valSpan, removeBtn);
        box.append(row);
      }(keys[i]));
    }
  };

  PipStudioController.prototype.runSimulationTick = function (cold) {
    if (!this.rules || !root.PipEngine || typeof root.PipEngine.decide !== 'function') {
      return;
    }
    var dt = cold ? 0 : Math.max(0, parseInt((this.els.simDt && this.els.simDt.value) || '60', 10) || 0);
    var seedInput = parseInt((this.els.simSeed && this.els.simSeed.value) || '1', 10) || 1;
    var seed = (!cold && this.simState && typeof this.simState.next_seed === 'number' && this.simState.next_seed > 0)
      ? this.simState.next_seed
      : seedInput;

    var factsPayload = {
      values: this.simFacts,
      events: this.simEvents.slice()
    };

    try {
      var res = root.PipEngine.decide(this.rules, cold ? null : this.simState, factsPayload, dt, seed);
      this.simState = res.state;
      this.simDecision = res.decision;
      this.simTrace = res.trace;
      this.simEvents = [];
      if (this.els.simSeed && res.state && typeof res.state.next_seed === 'number') {
        this.els.simSeed.value = String(res.state.next_seed);
      }
      this.renderSimResults();
    } catch (err) {
      if (this.els.simExplain) {
        this.els.simExplain.textContent = 'Simulation error: ' + err.message;
      }
    }
  };

  PipStudioController.prototype.renderSimResults = function () {
    var d = this.simDecision;
    var t = this.simTrace;
    if (!d || !t) {
      return;
    }

    var simSafeCopy = hasOwn(this.simFacts, 'veil.active') ? (this.simFacts['veil.active'] !== false) : false;

    if (this.els.simCopy && root.PipCopy) {
      this.els.simCopy.textContent = root.PipCopy.renderCopy(d.template_key, simSafeCopy, { title: 'Sample Card', days: 4, count: 2 });
    }
    if (this.els.simExplain && root.PipCopy) {
      this.els.simExplain.textContent = root.PipCopy.explainTrace(t, d, simSafeCopy);
    }
    if (this.els.simMeta) {
      var parts = [
        'Mode: ' + d.mode,
        'Action: ' + d.action,
        'Pose: ' + d.pose,
        'Gate: ' + t.gate,
        'Tier: ' + d.tier,
        'Draw: ' + t.draw
      ];
      if (Array.isArray(t.suppressed) && t.suppressed.length > 0) {
        parts.push('Suppressed: ' + t.suppressed.join(', '));
      }
      if (Array.isArray(d.accessories) && d.accessories.length > 0) {
        parts.push('Accessories: ' + d.accessories.join(', '));
      }
      this.els.simMeta.textContent = parts.join(' | ');
    }

    // Mode Tree Evaluation table.
    if (this.els.simModes) {
      var mFrag = this.doc.createDocumentFragment();
      for (var i = 0; i < t.modes.length; i++) {
        var m = t.modes[i];
        var chosen = m.id === d.mode;
        var tr = el(this.doc, 'tr', { 'class': chosen ? 'pip-row-chosen' : '' });
        tr.append(
          el(this.doc, 'td', { 'class': 'pip-mono' }, m.id),
          el(this.doc, 'td', null, m.enter ? 'true' : 'false'),
          el(this.doc, 'td', null, m.exit ? 'true' : 'false'),
          el(this.doc, 'td', null, m.ready ? 'yes' : 'cooldown'),
          el(this.doc, 'td', null, chosen ? ('ACTIVE (' + t.gate + ')') : '')
        );
        mFrag.append(tr);
      }
      this.els.simModes.replaceChildren(mFrag);
    }

    // Utility AI Action Scores table.
    if (this.els.simActions) {
      var aFrag = this.doc.createDocumentFragment();
      for (var j = 0; j < t.actions.length; j++) {
        var a = t.actions[j];
        var picked = a.id === d.action;
        var atr = el(this.doc, 'tr', { 'class': picked ? 'pip-row-chosen' : '' });
        var curveText = Array.isArray(a.curves) && a.curves.length > 0
          ? a.curves.map(function (c) { return (Math.round(c * 1000) / 1000).toFixed(3); }).join(', ')
          : '-';
        atr.append(
          el(this.doc, 'td', { 'class': 'pip-mono' }, a.id + (picked ? ' *' : '')),
          el(this.doc, 'td', null, a.eligible ? 'yes' : 'no'),
          el(this.doc, 'td', { 'class': 'pip-mono' }, curveText),
          el(this.doc, 'td', { 'class': 'pip-mono' }, String(a.utility)),
          el(this.doc, 'td', null, a.retained ? 'retained' : '-')
        );
        aFrag.append(atr);
      }
      this.els.simActions.replaceChildren(aFrag);
    }

    this.renderSimCanvas();
  };

  PipStudioController.prototype.renderSimCanvas = function () {
    if (!this.els.simCanvas || !this.simDecision) {
      return;
    }
    var snap = this.rules && root.PipEngine && typeof root.PipEngine.snapshot === 'function'
      ? root.PipEngine.snapshot(this.rules, this.simState, { values: this.simFacts, events: [] })
      : this.simFacts;
    paintCanvas(this.els.simCanvas, this.character, snap, this.simDecision, this.simFrame, false);
  };

  // ---------------------------------------------- Editable JSON Rule Editor

  PipStudioController.prototype.validateOverrideEditor = function () {
    var statusEl = this.els.rulesStatus;
    var raw = this.els.rulesTextarea ? this.els.rulesTextarea.value.trim() : '';

    var setStatus = function (ok, message) {
      if (!statusEl) { return; }
      statusEl.textContent = message;
      statusEl.className = 'pip-rules-status ' + (ok ? 'pip-rules-status--ok' : 'pip-rules-status--err');
    };

    if (raw === '' || raw === '{}') {
      setStatus(true, 'Empty override (resets to default rules-v1.json).');
      return { ok: true, reset: true, parsed: null };
    }

    if (!root.PipEngine) {
      setStatus(false, 'PipEngine is not loaded.');
      return { ok: false };
    }

    var mergeRows = function (baseArr, patchArr) {
      var rows = baseArr.slice();
      var key = null;
      for (var r = 0; r < patchArr.length; r++) {
        var row = patchArr[r];
        if (!isObject(row)) {
          throw new Error('Expected row object in list patch');
        }
        key = key || (hasOwn(row, 'id') ? 'id' : 'counter');
        if (typeof row[key] !== 'string') {
          throw new Error('Row missing string ' + key);
        }
        var replaced = false;
        for (var j = 0; j < rows.length; j++) {
          if (isObject(rows[j]) && rows[j][key] === row[key]) {
            rows[j] = row;
            replaced = true;
            break;
          }
        }
        if (!replaced) {
          rows.push(row);
        }
      }
      return rows;
    };

    var deepMerge = function (baseVal, patchVal) {
      if (!baseVal || typeof baseVal !== 'object' || !patchVal || typeof patchVal !== 'object') {
        return patchVal;
      }
      if (Array.isArray(baseVal) && Array.isArray(patchVal)) {
        return mergeRows(baseVal, patchVal);
      }
      if (Array.isArray(baseVal) !== Array.isArray(patchVal)) {
        return patchVal;
      }
      var out = Object.assign({}, baseVal);
      var keys = Object.keys(patchVal);
      for (var k = 0; k < keys.length; k++) {
        var name = keys[k];
        out[name] = hasOwn(out, name) ? deepMerge(out[name], patchVal[name]) : patchVal[name];
      }
      return out;
    };

    try {
      var parsed = root.PipEngine.decode(raw);
      if (!this.baseRules) {
        setStatus(false, 'Base rules have not finished loading yet.');
        return { ok: false };
      }
      if (!isObject(parsed) || Array.isArray(parsed)) {
        throw new Error('Override must be a JSON object of patch sections.');
      }

      var patchableSections = ['policy', 'chemicals', 'memory', 'learning', 'streaks', 'modes', 'actions', 'thoughts', 'evolution', 'drones'];
      var parsedKeys = Object.keys(parsed);
      if (parsedKeys.length === 0) {
        setStatus(true, 'Empty override (resets to default rules-v1.json).');
        return { ok: true, reset: true, parsed: null };
      }
      var invalidSections = parsedKeys.filter(function (k) { return patchableSections.indexOf(k) < 0; });
      if (invalidSections.length > 0) {
        throw new Error('Read-only or unknown rule section(s): ' + invalidSections.join(', '));
      }

      var candidate = JSON.parse(JSON.stringify(this.baseRules));
      for (var i = 0; i < parsedKeys.length; i++) {
        var sec = parsedKeys[i];
        candidate[sec] = deepMerge(candidate[sec], parsed[sec]);
      }
      root.PipEngine.validateAndAssembleRules(candidate, this.packs);
      setStatus(true, 'Valid rule override patch (' + parsedKeys.join(', ') + ').');
      return { ok: true, reset: false, parsed: parsed };
    } catch (err) {
      var code = err && err.code ? '[' + err.code + '] ' : '';
      setStatus(false, 'Validation failed: ' + code + (err && err.message ? err.message : String(err)));
      return { ok: false, error: err };
    }
  };

  PipStudioController.prototype.saveRuleOverrides = function () {
    var self = this;
    var check = this.validateOverrideEditor();
    if (!check.ok) {
      return;
    }
    if (check.reset) {
      this.resetRuleOverrides();
      return;
    }
    var rulesObj = isObject(check.parsed) ? check.parsed : {};
    this.postJson(this.config.endpoints.rules, { rules: rulesObj })
      .then(function (data) {
        if (isObject(data) && typeof data.csrf_token === 'string') {
          self.config.csrf_token = data.csrf_token;
        }
        if (self.els.rulesStatus) {
          self.els.rulesStatus.textContent = 'Rule overrides saved.';
          self.els.rulesStatus.className = 'pip-rules-status pip-rules-status--ok';
        }
        self.broadcast({ type: 'invalidate', force: true });
        self.refreshLiveState();
      })
      .catch(function (err) {
        if (self.els.rulesStatus) {
          self.els.rulesStatus.textContent = 'Save failed: ' + err.message;
          self.els.rulesStatus.className = 'pip-rules-status pip-rules-status--err';
        }
      });
  };

  PipStudioController.prototype.resetRuleOverrides = function () {
    var self = this;
    this.postJson(this.config.endpoints.rules, { reset: true })
      .then(function (data) {
        if (isObject(data) && typeof data.csrf_token === 'string') {
          self.config.csrf_token = data.csrf_token;
        }
        if (self.els.rulesTextarea) {
          self.els.rulesTextarea.value = '';
        }
        if (self.els.rulesStatus) {
          self.els.rulesStatus.textContent = 'Rule overrides reset to default rules-v1.json.';
          self.els.rulesStatus.className = 'pip-rules-status pip-rules-status--ok';
        }
        self.broadcast({ type: 'invalidate', force: true });
        self.refreshLiveState();
      })
      .catch(function (err) {
        if (self.els.rulesStatus) {
          self.els.rulesStatus.textContent = 'Reset failed: ' + err.message;
          self.els.rulesStatus.className = 'pip-rules-status pip-rules-status--err';
        }
      });
  };

  // -------------------------------------------------------------- Animation

  PipStudioController.prototype.startAnim = function () {
    var self = this;
    var reduced = Boolean(root.matchMedia && root.matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (reduced) {
      return;
    }
    this.animTimer = root.setInterval(function () {
      self.liveFrame = (self.liveFrame + 1) % 256;
      self.simFrame = (self.simFrame + 1) % 256;
      if (self.els.liveCanvas) {
        paintCanvas(self.els.liveCanvas, self.character, self.liveFacts, self.liveDecision, self.liveFrame, self.safeCopy);
      }
      if (self.simDecision) {
        self.renderSimCanvas();
      }
    }, 240);
  };

  PipStudioController.prototype.destroy = function () {
    if (this.animTimer) {
      root.clearInterval(this.animTimer);
      this.animTimer = null;
    }
    if (this.sessionTimer) {
      root.clearInterval(this.sessionTimer);
      this.sessionTimer = null;
    }
    this.boundHandlers.forEach(function (h) { h[0].removeEventListener(h[1], h[2]); });
    this.boundHandlers = [];
    if (this.bus && typeof this.bus.close === 'function') {
      try { this.bus.close(); } catch (_err) {}
    }
    if (activeStudio === this) {
      activeStudio = null;
    }
  };

  function mount(rootEl) {
    if (!rootEl) {
      return null;
    }
    if (activeStudio) {
      activeStudio.destroy();
    }
    var config = safeJsonParse(rootEl.getAttribute('data-pip-studio'), {});
    var characters = safeJsonParse(rootEl.getAttribute('data-characters'), []);
    var instance = new PipStudioController(rootEl, config, characters);
    activeStudio = instance;
    instance.init();
    return instance;
  }

  function autoMount() {
    if (!root || !root.document) {
      return;
    }
    var elStudio = root.document.querySelector('#pip-studio[data-pip-studio]');
    if (elStudio) {
      mount(elStudio);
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
    NAMESPACES: NAMESPACES,
    namespaceOf: namespaceOf,
    channelFor: channelFor,
    Controller: PipStudioController,
    mount: mount,
    getInstance: function () { return activeStudio; }
  };
}));
