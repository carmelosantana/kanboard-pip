/**
 * Pip's dialogue: every template, safe template and call-to-action label in
 * rules-v1.json, plus two plain-text formatters.
 *
 * Buildless and CSP-safe: no dependencies, no eval, no markup. Everything
 * returned here is plain text; set it with textContent or draw it as-is.
 *
 * Veil: when safe copy applies, a safe template is used. Safe templates are
 * fixed strings with no substitutions, so task IDs, titles, names, links and
 * project labels can never reach them. The same holds for trace readouts.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.PipCopy = api;
  }
}(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  var NEUTRAL = 'Pip is here.';

  // pair(action, line, safeLine): a template and its fixed Veil-safe twin.
  // Non-safe lines may take {title}, {days} and {count}. Safe lines take nothing.
  var RAW = [
    ['happy_hop', 'Hop! That one counted.', 'Hop! Something just counted.'],
    ['pull_print', 'Fresh off the press: “{title}” shipped and verified.', 'Fresh off the press: something shipped and verified.'],
    ['lean_in', 'Heard you. Purrs all around.', 'Heard that. Purrs all around.'],
    ['squint', 'Hmm. That close was quick. Really quick.', 'Hmm. That close was quick. Really quick.'],
    ['eye_roll', 'That is a lot of quick closes in two hours. Pip can count.', 'That is a lot of quick closes in a while. Pip can count.'],
    ['soft_sigh', 'The streak went. One soft sigh, then back to work.', 'A streak went. One soft sigh, then back to work.'],
    ['fresh_start', 'Ribbon gone, cat intact. The next streak starts with the next card.', 'Ribbon gone, cat intact. The next streak starts with the next card.'],
    ['quiet_read', 'Heads-down time. Pip will turn its own pages.', 'Heads-down time. Pip will turn its own pages.'],
    ['night_lamp', 'Lamp on. Late shift, quiet paws.', 'Lamp on. Late shift, quiet paws.'],
    ['curl_up', 'The board is quiet. Pip is curled up and charging.', 'The board is quiet. Pip is curled up and charging.'],
    ['listen_rain', 'Rain on the window. Pip is listening.', 'Rain on the window. Pip is listening.'],
    ['breathe', 'In, and out. Pip is steadying.', 'In, and out. Pip is steadying.'],
    ['nest', 'Pip is making a nest. Soft surfaces only.', 'Pip is making a nest. Soft surfaces only.'],
    ['stand_watch', 'Cap on. Pip is watching the review pile.', 'Cap on. Pip is watching the review pile.'],
    ['lift_lantern', 'Lantern lit. Reviews are overdue; the oldest is {days} days along.', 'Lantern lit. A review is waiting past its due time.'],
    ['draft_ready', 'Bosun drafted a review. Read-only peeking.', 'Bosun drafted a review. Read-only peeking.'],
    ['sort_crates', 'The crate pile is growing. Pip is sorting by what can move now.', 'The crate pile is growing. Pip is sorting by what can move now.'],
    ['finish_one', 'Too many irons. Finishing “{title}” would lighten the load.', 'Too many irons. Finishing one card would lighten the load.'],
    ['study_knot', 'Pip found the knot. It is studying which thread pulls first.', 'Pip found the knot. It is studying which thread pulls first.'],
    ['free_drone', 'A bot is stuck on a blocker. Freeing it would help.', 'A bot is stuck on a blocker. Freeing it would help.'],
    ['wait_here', '“{title}” has been sitting a while. Pip will wait here.', 'Some work has been sitting a while. Pip will wait here.'],
    ['knock', 'Knock knock. “{title}” has been in progress {days} days. Would a first step help?', 'Knock knock. A card has been in progress for days. Would a first step help?'],
    ['check_clock', 'Pip is checking the clock. Streaks like company.', 'Pip is checking the clock. Streaks like company.'],
    ['save_ribbon', 'The ribbon is fraying. One finished card would save it.', 'The ribbon is fraying. One finished card would save it.'],
    ['checkin_due', '{count} check-ins are due. Cadence is a rhythm, not a race.', 'A check-in is due. Cadence is a rhythm, not a race.'],
    ['nap_by_drone', 'Bots on duty. Pip naps beside a drone.', 'Bots on duty. Pip naps beside a drone.'],
    ['watch_drone_work', 'Pip is watching the bots work. Supervisory purring.', 'Pip is watching the bots work. Supervisory purring.'],
    ['play_with_drone', 'Pip batted a paper ball at a bot. The bot is playing along.', 'Pip batted a paper ball at a bot. The bot is playing along.'],
    ['wave', 'A bot just landed. Pip waves.', 'A bot just landed. Pip waves.'],
    ['unpack', 'Parcel delivered. Pip sniffs the box.', 'A parcel was delivered. Pip sniffs the box.'],
    ['pass_ball', 'Pip passes the paper ball to a bot.', 'Pip passes the paper ball to a bot.'],
    ['mail', 'A bot dropped mail in the inbox: {count} still unacknowledged.', 'A bot dropped mail in the inbox. It is waiting on a reply.'],
    ['nap', 'Fuel is low. Pip is taking a nap.', 'Fuel is low. Pip is taking a nap.'],
    ['snack', 'Empty bowl. A snack would help.', 'Empty bowl. Pip is peckish.'],
    ['whistle', 'Verified ships are stacking up. Pip whistles.', 'Verified ships are stacking up. Pip whistles.'],
    ['polish_shelf', 'Pip is polishing the shelf. Good work deserves a clean one.', 'Pip is polishing the shelf. Good work deserves a clean one.'],
    ['idle_groom', 'Nothing pressing. Pip grooms.', 'Nothing pressing. Pip grooms.'],
    ['wander', 'Pip wanders along the shelf.', 'Pip wanders along the shelf.'],
    ['welcome', 'Oh, hello. Pip kept your spot warm.', 'Oh, hello. Pip kept this spot warm.']
  ];

  var TEMPLATES = {};
  RAW.forEach(function (pair) {
    TEMPLATES['pet.' + pair[0]] = pair[1];
    TEMPLATES['pet.safe.' + pair[0]] = pair[2];
  });

  // Used when a non-safe placeholder has no value, so a line still reads well.
  var FALLBACKS = { title: 'that card', days: 'a few', count: 'a few' };

  // Labels for every cta key on an action, plus the common aliases.
  var CTAS = {
    review_finding: 'Review',
    snooze: 'Later',
    view_wip: 'Show WIP',
    view_blockers: 'Show blockers',
    open_oldest: 'Open oldest',
    suggest_split: 'Split it',
    view_checkins: 'Show check-ins',
    feed: 'Feed',
    view_inbox: 'Inbox',
    open_task: 'Open task',
    split_task: 'Split task',
    praise: 'Praise',
    open_bosun_inbox: 'Bosun inbox',
    dismiss: 'Dismiss'
  };

  // Static words only: a readout never echoes a trace or decision string.
  var MODES = {
    celebrate: { doing: 'doing a little hop', why: 'work you shipped was verified' },
    skeptical: { doing: 'squinting at the board', why: 'a card closed a little too quickly to count on its own' },
    reset: { doing: 'stretching out a fresh start', why: 'a streak just ended' },
    focus: { doing: 'reading quietly with its headphones on', why: 'a focus block is running' },
    rest: { doing: 'curled up and resting', why: 'the board has been quiet for a while' },
    recover: { doing: 'breathing slowly', why: 'it has been stretched thin' },
    watch: { doing: 'standing watch with its lantern', why: 'a review is waiting past its due time' },
    pressure: { doing: 'sorting the crates', why: 'work is arriving faster than it is leaving' },
    blocked: { doing: 'studying the knot', why: 'some work is waiting on a blocker' },
    poke: { doing: 'waiting beside the oldest card in progress', why: 'that card has sat for several days' },
    checkin: { doing: 'checking the clock', why: 'a check-in or a streak needs attention' },
    pet_sit: { doing: 'napping beside a helper bot', why: 'you are away and the bots are keeping watch' },
    crew: { doing: 'waving at the helper bots', why: 'the bots are on the board' },
    care: { doing: 'looking for a snack or a nap', why: 'its fuel or energy is low' },
    proud: { doing: 'whistling at its shelf', why: 'verified work has been adding up' },
    idle: { doing: 'sitting quietly', why: 'nothing in particular is pressing' }
  };

  var ACTIONS = {
    happy_hop: 'do a happy hop',
    pull_print: 'pull a fresh print off the press',
    lean_in: 'lean in for a moment',
    squint: 'squint at the board',
    eye_roll: 'roll its eyes',
    soft_sigh: 'give one soft sigh',
    fresh_start: 'stretch out a fresh start',
    quiet_read: 'read quietly',
    night_lamp: 'switch on its lamp',
    curl_up: 'curl up',
    listen_rain: 'listen to the rain',
    breathe: 'breathe slowly',
    nest: 'make a nest',
    stand_watch: 'stand watch',
    lift_lantern: 'lift its lantern toward the review',
    draft_ready: 'point at the draft review',
    sort_crates: 'sort the crates',
    finish_one: 'point at the next card to finish',
    study_knot: 'study the knot',
    free_drone: 'point at the stuck bot',
    wait_here: 'sit and wait',
    knock: 'knock on that card',
    check_clock: 'check the clock',
    save_ribbon: 'point at the fraying ribbon',
    checkin_due: 'tap the clock',
    nap_by_drone: 'nap beside a bot',
    watch_drone_work: 'watch a bot work',
    play_with_drone: 'bat a paper ball at a bot',
    wave: 'wave at a bot',
    unpack: 'sniff the parcel',
    pass_ball: 'pass the paper ball',
    mail: 'point at the inbox',
    nap: 'take a nap',
    snack: 'eye the empty bowl',
    whistle: 'whistle',
    polish_shelf: 'polish the shelf',
    idle_groom: 'groom itself',
    wander: 'wander the shelf',
    welcome: 'welcome you back'
  };

  var GATES = {
    dwell: ', while the new mood settles in',
    budget: ', though it is near its limit for mood changes this hour',
    hold: ', holding its pose for now',
    preempt: ', as something more pressing came up',
    exit: ', as the earlier mood had run its course'
  };

  function own(object, key) {
    return !!object && Object.prototype.hasOwnProperty.call(object, key);
  }

  function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  // A substituted value stays plain text: no tags, no control characters, no line breaks.
  function plain(value) {
    var text = typeof value === 'number' && isFinite(value) ? String(value) : typeof value === 'string' ? value : '';
    if (!text) {
      return '';
    }
    return text.replace(/<[^>]*>/g, '').replace(/[<>]/g, '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  }

  function fill(template, vars) {
    if (template.indexOf('{') === -1) {
      return template;
    }
    return template.replace(/\{([a-z_]+)\}/g, function (token, name) {
      var value = own(FALLBACKS, name) && own(vars, name) ? plain(vars[name]) : '';
      return value || FALLBACKS[name] || '…';
    });
  }

  // The same line as fill(), cut at {title} so a caller can link the card it names.
  function split(template, vars) {
    var parts = [];
    template.split(/(\{title\})/).forEach(function (piece) {
      if (piece) {
        parts.push(piece === '{title}' ? { text: fill(piece, vars), slot: 'title' } : { text: fill(piece, vars) });
      }
    });
    return parts;
  }

  // The safe twin of a template key: pet.knock -> pet.safe.knock.
  function safeKey(key) {
    if (!own(TEMPLATES, key)) {
      return '';
    }
    if (/\.safe\./.test(key)) {
      return key;
    }
    var twin = 'pet.safe.' + key.slice(4);
    return own(TEMPLATES, twin) ? twin : '';
  }

  /**
   * Format one template as plain text.
   *
   * @param {string} templateKey  A template key from rules-v1.json.
   * @param {*} safeCopy          The evaluated safe_copy rule. Anything but
   *                              false uses safe copy, so an unknown Veil
   *                              status can never leak.
   * @param {Object} [vars]       Values for a non-safe template. Ignored
   *                              entirely under safe copy.
   * @return {string}
   */
  function renderCopy(templateKey, safeCopy, vars) {
    if (safeCopy !== false) {
      var key = safeKey(templateKey);
      return key ? TEMPLATES[key] : NEUTRAL;
    }
    return own(TEMPLATES, templateKey) ? fill(TEMPLATES[templateKey], vars) : NEUTRAL;
  }

  /** renderCopy as plain-text parts; the part holding the card's title has slot 'title'. Never any under safe copy. */
  function renderParts(templateKey, safeCopy, vars) {
    return safeCopy === false && own(TEMPLATES, templateKey)
      ? split(TEMPLATES[templateKey], vars)
      : [{ text: renderCopy(templateKey, safeCopy, vars) }];
  }

  /**
   * Turn one decision trace into a plain-English sentence.
   *
   * Under safe copy the sentence names only the mood and its general reason:
   * no chosen action, no move counts, nothing read back from the input.
   *
   * @param {Object} trace     The decision trace: {modes, gate, actions, draw, suppressed}.
   * @param {Object} decision  The decision: {mode, action, tier, ...}.
   * @param {*} safeCopy       The evaluated safe_copy rule.
   * @return {string}
   */
  function explainTrace(trace, decision, safeCopy) {
    var t = isObject(trace) ? trace : {};
    var d = isObject(decision) ? decision : {};
    var mode = typeof d.mode === 'string' && own(MODES, d.mode) ? MODES[d.mode] : MODES.idle;
    var gate = typeof t.gate === 'string' && own(GATES, t.gate) ? GATES[t.gate] : '';
    var sentence;

    if (safeCopy !== false) {
      sentence = 'Pip is ' + mode.doing + ' because ' + mode.why + gate;
    } else {
      var action = typeof d.action === 'string' && own(ACTIONS, d.action) ? ACTIONS[d.action] : '';
      if (action) {
        sentence = 'Pip chose to ' + action + ' because ' + mode.why;
        var eligible = 0;
        if (Array.isArray(t.actions)) {
          t.actions.forEach(function (entry) {
            if (isObject(entry) && entry.eligible === true) {
              eligible += 1;
            }
          });
        }
        if (eligible >= 2) {
          sentence += ', one of ' + eligible + ' moves it weighed up';
        }
      } else {
        sentence = 'Pip is ' + mode.doing + ' because ' + mode.why;
      }
      sentence += gate;
    }
    return sentence + '.';
  }

  Object.freeze(TEMPLATES);
  Object.freeze(CTAS);
  Object.freeze(MODES);
  Object.freeze(ACTIONS);
  Object.freeze(GATES);

  return Object.freeze({
    TEMPLATES: TEMPLATES,
    CTAS: CTAS,
    renderCopy: renderCopy,
    renderParts: renderParts,
    explainTrace: explainTrace
  });
}));
