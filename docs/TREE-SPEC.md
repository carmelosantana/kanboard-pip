# Pet rules 1.0.0

[rules-v1.json](rules-v1.json) defines **243 parameters**, 7 chemicals, 21 thoughts, 16 modes, 39 actions and 4 irreversible stages. PHP owns the ledger, clock and saved brain. Node replays the same pure transition. A view may predict animation only. No rule executes source, fetches data or writes to Kanboard.

## Fact boundary

- Keys are literal dotted identifiers in a flat map. Validate the schema, reject duplicate or unknown keys, invalid types and nonfinite numbers. Clamp measurements to the declared inclusive range, preserving integer units. Keep ledger arithmetic unsaturated. A unit is a fraction. Time suffixes give units, counts are distinct entities, ratios use the matching population. A zero denominator yields null unless a floor is specified.
- Absent, stale or forbidden data uses the declared default with a separate known bit. Null never compares numerically. An absent optional adapter supplies null or false, except Bosun's zero counts. A confirmed absent Veil supplies false. An **unknown** Veil status forces safe copy and withholds project-derived data until scope is resolved. Refresh scope on every read. Drop live inputs after 300 s, browser activity after 60 s. Never age out persisted progress.
- `self` belongs to this viewer, `member` requires active project access, `admin` stays behind an explicit admin check, `render` cannot affect the brain. Filter by `getActiveProjectIds(viewer)`, task visibility and Veil exclusions **before** aggregation, joins, caching or target selection. `board.global.*` spans all remaining active accessible projects. `board.current.*` uses only the focused project, entirely null on dashboard, detached views, hidden projects or access loss. Never add current to global. Project switches preserve the owner's pet. Private awards use the owner's eligible work across projects once, independent of presentation filters.
- Track arrivals (create, reopen, transfer in) and departures (close, delete, transfer out) separately from finishes. Use an analogous boundary for started WIP. Over 7 days, λ and μ are counts divided by 7, net inflow is λ−μ and ρ is λ/max(μ,0.1) for each population. Display idle or no departures when μ=0. Age unfinished work from first start. Stale starts at 3 days. WIP ratio uses summed occupancy over summed positive limits of limited active columns. Column skew is the largest share of open tasks in one column.
- With C = clamp to [0,1], pressure = 0.40 C(7 net_inflow/10) + 0.35 C(wip_limit_ratio−0.5) + 0.25 C(oldest_wip_days/6). Missing terms contribute zero. Pressure, posture and alerts never mint XP. The tree also catches net inflow ≥3/day. A stale target prefers the current board then global, breaking ties by oldest start then task ID.

## Evidence and settlement

Use deduplicated committed server events with ordered timestamps, actor, task, project, stage, assignee and revision evidence. Freeze one pet owner at the first active-column entry or explicit subtask start, including creation in active. Require matching authenticated owner or enrolled agent participation. Ambiguous records wait. Reconcile each UTC day at **00:15 UTC the following day**, in order, transactionally once per owner/day. A reopen before settlement cancels the candidate. A later qualifying close may replace it. Enforce one award per installation/task across versions and reassignments. Later corrections never debit lifetime XP.

| Bit | Required evidence |
|---|---|
| G | Eligible uncredited close still closed at settlement, creation age ≥300 s and cycle ≥120 s. |
| F | First genuine configured advance held at or beyond destination ≥120 s before close. Ignore reversals, loops and recrossings. |
| S | Explicit unfinished-to-done subtask after start, ≥60 s before close and still done immediately beforehand. Parent auto-completion is excluded. |
| D | Trusted project-bound merge with required checks on the accepted revision, or independent authorized human sign-off on that final revision. Require unreverted evidence by settlement. Consume once in close-time then task-ID order. Mutable metadata, comments and self-approval are insufficient. Missing receipt gives zero. |

Weight = **G × max(D, 0.75 F S)**. Ranked evidence, if used, is G D only. Mark a burst for ≥5 distinct same-owner tasks created and closed within 60 s each with closes in a rolling 60 s. A rapid rejection gives a brief skeptical cue. Count rapid closes over two hours for the stronger repeated reaction. A burst cannot invalidate unrelated work. Pending credit, praise, comments, agent traffic and spending contribute zero. A verified ship outranks a simultaneous rejection.

For each day let X be the sum of weights, V the number positive, A owner and enrolled-agent creations and Z open owner starts aged ≥7 days at day end. Seed B with the first positive X. For an unset B use 1 for diagnostics and keep B unset on empty days. Start T=0, M=50.

