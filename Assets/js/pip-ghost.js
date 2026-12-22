/**
 * Pip's Ghost mode: the pet leaves its window and walks on the real board.
 *
 * Buildless and CSP-safe: no dependencies, no dynamic code, no markup strings.
 * Every node is built with createElement and filled with textContent. The
 * board itself is only ever measured: markers and the sprite live in Pip's own
 * fixed layer, so leaving Ghost mode removes one node and every trace with it.
 *
 * Perches are the top edges of visible task cards (.task-board) and column
 * headers (.board-column-header) wider than 60 px, plus the viewport floor.
 * decision.ghost names the intent; the ghost pack supplies waypoints, [x, y]
 * with x from the perch's left edge (0) to its right (1) and y from its top
 * edge (0) downward (1).
 *
 * Veil: unless safeCopy is exactly false, Pip never stands on a chosen card
 * and no card is marked. It keeps to column headers or the floor. A person
 * may still carry Pip to any card by hand: that is their choice, not a hint.
 *
 * Input: drag the sprite, or focus it and use the arrow keys, to carry Pip.
 * Escape hands it back to the rules. A press without a drag is a pat.
 *
 * A page that wants one Ghost uses PipGhost.mount(payload), update(payload)
 * and unmount(). Tests and richer hosts build their own with create().
 */
