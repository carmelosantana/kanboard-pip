/**
 * Pip's renderer: 1-bit pixel art on a 2D canvas, in Paper and Ink only.
 *
 * Buildless and CSP-safe: no dependencies beyond PipEngine (and PipCopy for
 * the Video PiP ticker), no dynamic code, no markup, no network. Every pixel
 * is a whole-number rectangle in one of two fills, so a frame stays crisp at
 * any integer scale. Letters come from a built-in pixel font, never from the
 * canvas text API.
 *
 * A state is {decision, values, stage, pose, frame, accessories, tick}:
 *   decision  what PipEngine.decide returned (pose, accessories, drone, tier,
 *             template_key)
 *   values    the flat fact map from PipEngine.snapshot (weather.*, momentum.*,
 *             board.*, deps.*, agents.*, pet.*)
 *   stage, pose, accessories  optional overrides, for previews
 *   frame     the pose frame; tick  the scene clock, for rain and rotors
 *
 * Surfaces:
 *   renderFrame          the Paper habitat, 160x96 logical pixels at 2x
 *   renderGhostFrame     the sprite and its Paper halo on a clear canvas
 *   renderVideoPipFrame  an opaque 320x200 frame whose only words are a fixed
 *                        safe line: no title, name or ID can reach it
 *   renderMiniIcon       the 16x16 status icon of the collapsed badge
 *   renderMarker         sprout, crate and rope markers for Ghost mode cards
 *
 * Any character pack on character_schema 1.0.0 can be drawn. A pack's own
 * palette is ignored: the two fills below are the only colours there are.
 *
 * Every render call takes a 2D context or a canvas. (character, state) may
 * also arrive as one bundle {character, decision, facts, frame}, where facts
 * is read as values: renderHabitat(canvas, bundle) is that form of renderFrame.
 */