```text
p = X/(X+B)                              XP = floor(100p)
T' = T+XP                                level = 1+floor(sqrt(T'/100))
B' = B if X=0 else max(0.75, 0.8B + 0.2 clamp(X,B/2,2B))
H = 1−max(0,A−V)/max(1,A)                J = min(1,Z/(2 ceil(B)))
M' = M if A=X=0 else 0.75M + 25p H (1−J/2)
```

Use yesterday's B, integer millionths and half-up baseline writes, integer XP division and unrounded M for the next day. With M=50 and X=B=2.25, A=30, V=3, Z=3, expect XP=50 and M′=38.4375. Sixty immediate closes with A=60, X=0 give XP=0 and M′=37.5. An empty day preserves both M and B. Verified ship, positive day, independently verified ship and tidy-day counters accumulate at settlement.

### Active windows and visible loss

Default windows are Monday–Friday UTC, one per date. Freeze any owner schedule change prospectively. Unscheduled dates neither increment nor clear streaks. A scheduled date counts even on vacation. Backfill every elapsed window in order, including empty dates. Missing evidence delays settlement, never invents a miss.

- `pet.streak_days` increments for V>0. `pet.tidy_streak` increments for V>0, A≤V and Z=0. Each failing counter independently becomes **zero**. Agent parcels, page visits and praise cannot preserve a streak. A settled eligible agent delivery follows the same verification rules.
- During the final two hours of an active date show a loose thread for each positive counter whose projected test fails. Pending evidence can change the forecast only. At settlement emit milestone events on exact thresholds. On a positive-to-zero change remove that badge immediately, show a new bud and give one soft sigh for both losses together. Coalesce unattended losses into one 600 s cue on next visible return, consumed once per revision. Do not repeat for zero-to-zero. Lifetime XP, level and permanent stage never regress. The pet never dies.
- Pick the highest satisfied stage in file order, bounded below by the prior stage. Independently layer every matching accessory, including headphones over the cap. Status cues apply even during dwell, sleep or a blocked mode change.

## Optional integrations and views

**Bosun.** Require an enabled owner binding, healthy fresh adapter, active unpaused watch of the current generation and direct active grants for both owner and agent. Recheck finding evidence and task visibility at display and on click. Count only authorized open findings and compute maximum overdue days from their due times (fractional, floor at zero). No binding means all false/zero. A failed health check clears counts, draft and glow. An enabled binding wears cap and lantern. Only an overdue finding lights it and enables a review nudge. Draft review is read-only. Never send, approve or mutate automatically.

**Veil and focus.** Use the safe template whenever `safe_copy` holds, including canvas, PiP, accessible text, traces and popouts. Safe keys take no substitutions. Omit names, titles, IDs, links, labels and targeted paths. Invalidate every surface and old frames on privacy, generation or permission changes. If scope is uncertain, blank sensitive content immediately. TimeBlock always draws headphones and cancels unsolicited nudges. Windowsill supplies coarse weather only. DependencyPlugin counts visible blocked tasks and distinct blocking chains. Cadence counts the viewer's due and completed check-ins.

**Crew.** Intersect Agents WipScope, enrollment, Presence visibility (300 s) and AgentChat inbox permissions. Use counts only. Render the first matching WIP flag in precedence order (blocked, stale, donesubs, merged, unverified, noowner, timemiss, ended, offboard, mismatch), else the first eligible drone pose. A parcel requires an agent close plus merged and successful CI metadata and stays cosmetic until independently verified. Purser activity and budget indicators are admin-only. McpServer contributes owner aggregates without identifiers. While away, spend at most 7,200 s of online company per UTC day. Remaining fraction is `agents.pet_sit_remaining`. Agent stimuli never raise bond or substitute for human care.

**Views.** Paper is solid. Ghost uses measured visible card tops and column headers wider than 60 px on the current board. Perch on the stale target for a knock, inspect a visible blocker, patrol the WIP header or carry a parcel to a visible shipped card. Recompute on layout, drag and scroll. Cancel missing jumps to the viewport floor. Pause while held or hovered. Only the pet and controls intercept input. Reduced motion snaps to a still pose. Shrink/collapse keeps a single status icon. Popout and Document PiP are same-origin interactive views. Video PiP shows redacted pixels only. Require user activation, fall back to Paper on denial and stop media on close. No inversion toggle.

