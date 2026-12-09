# RaceToC2 requirements and key decisions

RaceToC2 is a browser-based multiplayer race with two English word games, Read and Complete and Select.

## Repository layout

- `game/` contains the playable game's server and browser entry point.
- `assets/` contains the game stylesheet and the illustration shared with the preview.
- `tasks/` contains the private exercise banks grouped by language level, with Read and Complete passages by point value and a Select word bank for each level.
- `development/` contains the automated tests, project notes, and learning-home preview.
- `downloads/` contains the tunnel installer and Windows download metadata.

Run `npm start`, `npm run preview`, or `npm test` from the repository root. Both servers default to port 3000 and accept a `PORT` override.

## Requirements

| Code | Description |
| --- | --- |
| REQ-HOST-01 | Serve the browser client over HTTP and exchange JSON messages over WebSocket on the same host. Use a secure WebSocket when the page is served over HTTPS. |
| REQ-SESSION-01 | Let players join a shared lobby with an optional display name of up to 20 characters. When no name is entered, assign a random name from ten adjective-and-animal presets. Players joining during a race begin at the first exercise. Remove disconnected players and return to the lobby when everyone leaves. |
| REQ-LOBBY-HOST-01 | Make the first joined player the host and pass the role to the earliest-joined remaining player when the host disconnects. Share the host's session ID with the lobby. Show the mode, race length, difficulty, and Start race controls only to the host. Guests see the player list and a message naming the host they are waiting for. Accept a start request only from the host's joined connection. |
| REQ-RACE-END-01 | Show a small End race button at the top right for the current host during the countdown, the race, and the final standings. Require the exact phrase `end race` and a form submission. The server verifies the host's connection, confirmation, and race ID. Cancel the countdown, clear race settings, scores, and exercise progress, and return everyone to the same lobby with the same players and host. Reset the host's selections so the next race can use a different format or difficulty. Tie answer submissions and requests for the next exercise to the race ID so delayed messages from an ended race cannot affect the next one. |
| REQ-JOIN-01 | Style Join as a comic-style button matching Submit answers. Mark keyboard focus with a deeper shadow or a system highlight border in forced colors. Disable Join while the connection and lobby entry are pending and show “Joining” with one, two, then three dots on a loop. Show three static dots with reduced motion. Reveal the game on the first server state or exercise message. Nudge only the Join button a few pixels side to side, then sweep the header and name panel away together from right to left like a turning page. Fade in the game view and raise the lobby mode options into place one after the other over about 1.5 seconds. Hide both panels and reveal the game immediately with reduced motion or when joining during the Select countdown or a timed word. If the connection closes during joining or no response arrives within ten seconds, re-enable Join and show a retry message. |
| REQ-SETUP-01 | Offer Read and Complete and Select in a segmented control. Each setup starts with game mode, race length, and difficulty unset. Selecting a mode keeps both mode options visible, expands the race length choices below, and focuses the race length heading. Show a single comic-style marker only on the selected option in each row, with a dark outline, offset shadow, and pastel fill from `#f3c5d1` to `#cebdf1`. The first selection in each row fades the marker in over 320 ms where supported. Changing the selection slides the marker over 640 ms. Hover gives enabled options a translucent pastel highlight, and keyboard focus gives them a dashed outline. The marker stays in place during hover and focus, and the selected label stays bold. After the player selects Sprint or Long-distance, expand the difficulty choices independently. Keep the large, centered Start race button hidden until the player selects B2 or C2 in the current setup, including when a browser restores a prior form value. Match its comic styling to Join and Submit answers. Keep native keyboard interaction for race length and difficulty. With reduced motion, move the marker and reveal each section and the button immediately. Show Marathon as a greyed-out, disabled option. The server validates and shares the selected mode, length, and difficulty and clears them when the lobby resets. |
| REQ-START-01 | On Start race, disable the button, show “Starting race” with looping dots, and collapse setup over 600 ms. After accepting the start, the server holds the first round for five seconds and sends it to all joined players together. Show the remaining seconds, the selected mode and difficulty, how to earn points, and the scoring goal. Explain the one gap per sentence in Read and Complete Sprint and the decreasing number of gaps in Read and Complete Long-distance. Explain the word count, answer timer, and Continue action in Select. Players joining during the countdown get the remaining time. Keep the accepted settings during the countdown and cancel it if the lobby empties. If the selected exercise banks cannot be loaded, keep the lobby open and restore the host’s selections so they can retry. When the first round arrives, hide the countdown and fade in the exercise. With reduced motion, use static dots and collapse setup and reveal the exercise immediately at their respective steps. |
| REQ-PASSAGE-01 | Store exercise banks in `tasks/b2/` and `tasks/c2/`, with `1-point.json` through `5-point.json` in each folder. Use `sprint` and `long-distance` keys to keep the one-point sentence banks separate. Provide ten distinct texts per bank. Each task contains exactly as many gaps as its file’s point value, with a pipe separating the visible prefix from the missing letters. After validating a start request, load only the chosen level’s one-point file for Sprint or all five files for Long-distance. Keep the bank files private to the server. Sprint draws from the full one-point bank. Shuffle each bank at race start and share its initial order with all players, including late joiners. Prefer passages the player has yet to see, even when the point value changes. Reshuffle the current point bank when its passages have all been seen and avoid immediate repeats when another passage is available. Show intact words, visible prefixes, punctuation, and the number of missing letters. Keep the missing letters on the server until grading. |
| REQ-ENTRY-01 | Show the passage and its answer inputs as soon as the client receives any round. Focus the first letter input. Provide one labeled input per missing letter. Turn off automatic capitalization for mobile keyboards. Accept A–Z regardless of case, display entered letters in lowercase, advance focus on entry, and select the current letter on focus. Backspace clears a filled box in place or, from an empty box, clears and focuses the previous box if one exists. |
| REQ-PASSAGE-02 | Give the enabled Submit answers button a small offset and shorter shadow while pressed. When the enabled button gains focus, play the Join button's side-to-side nudge once over 360 ms. Skip the nudge with reduced motion. Mark keyboard focus with a deeper shadow or a system highlight border in forced colors. Submit the current passage once and accept answers only from joined, active players for their current passage. Require one answer per gap with valid characters and length. Let players advance to the next exercise after review for as long as the race continues. Show the current round number without a total. |
| REQ-SCORE-01 | In Read and Complete, award one point per correctly completed word, ignoring case. Both race formats offer open-ended rounds. A race finishes with a winner only when a player reaches its score target. The first player to reach five points wins Sprint. The host can return everyone to the lobby under REQ-RACE-END-01. |
| REQ-SCORE-02 | Long-distance is a race to 20 with no fixed round count. Draw a five-point task at scores 0–5, a four-point task at 6–9, a three-point task at 10–14, a two-point task at 15–16, and a one-point sentence at 17–19. The server awards one point per correct word. The client shows the maximum available points above the exercise. |
| REQ-REVIEW-01 | While the race continues, mark correct and incorrect answers. Show a success indicator for a perfect submission or a corrected passage highlighting the mistakes. Unlock the next passage immediately after a perfect submission. Apply a delay for any incorrect submission. Sprint waits five seconds per incorrect word. Long-distance waits five seconds plus one second per incorrect word. Enforce the wait on the server, show the countdown in the browser, and let players stay on the review until they choose to continue. Enter activates Next exercise when that action is visible and unlocked. |
| REQ-WORD-RETRY-01 | In Read and Complete, record each player's missed words from one-point sentences in Sprint and Long-distance. After the first miss for a word, schedule one retry in a different sentence after two intervening exercises for that player, if the race is still running. The retry replaces a regular round and follows normal scoring and review rules. When the regular bank recycles, prefer prompts for words without a pending retry. A word can only trigger one scheduled retry per race. At the finish, send each player their own single list of missed words with a plain-language meaning for each. Include every word once, regardless of the retry outcome or whether it came up. Clear the review and any pending retries when the host resets the race. Each one-point task must provide its sentence, alternate sentence, and meaning. |
| REQ-SELECT-BANK-01 | Keep a private `select.json` in each of `tasks/b2/` and `tasks/c2/` with distinct lowercase entries in the `real` and `invented` lists. After a valid start, load only the selected level’s Select bank. Draw 10 words for Sprint or 20 for Long-distance, half from each list. Shuffle them into one sequence shared by all players in that race. Send only the current word before grading. |
| REQ-SELECT-PLAY-01 | Show “Is this a real English word?”, the word’s number, a five-second timer, and the “✓ Yes” and “✗ No” buttons. Start a fresh deadline for each player when the server sends their word, accept one boolean answer before the deadline, and grade an unanswered word as a timeout. Tie answers and Continue requests to the race ID and current word. Show whether the answer was correct, incorrect, or timed out, and whether the word is real. Wait for the player to press Continue after feedback, including after the final word, before advancing or recording completion. Show a waiting message to players who finish before the others. All remaining players must continue past the final word for the race to finish. Cancel outstanding deadlines when a player disconnects or the race is reset. |
| REQ-SELECT-RESULT-01 | Hide the track during the countdown and play and publish no live scores. Award one point for each correct classification, zero for an incorrect or timed-out answer. At the end, reveal all players at the starting line in join order and replay the words one at a time over about five seconds. Advance a car one tile for a correct answer and reorder all lanes by the score so far after each word. Keep the current lane order when players have equal scores. Reveal numbered ranks, the winner announcement, and the ✓, ✗, and – markers only after the final replay move has settled. Give equal final scores a shared rank, including a shared win. Leave final positions, scores, and the word-by-word markers visible, along with each player’s own recap of the words they missed and their correct classifications. Show the final view immediately when reduced motion is enabled. |
| REQ-BOARD-01 | Show a retro car for each visible player on a track labeled Start and Finish. For a visible configured race, show a start tile and one tile per available point, with the checkered finish marker on the last tile. Center each car on the tile for its score, starting at zero, and advance it one tile per point earned. Move cars without animation when reduced motion is enabled. Show every lane in the lobby. During the Read and Complete countdown and race, broadcast scores in descending order and show four distinct racers if available, or everyone if fewer than four remain. Include the leader, the current player, and the racers immediately above and below them when present. Fill open lanes with the closest remaining racers by rank. Display visible racers in standings order and show their overall rank numbers. Identify the current player by their session ID so duplicate names remain distinct. When a player reaches the Read and Complete score target, announce the winner, freeze the full standings, and show every final lane. See REQ-SELECT-RESULT-01 for Select track visibility and its final standings. |
| REQ-UI-01 | Resolve interface elements by ID so game handlers can read controls and update the browser view. Use English for interface labels, instructions, and status messages. |
| REQ-UI-PREVIEW-01 | Serve the playable game with the responsive retro design and its local assets on every launch. Use the shared lobby, game mode, race length, difficulty, and race controls. `npm start` serves the game on port 3000 by default. `npm run preview` serves the learning-home prototype using the shared illustration. |
| REQ-BACKDROP-01 | Give the playable game a static, milky-white backdrop with subtle blush and lilac gradients. Keep the title and book illustration visible in the header on narrow screens. Use the same bright yellow for both sparkles in the illustration. Surround the illustration with a circular transparent glass bubble that refracts the backdrop where supported. Preserve the illustration’s scale. Give the header, join, race setup, standings, and exercise panels the same solid blush background, border, rounded corners, and shadow. Keep the standings padding compact to give the track more room. Use a pale background and a solid inset focus outline for the name field. Share the blush-to-lilac gradient across selection markers, primary buttons, and the current player’s rank badge. Give Start race and Submit answers the same translucent hover overlay as the selected setup option. Use pink for the default button hover. |
| REQ-CI-01 | Run the automated suite on pull requests and pushes to `main` using locked dependencies. Verify the served game and assets, host-only setup and start, host handoff, the countdown and selected format instructions, and that replaying a submission does not award a second point. Verify that only the host can end a race with the required confirmation, and that players can start again together after ending the countdown or a running race. Verify players who join during the countdown share its remaining time and receive the same first Sprint passage. Verify Sprint continues past five sentences after a missed answer and finishes at five points. Verify Long-distance uses the correct bank in all five score bands and keeps passages fresh as the player advances. Verify the two-exercise interval for consecutive misses, that a missed retry does not schedule another, that a correct retry earns a point, and that final word reviews are private. Check that every one-point bank entry pairs different sentences for the same word with a meaning. In Select, verify the shared word order, both round counts and levels, the per-word deadline, manual advance, hidden live scores, replay lane order as the lead changes, and final ranks and markers including ties. Run the same suite locally with `npm test`. |

