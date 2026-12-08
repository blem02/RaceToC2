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
// REQ-REVIEW-01
const REVIEW_MS_PER_ERROR = 1000;
const SPRINT_REVIEW_MS_PER_ERROR = 5000;
const LONG_DISTANCE_REVIEW_BASE_MS = 5000;

// REQ-WORD-RETRY-01
const ROUNDS_BETWEEN_RETRY = 2;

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

// REQ-PASSAGE-01, REQ-WORD-RETRY-01
function parseTask(raw, points, file) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`Missing task text in ${file}`);
  }
  const tokens = parseText(raw.trim());
  const gaps = tokens.filter((token) => token.answer !== undefined);
  if (gaps.length !== points) {
    throw new Error(`A task in ${file} does not have ${points} gaps`);
  }
  const text = tokens.map(({ word, prefix, answer, after }) => word ?? prefix + answer + after).join(' ');
  return { text, tokens, gaps };
}

// REQ-PASSAGE-01, REQ-SCORE-02, REQ-WORD-RETRY-01
function loadTaskBanks(length, level) {
  const pointValues = length === 'sprint' ? [1] : [1, 2, 3, 4, 5];
  return new Map(pointValues.map((points) => {
    const file = path.join(__dirname, '..', 'tasks', TASK_FOLDERS.get(level), `${points}-point.json`);
    const rawTasks = JSON.parse(fs.readFileSync(file, 'utf8'))[length];
    if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
      throw new Error(`Missing ${length} tasks in ${file}`);
    }
    const bank = rawTasks.map((entry) => {
      if (points > 1) return parseTask(entry, points, file);
      const task = parseTask(entry?.sentence, points, file);
      const retry = parseTask(entry.retry, points, file);
      const word = task.gaps[0].prefix + task.gaps[0].answer;
      const retryWord = retry.gaps[0].prefix + retry.gaps[0].answer;
      if (word.toLowerCase() !== retryWord.toLowerCase() || task.text.toLowerCase() === retry.text.toLowerCase()
        || typeof entry.meaning !== 'string' || !entry.meaning.trim()) {
        throw new Error(`The task for "${word}" in ${file} needs a different sentence with the same word and a meaning`);
      }
      return { ...task, retry, word, meaning: entry.meaning.trim() };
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

// REQ-PASSAGE-01, REQ-WORD-RETRY-01
function nextTask(player, points) {
  const bank = player.taskBanks.get(points);
  let available = bank.filter(({ text }) => !player.seenPassages.has(text));
  if (available.length === 0) {
    for (const { text } of bank) player.seenPassages.delete(text);
    available = shuffle(bank);
    player.taskBanks.set(points, available);
  }
  const fresh = available.filter(({ text }) => text !== player.lastText);
  const task = fresh.find(({ word }) => !player.retryQueue.some((retry) => retry.word === word?.toLowerCase()))
    ?? fresh[0] ?? available[0];
  player.seenPassages.add(task.text);
  return task;
}

// REQ-PASSAGE-01, REQ-SCORE-02, REQ-WORD-RETRY-01
function prepareRound(player) {
  const maxPoints = raceLength === 'long-distance' ? longDistanceGapCount(player.score) : 1;
  const task = player.retryQueue[0]?.index === player.passage
    ? player.retryQueue.shift().task
    : nextTask(player, maxPoints);
  player.lastText = task.text;
  player.round = { ...task, maxPoints };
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

// REQ-HOST-01
function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }

// REQ-LOBBY-HOST-01
function getHostId() {
  // The map follows join order, so removing the host promotes the next player.
  return players.values().next().value?.id ?? null;
}

// REQ-BOARD-01, REQ-SETUP-01, REQ-START-01, REQ-SCORE-01, REQ-SCORE-02, REQ-LOBBY-HOST-01, REQ-RACE-END-01, REQ-WORD-RETRY-01
function broadcastState() {
  const format = RACE_LENGTHS.get(raceLength);
  const state = {
    type: 'state',
    phase,
    raceId: phase === 'lobby' ? null : raceId,
    hostId: getHostId(),
    target: format?.target ?? null,
    difficulty,
    lengthLabel: format?.label ?? null,
    startsInMs: startDeadline === null ? null : Math.max(0, Math.ceil(startDeadline - performance.now())),
    players: finalScores ?? scoreboard()
  };
  for (const [ws, player] of players) {
    const personalState = { ...state, playerId: player.id };
    if (phase === 'finished') personalState.missedWords = [...player.missedWords.values()];
    send(ws, personalState);
  }
}

// REQ-BOARD-01
function scoreboard() {
  return [...players.values()]
    .map(({ id, name, score }) => ({ id, name, score }))
    .sort((a, b) => b.score - a.score);
}

// REQ-SESSION-01, REQ-PASSAGE-01, REQ-WORD-RETRY-01
function resetPlayer(player) {
  Object.assign(player, {
    score: 0, passage: 0, nextAt: 0,
    taskBanks: new Map(raceTexts),
    seenPassages: new Set(),
    missedWords: new Map(),
    retryQueue: [],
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
  raceId++;
  phase = 'starting';
  startDeadline = performance.now() + START_COUNTDOWN_MS;
  startTimer = setTimeout(beginRace, START_COUNTDOWN_MS);
  broadcastState();
}

// REQ-START-01, REQ-PASSAGE-01
function beginRace() {
  startTimer = undefined;
  startDeadline = null;
  phase = 'running';
  for (const [ws, player] of players) {
    resetPlayer(player);
    sendPassage(ws, player);
  }
  broadcastState();
}

// REQ-SCORE-01, REQ-BOARD-01
function finishGame() {
  finalScores = scoreboard();
  phase = 'finished';
}

// REQ-RACE-END-01, REQ-SESSION-01, REQ-START-01, REQ-SETUP-01, REQ-BOARD-01, REQ-PASSAGE-01
function resetLobby() {
  clearTimeout(startTimer);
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

    // REQ-SESSION-01, REQ-BOARD-01, REQ-LOBBY-HOST-01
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

    // REQ-LOBBY-HOST-01, REQ-SETUP-01, REQ-START-01
    if (msg.type === 'start') {
      if (phase === 'lobby' && player.id === getHostId() && msg.mode === 'race' && RACE_LENGTHS.has(msg.length)
        && TASK_FOLDERS.has(msg.difficulty)) {
        startGame(ws, msg.length, msg.difficulty);
      }
      return;
    }

    // REQ-RACE-END-01, REQ-LOBBY-HOST-01
    if (msg.type === 'end-race') {
      if (phase !== 'lobby' && msg.raceId === raceId && player.id === getHostId()
        && msg.confirmation === 'end race') {
        resetLobby();
        broadcastState();
      }
      return;
    }

    // REQ-PASSAGE-02, REQ-RACE-END-01
    if (phase !== 'running' || msg.raceId !== raceId || msg.index !== player.passage) return;

    // REQ-PASSAGE-02, REQ-WORD-RETRY-01
    if (msg.type === 'submit' && !player.nextAt) {
      const { gaps, retry, word, meaning } = player.round;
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
      // REQ-WORD-RETRY-01
      if (errorCount && retry) {
        const key = word.toLowerCase();
        if (!player.missedWords.has(key)) {
          player.missedWords.set(key, { word, meaning });
          player.retryQueue.push({ index: player.passage + ROUNDS_BETWEEN_RETRY + 1, word: key, task: retry });
        }
      }
      // REQ-REVIEW-01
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

  // REQ-SESSION-01, REQ-SETUP-01, REQ-START-01, REQ-PASSAGE-01, REQ-LOBBY-HOST-01
  ws.on('close', () => {
    players.delete(ws);
    if (players.size === 0) resetLobby();
    broadcastState();
  });
});

// REQ-HOST-01
server.listen(PORT, () => console.log(`Listening at http://localhost:${server.address().port}`));
