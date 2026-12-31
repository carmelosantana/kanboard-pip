# Changelog

## 0.2.1 — unreleased

### Changed

- A tab nobody is looking at no longer asks the server for Pip's state. It used to ask every 15 seconds. It catches up when you return, and a floating window keeps moving.
- Pip reads each state with far fewer database queries: one for blocked cards on all boards, a few boards instead of all of them for who is online, and only the cards it counts. The numbers stay the same.

## 0.2.0 — 2026-12-26

### Added

- Each board gets a room with a stable window, furniture and rug. Parcels, a broom and other details reflect the work on that board.
- Pat Pip to bring its paws up to the glass. Reduced motion holds a still pose.
- Visitors from Footfall appear outside. Lookout changes the signs in the room without sending another alert. Veil closes the curtains.
- Every room has small movements of its own, such as a pendulum, a flickering stove or a blinking owl. Each pose plays at its own pace.
- Pip comes up to the glass and ducks away again instead of appearing at once, and its eyes follow your pointer while it is there.
- Pip notices a new visitor, naps while you are away and waves when you come back. It no longer waves on a timer.
- The sun, moon and pendulum clock follow your time of day. Frost edges the window when it is freezing.
- A bell swings on the site sign for ten minutes after Lookout closes an outage.

### Fixed

- With no forecast, the window shows only day or night. It used to draw a sun.
- A street or house nobody counts no longer looks like one with no visitors, and more than three visitors get a plus sign.
- The speech bubble points up at Pip instead of down at the toolbar.
- Open tabs only tell each other that something changed and fetch their own view, separately for each user and installation. After logout a tab clears Pip and Pip Studio and stays quiet, and a late answer never replaces a newer one.
- Snoozing or dismissing a Bosun finding no longer returns its number.
- Reduced motion stops the animation clock instead of running it for nothing.
- Pip's window shows Windowsill's weather. Pip waited for a state Windowsill never sends, so the sky was always the fallback. Fahrenheit places are converted, and an unknown weather code is no longer called rain.
- When Pip names a card, the board and the card each have their own link. "Too many irons" now offers the card before the WIP page.
- Buttons with nowhere to go are no longer drawn. They used to open Pip Studio.
- Only started cards are called "in progress", and a board with none falls back to your other boards.
- Net inflow is measured per day. Three new cards in a week used to count as three a day and put Pip under pressure.
- Night, quiet hours and weekends follow your Kanboard timezone instead of UTC.

## 0.1.0 — 2026-12-22

- Add Pip, a 1-bit virtual pet that earns XP from the daily settlement of verified Kanboard work.
- Add the declarative rule engine with its five expansion packs, mirrored in PHP and JavaScript, and the 13-suite simulator.
- Add Paper, Ghost card-walking, Collapse, Popout, Document PiP and Video PiP views.
- Add Pip Studio with the character picker, the settled-day ledger and the decision trace.
- Add the state, interaction and rule-override endpoints. Every route requires a signed-in user and every write a session CSRF token.
- Add the installable character pack format.
- Add optional integrations with Bosun, Veil, Foreman, LanParty, Harbor, Switchboard, Agents, Presence, AgentChat, DependencyPlugin, TimeBlock, Cadence, Windowsill, Purser, McpServer, Plumb and AiConnector.
- List Pip in LAN Party as a launch-out game with the Best verified day board.
- Add JSON-RPC `petStatus` and `petInteract`, and the MCP handlers `pet_status` and `pet_interact`.
