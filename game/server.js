// REQ-HOST-01
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

// REQ-HOST-01
const PORT = process.env.PORT || 3000;
// REQ-UI-PREVIEW-01
const gameAssets = new Map([
  ['/assets/game.css', 'text/css; charset=utf-8'],
  ['/assets/reading-spiral.png', 'image/png'],
]);
// REQ-SESSION-01
const ANIMAL_NAMES = [
  'Lazy Sloth',
  'Busy Bee',
  'Curious Otter',
  'Sneaky Fox',
  'Sleepy Koala',
  'Speedy Hare',
  'Cheerful Penguin',
  'Grumpy Badger',
  'Brave Squirrel',
  'Dapper Duck'
];
// REQ-SCORE-01
const SPRINT_TARGET = 5;
const MARATHON_TARGET = 15;
// REQ-PASSAGE-01
const SPRINT_ROUNDS = 5;
// REQ-SCORE-02
const LONG_DISTANCE_TARGET = 20;
// REQ-REVIEW-01
const REVIEW_MS_PER_ERROR = 1000;
const SPRINT_REVIEW_MS_PER_ERROR = 5000;
const LONG_DISTANCE_REVIEW_BASE_MS = 5000;

// REQ-SETUP-01
const RACE_LENGTHS = new Map([
  ['sprint', 'Sprint'],
  ['long-distance', 'Long-distance']
]);

// REQ-SETUP-01, REQ-PASSAGE-01
const TASK_FOLDERS = new Map([
  ['B2', 'b2'],
  ['C2', 'c2']
]);

// REQ-PASSAGE-01
function parseText(raw) {
  return raw.split(/\s+/).map((token) => {
    const match = token.match(/^(.*?)\|([a-z]+)(\W*)$/i);
    if (!match) return { word: token };
    const [, prefix, answer, after] = match;
    return { prefix, answer: answer.toLowerCase(), len: answer.length, after };
  });
}

// REQ-PASSAGE-01
function shuffle(items) {
  const shuffled = [...items];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

// REQ-PASSAGE-01, REQ-SCORE-02
function loadTaskBanks(length, level) {
  const sprint = length === 'sprint';
  const pointValues = sprint ? [1] : [1, 2, 3, 4, 5];
  return new Map(pointValues.map((points) => {
    const file = path.join(__dirname, '..', 'tasks', TASK_FOLDERS.get(level), `${points}-point.json`);
    const rawTasks = JSON.parse(fs.readFileSync(file, 'utf8'))[length];
    if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
      throw new Error(`Missing ${length} tasks in ${file}`);
    }
    const bank = rawTasks.map((raw) => {
      const tokens = parseText(raw);
      if (tokens.filter((token) => token.answer !== undefined).length !== points) {
        throw new Error(`A task in ${file} does not have ${points} gaps`);
      }
      const text = tokens.map(({ word, prefix, answer, after }) => word ?? prefix + answer + after).join(' ');
      return { text, tokens };
    });
    const shuffled = shuffle(bank);
    if (!sprint) return [points, shuffled];

    const distinct = [...new Map(shuffled.map((task) => [task.text, task])).values()];
    if (distinct.length < SPRINT_ROUNDS) {
      throw new Error(`Sprint requires at least ${SPRINT_ROUNDS} distinct tasks in ${file}`);
    }
    return [points, distinct.slice(0, SPRINT_ROUNDS)];
  }));
}

// REQ-SCORE-02
function longDistanceGapCount(score) {
  if (score <= 5) return 5;
  if (score <= 9) return 4;
  if (score <= 14) return 3;
  if (score <= 16) return 2;
  return 1;
}

// REQ-PASSAGE-01, REQ-SCORE-02
function nextLongDistanceTask(player, points) {
  const bank = player.taskBanks.get(points);
  let available = bank.filter(({ text }) => !player.seenPassages.has(text));
  if (available.length === 0) {
    for (const { text } of bank) player.seenPassages.delete(text);
    available = shuffle(bank);
    player.taskBanks.set(points, available);
  }
  const task = available.find(({ text }) => text !== player.lastText) ?? available[0];
  player.seenPassages.add(task.text);
  player.lastText = task.text;
  return task;
}

// REQ-PASSAGE-01, REQ-SCORE-02
function prepareRound(player) {
  const longDistance = raceLength === 'long-distance';
  const maxPoints = longDistance ? longDistanceGapCount(player.score) : 1;
  const task = longDistance ? nextLongDistanceTask(player, maxPoints) : raceTexts.get(1)[player.passage];
  player.round = { finalTask: longDistance && maxPoints === 1, maxPoints, tokens: task.tokens };
}

// REQ-PASSAGE-01, REQ-SCORE-02
function sendPassage(ws, player) {
  prepareRound(player);
  const { finalTask, maxPoints, tokens } = player.round;
  send(ws, {
    type: 'passage',
    index: player.passage,
    total: raceLength === 'long-distance' ? null : raceTexts.get(1).length,
    finalTask,
    maxPoints,
    tokens: tokens.map((token) => {
      if (token.word !== undefined) return token;
      const { prefix, len, after } = token;
      return { prefix, len, after };
    })
  });
}

// ---------------------------------------------------------------
// Game state (one shared lobby)
// ---------------------------------------------------------------
// REQ-SESSION-01, REQ-BOARD-01, REQ-START-01
let phase = 'lobby'; // lobby | starting | running | finished
let finalScores = null;
const players = new Map();
let nextPlayerId = 1;
// REQ-SETUP-01, REQ-START-01
let raceLength = null;
let difficulty = null;
let startTimer;
// REQ-PASSAGE-01
let raceTexts = null;