Map Shrink to `collapsed`, Video PiP to `video_pip` and Document PiP to `document_pip`. Use one server revision across tabs. Broadcast invalidation and logout only, refetch on focus or gaps. A visible active view wins over hidden tabs. Use local visibility, focus, activation and input idle without a permission prompt. Set away after 900 s without visible interaction or when all views are hidden. Hardware, lag, pressure and the opt-in coarse host load band affect rendering only. Raw host data is admin-only and off by default.

## Pure transition and replay

Both PHPUnit and `node:test` consume UTF-8 JSON Lines. One record is `{schema_version,case_id,input:{state,facts,dt,seed},expected:{state,decision,trace}}`. Use **decide(state, facts, dt, seed)** with the same rules loaded once. No wall clock, network, DOM or platform randomness. A snapshot tests one tick. For trajectories feed the returned state and next seed back in. Example cold input after normalization:

```json
{"state":null,"facts":{"values":{"board.global.idle_hours":24},"events":[]},"dt":0,"seed":1}
```

- `dt` is nonnegative integer seconds since the prior decision. Split elapsed time at settlement, event and budget boundaries. `facts.values` is the complete external snapshot for the tick, including authoritative ledger and window projections. `facts.events` is an ordered array of fresh `{seq,thought}` entries for event-triggered thought IDs. Ignore seq ≤ saved watermark. For a fresh brain initialize persistent values to registry defaults, time and counters to zero, mode/action to null, maps and arrays empty, long weights to 1. The example selects rest / curl_up.
- `state` has `now_s, seq, values, mode, action, mode_since, action_since, mode_ready, action_ready, switches, stacks, short, long, weights, previous, daily, next_seed`. Times use simulation seconds. Ready maps hold earliest entry by ID. Switches are recent mode change times. Values hold engine-owned chemical, thought, memory, trait, bond, stage and affinity parameters. Ledger and external facts refresh each tick. Scenario fixtures may override initialized values before step one. Weights maps action IDs to long weights. Previous maps thought IDs to prior predicate booleans. Daily holds per-source stimulus, bond and trait usage since UTC midnight.
- `decision` has `mode, action, pose, ghost, tier, template_key, cta, accessories, drone, changed`. Ghost names an intent for the renderer. Changed compares mode/action with the prior pair. `trace` has `modes` (ordered id, enter, exit, ready), `gate` (initial, dwell, budget, hold, preempt or exit), `actions` (ordered id, eligible, curve values, integer utility, retained), `draw` (uint32), and `suppressed` (reason codes). Never include raw facts or user text. Use empty arrays for no entries. Serialize maps by ASCII key, arrays in declared order, compact JSON, no negative zero. Round saved brain fractions half up to 10⁻⁶. Preserve ledger precision separately.

### Step order