## Traceability

JavaScript comments identify the requirements implemented by the following function, handler, or logic block. Nested callbacks inherit the enclosing scope's tags unless they carry their own. This applies to the servers and to the game script in `game/index.html`. Static HTML and CSS are outside the inline tagging scope.

Add or update requirements when game behavior changes and tag each new or changed function with the applicable requirements. Keep IDs stable and use an existing requirement when it already describes the behavior.

## Authoring one-point sentences

Each entry in the B2 and C2 `1-point.json` files has three fields. Use this format for both `sprint` and `long-distance`.

- `sentence` gives the main prompt with one marked gap, such as `She was reluc|tant to speak in front of the class.`
- `retry` gives a different prompt with the same complete word and meaning, such as `He was reluc|tant to lend his bike after it came back damaged last time.`
- `meaning` explains the word in plain language, such as `unwilling or hesitant to do something`.

Give each sentence enough context to support its answer. The server checks that both prompts have one gap, that the sentences differ, that the completed words match regardless of case, and that the meaning is present.

## Key decisions and challenges

### 2026-12-09 · Added Select at B2 and C2

- **Gave each player a separate answer deadline and kept a common set of words.** Sprint uses 10 words and Long-distance uses 20, with equal numbers of real and invented words from the selected level. Each player gets five seconds per word and proceeds when ready after feedback. This preserves a common basis for ranking while giving each player time to read the feedback. REQ-SELECT-BANK-01, REQ-SELECT-PLAY-01
- **Revealed the race through the final replay.** During play, the server keeps scores and opponents’ outcomes off the wire. The replay starts in join order and uses the recorded outcomes to put the current leader at the top after each word. The final screen reveals the ranks and gives players time to review the individual outcomes. Equal totals share a rank, so answering or advancing earlier gives no advantage. REQ-SELECT-RESULT-01, REQ-BOARD-01