// REQ-SCORE-01, REQ-SCORE-02
function scoreTarget() {
  if (raceLength === 'sprint') return SPRINT_TARGET;
  return raceLength === 'long-distance' ? LONG_DISTANCE_TARGET : MARATHON_TARGET;
}

// REQ-HOST-01
function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }

// REQ-BOARD-01, REQ-SETUP-01, REQ-START-01, REQ-SCORE-01, REQ-SCORE-02
function broadcastState() {
  const state = {
    type: 'state',
    phase,
    target: scoreTarget(),
    difficulty,
    lengthLabel: RACE_LENGTHS.get(raceLength) ?? null,
    players: finalScores ?? scoreboard()
  };
  for (const [ws, player] of players) {
    send(ws, { ...state, playerId: player.id });
  }
}

// REQ-BOARD-01
function scoreboard() {
  return [...players.values()]
    .map(({ id, name, score }) => ({ id, name, score }))
    .sort((a, b) => b.score - a.score);
}

// REQ-SESSION-01, REQ-PASSAGE-01
function resetPlayer(player) {
  Object.assign(player, {
    score: 0, passage: 0, nextAt: 0, done: false,
    taskBanks: new Map(raceTexts),
    seenPassages: new Set(),
    lastText: null,
    round: null
  });
}

// REQ-SESSION-01, REQ-SETUP-01, REQ-START-01, REQ-PASSAGE-01
function startGame(ws, length, level) {
  try {
    raceTexts = loadTaskBanks(length, level);
  } catch (error) {
    console.error('Could not load race tasks:', error);
    send(ws, { type: 'start-error' });
    return;
  }
  raceLength = length;
  difficulty = level;
  phase = 'starting';
  startTimer = setTimeout(beginRace, 2000);
  broadcastState();
}

// REQ-START-01, REQ-PASSAGE-01
function beginRace() {
  startTimer = undefined;
  phase = 'running';
  for (const [ws, player] of players) {
    resetPlayer(player);
    sendPassage(ws, player);
  }
  broadcastState();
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
// REQ-HOST-01, REQ-UI-PREVIEW-01
const server = http.createServer((req, res) => {
  const assetPath = req.url.split('?')[0];
  const assetType = gameAssets.get(assetPath);
  const filename = assetType ? path.join('..', assetPath.slice(1)) : 'index.html';
  fs.readFile(path.join(__dirname, filename), (err, data) => {
    if (err) { res.writeHead(500); return res.end('Internal server error'); }
    const headers = { 'Content-Type': assetType ?? 'text/html; charset=utf-8' };
    if (assetType) headers['Cache-Control'] = 'no-store';
    res.writeHead(200, headers);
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

    // REQ-SESSION-01, REQ-BOARD-01
    if (msg.type === 'join') {
      if (players.has(ws)) return;
      const name = String(msg.name || '').trim().slice(0, 20)
        || ANIMAL_NAMES[Math.floor(Math.random() * ANIMAL_NAMES.length)];
      const player = { id: nextPlayerId++, name };
      resetPlayer(player);
      players.set(ws, player);
      if (phase === 'running') sendPassage(ws, player);
      broadcastState();
      return;
    }

    // REQ-SESSION-01
    const player = players.get(ws);
    if (!player) return;

    // REQ-SESSION-01, REQ-SETUP-01, REQ-START-01
    if (msg.type === 'start') {
      if (phase === 'lobby' && msg.mode === 'race' && RACE_LENGTHS.has(msg.length)
        && TASK_FOLDERS.has(msg.difficulty)) {
        startGame(ws, msg.length, msg.difficulty);
      }
      return;
    }

    // REQ-PASSAGE-02
    if (phase !== 'running' || player.done || msg.index !== player.passage) return;

    // REQ-PASSAGE-02
    if (msg.type === 'submit' && !player.nextAt) {
      const gaps = player.round.tokens.filter((token) => token.answer !== undefined);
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
      const reviewMsPerError = raceLength === 'sprint' ? SPRINT_REVIEW_MS_PER_ERROR : REVIEW_MS_PER_ERROR;
      const baseReviewMs = raceLength === 'long-distance' && errorCount > 0 ? LONG_DISTANCE_REVIEW_BASE_MS : 0;
      const reviewMs = baseReviewMs + errorCount * reviewMsPerError;
      // REQ-SCORE-01, REQ-SCORE-02
      player.score += correctCount;
      if (player.score >= scoreTarget()) {
        finishGame();
        broadcastState();
        return;
      }
      // REQ-REVIEW-01
      player.nextAt = Date.now() + reviewMs;
      send(ws, { type: 'result', index: player.passage, results, reviewMs });
      broadcastState();
    }

    // REQ-REVIEW-01, REQ-PASSAGE-02, REQ-SCORE-02
    if (msg.type === 'next' && player.nextAt && Date.now() >= player.nextAt) {
      player.passage++;
      player.nextAt = 0;
      if (raceLength === 'long-distance' || player.passage < raceTexts.get(1).length) {
        sendPassage(ws, player);
      } else {
        player.done = true;
        send(ws, { type: 'complete', score: player.score });
        finishIfComplete();
        broadcastState();
      }
    }
  });

  // REQ-SESSION-01, REQ-SETUP-01, REQ-START-01, REQ-PASSAGE-01
  ws.on('close', () => {
    players.delete(ws);
    if (players.size === 0) {
      clearTimeout(startTimer);
      startTimer = undefined;
      phase = 'lobby';
      finalScores = null;
      raceLength = null;
      difficulty = null;
      raceTexts = null;
    } else finishIfComplete();
    broadcastState();
  });
});

// REQ-HOST-01
server.listen(PORT, () => console.log(`Listening at http://localhost:${server.address().port}`));
