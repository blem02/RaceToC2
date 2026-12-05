# DET Race requirements and key decisions

DET Race is a browser-based multiplayer race built around English Read and Complete exercises.

## Requirements

| Code | Description |
| --- | --- |
| REQ-HOST-01 | Serve the browser client over HTTP and exchange JSON messages over WebSocket on the same host. Use a secure WebSocket when the page is served over HTTPS. |
| REQ-SESSION-01 | Let players join a shared lobby with a display name of up to 20 characters. Any joined player can start the race from the lobby. Players joining during a race begin at the first passage. Remove disconnected players and return to the lobby when everyone leaves. |
| REQ-JOIN-01 | Style Join as a comic-style button matching Submit answers. Disable Join while the connection and lobby entry are pending and show “Joining” with one, two, then three dots on a loop. Show three static dots with reduced motion. Reveal the game on the first server state or exercise message. Nudge the name panel a few pixels side to side while the header stays still, then sweep both away together from right to left like a turning page. Fade in the game view and raise the lobby mode options into place one after the other over about 1.5 seconds. With reduced motion, hide both panels and reveal the game immediately. If the connection closes during joining or no response arrives within ten seconds, re-enable Join and show a retry message. |
| REQ-SETUP-01 | Offer Read and Complete and a disabled future-mode placeholder in a segmented control. Selecting Read and Complete keeps both options visible and expands the race length choices below. Each time setup opens, start with race length and difficulty unset and focus the race length heading. Use a single glass marker per row that rests on the selected option or suggests Read and Complete, Long-distance, or B2 before a choice. Slide and brighten the marker when an enabled option is hovered or receives keyboard focus, easing the slide over 640 ms and the brightness change over 320 ms. Previewing a choice leaves the selection intact and the selected label stays bold. After the player selects Sprint or Long-distance, expand the difficulty choices independently. Keep the large, centered Start race button hidden until the player selects B2 or C2 in the current setup, including when a browser restores a prior form value. Match its comic styling to Join and Submit answers. Keep native keyboard interaction for race length and difficulty. With reduced motion, move the marker and reveal each section and the button immediately. Show Marathon as a greyed-out, disabled option. The server validates and shares both choices and clears them when the lobby resets. |
| REQ-START-01 | On Start race, lock the setup controls and immediately begin collapsing the choices over 600 ms. During the countdown, show “Starting race” with one, two, then three dots on a loop. Show the label on the disabled button or in the banner when the button is hidden. The server holds the first round for two seconds after accepting the start and sends it to all joined players together. Keep the accepted settings during the countdown and cancel it if the lobby empties. When the first round arrives, hide setup and fade in the exercise. With reduced motion, show three static dots and collapse the choices and reveal the exercise immediately at their respective steps. |
| REQ-PASSAGE-01 | Use separate B2 and C2 banks for passages, Sprint sentences, and Long-distance final tasks. Sprint draws five distinct sentences from the shuffled bank for the selected level, each with one gap. Shuffle the queues at race start. Players share the initial order for each queue, including late joiners. In Long-distance, reshuffle each player’s queue when exhausted and avoid repeating the previous text immediately. Show intact words, visible prefixes, punctuation, and the number of missing letters. Keep the missing letters on the server until grading. |
| REQ-ENTRY-01 | Show the passage and its answer inputs as soon as the client receives any round, including Long-distance final tasks. Focus the first letter input. Provide one labeled input per missing letter. Accept A–Z regardless of case, advance focus on entry, and select the current letter on focus. Backspace clears a filled box in place or, from an empty box, clears and focuses the previous box if one exists. |
| REQ-PASSAGE-02 | Submit the current passage once and accept answers only from joined, active players for their current passage. Require one answer per gap with valid characters and length. Advance through the active queue and show the player's score when they complete the last passage in Sprint or Marathon. |
| REQ-SCORE-01 | Award one point per correctly completed word, ignoring case. The first Sprint player to reach five points wins immediately and ends the race for everyone. Sprint also ends if all remaining players complete their five sentences. Marathon ends when a player reaches 15 points or all remaining players have completed their passages. |
| REQ-SCORE-02 | Long-distance is a race to 20 with no fixed round count. Use five gaps at scores 0–5, four at 6–9, three at 10–14, two at 15–16, and one at 17–19. At 17 or above, use a single sentence. The server selects the gaps and awards one point per correct word. The client shows the maximum available points above the exercise. |
| REQ-REVIEW-01 | While the race continues, mark correct and incorrect answers. Show a success indicator for a perfect submission or a corrected passage highlighting the mistakes. Unlock the next passage or completion immediately after a perfect submission. Apply a delay for any incorrect submission. Sprint waits five seconds per incorrect word, Long-distance waits five seconds plus one second per incorrect word, and Marathon waits one second per incorrect word. Enforce the wait on the server, show the countdown in the browser, and let players stay on the review until they choose to continue. Enter activates Next exercise or Finish when that action is visible and unlocked. |
| REQ-BOARD-01 | Broadcast scores in descending order and show race status and each visible player's numbered position in the full standings. Show a retro car for each player on a track labeled Start and Finish. Once the race length is set, show a start tile and one tile per point in the target, with the checkered finish marker on the last tile. Center each car on the tile for its score, starting at zero, and advance it one tile per point earned. Move cars without animation when reduced motion is enabled. Show every lane in the lobby. As soon as the server accepts the race start and begins the countdown, show four distinct racers if available, or everyone if fewer than four remain. Include the leader, the current player, and the racers immediately above and below them when present. Fill any open lanes with the closest remaining racers by rank and display all visible racers in standings order. Keep that view through the countdown and the entire race, including after an individual player completes their exercises. Identify the current player by their session ID so duplicate names remain distinct. Freeze the full standings when the race ends and show every final lane. Announce the Sprint winner when a player reaches five points. |
| REQ-UI-01 | Resolve interface elements by ID so game handlers can read controls and update the browser view. Use English for interface labels, instructions, and status messages. |
| REQ-UI-PREVIEW-01 | Serve the playable game with the responsive retro design and its local assets on every launch. Use the shared lobby, game mode, race length, difficulty, and race controls. `npm start` serves the game on port 3000 by default. The separate preview server serves the learning-home prototype using the shared illustration. |
| REQ-BACKDROP-01 | Give the playable game a static, milky-white backdrop with subtle blush and lilac gradients. Keep the title and book illustration visible in the header on narrow screens. Use the same bright yellow for both sparkles in the illustration. Surround the illustration with a circular transparent glass bubble that refracts the backdrop where supported. Preserve the illustration’s scale. Give the header, join, race setup, standings, and exercise panels the same solid blush background, border, rounded corners, and shadow. Keep the standings padding compact to give the track more room. Use a pale background for the name field. Keep the pink and neon-yellow control accents. |
| REQ-CI-01 | Run the automated suite on pull requests and pushes to `main` using locked dependencies. Verify the served game and assets, shared Sprint state, and that replaying a submission does not award a second point. Run the same suite locally with `npm test`. |