1. Advance time, initialize missing state from defaults, purge expired stacks and relax each chemical toward rest by multiplying its deviation by 2^(−dt/half_life_s). Fuel is satiety. Apply each eligible event once in sequence order, and one rise/fall per changed predicate in thought ID order. Initialize previous to false. A missing source cannot imply relief. Recent flags last 6 s for praise, ship, play, feed, return and spoof, 120 s for drone events, and 600 s for streak cues. Never replay transient events on polling.
2. Use a thought ID as its group. Each thought has one stack of `{until, factor}`. Drop the oldest at capacity. Factor = multiplier raised to the prior active count, capped at stack_limit−1. Scale mood and stimulus by that factor. Cap cumulative absolute stimulus per listed source per UTC day, then clamp chemicals to [0,1]. Mood target = C(0.5 + sum of active weighted mood offsets / 100). Approach it by at most 0.08 dt/3600. Update short stress toward tension then long stress toward new short using half-life interpolation (6 h and 14 d). Memory slots store `{group,strength,at}` with signed strength = weighted mood / 100. Replace only a weaker same-group slot, else use an empty slot or displace a weaker minimum by absolute strength. Break ties by earliest time then ID. Move top-three short memories aged 30 days to long under the same rule. Both pools cap at eight. Strongest summaries are unsigned magnitudes.
3. Relax each long weight toward genome 1 (60 days), then short toward long (2 days). On completed action with observed human care or verified ship, reward = clamp(realized drive change minus advertised gain, −1,1). Add η times reward to short and 0.2η times reward to long. Clamp to declared bounds. Apply 0.01 times reward to its trait within a daily absolute movement budget of 0.01 and ±0.15 of 0.5. Only explicit human praise, play, feeding or return adds bond, capped at 0.05/day. No reinforcement on passive ticks.
4. Freeze the snapshot. Interpret only `logic_operators` with a single operator per object, literal `var` lookup, strict scalar equality, finite numeric comparisons and Boolean connectives. Reject unknown paths, operators, arity or unauthorized tiers before loading. No dynamic lookup, coercion or executable templates.
5. Read modes by descending priority. A cold start picks the first ready enter. Thereafter hold through minimum dwell and at most six mode changes in (now−3600, now]. After dwell a ready higher priority may preempt, otherwise stay until exit, then take the first ready enter. Start cooldown on departure. Idle always yields to higher priority. Pressure enters at 0.65 or +3/day and clears below 0.50 on both boards and below +2/day. Rest beats pressure, stale work beats play. Boolean events use time gates. Privacy, alert eligibility and status badges apply immediately even if the mode is held. If supporting facts disappear, neutralize stale poses and copy until the next allowed change.
6. Score only the selected mode. Require `when`, ready time and an authorized target for targeted prompts. A nudge additionally requires `allow_nudge`, a live interactive surface, no unresolved privacy or authorization uncertainty and a still-current finding or task. Respect four-hour global nudge spacing and snooze. Revalidate before emitting. Ambient is silent, glance is passive, nudge offers explicit controls. Emit only on action change. On suppression clear old CTAs immediately. Safe copy strips targeted controls. A dismissed nudge starts snooze. Each mode has an unconditional ambient choice.
7. For each consideration set x=C(input/scale), then invert with 1−x if requested. Unknown inputs veto the consideration unless a declared numeric default applies. Curves return C of linear m x+b, power x^k, endpoint-normalized logistic (L(x)−L(0))/(L(1)−L(0)) where L(x)=1/(1+exp(−s(x−c))), logit 0.5+ln(t/(1−t))/(2 ln((1−ε)/ε)) with t clamped to [ε,1−ε], or linear interpolation between adjacent piecewise points.
8. Utility = geometric mean of considerations × weight × (0.5+trait) × short affinity × 1.1 for incumbent (1 otherwise). Quantize nonnegative utilities half up to integer billionths. Zero vetoes. Retain scores ≥80% of best, ordered by action ID. Hold an eligible incumbent during action dwell unless mode changed. Start action cooldown on departure. Choose by integer weighted draw, first cumulative sum strictly above floor(draw × sum / 2³²), using exact wide multiplication. Advance **xorshift32** once every tick, including holds. Map zero seed to 1, XOR left 13, logical right 17, left 5 in sequence, mask unsigned 32 bits after each. Draw and next_seed are the result. Seed 1 gives 270369 then 67634689.

## Simulator acceptance matrix

Run the same providers in both runtimes. Generate each independent case from seed i+1 with zero-based i. Sort keys, draw once for omission (one in five), then once for the value when present. Divide draws by 2³², sample finite intervals uniformly, use equal-width bins for inclusive integers and enum/bool entries. Include explicit correlated fixtures alongside random snapshots. Stream golden rows from PHP into Node. Record case ID, seed, first divergent tick and rule ID on failure.

| # | Suite | Required checks |
|---|---|---|
| 1 | Curves | Endpoints, inversion, monotonicity and 1,000 samples per curve. Finite [0,1]. |
| 2 | Properties | 10,000 distinct snapshots including absent plugins, hidden scopes and all surfaces. One eligible result, bounded state, nonempty trace. |
| 3 | Boundaries | Pairwise min, θ−ε, θ, θ+ε, max, unknown for each comparison. ε=1 integer or 10⁻⁶ continuous. Include settlement, vacation, weekend and independent streak loss. |
| 4 | Coverage | Replay `scenarios` as cold overrides. Add forced witnesses for each action, mode, enter and exit path including holds and fallback. |
| 5 | Dead branches | Intersect type intervals and enum sets with earlier negated entries. Reject impossible or shadowed modes, malformed ASTs and dangling references. |
| 6 | Thrash | 1,000 walks × 2,880 minute ticks, bounded unit increments ±0.01. ≤6 mode switches per rolling hour, no early return. |
| 7 | Hysteresis | Sweep pressure 0→1→0 by 0.001 per minute in isolation. Exactly two changes, including exit strictly below 0.50. |
| 8 | Chatter | 10,000 ticks of ±0.02 noise at each isolated continuous entry threshold. At most one switch with other gates fixed. |
| 9 | Homeostasis | 365 days of interaction then 90 idle. Check relaxation, 8+8 bounds, permanent progress, cleared scheduled streaks and human-only bond. |
| 10 | Anti-gaming | 500 parcels/day, G/F/S/D floors ±1 s, auto-close, duplicate receipts and retries, reassignment, reopen, mixed bursts and XP fixtures. |
| 11 | Replay | Identical seeds and midpoint save/resume yield byte-identical canonical state. Include simultaneous tabs and missed days. |
| 12 | Golden parity | 5,000 PHP rows replayed by Node. Identical decisions, utility difference ≤10⁻⁹, exact seed progression. |
| 13 | Flavor isolation | Off, timeout and hostile stub return identical decisions and state. No generated copy under Veil. |

