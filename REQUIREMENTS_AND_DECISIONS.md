# DET Race requirements and key decisions

DET Race is a browser-based multiplayer race built around English Read and Complete exercises.

## Requirements

| Code | Description |
| --- | --- |
| REQ-HOST-01 | Serve the browser client over HTTP and exchange JSON messages over WebSocket on the same host. Use a secure WebSocket when the page is served over HTTPS. |
| REQ-SESSION-01 | Let players join a shared lobby with a display name of up to 20 characters. Any joined player can start the race from the lobby. Players joining during a race begin at the first passage. Remove disconnected players and return to the lobby when everyone leaves. |
| REQ-SETUP-01 | Offer Race and a disabled future-mode placeholder as large lobby tiles. Require a choice of Sprint, Long-distance, or Marathon before starting Race. The server validates the selection, shares the chosen length with everyone in the race, and clears it when the lobby resets. All lengths currently use the same passages and rules. |
| REQ-PASSAGE-01 | Present B1/B2 English passages in a fixed order. Show intact words, visible prefixes, punctuation, and the number of missing letters. Keep the missing letters on the server until grading. |
| REQ-ENTRY-01 | Provide one labeled input per missing letter. Accept A–Z regardless of case, advance focus on entry, select the current letter on focus, and move backward when Backspace is pressed in an empty box. |
| REQ-PASSAGE-02 | Submit the current passage once and accept answers only from joined, active players for their current passage. Require one answer per gap with valid characters and length. Advance through the passages in order and show the player's score when they complete the last passage. |
| REQ-SCORE-01 | Award one point per correctly completed word, ignoring case. End the shared race when a player reaches 15 points or all remaining players have completed their passages. |
| REQ-REVIEW-01 | While the race continues, mark correct and incorrect answers. Show a success indicator for a perfect submission or a corrected passage highlighting the mistakes. Unlock the next passage or completion after one second per incorrect word. Enforce the wait on the server and show the countdown in the browser. |
| REQ-BOARD-01 | Broadcast scores in descending order and show race status, scores against the target, and the current player's row. Freeze the standings when the race ends and leave the final scoreboard visible. |
| REQ-UI-01 | Resolve interface elements by ID so game handlers can read controls and update the browser view. |

## Traceability

JavaScript comments identify the requirements implemented by the following function, handler, or logic block. Nested callbacks inherit the enclosing scope's tags unless they carry their own. This applies to the server and to the game script in `index.html`. Static HTML and CSS are outside the inline tagging scope.

Add or update requirements when game behavior changes and tag each new or changed function with the applicable requirements. Keep IDs stable and use an existing requirement when it already describes the behavior.

## Key decisions and challenges

### 2026-12-02 · Added shared race setup

- **Separated race setup from gameplay rules.** The server accepts and shares one length when a player starts the race, so players joining later see the same choice. Sprint, Long-distance, and Marathon share the existing rules and passage bank while their individual formats are still open. REQ-SETUP-01, REQ-SESSION-01

### 2026-12-01 · Built a playable multiplayer prototype

The initial implementation is recorded in commit `8e730c5`.

- **Kept race rules on the server.** Clients receive only the passage information needed to render each gap. The server validates submissions, grades answers, enforces review delays, and decides when the race ends. This gives all players a shared result and keeps answer keys out of ungraded passages. REQ-PASSAGE-01, REQ-PASSAGE-02, REQ-SCORE-01, REQ-REVIEW-01
- **Handled both ways a race can end.** The server finishes the race at the score target or once all remaining players have exhausted the passages. It checks for completion when players disconnect and captures the final standings before showing the end screen. REQ-SESSION-01, REQ-SCORE-01, REQ-BOARD-01

Add an entry when there is a significant milestone, a consequential design trade-off, or a difficult problem solved. Capture the context, the decision or solution, and its concrete impact. Link related requirement IDs and supporting commits when available. Skip routine maintenance and everyday tasks.
