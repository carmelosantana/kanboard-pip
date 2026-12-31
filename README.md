# Pip

A monochromatic 1-bit virtual pet for [Kanboard](https://kanboard.org), fueled by verified work.
Pip lives in a small overlay on every page. It settles once a day, at 00:15 UTC, on the work
Kanboard can prove, and it never dies.

- Standalone and buildless: PHP 8.4 or newer, no bundler, no node_modules.
- Nothing is public. Every Pip page and endpoint serves the signed-in viewer's own pet.

## Views

| View | What it is |
| --- | --- |
| Paper | The default: a solid paper card beside the page content. |
| Ghost card-walk | Pip walks the board. It perches on the stale task, inspects a blocker, patrols the in-progress column or carries a parcel to a shipped card. Only the pet and its controls take input. Reduced motion shows a still pose. |
| Collapse | The card shrinks to one status icon. |
| Popout | The pet in its own small same-origin window, still interactive. |
| Document Picture-in-Picture | The same, in a browser document PiP window. Falls back to Paper when the browser refuses. |
| Video Picture-in-Picture | Redacted pixels only: no text, links or task data leaves the page. |

One server revision serves every view and tab. A hidden tab never wins over a visible one, and asks the
server for nothing until someone looks at it again. A floating window counts as being looked at.

## The window seat

Every board keeps its own room as you move between boards. The dashboard uses a shared room for
your visible projects. A broom marks an empty board, parcels collect as work builds up, a lock
marks a blocker, and a dusty clock marks a stalled card. Select the board name or card title in
Pip’s speech to go there. Click the room or use **Pat** for six seconds at the glass. Reduced
motion keeps the pose still.

- Windowsill supplies the cached sky, and frost on the glass when it is freezing. With no forecast,
  the window shows only day or night. The sun and moon follow your Kanboard clock, and so does the
  pendulum clock on the boards that have one.
- Footfall counts active visitors over five minutes per enabled site. Up to three walkers pass
  this board, with a plus sign for more, and up to three panes light up across the street for other
  boards. A street lamp means the lane is being counted, so an empty lane with a lamp has no
  visitors and a lane without one has no answer.
- Lookout hangs a check for up, an exclamation mark for down or a question mark for uncertain
  status. A bell swings for ten minutes after an outage ends. An exclamation mark in the distant
  house means another board has a site down. These signs have no effect on mood, alerts or XP.
- Pip looks up when a new visitor arrives and naps after five minutes without a click, key or
  scroll in this tab. Pip waves when you return. At the glass, Pip's eyes follow your pointer.
  All of this stays in the browser tab.
- Veil closes the curtains and removes the room details and links.

## Studio

**Pip Studio** (`?controller=PipController&action=show&plugin=Pip`) is the pet's full page: stage,
level, streaks, the settled-day ledger and the current decision trace. Harbor lists it in the app
launcher, and the Switchboard command **Open Pip Studio** goes there.

## What fuels Pip

XP comes only from the daily settlement of committed server events.

- A task counts when it was created by the owner or an enrolled agent, stayed closed until
  settlement, and has evidence. **G** is a genuine close, **F** a real column advance, **S** a
  subtask finished by hand and **D** a trusted merge or an independent sign-off. Weight is
  `G × max(D, 0.75 F S)`.
- Credit is one award per task, across moves, reassignments and plugin versions. Later edits never
  take lifetime XP away.
- Bursts do not pay. Many tasks created and closed within a minute get a brief skeptical cue and no
  extra credit. Praise, comments, page visits and agent traffic are worth zero.
- Streaks count on scheduled weekdays only, and only a day with verified work keeps one. Each
  streak that fails its test resets to zero on its own; a missed day is shown as a loose thread
  before it breaks.
- Momentum falls when a day creates more than it verifies.

See [docs/TREE-SPEC.md](docs/TREE-SPEC.md) for the complete rules, including the settlement formulas.

## Rule engine

Pip's behavior is data. [`Assets/rules/rules-v1.json`](Assets/rules/rules-v1.json) declares 243
parameters, 7 chemicals, 21 thoughts, 16 modes, 39 actions and 4 irreversible stages. The same pure
transition runs in PHP (the ledger, the clock and the saved brain) and in the browser (animation
only), from the same rules.

`node tools/sim.mjs` runs the 13-suite acceptance matrix from the specification: curves, 10,000
random snapshots, thresholds, dead branches, thrash, hysteresis, chatter, a year of life, gaming
attempts, save and resume, 5,000 rows of PHP-to-Node parity and flavor isolation.

### Rule overrides

An owner may tune their own pet by posting a patch to `pip/rules`:

```json
{"csrf_token": "…", "rules": {"policy": {"snooze_s": 3600}}}
```

A patch may change `policy`, `chemicals`, `memory`, `learning`, `streaks`, `modes`, `actions`,
`thoughts`, `evolution` and `drones`. Two objects merge key by key. In a list, a row replaces the
shipped row with the same `id` and a new `id` is appended. The schema, operators, parameters and
ledger contract are read-only, so no patch can change what earns XP. Every patch is validated like
the shipped rules before it is saved; an invalid one is refused with `400 invalid_rules` and
nothing is stored. `{"csrf_token": "…", "reset": true}` returns to the shipped rules. Each change is
recorded as a scrubbed audit event when Plumb is installed.

## Characters

A character is one JSON file in `Assets/characters/`. Drop another file with the same sections as
[`pip.json`](Assets/characters/pip.json) beside it and it appears in the Studio picker. Choose one
with the `set_character` action.

## Optional integrations

Each one adds to Pip and none is required. When a plugin is missing, its facts are simply unknown.

| Plugin | What it adds |
| --- | --- |
| Bosun | The cap and lantern, the count of open overdue findings, and snooze or dismiss from the nudge. |
| Veil | Safe copy everywhere, including PiP and popouts: no titles, names, IDs or links while sharing the screen. |
| Foreman | The daily `pip.settle` job: settlement, streak rollover and score mirroring. |
| LanParty | Lists Pip as a launch-out game and hosts the **Best verified day** board. |
| Harbor | The Studio in the app launcher, a status icon in the header and a Shown/Hidden row in the user menu. |
| Switchboard | Six commands: Summon/Hide Pip, Toggle Ghost Card-Walk, Open Pip Popout, Open Pip Studio, Praise Pip, Snooze Pip Nudges. |
| Agents, Presence, AgentChat | Helper drones and visiting crew, shown as counts only. |
| AiConnector | Optional flavor text after a decision. It never controls state or XP. |
| DependencyPlugin, TimeBlock, Cadence, Windowsill | Blocked-work obstacles, headphones and quiet nudges during focus, check-ins, and the weather at the window. |
| Purser | Admin-only AI load and budget indicators. |
| McpServer | The read-only `pet_status` tool and the rate-limited `pet_interact` tool. |
| Plumb | Scrubbed audit events. |

## Endpoints

| Route | Method | Answer |
| --- | --- | --- |
| `pip` | GET | Pip Studio. |
| `pip/popout` | GET | The popout document. `X-Frame-Options: SAMEORIGIN`, `Cache-Control: no-store`. |
| `pip/state` | GET | JSON: the current decision, trace, facts, Veil-safe targets and settings. `Cache-Control: no-store`. |
| `pip/interact` | POST | One action from a closed list, answered with the updated decision. |
| `pip/rules` | POST | Save a rule patch, or reset. Bodies over 65,536 bytes are refused before being read. |
| `pip/bosun/snooze`, `pip/bosun/dismiss` | POST | Snooze or dismiss one of the viewer's own Bosun findings. |

POST requests carry this session's CSRF token as `csrf_token` in the form or JSON body, or in the
`X-CSRF-Token` header. A missing or forged token is refused with `403` before any pet is touched.

| Action | What it does |
| --- | --- |
| `pat`, `play`, `feed` | Care. Each kind waits 30 seconds before it can be given again. |
| `snooze`, `dismiss` | Quiet the nudges for the rule's snooze time (four hours by default). |
| `set_view` | Choose `paper`, `ghost`, `collapsed`, `popout`, `video_pip` or `document_pip`. |
| `set_character` | Choose an installed character. |
| `set_schedule` | Set the work weekdays as a mask, Monday = 1 through Sunday = 64. |

Care, praise, views and schedules never change XP, level or the ledger.

## Commands and automation

- JSON-RPC: `petStatus` and `petInteract(action)`.
- MCP: `pet_status` and `pet_interact`. Agent actions may only touch their owner's pet, and they
  are limited to six an hour and twenty-four a day.

## Development

```sh
./testing/run-plugin-tests.sh Pip                 # PHPUnit, on in-memory SQLite
node --test Test/js/engine.test.mjs Test/js/copy.test.mjs Test/js/simulator.test.mjs
node tools/sim.mjs
```

## License

MIT. The game art is CC-BY-4.0.