(function (root, factory) {
  'use strict';
  var local = typeof module === 'object' && module !== null && typeof module.exports === 'object' && typeof require === 'function' ? require : null;
  var api = factory(root, local);
  if (local) {
    module.exports = api;
  } else {
    root.PipGhost = api;
  }
}(typeof window !== 'undefined' ? window : globalThis, function (root, local) {
  'use strict';

  var BEHAVIORS = ['perch_card', 'patrol_column', 'inspect_blocked', 'carry_parcel', 'stay'];
  var ALIASES = { perch_stale: 'perch_card', patrol_wip: 'patrol_column', inspect_blocker: 'inspect_blocked', deliver_parcel: 'carry_parcel' };
  var CARDS = '.task-board[data-task-id]';
  var CARDS_FALLBACK = '.task-board';
  var HEADERS = '.board-column-header';
  var BOARD = '#board';
  var CENTRE = [[0.5, 0]];
  var MARKER_KINDS = [['ship', 'sprout'], ['stale', 'crate'], ['blocked', 'rope']];
  var MARKER_LIMIT = 24;
  var SPRITE_LABEL = 'Pip. Press to pat. Drag, or use the arrow keys, to carry. Escape lets go.';

  function hasOwn(object, key) { return Object.prototype.hasOwnProperty.call(object, key); }
  function isMap(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
  function finite(x) { return typeof x === 'number' && isFinite(x); }
  function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, x)); }
  function whole(x, lo, hi, fallback) { return finite(x) && Math.floor(x) === x && x >= lo && x <= hi ? x : fallback; }

  // A task or column id is trusted only as a plain whole number.
  function wholeId(value) {
    var text = typeof value === 'number' && finite(value) ? String(value) : typeof value === 'string' ? value : '';
    return /^\d{1,15}$/.test(text) ? text : null;
  }

  /** The declared Ghost behavior for an intent, with the long-hand aliases. Anything unknown stays. */
  function behaviorOf(intent) {
    if (typeof intent !== 'string') { return 'stay'; }
    if (BEHAVIORS.indexOf(intent) >= 0) { return intent; }
    return hasOwn(ALIASES, intent) ? ALIASES[intent] : 'stay';
  }

  function viewOf(doc, win) {
    var el = doc && doc.documentElement ? doc.documentElement : {};
    return {
      width: win && finite(win.innerWidth) ? win.innerWidth : finite(el.clientWidth) ? el.clientWidth : 0,
      height: win && finite(win.innerHeight) ? win.innerHeight : finite(el.clientHeight) ? el.clientHeight : 0
    };
  }

  function floorOf(view) {
    return { kind: 'floor', id: 'floor', taskId: null, columnId: null, left: 0, right: view.width, top: view.height, bottom: view.height, width: view.width, el: null };
  }

  function query(doc, selector) {
    var list;
    if (!doc || typeof doc.querySelectorAll !== 'function') { return []; }
    try { list = doc.querySelectorAll(selector); } catch (error) { return []; }
    return list && finite(list.length) ? list : [];
  }

  /**
   * Measures the perches on the page: visible column headers, then visible
   * task cards, then the viewport floor, which is always last and always there.
   * A perch is kept when its top edge is on screen and more than minWidth
   * (60 px) of it is inside the viewport.
   */
  function scanPerches(doc, win, options) {
    var o = isMap(options) ? options : {}, view = viewOf(doc, win), out = [], seen = {};
    var minWidth = finite(o.minWidth) ? o.minWidth : 60, inset = finite(o.topInset) ? o.topInset : 0;
    function collect(list, kind) {
      var i, el, rect, left, right, taskId, columnId, id;
      for (i = 0; i < list.length; i++) {
        el = list[i];
        rect = el && typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        if (!rect || !finite(rect.left) || !finite(rect.right) || !finite(rect.top) || !finite(rect.bottom)) { continue; }
        left = Math.max(0, rect.left);
        right = Math.min(view.width, rect.right);
        if (!(right - left > minWidth) || rect.top < inset || rect.top > view.height - 4) { continue; }
        taskId = kind === 'card' ? wholeId(el.getAttribute('data-task-id')) : null;
        columnId = wholeId(el.getAttribute('data-column-id'));
        id = kind === 'card' ? (taskId !== null ? 'card:' + taskId : 'card@' + i) : (columnId !== null ? 'header:' + columnId : 'header@' + i);
        if (hasOwn(seen, id)) { continue; }
        seen[id] = true;
        out.push({ kind: kind, id: id, taskId: taskId, columnId: columnId, left: left, right: right, top: rect.top, bottom: Math.min(view.height, Math.max(rect.top, rect.bottom)), width: right - left, el: el });
      }
    }
    var cards = query(doc, CARDS);
    collect(query(doc, HEADERS), 'header');
    collect(cards.length > 0 ? cards : query(doc, CARDS_FALLBACK), 'card');
    out.push(floorOf(view));
    return out;
  }

  function find(perches, id) {
    var i;
    for (i = 0; i < perches.length; i++) { if (perches[i].id === id) { return perches[i]; } }
    return null;
  }

  /**
   * Picks the perch for an intent. context: {safeCopy, targets, current}.
   * targets holds task ids, one id or a list: {perch, stale} for perch_card
   * (perch wins), {blocked} for inspect_blocked, {ship} for carry_parcel, and
   * a column id {column} for patrol_column. Returns {perch, targeted}.
   *
   * Unless safeCopy is exactly false, cards and targets are ignored outright:
   * Pip patrols a visible column header, or the floor when there is none.
   */
  function chooseTarget(perches, intent, context) {
    var c = isMap(context) ? context : {}, list = Array.isArray(perches) ? perches : [];
    var safe = c.safeCopy !== false, targets = !safe && isMap(c.targets) ? c.targets : {};
    var behavior = behaviorOf(intent), headers = [], cards = [], floor = null, current = null, i, hit;
    for (i = 0; i < list.length; i++) {
      if (!isMap(list[i])) { continue; }
      if (list[i].kind === 'header') { headers.push(list[i]); }
      if (list[i].kind === 'card' && !safe) { cards.push(list[i]); }
      if (list[i].kind === 'floor') { floor = list[i]; }
    }
    floor = floor || floorOf({ width: 0, height: 0 });
    if (typeof c.current === 'string') { current = find(cards, c.current) || find(headers, c.current) || (c.current === 'floor' ? floor : null); }

    function task(ids) {
      var wanted = Array.isArray(ids) ? ids : [ids], n, m, id;
      for (n = 0; n < wanted.length; n++) {
        id = wholeId(wanted[n]);
        for (m = 0; id !== null && m < cards.length; m++) { if (cards[m].taskId === id) { return cards[m]; } }
      }
      return null;
    }
    function column(id) {
      var wanted = wholeId(id), n;
      for (n = 0; wanted !== null && n < headers.length; n++) { if (headers[n].columnId === wanted) { return headers[n]; } }
      return null;
    }
    function fallback() {
      return { perch: current && current.kind === 'header' ? current : headers[0] || floor, targeted: false };
    }

    if (behavior === 'perch_card') {
      hit = task(targets.perch) || task(targets.stale);
      if (hit) { return { perch: hit, targeted: true }; }
      return current && current.kind === 'card' ? { perch: current, targeted: false } : fallback();
    }
    if (behavior === 'inspect_blocked' || behavior === 'carry_parcel') {
      hit = task(behavior === 'inspect_blocked' ? targets.blocked : targets.ship);
      return hit ? { perch: hit, targeted: true } : fallback();
    }
    if (behavior === 'patrol_column') {
      hit = column(targets.column);
      return hit ? { perch: hit, targeted: true } : fallback();
    }
    return current ? { perch: current, targeted: false } : fallback();
  }

  /**
   * Turns a waypoint on a perch into viewport pixels: where Pip's feet go.
   * size.half keeps the sprite's half width on the perch. A point that falls
   * outside the viewport, or a perch that cannot be measured, resolves to the
   * viewport floor instead. Returns {x, y, floor}.
   */
  function resolvePoint(perch, waypoint, view, size) {
    var v = isMap(view) ? view : {}, width = finite(v.width) ? v.width : 0, height = finite(v.height) ? v.height : 0;
    var half = isMap(size) && finite(size.half) ? Math.max(0, size.half) : 0;
    var wx = Array.isArray(waypoint) && finite(waypoint[0]) ? clamp(waypoint[0], 0, 1) : 0.5;
    var wy = Array.isArray(waypoint) && finite(waypoint[1]) ? clamp(waypoint[1], 0, 1) : 0;
    var x = NaN, y = NaN;
    if (isMap(perch) && finite(perch.left) && finite(perch.right) && finite(perch.top) && finite(perch.bottom)) {
      x = perch.left + wx * (perch.right - perch.left);
      x = perch.left + half <= perch.right - half ? clamp(x, perch.left + half, perch.right - half) : (perch.left + perch.right) / 2;
      x = Math.round(x);
      y = Math.round(perch.top + wy * (perch.bottom - perch.top));
      if (x >= 0 && x <= width && y >= 0 && y <= height) { return { x: x, y: y, floor: false }; }
    }
    return { x: finite(x) ? Math.round(clamp(x, Math.min(half, width / 2), Math.max(width - half, width / 2))) : Math.round(width / 2), y: height, floor: true };
  }

  function usable(entry) {
    var i;
    if (!isMap(entry) || typeof entry.behavior !== 'string' || !Array.isArray(entry.waypoints) || entry.waypoints.length === 0) { return false; }
    for (i = 0; i < entry.waypoints.length; i++) { if (!Array.isArray(entry.waypoints[i])) { return false; } }
    return true;
  }

  /**
   * The waypoints to walk for a behavior, from ghost pack entries. Conditional
   * paths that match the facts come first and take turns; the unconditional
   * path is the fallback. Without an engine only unconditional paths are read.
   */
  function pickPath(paths, behavior, values, engine, turn) {
    var entries = (Array.isArray(paths) ? paths : []).filter(usable), matched = null, n = whole(turn, 0, 1e9, 0);
    if (engine && typeof engine.ghostPaths === 'function') {
      try { matched = engine.ghostPaths({ paths: entries }, isMap(values) ? values : {}, behavior); } catch (error) { matched = null; }
    }
    if (!Array.isArray(matched)) {
      matched = entries.filter(function (entry) { return entry.behavior === behavior && entry.when === true; });
    }
    matched = matched.filter(usable);
    return matched.length > 0 ? matched[n % matched.length].waypoints : CENTRE;
  }

  // ------------------------------------------------------------------ walker

  /**
   * Builds a Ghost walker. Nothing touches the page until enter().
   *
   * options: {document, window, root, renderer, engine, character, rules,
   * paths, scale, fps, autoTick, reducedMotion, pinTicks, topInset, origin,
   * onAction(name), onMove({x, y, perch})}. rules is the assembled rule set
   * (its paths and surfaces are read); paths may pass ghost pack entries
   * directly. topInset skips perches under a fixed page header. origin is
   * where Pip jumps from. onAction names are pat and frame.
   *
   * Returns {enter, leave, step, update, reflow, state, anchor}.
   *   update({decision, values, safeCopy, targets, stage, character,
   *           reducedMotion})                             the latest state
   *   enter() / leave()   start and stop Ghost mode; leave removes everything
   *   step()              one tick, when autoTick is false
   */
  function create(options) {
    var o = isMap(options) ? options : {};
    var doc = o.document || (typeof document !== 'undefined' ? document : null);
    var win = o.window || (typeof window !== 'undefined' ? window : null);
    var rules = isMap(o.rules) ? o.rules : null, surfaces = rules && isMap(rules.surfaces) ? rules.surfaces : {};
    var paths = Array.isArray(o.paths) ? o.paths : rules && Array.isArray(rules.paths) ? rules.paths : [];
    var engine = o.engine || (root && root.PipEngine) || null;
    var renderer = o.renderer || (root && root.PipRenderer) || null;
    var character = isMap(o.character) ? o.character : null;
    var scale = whole(o.scale, 1, 8, 2);
    var jumpFrames = whole(surfaces.jump_frames, 1, 60, 8);
    var minWidth = finite(surfaces.perch_min_width_px) ? surfaces.perch_min_width_px : 60;
    var pinTicks = whole(o.pinTicks, 1, 1e6, 150);
    var size = measure(character);
    var forcedStill = typeof o.reducedMotion === 'boolean' ? o.reducedMotion : null;
    var STEP = 3 * scale, NUDGE = 16, DWELL = 4, RESCAN = 10;

    var active = false, layer = null, markerBox = null, sprite = null, canvas = null, pill = null;
    var listeners = [], observer = null, observed = null, frameRequest = null, ticker = null, media = null;
    var perches = [], view = { width: 0, height: 0 }, dirty = true, ticks = 0, still = false;
    var decision = {}, values = {}, safeCopy, targets = {}, stage = null, behavior = 'stay';
    var pos = { x: 0, y: 0 }, perchId = null, last = null, jump = null, path = null, turn = 0, waypoint = 0, dwell = DWELL;
    var held = false, hovered = false, focused = false, drag = null, quiet = false, pinned = null, pinLeft = 0;
    var walking = false, facing = -1, painted = '', markers = {}, markerSize = {}, markerCount = 0, moved = '';

    if (!renderer && local) {
      try { renderer = local('./pip-renderer.js'); } catch (error) { renderer = null; }
    }

    // The sprite box: the pack's grid plus the one pixel halo pad, at this scale.
    function measure(pack) {
      var grid = pack && isMap(pack.grid) ? pack.grid : {};
      var gridWidth = whole(grid.width, 1, 64, 24), gridHeight = whole(grid.height, 1, 64, 20);
      return { half: (gridWidth + 2) * scale / 2, width: (gridWidth + 2) * scale, height: (gridHeight + 2) * scale, feet: (gridHeight + 1) * scale };
    }

    function reduced() {
      if (forcedStill !== null) { return forcedStill; }
      return still || !!(media && media.matches);
    }
    function paused() { return hovered || focused; }
    function byId(id) { return id === null ? null : find(perches, id); }
    function floor() { return perches.length > 0 ? perches[perches.length - 1] : floorOf(view); }
    function notify(name) { if (typeof o.onAction === 'function') { o.onAction(name); } }

    function poseNow() {
      if (held) { return 'worry'; }
      if (jump) { return 'hop'; }
      if (walking) { return 'walk'; }
      return typeof decision.pose === 'string' ? decision.pose : 'groom';
    }

    function listen(target, type, handler, config) {
      if (!target || typeof target.addEventListener !== 'function') { return; }
      target.addEventListener(type, handler, config);
      listeners.push([target, type, handler, config]);
    }

    function element(tag, className) {
      var el = doc.createElement(tag);
      el.className = className;
      return el;
    }

    // ------------------------------------------------------------ measuring

    function watchBoard() {
      var board = doc && typeof doc.querySelector === 'function' ? doc.querySelector(BOARD) : null;
      var Observer = (win && win.MutationObserver) || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
      if (board === observed) { return; }
      if (observer) { observer.disconnect(); observer = null; }
      observed = board;
      if (!board || !Observer) { return; }
      observer = new Observer(invalidate);
      observer.observe(board, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
    }

    function rescan() {
      dirty = false;
      view = viewOf(doc, win);
      perches = scanPerches(doc, win, { minWidth: minWidth, topInset: o.topInset });
      watchBoard();
      syncMarkers();
    }

    // Keeps Pip glued to its perch between ticks, so a scrolling board never leaves it behind.
    function follow() {
      var perch = byId(perchId);
      if (!perch || !last || jump || held) { return; }
      pos.x += Math.round(perch.left - last.left);
      pos.y += Math.round(perch.top - last.top);
      last = { left: perch.left, top: perch.top };
    }

    function land(point, perch) {
      pos.x = point.x;
      pos.y = point.y;
      perchId = point.floor ? 'floor' : perch.id;
      perch = byId(perchId) || floor();
      last = { left: perch.left, top: perch.top };
    }

    function reflow() {
      frameRequest = null;
      if (!active) { return; }
      rescan();
      follow();
      draw();
    }

    function invalidate() {
      dirty = true;
      if (frameRequest === null && win && typeof win.requestAnimationFrame === 'function') { frameRequest = win.requestAnimationFrame(reflow); }
    }

    // -------------------------------------------------------------- markers

    function wantedMarkers() {
      var out = [], perCard = {}, k, i, ids, id, perch, key;
      if (safeCopy !== false) { return out; }
      for (k = 0; k < MARKER_KINDS.length; k++) {
        ids = targets[MARKER_KINDS[k][0]];
        ids = Array.isArray(ids) ? ids : [ids];
        for (i = 0; i < ids.length && out.length < MARKER_LIMIT; i++) {
          id = wholeId(ids[i]);
          perch = id === null ? null : byId('card:' + id);
          key = perch ? MARKER_KINDS[k][1] + ' ' + perch.id : null;
          if (!perch || out.some(function (item) { return item.key === key; })) { continue; }
          perCard[perch.id] = (perCard[perch.id] || 0) + 1;
          out.push({ key: key, kind: MARKER_KINDS[k][1], perch: perch, slot: perCard[perch.id] - 1 });
        }
      }
      return out;
    }

    function syncMarkers() {
      var wanted = markerBox ? wantedMarkers() : [], keep = {}, i, item, node, picture, context, drawn, key;
      for (i = 0; i < wanted.length; i++) {
        item = wanted[i];
        keep[item.key] = true;
        node = hasOwn(markers, item.key) ? markers[item.key] : null;
        if (!node) {
          node = element('span', 'pip-marker pip-marker--' + item.kind);
          node.setAttribute('aria-hidden', 'true');
          picture = element('canvas', 'pip-marker__canvas');
          node.appendChild(picture);
          context = renderer && typeof picture.getContext === 'function' ? picture.getContext('2d') : null;
          if (context) {
            try {
              drawn = renderer.renderMarker(context, item.kind, { scale: scale, engine: engine || undefined });
              markerSize[item.kind] = { width: drawn.width * drawn.scale, height: drawn.height * drawn.scale };
            } catch (error) { context = null; }
          }
          markerBox.appendChild(node);
          markers[item.key] = node;
        }
        drawn = hasOwn(markerSize, item.kind) ? markerSize[item.kind] : { width: 9 * scale, height: 8 * scale };
        // Bottom-right on the card's top edge, one halo pixel over it, later markers stepping left.
        node.style.transform = 'translate(' + Math.round(item.perch.right - 6 - (item.slot + 1) * (9 * scale + 2)) + 'px, ' + Math.round(item.perch.top - drawn.height + scale) + 'px)';
      }
      for (key in markers) {
        if (hasOwn(markers, key) && !hasOwn(keep, key)) {
          if (markers[key].parentNode) { markers[key].parentNode.removeChild(markers[key]); }
          delete markers[key];
        }
      }
      markerCount = wanted.length;
    }

    // --------------------------------------------------------------- moving

    function currentPath() {
      if (path === null) { path = pickPath(paths, behavior, values, engine, turn); }
      return path;
    }

    function advance() {
      var still_ = reduced(), choice, target, route, goal, end, k, dx, dy;
      walking = false;
      if (held) { return; }
      if (pinned !== null && (--pinLeft <= 0 || !byId(pinned))) { pinned = null; }

      if (jump) {
        target = byId(jump.to);
        if (!target) {
          // The perch went away mid-air: the jump is cancelled to the viewport floor.
          jump.to = 'floor';
          target = floor();
        }
        end = resolvePoint(target, jump.waypoint, view, size);
        jump.t++;
        k = jump.t / jump.n;
        pos.x = Math.round(jump.x0 + (end.x - jump.x0) * k);
        pos.y = Math.round(jump.y0 + (end.y - jump.y0) * k - Math.sin(Math.PI * k) * jump.arc);
        if (jump.t >= jump.n) {
          jump = null;
          land(end, target);
          dwell = DWELL;
        }
        return;
      }

      target = pinned !== null ? byId(pinned) : chooseTarget(perches, behavior, { safeCopy: safeCopy, targets: targets, current: perchId }).perch;
      if (pinned !== null) {
        pos.x = Math.round(clamp(pos.x, Math.min(target.left + size.half, target.right), Math.max(target.right - size.half, target.left)));
        pos.y = Math.round(target.top);
        last = { left: target.left, top: target.top };
        return;
      }
      route = currentPath();
      if (target.id !== perchId) {
        waypoint = 0;
        end = resolvePoint(target, route[0], view, size);
        if (still_) {
          land(end, target);
        } else {
          facing = end.x < pos.x ? -1 : 1;
          jump = { x0: pos.x, y0: pos.y, to: target.id, waypoint: route[0], t: 0, n: jumpFrames, arc: clamp(Math.abs(end.y - pos.y) / 3 + 10 * scale, 12 * scale, 30 * scale) };
        }
        return;
      }
      goal = resolvePoint(target, route[still_ ? 0 : waypoint % route.length], view, size);
      if (still_) {
        land(goal, target);
        return;
      }
      if (paused()) {
        pos.y = Math.round(target.top + (pos.y - (last ? last.top : target.top)));
        last = { left: target.left, top: target.top };
        return;
      }
      dx = goal.x - pos.x;
      dy = goal.y - pos.y;
      if (dx !== 0 || dy !== 0) {
        if (dx !== 0) { facing = dx < 0 ? -1 : 1; }
        pos.x += clamp(dx, -STEP, STEP);
        pos.y += clamp(dy, -STEP, STEP);
        walking = dx !== 0;
        last = { left: target.left, top: target.top };
        return;
      }
      if (--dwell <= 0) {
        dwell = DWELL;
        waypoint++;
        if (waypoint >= route.length) {
          waypoint = 0;
          turn++;
          path = null;
        }
      }
    }

    function draw() {
      var pose, key, context, frame, at, above;
      if (!sprite) { return; }
      sprite.style.transform = 'translate(' + Math.round(pos.x - size.half) + 'px, ' + Math.round(pos.y - size.feet) + 'px)';
      if (held) { sprite.setAttribute('data-pip-held', 'true'); } else { sprite.removeAttribute('data-pip-held'); }
      // The pill rides above Pip's head, or below its feet when the head is near the top of the viewport.
      above = pos.y - size.feet - 4;
      if (above < 24) { pill.setAttribute('data-pip-below', 'true'); } else { pill.removeAttribute('data-pip-below'); }
      pill.style.transform = 'translate(' + Math.round(pos.x) + 'px, ' + Math.round(above < 24 ? pos.y + 4 : above) + 'px)';
      pose = poseNow();
      at = pos.x + ' ' + pos.y + ' ' + perchId;
      if (at !== moved && typeof o.onMove === 'function') { o.onMove({ x: pos.x, y: pos.y, perch: perchId }); }
      moved = at;
      if (!renderer || !canvas || typeof canvas.getContext !== 'function') { return; }
      try {
        frame = typeof renderer.poseFrame === 'function' ? renderer.poseFrame(character, pose, ticks * 180, reduced()) : ticks;
        key = [pose, frame, facing, stage, (decision.accessories || []).join(',')].join('|');
        if (key === painted) { return; }
        context = canvas.getContext('2d');
        if (!context) { return; }
        renderer.renderGhostFrame(context, character, {
          stage: typeof stage === 'string' ? stage : values['pet.state.stage'],
          pose: pose,
          frame: frame,
          accessories: Array.isArray(decision.accessories) ? decision.accessories : [],
          flip: facing === 1
        }, { scale: scale, engine: engine || undefined });
        painted = key;
      } catch (error) {
        // A pack that is missing or cannot be drawn leaves the styled hit target in place.
        // Ghost mode keeps working, and the next frame tries again.
        painted = '';
      }
    }

    // ---------------------------------------------------------------- input

    function pin(perch, x) {
      perchId = perch.id;
      pinned = perch.id;
      pinLeft = pinTicks;
      jump = null;
      pos.x = Math.round(clamp(x, Math.min(perch.left + size.half, perch.right), Math.max(perch.right - size.half, perch.left)));
      pos.y = Math.round(perch.top);
      last = { left: perch.left, top: perch.top };
    }

    // Where a drop lands: the perch under the point, else the first perch below it, else the floor.
    function perchAt(x, y) {
      var best = null, below = null, i, p;
      for (i = 0; i < perches.length; i++) {
        p = perches[i];
        if (p.kind === 'floor' || x < p.left || x > p.right) { continue; }
        if (y >= p.top - size.height && y <= p.bottom && (!best || p.top > best.top)) { best = p; }
        if (p.top >= y && (!below || p.top < below.top)) { below = p; }
      }
      return best || below || floor();
    }

    function neighbour(direction) {
      var here = byId(perchId) || floor(), best = null, score, bestScore = Infinity, i, p;
      for (i = 0; i < perches.length; i++) {
        p = perches[i];
        if (p.id === here.id) { continue; }
        if (direction === 'up' || direction === 'down') {
          if (pos.x < p.left || pos.x > p.right) { continue; }
          if (direction === 'up' ? !(p.top < pos.y) : !(p.top > pos.y)) { continue; }
          score = Math.abs(p.top - pos.y);
        } else {
          if (p.kind === 'floor') { continue; }
          if (direction === 'left' ? !(p.right <= here.left) : !(p.left >= here.right)) { continue; }
          score = (direction === 'left' ? here.left - p.right : p.left - here.right) * 10000 + Math.abs(p.top - pos.y);
        }
        if (score < bestScore) { bestScore = score; best = p; }
      }
      return best;
    }

    function onKey(event) {
      var key = event && event.key, here, next, x, step = event && event.shiftKey ? NUDGE * 3 : NUDGE;
      if (key === 'Escape') {
        pinned = null;
        event.preventDefault();
        return;
      }
      if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'ArrowUp' && key !== 'ArrowDown') { return; }
      event.preventDefault();
      if (dirty) { rescan(); }
      here = byId(perchId) || floor();
      if (key === 'ArrowUp' || key === 'ArrowDown') {
        next = neighbour(key === 'ArrowUp' ? 'up' : 'down');
        if (next) { pin(next, pos.x); } else { pin(here, pos.x); }
      } else {
        x = pos.x + (key === 'ArrowLeft' ? -step : step);
        facing = key === 'ArrowLeft' ? -1 : 1;
        next = x < here.left + size.half || x > here.right - size.half ? neighbour(key === 'ArrowLeft' ? 'left' : 'right') : null;
        if (next) { pin(next, key === 'ArrowLeft' ? next.right : next.left); } else { pin(here, x); }
      }
      draw();
    }

    function onDown(event) {
      if (!event || (finite(event.button) && event.button !== 0)) { return; }
      quiet = false;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, dx: pos.x - event.clientX, dy: pos.y - event.clientY, moved: false };
      if (typeof sprite.setPointerCapture === 'function') {
        try { sprite.setPointerCapture(event.pointerId); } catch (error) { /* a stale pointer id is harmless */ }
      }
    }

    function onDrag(event) {
      if (!drag || !event || event.pointerId !== drag.id) { return; }
      if (!drag.moved && Math.abs(event.clientX - drag.x) + Math.abs(event.clientY - drag.y) < 5) { return; }
      drag.moved = true;
      held = true;
      jump = null;
      pos.x = Math.round(event.clientX + drag.dx);
      pos.y = Math.round(event.clientY + drag.dy);
      draw();
    }

    function onUp(event) {
      var was = drag;
      drag = null;
      if (!was || !was.moved) { return; }
      held = false;
      quiet = true;
      if (dirty) { rescan(); }
      pin(perchAt(finite(event && event.clientX) ? event.clientX : pos.x, finite(event && event.clientY) ? event.clientY : pos.y), finite(event && event.clientX) ? event.clientX : pos.x);
      draw();
    }

    function onClick() {
      if (quiet) { quiet = false; return; }
      notify('pat');
    }

    // ------------------------------------------------------------ lifecycle

    function build() {
      var label, pat, frame;
      layer = element('div', 'pip-ghost-layer');
      markerBox = element('div', 'pip-ghost-markers');
      sprite = element('button', 'pip-ghost-sprite');
      sprite.setAttribute('type', 'button');
      sprite.setAttribute('aria-label', SPRITE_LABEL);
      canvas = element('canvas', 'pip-ghost-canvas');
      canvas.setAttribute('aria-hidden', 'true');
      pill = element('span', 'pip-ghost-pill');
      pill.setAttribute('role', 'toolbar');
      pill.setAttribute('aria-label', 'Pip, Ghost mode');
      label = element('span', 'pip-ghost-pill__label');
      label.textContent = 'Ghost';
      pat = element('button', 'pip-ghost-pill__button');
      pat.setAttribute('type', 'button');
      pat.setAttribute('data-pip-action', 'pat');
      pat.textContent = 'Pat';
      frame = element('button', 'pip-ghost-pill__button');
      frame.setAttribute('type', 'button');
      frame.setAttribute('data-pip-action', 'frame');
      frame.setAttribute('title', 'Back to the Paper frame');
      frame.textContent = 'Frame';
      pill.appendChild(label);
      pill.appendChild(pat);
      pill.appendChild(frame);
      sprite.appendChild(canvas);
      layer.appendChild(markerBox);
      layer.appendChild(sprite);
      layer.appendChild(pill);

      listen(sprite, 'pointerdown', onDown);
      listen(sprite, 'pointermove', onDrag);
      listen(sprite, 'pointerup', onUp);
      listen(sprite, 'pointercancel', onUp);
      listen(sprite, 'pointerenter', function () { hovered = true; });
      listen(sprite, 'pointerleave', function () { hovered = false; });
      listen(sprite, 'focus', function () { focused = true; });
      listen(sprite, 'blur', function () { focused = false; });
      listen(sprite, 'keydown', onKey);
      listen(sprite, 'click', onClick);
      listen(pat, 'click', function () { notify('pat'); });
      listen(frame, 'click', function () { notify('frame'); });
      listen(win, 'scroll', invalidate, { capture: true, passive: true });
      listen(win, 'resize', invalidate);
    }

    function enter() {
      var host;
      if (active || !doc || typeof doc.createElement !== 'function') { return api; }
      host = o.root || doc.body;
      if (!host || typeof host.appendChild !== 'function') { return api; }
      build();
      host.appendChild(layer);
      media = win && typeof win.matchMedia === 'function' ? win.matchMedia('(prefers-reduced-motion: reduce)') : null;
      active = true;
      painted = '';
      moved = '';
      jump = null;
      held = hovered = focused = false;
      pinned = null;
      rescan();
      // Pip starts where the Paper window was (origin), or already standing on the viewport floor.
      if (isMap(o.origin) && finite(o.origin.x) && finite(o.origin.y)) {
        perchId = null;
        last = null;
        pos = { x: Math.round(o.origin.x), y: Math.round(o.origin.y) };
      } else {
        land({ x: Math.round(clamp(view.width - size.width * 2, size.half, Math.max(size.half, view.width - size.half))), y: view.height, floor: true }, floor());
      }
      if (o.autoTick !== false && renderer && typeof renderer.createTicker === 'function') {
        ticker = renderer.createTicker({ fps: finite(o.fps) ? o.fps : 6, document: doc, onTick: function (info) { still = info.still === true; step(); } });
        ticker.start();
      }
      draw();
      return api;
    }

    function leave() {
      var i, key;
      for (i = 0; i < listeners.length; i++) { listeners[i][0].removeEventListener(listeners[i][1], listeners[i][2], listeners[i][3]); }
      listeners = [];
      if (observer) { observer.disconnect(); }
      observer = null;
      observed = null;
      if (ticker) { ticker.stop(); }
      ticker = null;
      if (frameRequest !== null && win && typeof win.cancelAnimationFrame === 'function') { win.cancelAnimationFrame(frameRequest); }
      frameRequest = null;
      for (key in markers) { if (hasOwn(markers, key)) { delete markers[key]; } }
      markerCount = 0;
      if (layer && layer.parentNode) { layer.parentNode.removeChild(layer); }
      layer = markerBox = sprite = canvas = pill = media = null;
      active = held = hovered = focused = walking = false;
      drag = jump = null;
      pinned = null;
      return api;
    }

    function step() {
      if (!active) { return api; }
      ticks++;
      quiet = false;
      if (dirty || ticks % RESCAN === 0) { rescan(); }
      advance();
      draw();
      return api;
    }

    function update(next) {
      var s = isMap(next) ? next : {}, was = behavior;
      decision = isMap(s.decision) ? s.decision : {};
      values = isMap(s.values) ? s.values : {};
      safeCopy = s.safeCopy;
      targets = isMap(s.targets) ? s.targets : {};
      stage = typeof s.stage === 'string' ? s.stage : null;
      if (typeof s.reducedMotion === 'boolean') { forcedStill = s.reducedMotion; }
      if (isMap(s.character) && s.character !== character) {
        character = s.character;
        size = measure(character);
        painted = '';
      }
      behavior = behaviorOf(decision.ghost);
      if (behavior !== was) {
        waypoint = 0;
        turn = 0;
      }
      path = null;
      if (active) { syncMarkers(); }
      return api;
    }

    function state() {
      return {
        active: active, x: pos.x, y: pos.y, perch: perchId, behavior: behavior, pose: poseNow(), facing: facing,
        held: held, paused: paused(), pinned: pinned, jumping: jump !== null, markers: markerCount
      };
    }

    /** The sprite's box in viewport pixels, for placing a speech bubble beside it. */
    function anchor() {
      return { left: Math.round(pos.x - size.half), top: Math.round(pos.y - size.feet), width: size.width, height: size.height };
    }

    var api = { enter: enter, leave: leave, step: step, update: update, reflow: reflow, state: state, anchor: anchor };
    return api;
  }

  // ------------------------------------------------------------ shared ghost

  var shared = null, sharedHost = {};

  function call(fn, argument) {
    if (typeof fn !== 'function') { return false; }
    fn(argument);
    return true;
  }

  // Pat and Frame from the pill, handed to whichever callback the host gave.
  function relay(name) {
    var h = sharedHost;
    if (name === 'pat') { return call(h.onInteract, 'pat') || call(h.onAction, 'pat'); }
    return call(h.onExit) || call(h.onSwitchView, 'paper') || call(h.onAction, name);
  }

  // A host payload as walker state. facts is read as values. With no targets
  // given, the stale card named by the server payload is the one to perch on.
  function stateOf(payload) {
    var p = isMap(payload) ? payload : {}, targets = isMap(p.targets) ? p.targets : null, server = isMap(p.payload) ? p.payload : null, stale;
    if (!targets && server && isMap(server.stale_target)) {
      stale = wholeId(server.stale_target.task_id);
      targets = stale !== null ? { stale: [stale] } : null;
    }
    return {
      decision: p.decision, values: isMap(p.values) ? p.values : p.facts, safeCopy: p.safeCopy, targets: targets || {},
      stage: p.stage, character: p.character, reducedMotion: p.reducedMotion
    };
  }

  /**
   * Starts the page's one Ghost. payload: {character, decision, facts,
   * safeCopy, reducedMotion, targets, paths or rules, onInteract('pat'),
   * onExit()}, plus any create() option. Mounting again only updates it.
   */
  function mount(payload) {
    var p = isMap(payload) ? payload : {};
    if (!shared) {
      sharedHost = p;
      shared = create({
        document: p.document || p.doc, window: p.window || p.win, root: p.host, renderer: p.renderer, engine: p.engine,
        character: p.character, rules: p.rules, paths: p.paths, scale: p.scale, fps: p.fps, autoTick: p.autoTick,
        origin: p.origin, topInset: p.topInset, pinTicks: p.pinTicks, onMove: p.onMove, onAction: relay
      });
    }
    shared.update(stateOf(p));
    shared.enter();
    return shared;
  }

  /** Feeds the mounted Ghost its latest state. Returns it, or null when none is mounted. */
  function update(payload) {
    return shared ? shared.update(stateOf(payload)) : null;
  }

  /** Ends Ghost mode and removes everything it built. */
  function unmount() {
    if (shared) { shared.leave(); }
    shared = null;
    sharedHost = {};
  }

  return {
    BEHAVIORS: BEHAVIORS,
    mount: mount,
    update: update,
    unmount: unmount,
    behaviorOf: behaviorOf,
    scanPerches: scanPerches,
    chooseTarget: chooseTarget,
    resolvePoint: resolvePoint,
    pickPath: pickPath,
    create: create
  };
}));