### 2026-12-08 · Added a vocabulary second chance to Read and Complete

- **Used a player's next rounds to revisit missed vocabulary.** A retry comes after two intervening exercises and uses a new sentence, giving the player a chance to recall the word in context while continuing to earn race points. Keeping the review on each player's connection lets everyone see a single list of the words they missed and what those words mean. The one-point banks now supply the alternate sentence and meaning for all 40 existing tasks. REQ-WORD-RETRY-01, REQ-SCORE-01, REQ-PASSAGE-01

### 2026-12-05 · Made race completion depend on the score

- **Used the same passage rotation for Sprint and Long-distance.** Sprint previously ended after five exercises if nobody reached the target. It now draws from the full sentence bank and reshuffles it when needed, so a player who misses an answer can recover and still win. The server ends either format when a player reaches the winning score, and the browser shows the current round without implying a fixed length. REQ-PASSAGE-01, REQ-PASSAGE-02, REQ-SCORE-01, REQ-SCORE-02

### 2026-12-05 · Let the host start another race with the same players

- **Reset the race without closing the lobby.** The server clears the countdown, settings, and player progress together, then sends one lobby update to the existing connections. A race ID distinguishes consecutive races so a delayed answer or end request from the previous round of play cannot affect the new race. REQ-RACE-END-01, REQ-CI-01