## Traceability

JavaScript comments identify the requirements implemented by the following function, handler, or logic block. Nested callbacks inherit the enclosing scope's tags unless they carry their own. This applies to the servers and to the game script in `index.html`. Static HTML and CSS are outside the inline tagging scope.

Add or update requirements when game behavior changes and tag each new or changed function with the applicable requirements. Keep IDs stable and use an existing requirement when it already describes the behavior.

## Key decisions and challenges

### 2026-12-05 · Added continuous integration for the multiplayer game

- **Tested the real server with two independent WebSocket clients.** Driving a complete Sprint through the same protocol as the browser checks that the countdown leads to a shared first exercise, both clients see each score update, and the race finishes once the leader reaches five points. Sending a correct submission twice in order checks that only one result and point are recorded, without relying on browser click timing. The test starts its own server on an available port so it can run alongside a local game. REQ-CI-01, REQ-START-01, REQ-PASSAGE-02, REQ-SCORE-01, REQ-BOARD-01

### 2026-12-04 · Turned the scoreboard into a racetrack

- **Used the live standings to select the visible lanes.** From the countdown through individual completion, four lanes keep the leader and nearby competitors in view in fields of four or more. Filling overlaps and gaps at the top and bottom with the next closest racers keeps the track height steady as positions change. Overall rank numbers still show where each driver stands. Session IDs identify lanes across rank changes and distinguish players who choose the same name. The lobby and final standings show the whole field. REQ-BOARD-01

### 2026-12-04 · Refined the backdrop and header together