## Five independent packs

Each writer owns exactly one `expansion_slots.file` relative to this directory. Missing files are empty. Each contains `{schema_version,id,entries}`, with matching slot ID and an array of prefixed unique IDs within its limit. Validate before assembly in listed slot order, then sort entries by ID. Reject replacements, cross-pack references and new operators, tiers or ledger inputs. No shared-file edits.

| Slot | Entry contract |
|---|---|
| scenarios | Same `{id,facts,mode}` as core cold cases. |
| thoughts | `{id,trigger,when,mood,duration_s,stack_limit,multiplier,stimulus}` using rise/fall only, existing facts and chemicals. Apply existing cap rules. |
| drones | `{id,when,pose}` cosmetic overlays on hovering drones only. |
| ghost | `{id,behavior,when,waypoints}` for declared behaviors, normalized [x,y] pairs within the authorized perch. |
| adversarial | `{id,input,expected}` replay probes or `{id,invalid,reason}` rejected-loader cases. Never loaded into live decisions. |

## Structural check

Run from this directory with Node. This checks the data contract only. The matrix above requires the future simulators.

```sh
node -e '
const r=require("./rules-v1.json"),ok=require("node:assert/strict"),p=r.parameters,n=x=>Object.keys(x).length
const ops=["var","and","or","!","===","!==",">",">=","<"],seen=new Set,refs=new Set
ok.equal(r.schema_version,"1.0.0")
ok(n(p)>=100)
ok.deepEqual(r.logic_operators,ops)
function ref(k){ok(Object.hasOwn(p,k),k);ok(!["admin","render"].includes(p[k].tier));refs.add(k)}
function ast(x){
  if(x===null||typeof x!=="object")return
  ok.equal(n(x),1)
  const [[k,a]]=Object.entries(x)
  ok(ops.includes(k),k);seen.add(k)
  if(k==="var")return ref(a)
  ok(Array.isArray(a)&&(["and","or"].includes(k)?a.length>=2:a.length===(k==="!"?1:2)))
  a.forEach(ast)
}
let predicates=0
function walk(x){
  if(typeof x==="string")ok(/^(?:[a-z][a-z0-9_.]*|packs\/[a-z]+\.json|1\.0\.0|!|===|!==|>|>=|<)$/.test(x),x)
  if(x&&typeof x==="object")for(const [k,v] of Object.entries(x)){
    if(!Array.isArray(x))walk(k)
    if(["enter","exit","when","qualifies","allow_nudge","safe_copy"].includes(k)){ast(v);predicates++}
    if(k==="var")ref(v)
    walk(v)
  }
}
walk(r)
const ids=new Set(r.modes.map(m=>m.id))
ok.equal(ids.size,r.modes.length)
for(const [i,m] of r.modes.entries()){
  ok("enter" in m&&"exit" in m&&m.min_dwell_s>=0&&m.cooldown_s>=0&&m.priority>=0)
  ok(!i||r.modes[i-1].priority>m.priority)
  ok(r.actions.some(a=>a.mode===m.id&&a.when===true&&a.tier==="ambient"&&!a.cooldown_s))
}
ok(r.modes.at(-1).priority===0&&r.modes.at(-1).enter===true)
ok.equal(new Set(r.actions.map(a=>a.id)).size,r.actions.length)
for(const a of r.actions){
  ok(ids.has(a.mode),a.id);ref(a.trait);ref(a.drive);ref("pet.affinity."+a.id)
  for(const c of a.considerations)ref(c.input)
}
for(const s of r.streaks.counters)ref(s.counter)
for(const k in r.drones.flags)ref(k)
for(const s of r.scenarios){ok(ids.has(s.mode));Object.keys(s.facts).forEach(ref)}
console.log("parameters",n(p),"modes",ids.size,"actions",r.actions.length,"predicates",predicates)
console.log("operators",seen.size,"distinct referenced parameters",refs.size,"invalid links, operators, references or strings 0")
'
```