### 2026-12-05 · Explained the race during the countdown

- **Used the server's countdown to show the rules before the first exercise.** The server shares the time remaining with everyone in the lobby, including players who join while the countdown is running. The browser counts down locally to give players time to read the selected format's scoring rules without delaying the shared first exercise. REQ-START-01, REQ-CI-01

### 2026-12-05 · Gave the lobby one host

- **Used the server's join order to assign control of race setup.** The server checks the connection's player ID before accepting a start, and the browser uses the same host ID to show either the setup controls or a waiting message. Session IDs distinguish duplicate names. If the host leaves, the next player can start the race without asking everyone to rejoin. REQ-LOBBY-HOST-01, REQ-CI-01

### 2026-12-05 · Split exercise banks by point value

- **Made each bank independently editable and loaded it on demand.** Each point value now has its own marked gaps. To seed the two- through five-point banks, the existing longer passages were reused with different gaps marked. The server tracks the completed text across point values so a player who moves to a new score band still sees an unread passage when one is available. Files are loaded after validating Start race, so Sprint opens just the selected level’s one-point file and an unavailable bank leaves setup open for another choice. REQ-PASSAGE-01, REQ-SCORE-02, REQ-START-01

- **Expanded the Long-distance rotation with 58 original exercises.** Each two- through five-point bank gained six passages for its score band, giving players more new readings as their score changes. Each one-point bank gained five sentences for the final rounds. REQ-PASSAGE-01, REQ-SCORE-02

### 2026-12-05 · Made race selections easier to read

- **Reserved the sliding marker for the suggestion or current selection.** The previous hover preview moved the same marker that identified the chosen option. Keeping the marker tied to the form state lets players see their choice while exploring the other options. Enabled options get a lighter fill on hover and a dashed outline on keyboard focus. REQ-SETUP-01

### 2026-12-05 · Added continuous integration for the multiplayer game

- **Tested the real server with two independent WebSocket clients.** Driving a complete Sprint through the same protocol as the browser checks that the countdown leads to a shared first exercise, both clients see each score update, and the race finishes once the leader reaches five points. Sending a correct submission twice in order checks that only one result and point are recorded, without relying on browser click timing. The test starts its own server on an available port so it can run alongside a local game. REQ-CI-01, REQ-START-01, REQ-PASSAGE-02, REQ-SCORE-01, REQ-BOARD-01

### 2026-12-04 · Turned the scoreboard into a racetrack