- **Settled on a quiet backdrop and a lighter header.** Early versions explored gray shapes and colorful brushstrokes. Subtle gradients let the book illustration and controls carry the stronger colors. The pale header gives the illustration room beside the title at desktop and mobile widths. REQ-BACKDROP-01, REQ-UI-PREVIEW-01

### 2026-12-03 · Prototyped a learning home page

- **Served the UI experiment independently of the multiplayer game.** A separate static entry point in `ui-preview/` lets reviewers explore the home page and lesson path on their own. The prototype and the playable game use the same reading illustration. REQ-UI-PREVIEW-01, REQ-HOST-01

- **Promoted the retro design to the playable game.** The static mockup established the visual direction. The game client now links directly to the production stylesheet and the server serves the same design on every launch. This gives local runs and deployments a single launch path for the lobby, setup, and multiplayer race. REQ-UI-PREVIEW-01, REQ-SETUP-01, REQ-HOST-01

  From the repository root, run `npm start` and open `http://localhost:3000/`.

- **Used one glass marker to suggest, preview, and show choices.** The marker slides from the suggestion or current selection to the option under the pointer. The selected label stays bold during the preview. CSS reads the native form state directly, preserving arrow-key navigation and validation in both themes. REQ-SETUP-01, REQ-UI-PREVIEW-01

- **Used a shared countdown before the first round.** The server reserves the accepted settings and holds the first passage until the countdown ends. Players who join during the countdown receive that same first round and an empty lobby cancels the pending start. This gives the browser time for the starting state while keeping round availability synchronized across players. REQ-START-01, REQ-SESSION-01

### 2026-12-03 · Implemented the Sprint format

- **Reused the B2 and C2 sentence banks for Sprint.** Each player gets the same shuffled sequence of five one-gap sentences, with one point available per sentence. The existing scoring and completion rules support both a five-point win and a final ranking when everyone finishes below five. REQ-PASSAGE-01, REQ-SCORE-01
- **Gave Sprint its own sentence banks.** Authored five sentences per level so Sprint exercises and Long-distance final tasks can be revised independently and players encounter different material across the two formats. REQ-PASSAGE-01

- **Expanded each Sprint bank to ten sentences.** Sampling five from a shared shuffled bank adds variety between races while keeping the same set and order for all players in one race. REQ-PASSAGE-01

### 2026-12-02 · Added difficulty and score-dependent Long-distance rounds

- **Sized rounds by the player’s score.** The server prepares each round from the selected difficulty bank and stores the exact gaps used for grading. This lets players progress independently, keeps the displayed point limit in sync with grading, and moves each player to single-sentence tasks as soon as their score reaches or passes 17. REQ-SETUP-01, REQ-PASSAGE-01, REQ-SCORE-02
- **Used shuffled queues to support a small text bank.** Players see each text in a queue before reuse. Long-distance reshuffles on exhaustion and avoids repeating the last text across the shuffle boundary, so missed answers cannot prematurely end the race. REQ-PASSAGE-01, REQ-SCORE-02

### 2026-12-02 · Added shared race setup

- **Separated race setup from gameplay rules.** The server accepts and shares one length when a player starts the race, so players joining later see the same choice. Sprint, Long-distance, and Marathon share the existing rules and passage bank while their individual formats are still open. REQ-SETUP-01, REQ-SESSION-01

### 2026-12-01 · Built a playable multiplayer prototype

The initial implementation is recorded in commit `8e730c5`.

- **Kept race rules on the server.** Clients receive only the passage information needed to render each gap. The server validates submissions, grades answers, enforces review delays, and decides when the race ends. This gives all players a shared result and keeps answer keys out of ungraded passages. REQ-PASSAGE-01, REQ-PASSAGE-02, REQ-SCORE-01, REQ-REVIEW-01
- **Handled both ways a race can end.** The server finishes the race at the score target or once all remaining players have exhausted the passages. It checks for completion when players disconnect and captures the final standings before showing the end screen. REQ-SESSION-01, REQ-SCORE-01, REQ-BOARD-01

Add an entry when there is a significant milestone, a consequential design trade-off, or a difficult problem solved. Capture the context, the decision or solution, and its concrete impact. Link related requirement IDs and supporting commits when available. Skip routine maintenance and everyday tasks.