(function (root, factory) {
  'use strict';
  var local = typeof module === 'object' && module !== null && typeof module.exports === 'object' && typeof require === 'function' ? require : null;
  var api = factory(root, local);
  if (local) {
    module.exports = api;
  } else {
    root.PipRenderer = api;
  }
}(typeof window !== 'undefined' ? window : globalThis, function (root, local) {
  'use strict';

  var PAPER = '#ECE6D8';
  var INK = '#1B1A17';
  var CLEAR = 0, DARK = 1, LIGHT = 2;
  var CHARACTER_SCHEMA = '1.0.0';
  var NEUTRAL = 'Pip is here.';

  var SCENE = { width: 160, height: 96, scale: 2 };
  var VIDEO = { width: 320, height: 200, scale: 2 };
  var TICKER = { columns: 38, lines: 3 };
  var CONDITIONS = ['clear', 'cloudy', 'rain', 'snow', 'storm', 'fog', 'other'];
  var SHIP_MILESTONES = [1, 3, 6, 10, 20, 50, 100];
  var DRONE_POSES = ['hover', 'dock', 'barrier', 'cobweb', 'checklist', 'waiting_parcel', 'flicker', 'lost_crate', 'clock',
    'signpost', 'crossed_arrows', 'sputter', 'sparks', 'parcel', 'mail', 'hard_hat', 'thinking', 'crate', 'pet_sit'];
  var MARKERS = ['sprout', 'crate', 'rope'];
  var BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

  function hasOwn(object, key) { return Object.prototype.hasOwnProperty.call(object, key); }
  function isMap(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
  function isCount(x) { return typeof x === 'number' && isFinite(x) && x > 0 && Math.floor(x) === x; }
  function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, x)); }
  function fail(what) { throw new Error('PipRenderer: ' + what); }

  // ------------------------------------------------------------ dependencies

  var defaultCharacter = null;

  function load(name, path) {
    if (root && root[name]) { return root[name]; }
    if (local) {
      try { return local(path); } catch (error) { return null; }
    }
    return null;
  }

  function engine(options) {
    var found = (options && options.engine) || load('PipEngine', './pip-engine.js');
    if (!found || typeof found.composeFrame !== 'function' || typeof found.halo !== 'function') { fail('PipEngine is not loaded'); }
    return found;
  }

  function resolveCharacter(character) {
    var pack = character === null || character === undefined ? defaultCharacter : character;
    if (pack === null && local) {
      try { pack = defaultCharacter = local('../characters/pip.json'); } catch (error) { pack = null; }
    }
    if (!isMap(pack) || pack.character_schema !== CHARACTER_SCHEMA) { fail('character pack must use character_schema ' + CHARACTER_SCHEMA); }
    if (!isMap(pack.grid) || !isCount(pack.grid.width) || !isCount(pack.grid.height) || pack.grid.width > 64 || pack.grid.height > 64) { fail('character grid'); }
    if (!isMap(pack.stages) || !isMap(pack.poses) || !isMap(pack.sprites) || !isMap(pack.faces) || !Array.isArray(pack.accessories)
      || Object.keys(pack.stages).length === 0 || Object.keys(pack.poses).length === 0) { fail('character sections'); }
    return pack;
  }

  /** Sets the pack used when a call passes no character. Returns it. */
  function useCharacter(character) {
    defaultCharacter = resolveCharacter(character);
    return defaultCharacter;
  }

  // ------------------------------------------------------------------ bitmap

  function Bitmap(width, height) {
    this.w = width;
    this.h = height;
    this.d = new Uint8Array(width * height);
  }

  Bitmap.prototype.set = function (x, y, value) {
    if (x >= 0 && y >= 0 && x < this.w && y < this.h) { this.d[y * this.w + x] = value; }
  };

  Bitmap.prototype.get = function (x, y) {
    return x >= 0 && y >= 0 && x < this.w && y < this.h ? this.d[y * this.w + x] : CLEAR;
  };

  Bitmap.prototype.rect = function (x, y, width, height, value) {
    var row, column;
    for (row = Math.max(0, y); row < Math.min(this.h, y + height); row++) {
      for (column = Math.max(0, x); column < Math.min(this.w, x + width); column++) { this.d[row * this.w + column] = value; }
    }
  };

  Bitmap.prototype.frame = function (x, y, width, height, value) {
    this.rect(x, y, width, 1, value);
    this.rect(x, y + height - 1, width, 1, value);
    this.rect(x, y, 1, height, value);
    this.rect(x + width - 1, y, 1, height, value);
  };

  Bitmap.prototype.line = function (x0, y0, x1, y1, value) {
    var steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1), i;
    for (i = 0; i <= steps; i++) { this.set(x0 + Math.round((x1 - x0) * i / steps), y0 + Math.round((y1 - y0) * i / steps), value); }
  };

  Bitmap.prototype.disc = function (cx, cy, radius, value) {
    var dy, half;
    for (dy = -radius; dy <= radius; dy++) {
      half = Math.round(Math.sqrt(radius * radius - dy * dy));
      this.rect(cx - half, cy + dy, half * 2 + 1, 1, value);
    }
  };

  // Ordered 4x4 Bayer dither: level 0 paints nothing, 16 paints everything.
  Bitmap.prototype.dither = function (x, y, width, height, level, value) {
    var row, column;
    for (row = y; row < y + height; row++) {
      for (column = x; column < x + width; column++) {
        if (BAYER[(row & 3) * 4 + (column & 3)] < level) { this.set(column, row, value); }
      }
    }
  };

  // Rows of '.', '#' and 'o'. With swap, ink and paper trade places (a night sky).
  Bitmap.prototype.rows = function (rows, x, y, flip, swap) {
    var row, column, pixel, width;
    for (row = 0; row < rows.length; row++) {
      width = rows[row].length;
      for (column = 0; column < width; column++) {
        pixel = rows[row].charAt(column);
        if (pixel === '#') { this.set(x + (flip ? width - 1 - column : column), y + row, swap ? LIGHT : DARK); }
        if (pixel === 'o') { this.set(x + (flip ? width - 1 - column : column), y + row, swap ? DARK : LIGHT); }
      }
    }
  };

  Bitmap.prototype.blit = function (source, x, y) {
    var row, column, value;
    for (row = 0; row < source.h; row++) {
      for (column = 0; column < source.w; column++) {
        value = source.d[row * source.w + column];
        if (value !== CLEAR) { this.set(x + column, y + row, value); }
      }
    }
  };

  Bitmap.prototype.toRows = function () {
    var out = [], row, column, line;
    for (row = 0; row < this.h; row++) {
      line = '';
      for (column = 0; column < this.w; column++) { line += '.#o'.charAt(this.d[row * this.w + column]); }
      out.push(line);
    }
    return out;
  };

  function fromRows(rows) {
    var bitmap = new Bitmap(rows[0].length, rows.length);
    bitmap.rows(rows, 0, 0, false, false);
    return bitmap;
  }

  // ------------------------------------------------------------------- paint

  function contextOf(target) {
    var ctx = target && typeof target.getContext === 'function' ? target.getContext('2d') : target;
    if (!ctx || typeof ctx.fillRect !== 'function' || typeof ctx.clearRect !== 'function') { fail('canvas context'); }
    return ctx;
  }

  // (character, state) or one bundle {character, decision, facts, frame} in the character's place.
  function unbundle(character, state) {
    if (state === undefined && isMap(character) && character.character_schema === undefined
      && (hasOwn(character, 'character') || isMap(character.decision) || isMap(character.facts) || isMap(character.values))) {
      return { character: character.character, state: character };
    }
    return { character: character, state: state };
  }

  function fit(ctx, width, height) {
    var canvas = ctx.canvas;
    if (canvas && (canvas.width !== width || canvas.height !== height)) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.imageSmoothingEnabled = false;
  }

  function runs(ctx, bitmap, scale, value, flip) {
    var w = bitmap.w, x, y, start, on;
    ctx.fillStyle = value === DARK ? INK : PAPER;
    for (y = 0; y < bitmap.h; y++) {
      start = -1;
      for (x = 0; x <= w; x++) {
        on = x < w && bitmap.d[y * w + (flip ? w - 1 - x : x)] === value;
        if (on && start < 0) { start = x; }
        if (!on && start >= 0) {
          ctx.fillRect(start * scale, y * scale, (x - start) * scale, scale);
          start = -1;
        }
      }
    }
  }

  // Opaque surfaces lay Paper once and add ink. Clear surfaces paint both and keep the rest transparent.
  function paint(target, bitmap, scale, opaque, flip) {
    var ctx = contextOf(target), width = bitmap.w * scale, height = bitmap.h * scale;
    fit(ctx, width, height);
    if (opaque) {
      ctx.fillStyle = PAPER;
      ctx.fillRect(0, 0, width, height);
    } else {
      ctx.clearRect(0, 0, width, height);
      runs(ctx, bitmap, scale, LIGHT, flip);
    }
    runs(ctx, bitmap, scale, DARK, flip);
  }

  function scaleOf(options, fallback) {
    var scale = options && options.scale;
    return isCount(scale) && scale <= 16 ? scale : fallback;
  }

  // -------------------------------------------------------------- pixel font

  // 3x5 glyphs, one digit per row: bit 4 is the left pixel.
  var FONT = {
    A: '25755', B: '65656', C: '34443', D: '65556', E: '74647', F: '74644', G: '34553', H: '55755', I: '72227',
    J: '11152', K: '55655', L: '44447', M: '57755', N: '65555', O: '25552', P: '65644', Q: '25573', R: '65655',
    S: '34216', T: '72222', U: '55557', V: '55552', W: '55775', X: '55255', Y: '55222', Z: '71247',
    0: '75557', 1: '26227', 2: '61247', 3: '61216', 4: '55711', 5: '74616', 6: '34757', 7: '71222', 8: '75757', 9: '75716',
    '.': '00002', ',': '00024', '!': '22202', '?': '61202', ':': '02020', ';': '02024', '\'': '22000', '-': '00700', '+': '02720'
  };
  // The ticker alphabet has no digit and no hash, so a video frame cannot spell an ID.
  var TICKER_GLYPHS = /[^A-Z .,!?':;-]/g;

  function drawText(bitmap, x, y, text, value) {
    var i, glyph, row, column;
    for (i = 0; i < text.length; i++) {
      glyph = hasOwn(FONT, text.charAt(i)) ? FONT[text.charAt(i)] : null;
      for (row = 0; glyph && row < 5; row++) {
        for (column = 0; column < 3; column++) {
          if ((+glyph.charAt(row) >> (2 - column)) & 1) { bitmap.set(x + column, y + row, value); }
        }
      }
      x += 4;
    }
  }

  /** Wraps a line for the Video PiP ticker: capitals, at most three lines of 38, no digits. */
  function tickerLines(text) {
    var words = String(typeof text === 'string' ? text : '').replace(/<[^>]*>/g, ' ').toUpperCase()
      .replace(TICKER_GLYPHS, ' ').replace(/\s+/g, ' ').trim().split(' ');
    var lines = [], line = '', i, word;
    for (i = 0; i < words.length; i++) {
      word = words[i];
      while (word.length > TICKER.columns) {
        if (line) { lines.push(line); line = ''; }
        lines.push(word.slice(0, TICKER.columns));
        word = word.slice(TICKER.columns);
      }
      if (line && (line + ' ' + word).length > TICKER.columns) {
        lines.push(line);
        line = word;
      } else {
        line = line ? line + ' ' + word : word;
      }
    }
    if (line) { lines.push(line); }
    return lines.slice(0, TICKER.lines);
  }

  /**
   * The only words a Video PiP frame may carry: the fixed safe twin of the
   * decision's template, or the neutral line. Safe copy is forced here, so the
   * caller's Veil state, titles, names and IDs cannot change the result.
   */
  function statusTicker(state) {
    var decision = isMap(state) && isMap(state.decision) ? state.decision : {};
    var copy = load('PipCopy', './pip-copy.js'), line;
    if (typeof decision.template_key !== 'string' || !copy || typeof copy.renderCopy !== 'function') { return NEUTRAL; }
    line = copy.renderCopy(decision.template_key, true);
    return typeof line === 'string' && line ? line : NEUTRAL;
  }

  // ------------------------------------------------------------- scene model

  function fact(values, key) {
    return hasOwn(values, key) && typeof values[key] === 'number' && isFinite(values[key]) ? values[key] : null;
  }

  function flag(values, key) { return hasOwn(values, key) && values[key] === true; }

  function own(map, key, fallback) {
    return typeof key === 'string' && hasOwn(map, key) ? key : fallback;
  }

  function dronesOf(values, decision, options) {
    var online = Math.max(0, Math.floor(fact(values, 'agents.online_count') || 0));
    var enrolled = fact(values, 'agents.enrolled') || 0;
    var rules = options && isMap(options.rules) && isMap(options.rules.drones) ? options.rules : null;
    var limit = rules && isCount(rules.drones.max_visible) ? Math.min(3, rules.drones.max_visible) : 3;
    var lead = DRONE_POSES.indexOf(decision.drone) >= 0 ? decision.drone : 'dock';
    var poses = [], others = [], visible, i, key, list, eng;
    if (options && Array.isArray(options.drones)) {
      for (i = 0; i < options.drones.length && poses.length < limit; i++) {
        if (DRONE_POSES.indexOf(options.drones[i]) >= 0) { poses.push(options.drones[i]); }
      }
      return { poses: poses, extra: Math.max(0, online - poses.length) };
    }
    if (online > 0 && flag(values, 'pet.state.away') && fact(values, 'agents.pet_sit_remaining') > 0) { lead = 'pet_sit'; }
    visible = Math.min(limit, Math.max(online, lead !== 'dock' || enrolled > 0 ? 1 : 0));
    if (visible === 0) { return { poses: [], extra: 0 }; }
    if (rules && visible > 1) {
      // The other visitors show the next poses the same rules would pick. Animation only: no decision reads this.
      eng = engine(options);
      for (key in rules.drones.flags) {
        if (hasOwn(rules.drones.flags, key) && fact(values, key) > 0) { others.push(rules.drones.flags[key]); }
      }
      list = Array.isArray(rules.drones.poses) ? rules.drones.poses : [];
      for (i = 0; i < list.length; i++) {
        if (isMap(list[i]) && eng.evalLogic(list[i].when, values) === true) { others.push(list[i].id); }
      }
    }
    poses.push(lead);
    for (i = 0; i < others.length && poses.length < visible; i++) {
      if (others[i] !== 'hover' && others[i] !== 'dock' && poses.indexOf(others[i]) < 0 && DRONE_POSES.indexOf(others[i]) >= 0) { poses.push(others[i]); }
    }
    while (poses.length < visible) { poses.push('hover'); }
    return { poses: poses, extra: Math.max(0, online - visible) };
  }

  /**
   * Reads a state into what the habitat shows. Pure: no canvas, no clock.
   * Returns {stage, pose, frame, accessories, tick, weather, plant, trophies,
   * prints, crates, overflow, ropes, drones}.
   */
  function sceneModel(state, options) {
    var s = isMap(state) ? state : {};
    var decision = isMap(s.decision) ? s.decision : {};
    var values = isMap(s.values) ? s.values : isMap(s.facts) ? s.facts : {};
    var condition = hasOwn(values, 'weather.condition') && CONDITIONS.indexOf(values['weather.condition']) >= 0 ? values['weather.condition'] : null;
    var night = hasOwn(values, 'weather.is_night') && typeof values['weather.is_night'] === 'boolean' ? values['weather.is_night'] : flag(values, 'time.is_night');
    var score = fact(values, 'momentum.score');
    var ships = fact(values, 'pet.verified_ships') || 0;
    var pressure = Math.max(fact(values, 'board.current.pressure') || 0, fact(values, 'board.global.pressure') || 0);
    var ratio = Math.max(fact(values, 'board.current.wip_limit_ratio') || 0, fact(values, 'board.global.wip_limit_ratio') || 0);
    var accessories = Array.isArray(s.accessories) ? s.accessories : Array.isArray(decision.accessories) ? decision.accessories : [];
    var trophies = 0, i;
    for (i = 0; i < SHIP_MILESTONES.length; i++) { if (ships >= SHIP_MILESTONES[i]) { trophies++; } }
    return {
      stage: typeof s.stage === 'string' ? s.stage : hasOwn(values, 'pet.state.stage') ? values['pet.state.stage'] : null,
      pose: typeof s.pose === 'string' ? s.pose : decision.pose,
      frame: typeof s.frame === 'number' && isFinite(s.frame) ? Math.floor(s.frame) : 0,
      tick: Math.abs(Math.floor(typeof s.tick === 'number' && isFinite(s.tick) ? s.tick : typeof s.frame === 'number' && isFinite(s.frame) ? s.frame : 0)),
      accessories: accessories.filter(function (id) { return typeof id === 'string'; }),
      weather: { condition: condition, night: night },
      plant: clamp(Math.floor((score === null ? 50 : score) / 20), 0, 4),
      trophies: trophies,
      prints: clamp(Math.floor(fact(values, 'momentum.verified_today') || 0), flag(values, 'momentum.verified_ship_recent') ? 1 : 0, 4),
      crates: clamp(Math.round(pressure * 6), 0, 6),
      overflow: ratio >= 1,
      ropes: clamp(Math.floor(fact(values, 'deps.blocked_count') || 0), 0, 3),
      drones: dronesOf(values, decision, options)
    };
  }

  // The pet itself: a pose that exists, a stage that exists, a whole frame number.
  function spriteRows(character, model, options) {
    var poses = Object.keys(character.poses), stages = Object.keys(character.stages);
    var pose = own(character.poses, model.pose, hasOwn(character.poses, 'groom') ? 'groom' : poses[0]);
    var stage = own(character.stages, model.stage, stages[0]);
    return engine(options).composeFrame(character, { stage: stage, pose: pose, frame: model.frame, accessories: model.accessories });
  }

  /** The pose frame at a moment on the pose's own clock. Still returns the resting frame. */
  function poseFrame(character, pose, elapsedMs, still) {
    var pack = resolveCharacter(character), entry = typeof pose === 'string' && hasOwn(pack.poses, pose) ? pack.poses[pose] : null, ms;
    if (!entry || !Array.isArray(entry.frames) || entry.frames.length === 0 || still === true) { return 0; }
    ms = isCount(entry.ms) ? entry.ms : isCount(pack.frame_ms) ? pack.frame_ms : 220;
    return Math.floor(Math.max(0, +elapsedMs || 0) / ms) % entry.frames.length;
  }

  // ---------------------------------------------------------------- the sky

  var CLOUD = ['....####....', '..##oooo##..', '.#oooooooo#.', '#oooooooooo#', '.##########.'];
  var CLOUD_SMALL = ['..###...', '.#ooo##.', '#oooooo#', '.######.'];
  var CLOUD_HEAVY = ['....####....', '..########..', '.##########.', '############', '.##########.'];
  var STARS = [[4, 4], [11, 9], [17, 3], [24, 14], [33, 6], [36, 17], [7, 19], [20, 23], [30, 25]];
  var FLAKES = [[3, 2], [9, 11], [14, 5], [20, 15], [25, 1], [31, 9], [36, 13], [6, 17], [17, 19], [28, 18]];
  var BOLT = [[24, 9], [20, 15], [24, 15], [19, 23]];

  function drawSky(sky, weather, tick) {
    var night = weather.night, condition = weather.condition, fg = night ? LIGHT : DARK, bg = night ? DARK : LIGHT;
    var drift = (tick >> 3) % 3, x, y, i;
    if (night) { sky.rect(0, 0, sky.w, sky.h, DARK); }
    function stars(every) {
      for (i = 0; i < STARS.length; i += every) {
        if ((i + (tick >> 2)) % 7 !== 0) { sky.set(STARS[i][0], STARS[i][1], LIGHT); }
      }
    }
    function orb() {
      if (night) {
        sky.disc(29, 10, 6, LIGHT);
        sky.disc(32, 8, 5, DARK);
      } else {
        sky.disc(29, 10, 5, DARK);
        sky.disc(29, 10, 4, LIGHT);
        for (i = 0; i < 8; i++) {
          sky.line(29 + Math.round(Math.cos(i * Math.PI / 4) * 7), 10 + Math.round(Math.sin(i * Math.PI / 4) * 7),
            29 + Math.round(Math.cos(i * Math.PI / 4) * 8), 10 + Math.round(Math.sin(i * Math.PI / 4) * 8), DARK);
        }
      }
    }
    function streaks() {
      for (y = 9; y < sky.h; y++) {
        for (x = 0; x < sky.w; x++) {
          if ((x + y + tick * 2) % 7 === 0 && (y + tick) % 4 !== 0) { sky.set(x, y, fg); }
        }
      }
    }
    if (night && condition !== 'fog') { stars(condition === null || condition === 'clear' ? 1 : 3); }
    if (condition === 'clear' || condition === 'other') { orb(); }
    if (condition === null && !night) { sky.rows(CLOUD_SMALL, 22 + drift, 6, false, false); }
    if (condition === 'other') { sky.rows(CLOUD, 12 + drift, 12, false, night); }
    if (condition === 'cloudy') {
      sky.rows(CLOUD, 3 + drift, 4, false, night);
      sky.rows(CLOUD_SMALL, 26 - drift, 2, false, night);
      sky.rows(CLOUD, 20 - drift, 15, false, night);
    }
    if (condition === 'rain' || condition === 'snow') {
      sky.rows(CLOUD, 4 + drift, 1, false, night);
      sky.rows(CLOUD, 22 - drift, 3, false, night);
    }
    if (condition === 'rain') { streaks(); }
    if (condition === 'snow') {
      for (i = 0; i < FLAKES.length; i++) {
        x = FLAKES[i][0] + ((tick >> 1) + i) % 2;
        y = 9 + (FLAKES[i][1] + tick) % (sky.h - 9);
        sky.set(x, y, fg);
        if (i % 3 === 0) { sky.set(x + 1, y, fg); sky.set(x, y + 1, fg); sky.set(x + 1, y + 1, fg); }
      }
    }
    if (condition === 'storm') {
      streaks();
      sky.rows(CLOUD_HEAVY, 2 + drift, 1, false, night);
      sky.rows(CLOUD_HEAVY, 16, 0, false, night);
      sky.rows(CLOUD_HEAVY, 27 - drift, 2, false, night);
      if (tick % 6 < 3) {
        for (i = 0; i < BOLT.length - 1; i++) {
          sky.line(BOLT[i][0], BOLT[i][1], BOLT[i + 1][0], BOLT[i + 1][1], fg);
          sky.line(BOLT[i][0] + 1, BOLT[i][1], BOLT[i + 1][0] + 1, BOLT[i + 1][1], fg);
        }
      }
    }
    if (condition === 'fog') {
      for (i = 0; i < 4; i++) {
        sky.dither(0, 3 + i * 7, sky.w, 4, 8, fg);
        sky.rect((i * 11 + (tick >> 2)) % sky.w, 4 + i * 7, 9, 2, bg);
      }
    }
  }

  // ---------------------------------------------------------------- habitat

  var CRATE = ['##########', '#o#oooo#o#', '#oo#oo#oo#', '#ooo##ooo#', '#ooo##ooo#', '#oo#oo#oo#', '#o#oooo#o#', '##########'];
  var CRATE_SLOTS = [[4, 0], [15, 0], [26, 0], [9, 1], [20, 1], [15, 2]];
  var POT = ['###########', '#ooooooooo#', '.#ooooooo#.', '.#ooooooo#.', '..#ooooo#..', '..#######..'];
  var FLOWER = ['.##.##.', '#oo#oo#', '#oo#oo#', '.##o##.', '#oo#oo#', '#oo#oo#', '.##.##.'];
  var BUD = ['.#.', '###', '###', '.#.'];
  var PRINT = ['..#..', '#####', '#ooo#', '#o#o#', '#ooo#', '#o#o#', '#####'];
  var KNOT = ['.##.##.', '#..#..#', '.#.#.#.', '..#.#..', '.#.#.#.', '#.....#'];
  var BANG = ['#', '#', '.', '#'];
  var TROPHIES = [
    ['.....', '#ooo#', '#####', '.###.', '..#..', '.###.'],
    ['..#..', '..#..', '#####', '.###.', '.#.#.', '#...#'],
    ['.#.#.', '.#.#.', '..#..', '.###.', '#o#o#', '.###.'],
    ['.....', '.###.', '#####', '#o#o#', '#ooo#', '#####'],
    ['.....', '#####', '#ooo#', '#o#o#', '#ooo#', '#####'],
    ['###..', '####.', '###..', '#....', '#....', '###..'],
    ['.....', '#.#.#', '#####', '#o#o#', '#####', '.....']
  ];

  function drawWindow(b, weather, tick) {
    var sky = new Bitmap(40, 30);
    drawSky(sky, weather, tick);
    b.rect(6, 4, 44, 34, DARK);
    b.rect(8, 6, 40, 30, LIGHT);
    b.blit(sky, 8, 6);
    b.rect(27, 6, 2, 30, DARK);
    b.rect(8, 20, 40, 2, DARK);
    b.rect(4, 38, 48, 2, DARK);
  }

  function drawShelf(b, model, L) {
    var i, x;
    b.line(100, L.line, 126, L.line + 2, DARK);
    b.line(126, L.line + 2, 153, L.line, DARK);
    for (i = 0; i < model.prints; i++) {
      x = 104 + i * 12;
      b.rows(PRINT, x, L.line + 1 + (i === 1 || i === 2 ? 1 : 0), false, false);
    }
    b.rect(100, L.shelf, 54, 2, DARK);
    for (i = 0; i < 2; i++) {
      x = i === 0 ? 105 : 147;
      b.rect(x, L.shelf + 2, 2, 3, DARK);
      b.set(x + (i === 0 ? 2 : -1), L.shelf + 2, DARK);
    }
    for (i = 0; i < model.trophies; i++) { b.rows(TROPHIES[i], 103 + i * 7, L.shelf - 6, false, false); }
  }

  function drawCrates(b, model, L, tick) {
    var i, slot;
    for (i = 0; i < model.crates; i++) {
      slot = CRATE_SLOTS[i];
      b.rows(CRATE, slot[0], L.ground - 8 - slot[1] * 8, false, false);
    }
    if (model.overflow) {
      b.rows(CRATE, 37, L.ground - 8, false, false);
      if (tick % 4 < 3) { b.rows(BANG, 41, L.ground - 14, false, false); }
    }
  }

  function drawPlant(b, model, L) {
    var top = L.ground - 6, height = [2, 5, 9, 13, 15][model.plant], leaves = [0, 2, 4, 6, 6][model.plant], x = 59, i, y, side;
    b.rows(POT, 54, top, false, false);
    b.rect(x, top - height, 1, height, DARK);
    if (model.plant === 0) { b.set(x + 1, top - 2, DARK); }
    for (i = 0; i < leaves; i++) {
      y = top - 2 - i * 2;
      side = i % 2 === 0 ? -1 : 1;
      b.set(x + side, y, DARK);
      b.set(x + side * 2, y, DARK);
      b.set(x + side * 2, y - 1, DARK);
      b.set(x + side * 3, y - 1, DARK);
    }
    if (model.plant === 3) { b.rows(BUD, x - 1, top - height - 4, false, false); }
    if (model.plant === 4) { b.rows(FLOWER, x - 3, top - height - 7, false, false); }
  }

  function drawFloor(b, L) {
    var y, x, band;
    b.rect(0, L.ground, b.w, 2, DARK);
    for (y = L.ground + 6; y < L.h; y += 5) {
      band = Math.floor((y - L.ground) / 5);
      for (x = 0; x < b.w; x++) { if (x % 4 !== 3) { b.set(x, y, DARK); } }
      for (x = (band % 2) * 20 + 9; x < b.w; x += 40) { b.rect(x, y - 4, 1, 4, DARK); }
    }
  }

  function drawFence(b, L) {
    var x;
    for (x = 110; x < b.w; x += 6) {
      b.set(x + 1, L.ground - 9, DARK);
      b.rect(x, L.ground - 8, 3, 8, DARK);
      b.rect(x + 1, L.ground - 7, 1, 7, LIGHT);
    }
    b.rect(108, L.ground - 6, b.w - 108, 1, DARK);
    b.rect(108, L.ground - 3, b.w - 108, 1, DARK);
  }

  function drawRopes(b, model, L) {
    var i;
    for (i = 0; i < model.ropes; i++) { b.rows(KNOT, 92 + i * 5, L.ground - 6 - (i % 2), i % 2 === 1, false); }
    if (model.ropes > 0) { b.line(89, L.ground - 1, 92, L.ground - 3, DARK); }
  }

  function drawDrones(b, model, L, petRight, options) {
    var poses = model.drones.poses, eng = engine(options), i, pose, cell, x, y, label, width;
    for (i = 0; i < poses.length; i++) {
      pose = poses[i];
      cell = fromRows(eng.halo(droneRows(pose, i, model.tick + i)));
      x = pose === 'pet_sit' ? petRight + 1 : 108 + i * 17;
      y = pose === 'pet_sit' ? L.ground - 18 : pose === 'dock' ? L.ground - 27 : L.ground - 37 + ((model.tick + i * 2) % 6 < 3 ? 0 : 1);
      b.blit(cell, x - 1, y - 1);
    }
    if (model.drones.extra > 0) {
      label = '+' + Math.min(99, model.drones.extra);
      width = label.length * 4 + 1;
      b.rect(b.w - width - 2, L.ground - 17, width + 2, 7, LIGHT);
      drawText(b, b.w - width, L.ground - 16, label, DARK);
    }
  }

  function drawHabitat(b, character, model, L, options) {
    var eng = engine(options), grid = character.grid;
    var px = clamp(78 - Math.floor(grid.width / 2), 0, Math.max(0, b.w - grid.width)), py = L.ground - grid.height;
    drawWindow(b, model.weather, model.tick);
    drawShelf(b, model, L);
    drawFence(b, L);
    drawFloor(b, L);
    drawCrates(b, model, L, model.tick);
    drawPlant(b, model, L);
    drawRopes(b, model, L);
    b.rows(eng.halo(spriteRows(character, model, options)), px - 1, py - 1, false, false);
    drawDrones(b, model, L, px + grid.width, options);
  }

  // ------------------------------------------------------------------ drones

  var DRONE_BODIES = [
    { x: 3, rotor: ['.#######.', '...###...'], rows: ['....#....', '..#####..', '.#######.', '##o###o##', '##o###o##', '.#######.', '..#####..', '.#.....#.'] },
    { x: 3, rotor: ['###...###', '.#.....#.'], rows: ['.#.....#.', '#########', '#ooooooo#', '#o#ooo#o#', '#ooooooo#', '#########', '.##...##.', '.##...##.'] },
    { x: 2, rotor: ['.....#.....', '...........'], rows: ['....###....', '...#ooo#...', '..#ooooo#..', '###########', '#o#o#o#o#o#', '###########', '..#.....#..', '.#.......#.'] }
  ];
  var CARRIED = {
    parcel: ['.##.', '####', '#oo#', '####'],
    mail: ['#####', '##o##', '#o#o#', '#####'],
    crate: ['######', '#o##o#', '#o##o#', '######']
  };
  var PROPS = {
    z: ['###', '.#.', '###'],
    barrier: ['#########', '#o##o##o#', '#########', '.#.....#.'],
    cobweb: ['#.#.#', '.###.', '#####', '.###.', '#.#.#'],
    checklist: ['#####', '#ooo#', '#o#o#', '#ooo#', '#o#o#', '#####'],
    box: ['####', '#oo#', '####'],
    quest: ['##.', '..#', '.#.', '...', '.#.'],
    clock: ['.###.', '#o#o#', '#o###', '#ooo#', '.###.'],
    signpost: ['######.', '#oooo##', '######.', '...#...', '...#...'],
    arrows: ['##...##', '#.#.#.#', '...#...', '..#.#..', '##...##'],
    puff: ['##.', '..#'],
    spark: ['.#.', '###', '.#.'],
    spark_x: ['#.#', '.#.', '#.#'],
    hat: ['..#####..', '.#######.', '#########'],
    bubble: ['.###.', '#ooo#', '.###.'],
    heart: ['#.#', '###', '.#.']
  };

  /**
   * One helper drone as rows of '.', '#' and 'o', 15 wide and 18 tall.
   * variant picks one of three silhouettes. tick turns rotors and props.
   */
  function droneRows(pose, variant, tick) {
    var name = DRONE_POSES.indexOf(pose) >= 0 ? pose : 'hover';
    var index = name === pose && isFinite(variant) ? ((Math.floor(variant) % 3) + 3) % 3 : 0;
    var body = DRONE_BODIES[index], beat = Math.abs(Math.floor(+tick || 0)), odd = beat & 1;
    var cell = new Bitmap(15, 18), carried = hasOwn(CARRIED, name) ? CARRIED[name] : null;
    var top = carried ? 5 : name === 'sputter' && odd ? 10 : 9, grounded = name === 'dock' || name === 'pet_sit';
    var x, y;
    if (!grounded && name !== 'hard_hat') { cell.rows([body.rotor[name === 'sputter' ? 1 : odd]], body.x, top, false, false); }
    cell.rows(body.rows, body.x, top + 1, false, false);
    if (name === 'flicker') {
      for (y = 0; y < cell.h; y++) {
        for (x = 0; x < cell.w; x++) { if ((x + y + beat) % 2 === 0) { cell.set(x, y, CLEAR); } }
      }
    }
    if (carried) {
      cell.set(6, 14, DARK);
      cell.set(8, 14, DARK);
      cell.rows(carried, 7 - Math.floor(carried[0].length / 2) + (carried[0].length % 2), 14, false, false);
    }
    switch (name) {
      case 'dock': cell.rows(PROPS.z, 11, 3 + odd, false, false); break;
      case 'pet_sit': cell.rows(PROPS.heart, 6, 4 - odd, false, false); break;
      case 'barrier': cell.rows(PROPS.barrier, 3, 3, false, false); break;
      case 'cobweb': cell.rows(PROPS.cobweb, 0, 2, false, false); cell.line(4, 7, 5, 9, DARK); break;
      case 'checklist': cell.rows(PROPS.checklist, 5, 1, false, false); break;
      case 'waiting_parcel':
        cell.rows(PROPS.box, 0, 0, false, false);
        for (x = 0; x < 3; x++) { if (x <= beat % 4) { cell.set(6 + x * 2, 5, DARK); } }
        break;
      case 'lost_crate': cell.rows(PROPS.box, 0, 4, false, false); cell.rows(PROPS.quest, 6, 2 - odd, false, false); break;
      case 'clock': cell.rows(PROPS.clock, 5, 2, false, false); break;
      case 'signpost': cell.rows(PROPS.signpost, 4, 3, false, false); break;
      case 'crossed_arrows': cell.rows(PROPS.arrows, 4, 2, false, false); break;
      case 'sputter': cell.rows(PROPS.puff, 10, 5 - odd * 2, false, false); cell.rows(PROPS.puff, 2, 3 + odd * 2, true, false); break;
      case 'sparks': cell.rows(odd ? PROPS.spark_x : PROPS.spark, 0, 5, false, false); cell.rows(odd ? PROPS.spark : PROPS.spark_x, 12, 3, false, false); break;
      case 'hard_hat': cell.rows(PROPS.hat, 3, 7, false, false); break;
      case 'thinking': cell.rows(PROPS.bubble, 9, 1 + odd, false, false); cell.set(9, 6, DARK); cell.set(8, 8, DARK); break;
      default: break;
    }
    return cell.toRows();
  }

  // ---------------------------------------------------------------- surfaces

  /** The Paper habitat: an opaque 160x96 scene, at 2x unless options.scale says otherwise. */
  function renderFrame(ctx, character, state, options) {
    var given = unbundle(character, state);
    var pack = resolveCharacter(given.character), model = sceneModel(given.state, options), scale = scaleOf(options, SCENE.scale);
    var scene = new Bitmap(SCENE.width, SCENE.height);
    var input = given.state || {};
    var rooms = load('PipRoom', './pip-room.js');
    if (rooms && (hasOwn(input, 'room') || input.safeCopy === true || input.atGlass)) {
      var room = rooms.scene(input, input.values || input.facts || {}, model.weather);
      var glass = room.atGlass && pack.id === 'pip' && load('PipGlass', './pip-glass.js');
      if (!glass) room.atGlass = false;
      model.room = room;
      if (room.still) model.tick = model.frame = 0;
      rooms.draw(scene.d, room, model.tick, function (pose, since) {
        var pet = room.curtain ? { stage: 'sprout', accessories: [] } : model;
        // Each pose keeps the pace its artist gave it, however fast the room ticks.
        var frame = Math.floor(since * pack.frame_ms / Math.max(pack.frame_ms, (pack.poses[pose] || {}).ms || 0));
        return spriteRows(pack, Object.assign({}, pet, { pose: pose, frame: frame }), options);
      }, model);
      if (glass) glass.draw(scene, model, model.tick, room.still, { age: input.glassAge, left: input.glassLeft, gaze: input.gaze });
      else if (!room.curtain) drawDrones(scene, model, { ground: 80 }, 102, options);
    } else {
      drawHabitat(scene, pack, model, { h: SCENE.height, ground: SCENE.height - 16, shelf: 30, line: 8 }, options);
    }
    paint(ctx, scene, scale, true, false);
    return { width: scene.w, height: scene.h, scale: scale, model: model };
  }

  /**
   * Ghost mode: the sprite and a one pixel Paper halo, nothing else. The
   * backdrop stays transparent and the halo keeps the ink legible on a light
   * or a dark page. state.flip mirrors the frame for walking the other way.
   */
  function renderGhostFrame(ctx, character, state, options) {
    var given = unbundle(character, state);
    var pack = resolveCharacter(given.character), model = sceneModel(given.state, null), scale = scaleOf(options, 2);
    var sprite = fromRows(engine(options).halo(spriteRows(pack, model, options)));
    paint(ctx, sprite, scale, false, isMap(given.state) && given.state.flip === true);
    return { width: sprite.w, height: sprite.h, scale: scale, pad: 1 };
  }

  /**
   * The Video PiP mirror: an opaque 320x200 Paper frame holding the habitat
   * and one fixed safe line. Video pixels can be recorded and shared, so this
   * reads no title, name, ID or caller text: only the decision's template key,
   * swapped for its safe twin. Counts in the habitat are the engine's own.
   */
  function renderVideoPipFrame(ctx, character, state, options) {
    var given = unbundle(character, state);
    var pack = resolveCharacter(given.character), model = sceneModel(given.state, options);
    var width = VIDEO.width / VIDEO.scale, height = VIDEO.height / VIDEO.scale, band = 24;
    var frame = new Bitmap(width, height), ticker = statusTicker(given.state), lines = tickerLines(ticker), i;
    drawHabitat(frame, pack, model, { h: height - band, ground: height - band - 12, shelf: 22, line: 3 }, options);
    frame.rect(0, height - band, width, band, LIGHT);
    frame.rect(0, height - band, width, 1, DARK);
    for (i = 0; i < lines.length; i++) { drawText(frame, 5, height - band + 4 + i * 7, lines[i], DARK); }
    frame.frame(0, 0, width, height, DARK);
    paint(ctx, frame, VIDEO.scale, true, false);
    return { width: VIDEO.width, height: VIDEO.height, ticker: ticker };
  }

  /**
   * The collapsed badge's 16x16 status icon. options.halo draws it on a clear
   * backdrop with a Paper ring instead, for a header on any theme. state is a
   * state with a decision, or the name of one of the pack's icon states.
   */
  function renderMiniIcon(ctx, character, state, options) {
    var given = typeof state === 'string' ? { character: character, state: state } : unbundle(character, state);
    var pack = resolveCharacter(given.character), mini = pack.mini_icon, decision = isMap(given.state) && isMap(given.state.decision) ? given.state.decision : {};
    var name, rows, halo = isMap(options) && options.halo === true;
    if (!isMap(mini) || !isMap(mini.states) || !hasOwn(mini.states, mini.default)) { fail('character mini_icon'); }
    name = mini.default;
    if (isMap(mini.tiers) && typeof decision.tier === 'string' && hasOwn(mini.tiers, decision.tier)) { name = mini.tiers[decision.tier]; }
    if (isMap(mini.poses) && typeof decision.pose === 'string' && hasOwn(mini.poses, decision.pose)) { name = mini.poses[decision.pose]; }
    if (typeof given.state === 'string') { name = given.state; }
    if (!hasOwn(mini.states, name)) { name = mini.default; }
    rows = mini.states[name];
    paint(ctx, fromRows(halo ? engine(options).halo(rows) : rows), scaleOf(options, 1), !halo, false);
    return { state: name, width: rows[0].length + (halo ? 2 : 0), height: rows.length + (halo ? 2 : 0) };
  }

  var MARKER_ROWS = {
    sprout: ['##...##', '###.###', '.#####.', '...#...', '...#...', '..###..'],
    crate: ['..###..', '#######', '##ooo##', '#o#o#o#', '#oo#oo#', '#o#o#o#', '#######'],
    rope: KNOT
  };

  /** A Ghost mode card marker (sprout, crate or rope) with its Paper halo, on a clear canvas. */
  function renderMarker(ctx, kind, options) {
    var scale = scaleOf(options, 2), marker;
    if (MARKERS.indexOf(kind) < 0) { fail('unknown marker'); }
    marker = fromRows(engine(options).halo(MARKER_ROWS[kind]));
    paint(ctx, marker, scale, false, false);
    return { width: marker.w, height: marker.h, scale: scale };
  }

  /** One haloed helper drone on a clear canvas, for previews. */
  function renderDrone(ctx, pose, options) {
    var o = isMap(options) ? options : {}, scale = scaleOf(o, 2);
    var drone = fromRows(engine(o).halo(droneRows(pose, o.variant, o.tick)));
    paint(ctx, drone, scale, false, false);
    return { width: drone.w, height: drone.h, scale: scale };
  }

  // ------------------------------------------------------------------ ticker

  /**
   * A discrete, low-cost clock for the canvases: 4 to 6 frames a second on a
   * timer, never an animation loop. It stops while the page is hidden. Under
   * prefers-reduced-motion it emits one still tick and schedules nothing.
   *
   * options: {fps, onTick({tick, elapsed, still}), document, matchMedia,
   * setTimeout, clearTimeout}. Returns {start, stop, refresh, fps, running}.
   */
  function createTicker(options) {
    var o = isMap(options) ? options : {};
    var doc = o.document || (typeof document !== 'undefined' ? document : null);
    var later = typeof o.setTimeout === 'function' ? o.setTimeout : function (fn, ms) { return setTimeout(fn, ms); };
    var cancel = typeof o.clearTimeout === 'function' ? o.clearTimeout : function (id) { clearTimeout(id); };
    var match = typeof o.matchMedia === 'function' ? o.matchMedia
      : root && typeof root.matchMedia === 'function' ? function (query) { return root.matchMedia(query); } : null;
    var fps = clamp(typeof o.fps === 'number' && isFinite(o.fps) ? Math.round(o.fps) : 5, 4, 6);
    var interval = Math.round(1000 / fps), tick = 0, timer = null, media = null;
    var api = { fps: fps, running: false, start: start, stop: stop, refresh: emit };

    function still() { return !!(media && media.matches); }
    function hidden() { return !!(doc && doc.hidden); }
    function emit() {
      if (typeof o.onTick === 'function') { o.onTick({ tick: tick, elapsed: tick * interval, still: still() }); }
    }
    function halt() {
      if (timer !== null) { cancel(timer); timer = null; }
    }
    function schedule() {
      halt();
      if (!api.running || hidden() || still()) { return; }
      timer = later(function () {
        timer = null;
        tick++;
        emit();
        schedule();
      }, interval);
    }
    function onVisibility() {
      if (!api.running) { return; }
      if (hidden()) { halt(); return; }
      if (!still()) { tick++; }
      emit();
      schedule();
    }
    function onMotion() {
      if (!api.running || hidden()) { return; }
      emit();
      schedule();
    }
    function start() {
      if (api.running) { return api; }
      api.running = true;
      media = match ? match('(prefers-reduced-motion: reduce)') : null;
      if (media && typeof media.addEventListener === 'function') { media.addEventListener('change', onMotion); }
      if (doc && typeof doc.addEventListener === 'function') { doc.addEventListener('visibilitychange', onVisibility); }
      if (!hidden()) { emit(); }
      schedule();
      return api;
    }
    function stop() {
      halt();
      if (media && typeof media.removeEventListener === 'function') { media.removeEventListener('change', onMotion); }
      if (doc && typeof doc.removeEventListener === 'function') { doc.removeEventListener('visibilitychange', onVisibility); }
      media = null;
      api.running = false;
      return api;
    }
    return api;
  }

  return {
    PAPER: PAPER,
    INK: INK,
    SCENE: SCENE,
    VIDEO: VIDEO,
    DRONE_POSES: DRONE_POSES,
    MARKERS: MARKERS,
    useCharacter: useCharacter,
    sceneModel: sceneModel,
    poseFrame: poseFrame,
    statusTicker: statusTicker,
    tickerLines: tickerLines,
    droneRows: droneRows,
    renderFrame: renderFrame,
    renderHabitat: renderFrame,
    renderGhostFrame: renderGhostFrame,
    renderVideoPipFrame: renderVideoPipFrame,
    renderMiniIcon: renderMiniIcon,
    renderMarker: renderMarker,
    renderDrone: renderDrone,
    createTicker: createTicker
  };
}));
