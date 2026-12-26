/**
 * Pip at the glass: nose and paws pressed to our side of the pane.
 *
 * draw(bitmap, model, tick, still) paints over a finished 160x96 room, in the
 * renderer's own pixel values. It needs only the bitmap's w, h and d, reads no
 * text and keeps no state: the same arguments give the same pixels.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module !== null && typeof module.exports === 'object') {
    module.exports = api;
  } else {
    root.PipGlass = api;
  }
}(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  var CLEAR = 0, DARK = 1, LIGHT = 2;
  var CX = 80;
  var BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
  var BREATH = [7, 9, 10, 9];
  var GLINTS = [[4, 34, 20, 18], [4, 41, 14, 31], [142, 42, 156, 28]];
  // How far below the pane Pip still is, tick by tick, coming up and ducking away.
  var RISE = [70, 34, 12, 3], DUCK = [96, 58, 22, 5];
  var BEANS = [[-11, -3], [-4, -9], [4, -9], [11, -3]];

  function set(b, x, y, value) {
    if (x >= 0 && y >= 0 && x < b.w && y < b.h) { b.d[y * b.w + x] = value; }
  }

  function get(b, x, y) { return x >= 0 && y >= 0 && x < b.w && y < b.h ? b.d[y * b.w + x] : CLEAR; }

  function rect(b, x, y, w, h, value) {
    for (var v = y; v < y + h; v++) { for (var u = x; u < x + w; u++) { set(b, u, v, value); } }
  }

  // power 2 is an ellipse. Higher powers square it off, like Pip's own head.
  function blob(b, cx, cy, rx, ry, power, value) {
    var dy, half;
    for (dy = -ry; dy <= ry; dy++) {
      half = Math.round(rx * Math.pow(1 - Math.pow(Math.abs(dy) / (ry + 0.5), power), 1 / power));
      rect(b, cx - half, cy + dy, half * 2 + 1, 1, value);
    }
  }

  function drawEar(b, side, y) {
    for (var i = 0; i < 26; i++) {
      var tip = CX + side * 41, inner = tip - side * Math.min(24, 2 + i), outer = tip + side * Math.min(5, 2 + (i >> 2));
      rect(b, Math.min(inner, outer), y + 5 + i, Math.abs(outer - inner) + 1, 1, DARK);
    }
    blob(b, CX + side * 36, y + 19, 4, 4, 2, LIGHT);
  }

  function drawEye(b, side, y, blink, night, gaze) {
    var x = CX + side * 22, i, grow = night ? 3 : 0, reach = night ? 2 : 4;
    var px = x - side + Math.round(gaze[0] * reach), py = y + 1 + Math.round(gaze[1] * reach);
    if (blink) {
      for (i = -11; i <= 11; i++) { rect(b, x + i, y + 5 - Math.round(5 * Math.cos(i * Math.PI / 22)), 1, 3, LIGHT); }
      return;
    }
    blob(b, x, y, 14, 14, 2.4, LIGHT);
    blob(b, px, py, 7 + grow, 8 + grow, 2.4, DARK);
    blob(b, px - 3, py - 4, 2, 2, 2, LIGHT);
    rect(b, px + 3, py + 3, 2, 2, LIGHT);
  }

  // A nose flattened on the glass, a small open smile and whiskers bent by the pane.
  function drawMuzzle(b, y) {
    var side, i;
    blob(b, CX, y, 8, 4, 2.4, LIGHT);
    rect(b, CX, y + 5, 1, 4, LIGHT);
    for (side = -1; side <= 1; side += 2) {
      for (i = 0; i <= 12; i++) { rect(b, CX + side * i, y + 8 + Math.round(4 * Math.sin(i * Math.PI / 12)), 1, 2, LIGHT); }
      for (i = 0; i < 16; i++) {
        set(b, CX + side * (28 + i), y + 2 - (i >> 3), LIGHT);
        set(b, CX + side * (28 + i), y + 7 + (i >> 3), LIGHT);
      }
    }
  }

  // Breath fogs the pane, so it lies over everything of Pip's.
  function drawBreath(b, y, size) {
    var u, v;
    for (v = -size; v <= size; v++) {
      for (u = -size * 2; u <= size * 2; u++) {
        if (u * u / 4 + v * v <= size * size && BAYER[((y + v) & 3) * 4 + ((CX + u) & 3)] < 5) { set(b, CX + u, y + v, LIGHT); }
      }
    }
  }

  function drawGlints(b) {
    GLINTS.forEach(function (g) {
      for (var x = g[0]; x <= g[2]; x++) {
        set(b, x, g[1] - (x - g[0]), LIGHT);
        set(b, x, g[1] - (x - g[0]) + 1, DARK);
      }
    });
  }

  // A pressed paw spreads its pad and beans. A lifting one lets them go round again.
  function drawPaw(b, side, y, press) {
    var x = CX + side * 60;
    for (var i = 0; i < b.h; i++) { rect(b, x - 13 - (side > 0 ? i >> 2 : 0), y + i, 27 + (i >> 2), 1, DARK); }
    blob(b, x, y, 17, 16, 2.4, DARK);
    blob(b, x, y + 6, 9 + press, 6, 2.2, LIGHT);
    BEANS.forEach(function (bean) { blob(b, x + bean[0], y + bean[1], 2 + press, 3, 2, LIGHT); });
  }

  function halo(b) {
    var x, y, d = b.d.slice(), out = { w: b.w, h: b.h, d: d };
    for (y = 0; y < b.h; y++) {
      for (x = 0; x < b.w; x++) {
        if (get(b, x, y) === CLEAR && (get(b, x - 1, y) || get(b, x + 1, y) || get(b, x, y - 1) || get(b, x, y + 1)
          || get(b, x - 1, y - 1) || get(b, x + 1, y - 1) || get(b, x - 1, y + 1) || get(b, x + 1, y + 1))) { d[y * b.w + x] = LIGHT; }
      }
    }
    return out;
  }

  function over(b, layer, drop) {
    var outlined = halo(layer), from = drop * b.w;
    for (var i = from; i < b.d.length; i++) { if (outlined.d[i - from] !== CLEAR) { b.d[i] = outlined.d[i - from]; } }
  }

  function dropAt(move) {
    if (move.age >= 0 && move.age !== null && move.age < RISE.length) { return RISE[Math.floor(move.age)]; }
    if (move.left >= 0 && move.left !== null && move.left < DUCK.length) { return DUCK[Math.floor(move.left)]; }
    return 0;
  }

  function look(value) { return isFinite(value) && typeof value === 'number' ? Math.max(-1, Math.min(1, value)) : 0; }

  function layerOf(b) { return { w: b.w, h: b.h, d: new Uint8Array(b.w * b.h) }; }

  /**
   * Paints Pip over the room already in bitmap. model is optional: a true
   * model.weather.night widens the pupils. still holds the resting frame.
   * move is optional too: age and left count ticks since Pip came and until Pip
   * goes, and gaze points the eyes, -1 to 1 each way.
   */
  function draw(bitmap, model, tick, still, move) {
    var moving = still !== true && move ? move : {}, drop = dropAt(moving), eyes = moving.gaze || {};
    var gaze = [look(eyes.x), look(eyes.y)];
    var pip = layerOf(bitmap), paws = layerOf(bitmap);
    var t = still !== true && isFinite(tick) ? Math.abs(Math.floor(tick)) : 0;
    var night = !!(model && model.weather && model.weather.night === true);
    var bob = (t >> 3) % 2, blink = t % 24 > 21, knead = (t >> 2) % 4;
    drawEar(pip, -1, bob);
    drawEar(pip, 1, bob);
    blob(pip, CX, 50 + bob, 46, 34, 4, DARK);
    rect(pip, CX - 42, 70, 85, bitmap.h - 70, DARK);
    drawEye(pip, -1, 40 + bob, blink, night, gaze);
    drawEye(pip, 1, 40 + bob, blink, night, gaze);
    drawMuzzle(pip, 57 + bob);
    drawBreath(pip, 82, BREATH[(t >> 2) % 4]);
    over(bitmap, pip, drop);
    drawGlints(bitmap);
    drawPaw(paws, -1, knead === 1 ? 65 : 66, knead === 1 ? 0 : 1);
    drawPaw(paws, 1, knead === 3 ? 65 : 66, knead === 3 ? 0 : 1);
    over(bitmap, paws, Math.min(bitmap.h, drop * 2));
  }

  return { draw: draw };
}));
