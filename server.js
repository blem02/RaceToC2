// REQ-HOST-01
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

// REQ-HOST-01
const PORT = process.env.PORT || 3000;
// REQ-SCORE-01
const TARGET = 15;          // Punkte bis zum Sieg
// REQ-REVIEW-01
const REVIEW_MS_PER_ERROR = 1000;

// REQ-SETUP-01
const RACE_LENGTHS = new Map([
  ['sprint', 'Sprint'],
  ['long-distance', 'Long-distance'],
  ['marathon', 'Marathon']
]);

// ---------------------------------------------------------------
// REQ-PASSAGE-01
// Texte (B1/B2). Schreibweise: "compa|nies" = Anfang bleibt sichtbar,
// nach dem | steht der fehlende Teil, den die Spieler tippen müssen.
// ---------------------------------------------------------------
const RAW_TEXTS = [
  `Many people dream of working from home. Nowadays, more compa|nies allow th|eir employees to do th|is, because new tech|nology makes it eas|ier than ever. However, working alone can be lone|ly. Some peo|ple miss talking to their colleagues every day. Others say they are more produc|tive at home because there are few|er interrup|tions.`,
  `Sleep is very im|portant for our health. Most ad|ults need between seven and eight hours every night. If we do not sle|ep enough, we often feel tir|ed and find it hard to concen|trate. Scien|tists say that bad sleep can wea|ken the immune system. To sleep bet|ter, you should avoid using your phone before bed. A regu|lar bedtime and a quiet, dark room can al|so help a lot.`,
  `Many cit|ies are trying to red|uce traffic and pol|lution. In some places, dri|vers have to pay a fee when they en|ter the city centre. The money is then used to imp|rove pub|lic transport. As a res|ult, more people take the bus or ride a bic|ycle to work. Ex|perts believe that cleaner air will make cities healthier.`
];

// REQ-PASSAGE-01
// Text -> Tokens parsen. Antworten bleiben auf dem Server.
const TEXTS = RAW_TEXTS.map((raw) =>
  raw.split(/\s+/).map((tok) => {
    const m = tok.match(/^(.*?)\|(\w*)(\W*)$/);
    if (!m) return { word: tok };
    return { prefix: m[1], answer: m[2].toLowerCase(), len: m[2].length, after: m[3] };
  })
);

// REQ-PASSAGE-01
function sendPassage(ws, player) {
  const tokens = TEXTS[player.passage].map((token) => {
    if (token.word !== undefined) return token;
    const { prefix, len, after } = token;
    return { prefix, len, after };
  });
  send(ws, { type: 'passage', index: player.passage, total: TEXTS.length, tokens });
}

// ---------------------------------------------------------------
// Spielzustand (eine Lobby für alle)
// ---------------------------------------------------------------
// REQ-SESSION-01, REQ-BOARD-01
let phase = 'lobby'; // lobby | running | finished
let finalScores = null;
const players = new Map();
// REQ-SETUP-01
let raceLength = null;

// REQ-HOST-01
function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
// REQ-BOARD-01
function broadcast(obj) { for (const ws of players.keys()) send(ws, obj); }

// REQ-BOARD-01, REQ-SETUP-01
function stateMsg() {
  return {
    type: 'state',
    phase,
    target: TARGET,
    lengthLabel: RACE_LENGTHS.get(raceLength) ?? null,
    players: finalScores ?? scoreboard()
  };
}

// REQ-BOARD-01
function scoreboard() {
  return [...players.values()]
    .map((p) => ({ name: p.name, score: p.score }))
    .sort((a, b) => b.score - a.score);
}

// REQ-SESSION-01
function resetPlayer(player) {
  Object.assign(player, { score: 0, passage: 0, nextAt: 0, done: false });
}

// REQ-SESSION-01, REQ-SETUP-01
function startGame(length) {
  raceLength = length;
  phase = 'running';
  for (const [ws, player] of players) {
    resetPlayer(player);
    sendPassage(ws, player);
  }
  broadcast(stateMsg());
}

// REQ-SCORE-01
function finishIfComplete() {
  if (phase !== 'running' || [...players.values()].some((player) => !player.done)) return;
  finishGame();
}

// REQ-SCORE-01, REQ-BOARD-01
function finishGame() {
  finalScores = scoreboard();
  phase = 'finished';
}

// ---------------------------------------------------------------
// HTTP + WebSocket
// ---------------------------------------------------------------
// REQ-HOST-01
const server = http.createServer((req, res) => {
  fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
    if (err) { res.writeHead(500); return res.end('Fehler'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
});

// REQ-HOST-01
const wss = new WebSocketServer({ server });

// REQ-HOST-01
wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    // REQ-SESSION-01
    if (msg.type === 'join') {
      if (players.has(ws)) return;
      const name = String(msg.name || '').trim().slice(0, 20) || 'Player';
      const player = { name };
      resetPlayer(player);
      players.set(ws, player);
      if (phase === 'running') sendPassage(ws, player);
      broadcast(stateMsg());
      return;
    }

    // REQ-SESSION-01
    const player = players.get(ws);
    if (!player) return;

    // REQ-SESSION-01, REQ-SETUP-01
    if (msg.type === 'start') {
      if (phase === 'lobby' && msg.mode === 'race' && RACE_LENGTHS.has(msg.length)) {
        startGame(msg.length);
      }
      return;
    }

    // REQ-PASSAGE-02
    if (phase !== 'running' || player.done || msg.index !== player.passage) return;

    // REQ-PASSAGE-02
    if (msg.type === 'submit' && !player.nextAt) {
      const gaps = TEXTS[player.passage].filter((token) => token.answer !== undefined);
      if (!Array.isArray(msg.answers) || msg.answers.length !== gaps.length) return;
      if (!gaps.every((gap, i) => typeof msg.answers[i] === 'string'
        && /^[a-z]*$/i.test(msg.answers[i]) && msg.answers[i].length <= gap.len)) return;

      // REQ-SCORE-01
      const results = gaps.map(({ answer }, i) => ({
        answer,
        correct: msg.answers[i].toLowerCase() === answer
      }));
      const correctCount = results.filter((result) => result.correct).length;
      // REQ-REVIEW-01
      const errorCount = results.length - correctCount;
      const reviewMs = errorCount * REVIEW_MS_PER_ERROR;
      // REQ-SCORE-01
      player.score += correctCount;
      if (player.score >= TARGET) {
        finishGame();
        broadcast(stateMsg());
        return;
      }
      // REQ-REVIEW-01
      player.nextAt = Date.now() + reviewMs;
      send(ws, { type: 'result', index: player.passage, results, reviewMs });
      broadcast(stateMsg());
    }

    // REQ-REVIEW-01, REQ-PASSAGE-02
    if (msg.type === 'next' && player.nextAt && Date.now() >= player.nextAt) {
      player.passage++;
      player.nextAt = 0;
      if (player.passage < TEXTS.length) {
        sendPassage(ws, player);
      } else {
        player.done = true;
        send(ws, { type: 'complete', score: player.score });
        finishIfComplete();
        broadcast(stateMsg());
      }
    }
  });

  // REQ-SESSION-01, REQ-SETUP-01
  ws.on('close', () => {
    players.delete(ws);
    if (players.size === 0) {
      phase = 'lobby';
      finalScores = null;
      raceLength = null;
    } else finishIfComplete();
    broadcast(stateMsg());
  });
});

// REQ-HOST-01
server.listen(PORT, () => console.log(`Läuft auf http://localhost:${PORT}`));