- **Used the live standings to select the visible lanes.** From the countdown through individual completion, four lanes keep the leader and nearby competitors in view in fields of four or more. Filling overlaps and gaps at the top and bottom with the next closest racers keeps the track height steady as positions change. Overall rank numbers still show where each driver stands. Session IDs identify lanes across rank changes and distinguish players who choose the same name. The lobby and final standings show the whole field. REQ-BOARD-01

### 2026-12-04 · Refined the backdrop and header together

- **Settled on a quiet backdrop and a lighter header.** Early versions explored gray shapes and colorful brushstrokes. Subtle gradients let the book illustration and controls carry the stronger colors. The pale header gives the illustration room beside the title at desktop and mobile widths. REQ-BACKDROP-01, REQ-UI-PREVIEW-01

### 2026-12-03 · Prototyped a learning home page

- **Served the UI experiment independently of the multiplayer game.** A separate static entry point in `development/preview/` lets reviewers explore the home page and lesson path on their own. The prototype and the playable game use the same reading illustration. REQ-UI-PREVIEW-01, REQ-HOST-01

- **Promoted the retro design to the playable game.** The static mockup established the visual direction. The game client now links directly to the production stylesheet and the server serves the same design on every launch. This gives local runs and deployments a single launch path for the lobby, setup, and multiplayer race. REQ-UI-PREVIEW-01, REQ-SETUP-01, REQ-HOST-01

  From the repository root, run `npm start` and open `http://localhost:3000/`.

- **Introduced one marker for setup choices.** The original design slid a glass marker to preview the option under the pointer and kept the selected label bold. CSS read the native form state directly, preserving arrow-key navigation and validation. REQ-SETUP-01, REQ-UI-PREVIEW-01

- **Used a shared countdown before the first round.** The server reserves the accepted settings and holds the first passage until the countdown ends. Players who join during the countdown receive that same first round and an empty lobby cancels the pending start. This gives the browser time for the starting state while keeping round availability synchronized across players. REQ-START-01, REQ-SESSION-01

### 2026-12-03 · Implemented the Sprint format

- **Reused the B2 and C2 sentence banks for Sprint.** The original Sprint gave each player the same shuffled sequence of five one-gap sentences, with one point available per sentence. It supported both a five-point win and a final ranking when everyone finished below five. REQ-PASSAGE-01, REQ-SCORE-01
- **Gave Sprint its own sentence banks.** Authored five sentences per level so Sprint exercises and Long-distance final tasks can be revised independently and players encounter different material across the two formats. REQ-PASSAGE-01

- **Expanded each Sprint bank to ten sentences.** The original five-sentence sample drew from a shared shuffled bank, which added variety between races while keeping the same set and order for all players in one race. REQ-PASSAGE-01

### 2026-12-02 · Added difficulty and score-dependent Long-distance rounds

- **Sized rounds by the player’s score.** The server prepares each round from the selected difficulty bank and stores the exact gaps used for grading. This lets players progress independently, keeps the displayed point limit in sync with grading, and moves each player to single-sentence tasks as soon as their score reaches or passes 17. REQ-SETUP-01, REQ-PASSAGE-01, REQ-SCORE-02
- **Used shuffled queues to support a small text bank.** Players see each text in a queue before reuse. Long-distance reshuffles on exhaustion and avoids repeating the last text across the shuffle boundary, so missed answers cannot prematurely end the race. REQ-PASSAGE-01, REQ-SCORE-02

### 2026-12-02 · Added shared race setup

- **Separated race setup from gameplay rules.** The server accepts and shares one length when a player starts the race, so players joining later see the same choice. Sprint, Long-distance, and Marathon share the existing rules and passage bank while their individual formats are still open. REQ-SETUP-01, REQ-SESSION-01

### 2026-12-01 · Built a playable multiplayer prototype

The initial implementation is recorded in commit `8e730c5`.

- **Kept race rules on the server.** Clients receive only the passage information needed to render each gap. The server validates submissions, grades answers, enforces review delays, and decides when the race ends. This gives all players a shared result and keeps answer keys out of ungraded passages. REQ-PASSAGE-01, REQ-PASSAGE-02, REQ-SCORE-01, REQ-REVIEW-01
- **Handled both ways the prototype could end.** The server finished the race at the score target or once all remaining players had exhausted the passages. It checked for completion when players disconnected and captured the final standings before showing the end screen. REQ-SESSION-01, REQ-SCORE-01, REQ-BOARD-01

Add an entry when there is a significant milestone, a consequential design trade-off, or a difficult problem solved. Capture the context, the decision or solution, and its concrete impact. Link related requirement IDs and supporting commits when available. Skip routine maintenance and everyday tasks.
