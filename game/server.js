// REQ-HOST-01
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
// REQ-PICTURE-RACE-01, REQ-PICTURE-ASSET-01, REQ-PICTURE-GRADE-01
const { createPictureRace, pictures, PICTURE_POINTS } = require('./picture-race');
const { checkPictureGrader } = require('./picture-grader');

// REQ-HOST-01
const PORT = process.env.PORT || 3000;
// REQ-UI-PREVIEW-01, REQ-PICTURE-ASSET-01
const pictureImages = pictures.map(({ image }) => image);
const gameAssets = new Map([
  ['/assets/game.css', 'text/css; charset=utf-8'],
  ['/assets/reading-spiral.png', 'image/png'],
  ...pictureImages.map((image) => [image, 'image/jpeg']),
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
// REQ-REVIEW-01
const REVIEW_MS_PER_ERROR = 1000;
const SPRINT_REVIEW_MS_PER_ERROR = 5000;
const LONG_DISTANCE_REVIEW_BASE_MS = 5000;

// REQ-SETUP-01, REQ-SCORE-01, REQ-SCORE-02
const RACE_LENGTHS = new Map([
  ['sprint', { label: 'Sprint', target: 5 }],
  ['long-distance', { label: 'Long-distance', target: 20 }]
]);

// REQ-START-01
const START_COUNTDOWN_MS = 5000;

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
  const pointValues = length === 'sprint' ? [1] : [1, 2, 3, 4, 5];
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
    return [points, shuffle(bank)];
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

// REQ-PASSAGE-01
function nextTask(player, points) {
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
  const maxPoints = raceLength === 'long-distance' ? longDistanceGapCount(player.score) : 1;
  const { tokens } = nextTask(player, maxPoints);
  player.round = { maxPoints, tokens };
}

// REQ-PASSAGE-01, REQ-SCORE-02, REQ-RACE-END-01
function sendPassage(ws, player) {
  prepareRound(player);
  const { maxPoints, tokens } = player.round;
  send(ws, {
    type: 'passage',
    raceId,
    index: player.passage,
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
// REQ-SESSION-01, REQ-BOARD-01, REQ-START-01, REQ-LOBBY-HOST-01
let phase = 'lobby'; // lobby | starting | running | finished
let finalScores = null;
const players = new Map();
let nextPlayerId = 1;
// REQ-SETUP-01, REQ-START-01
let raceLength = null;
let difficulty = null;
let startTimer;
let startDeadline = null;
// REQ-RACE-END-01
let raceId = 0;
// REQ-PASSAGE-01
let raceTexts = null;
// REQ-PICTURE-RACE-01
let pictureRace = null;

// REQ-HOST-01
function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }

// REQ-LOBBY-HOST-01
function getHostId() {
  // The map follows join order, so removing the host promotes the next player.
  return players.values().next().value?.id ?? null;
}

// REQ-BOARD-01, REQ-SETUP-01, REQ-START-01, REQ-SCORE-01, REQ-SCORE-02, REQ-LOBBY-HOST-01, REQ-RACE-END-01, REQ-PICTURE-RACE-01, REQ-PICTURE-ASSET-01
function broadcastState(notice) {
  const format = RACE_LENGTHS.get(raceLength);
  const state = {
    type: 'state',
    phase,
    mode: pictureRace ? 'picture' : 'race',
    raceId: phase === 'lobby' ? null : raceId,
    hostId: getHostId(),
    target: pictureRace ? pictures.length * PICTURE_POINTS : format?.target ?? null,
    difficulty,
    lengthLabel: format?.label ?? null,
    startsInMs: startDeadline === null ? null : Math.max(0, Math.ceil(startDeadline - performance.now())),
    pictureImages: pictureRace && phase === 'starting' ? pictureImages : undefined,
    notice,
    players: finalScores ?? scoreboard()
  };
  for (const [ws, player] of players) {
    send(ws, { ...state, playerId: player.id, spectator: pictureRace ? !pictureRace.hasPlayer(player.id) : undefined });
  }
}

// REQ-BOARD-01, REQ-PICTURE-RACE-01
function scoreboard() {
  return [...players.values()]
    .filter(({ id }) => !pictureRace || pictureRace.hasPlayer(id))
    .map(({ id, name, score }) => ({ id, name, score }))
    .sort((a, b) => b.score - a.score);
}

// REQ-SESSION-01, REQ-PASSAGE-01
function resetPlayer(player) {
  Object.assign(player, {
    score: 0, passage: 0, nextAt: 0,
    taskBanks: new Map(raceTexts),
    seenPassages: new Set(),
    lastText: null,
    round: null
  });
}

// REQ-SESSION-01, REQ-SETUP-01, REQ-START-01, REQ-PASSAGE-01, REQ-RACE-END-01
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
  startCountdown();
}

// REQ-PICTURE-RACE-01, REQ-PICTURE-GRADE-01, REQ-START-01, REQ-RACE-END-01
function startPictureGame(ws) {
  if (players.size > 2) {
    send(ws, { type: 'start-error', message: 'Picture Description supports up to two players.' });
    return;
  }
  raceId++;
  const startingRace = createPictureRace({
    raceId,
    entrants: [...players],
    send,
    broadcast: broadcastState,
    finish: () => {
      finishGame();
      broadcastState();
    }
  });
  pictureRace = startingRace;
  phase = 'starting';
  broadcastState();
  checkPictureGrader().then(() => {
    if (pictureRace === startingRace && phase === 'starting') beginRace();
  }, () => {
    if (pictureRace !== startingRace || phase !== 'starting') return;
    resetLobby();
    broadcastState('Ollama could not load the grading model. Make sure Ollama is running and the configured model is installed.');
  });
}

// REQ-START-01, REQ-RACE-END-01
function startCountdown() {
  raceId++;
  phase = 'starting';
  startDeadline = performance.now() + START_COUNTDOWN_MS;
  startTimer = setTimeout(beginRace, START_COUNTDOWN_MS);
  broadcastState();
}

// REQ-START-01, REQ-PASSAGE-01, REQ-PICTURE-RACE-01
function beginRace() {
  startTimer = undefined;
  startDeadline = null;
  phase = 'running';
  for (const [ws, player] of players) {
    resetPlayer(player);
    if (!pictureRace) sendPassage(ws, player);
  }
  pictureRace?.start();
  broadcastState();
}

// REQ-SCORE-01, REQ-BOARD-01, REQ-PICTURE-RACE-01
function finishGame() {
  finalScores = scoreboard();
  phase = 'finished';
}

// REQ-RACE-END-01, REQ-SESSION-01, REQ-START-01, REQ-SETUP-01, REQ-BOARD-01, REQ-PASSAGE-01, REQ-PICTURE-RACE-01
function resetLobby() {
  clearTimeout(startTimer);
  pictureRace?.cancel();
  pictureRace = null;
  startTimer = undefined;
  startDeadline = null;
  phase = 'lobby';
  finalScores = null;
  raceLength = null;
  difficulty = null;
  raceTexts = null;
  for (const player of players.values()) resetPlayer(player);
}

// ---------------------------------------------------------------
// HTTP + WebSocket
// ---------------------------------------------------------------
// REQ-HOST-01, REQ-UI-PREVIEW-01, REQ-PICTURE-ASSET-01
const server = http.createServer((req, res) => {
  const assetPath = req.url.split('?')[0];
  const assetType = gameAssets.get(assetPath);
  const filename = assetType ? path.join('..', assetPath.slice(1)) : 'index.html';
  fs.readFile(path.join(__dirname, filename), (err, data) => {
    if (err) { res.writeHead(500); return res.end('Internal server error'); }
    const headers = { 'Content-Type': assetType ?? 'text/html; charset=utf-8' };
    if (assetType) headers['Cache-Control'] = pictureImages.includes(assetPath) ? 'public, max-age=3600' : 'no-store';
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

    // REQ-SESSION-01, REQ-BOARD-01, REQ-LOBBY-HOST-01, REQ-PICTURE-RACE-01
    if (msg.type === 'join') {
      if (players.has(ws)) return;
      const name = String(msg.name || '').trim().slice(0, 20)
        || ANIMAL_NAMES[Math.floor(Math.random() * ANIMAL_NAMES.length)];
      const player = { id: nextPlayerId++, name };
      resetPlayer(player);
      players.set(ws, player);
      if (phase === 'running' && !pictureRace) sendPassage(ws, player);
      broadcastState();
      return;
    }

    // REQ-SESSION-01
    const player = players.get(ws);
    if (!player) return;

    // REQ-LOBBY-HOST-01, REQ-SETUP-01, REQ-START-01, REQ-PICTURE-RACE-01
    if (msg.type === 'start') {
      if (phase !== 'lobby' || player.id !== getHostId()) return;
      if (msg.mode === 'picture') {
        startPictureGame(ws);
      } else if (msg.mode === 'race' && RACE_LENGTHS.has(msg.length) && TASK_FOLDERS.has(msg.difficulty)) {
        startGame(ws, msg.length, msg.difficulty);
      }
      return;
    }

    // REQ-RACE-END-01, REQ-LOBBY-HOST-01, REQ-PICTURE-RACE-01
    if (msg.type === 'end-race') {
      if (phase !== 'lobby' && msg.raceId === raceId && player.id === getHostId()
        && msg.confirmation === 'end race') {
        resetLobby();
        broadcastState();
      }
      return;
    }

    // REQ-PICTURE-RACE-01, REQ-PICTURE-REVIEW-01, REQ-RACE-END-01
    if (pictureRace) {
      if (phase === 'running') pictureRace.handle(ws, player.id, msg);
      return;
    }

    // REQ-PASSAGE-02, REQ-RACE-END-01
    if (phase !== 'running' || msg.raceId !== raceId || msg.index !== player.passage) return;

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
      if (player.score >= RACE_LENGTHS.get(raceLength).target) {
        finishGame();
        broadcastState();
        return;
      }
      // REQ-REVIEW-01
      player.nextAt = Date.now() + reviewMs;
      send(ws, { type: 'result', index: player.passage, results, reviewMs });
      broadcastState();
    }

    // REQ-REVIEW-01, REQ-PASSAGE-02
    if (msg.type === 'next' && player.nextAt && Date.now() >= player.nextAt) {
      player.passage++;
      player.nextAt = 0;
      sendPassage(ws, player);
    }
  });

  // REQ-SESSION-01, REQ-SETUP-01, REQ-START-01, REQ-PASSAGE-01, REQ-LOBBY-HOST-01, REQ-PICTURE-RACE-01
  ws.on('close', () => {
    const departing = players.get(ws);
    players.delete(ws);
    if (players.size === 0) {
      resetLobby();
    } else if (phase !== 'finished' && pictureRace?.hasPlayer(departing?.id)) {
      resetLobby();
      broadcastState('Picture Description ended because a player disconnected.');
      return;
    }
    broadcastState();
  });
});

// REQ-HOST-01
server.listen(PORT, () => console.log(`Listening at http://localhost:${server.address().port}`));
