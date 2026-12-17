// REQ-HOST-01
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

// REQ-READING-TASK-01, REQ-READING-PLAY-01
const { loadReadingTask, gradeReadingStep } = require('./interactive-reading');

// REQ-HOST-01
const PORT = process.env.PORT || 3000;
// REQ-UI-PREVIEW-01
const gameAssets = new Map([
  ['/assets/game.css', 'text/css; charset=utf-8'],
  ['/assets/reading-spiral.png', 'image/png'],
]);
// REQ-VEHICLE-01
const VEHICLES = new Set(['car', 'motorcycle']);
const PAINTS = new Set(['pink', 'blue', 'peach', 'mint', 'lilac', 'yellow']);
// REQ-REVIEW-01
const REVIEW_MS_PER_ERROR = 1000;
const SPRINT_REVIEW_MS_PER_ERROR = 5000;
const LONG_DISTANCE_REVIEW_BASE_MS = 5000;

// REQ-WORD-RETRY-01
const ROUNDS_BETWEEN_RETRY = 2;

// REQ-SETUP-01, REQ-SCORE-01, REQ-SCORE-02, REQ-SELECT-BANK-01
const RACE_LENGTHS = new Map([
  ['sprint', { label: 'Sprint', target: 5, selectTotal: 10 }],
  ['long-distance', { label: 'Long-distance', target: 20, selectTotal: 20 }]
]);

// REQ-START-01, REQ-DEMO-01
const START_COUNTDOWN_MS = 5000;
const DEMO_COUNTDOWN_MS = 9000;
const YOUR_TURN_MS = 2000;
// REQ-SELECT-PLAY-01
const SELECT_WORD_MS = 5000;

// REQ-SETUP-01, REQ-PASSAGE-01, REQ-SELECT-BANK-01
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

// REQ-PASSAGE-01, REQ-SELECT-BANK-01
function shuffle(items) {
  const shuffled = [...items];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

// REQ-SELECT-BANK-01, REQ-SELECT-RESULT-01
function loadSelectWords(level, total) {
  const file = path.join(__dirname, '..', 'tasks', TASK_FOLDERS.get(level), 'select.json');
  const { real, invented, meanings } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const perList = total / 2;
  if ([real, invented].some((list) => !Array.isArray(list) || list.length < perList)) {
    throw new Error(`The word lists in ${file} need at least ${perList} words each`);
  }
  const words = [...real, ...invented];
  if (new Set(words).size !== words.length || words.some((word) => typeof word !== 'string' || !/^[a-z]+$/.test(word))) {
    throw new Error(`The word lists in ${file} need distinct lowercase words`);
  }
  return shuffle([
    ...shuffle(real).slice(0, perList).map((word) => {
      const meaning = meanings?.[word];
      return { word, real: true, meaning: typeof meaning === 'string' ? meaning.trim() || undefined : undefined };
    }),
    ...shuffle(invented).slice(0, perList).map((word) => ({ word, real: false }))
  ]);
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

// REQ-PASSAGE-01, REQ-WORD-RETRY-01, REQ-DEMO-01
function parseSentence(entry, file) {
  const task = parseTask(entry?.sentence, 1, file);
  const retry = parseTask(entry.retry, 1, file);
  const word = task.gaps[0].prefix + task.gaps[0].answer;
  const retryWord = retry.gaps[0].prefix + retry.gaps[0].answer;
  if (word.toLowerCase() !== retryWord.toLowerCase() || task.text.toLowerCase() === retry.text.toLowerCase()
    || typeof entry.meaning !== 'string' || !entry.meaning.trim()) {
    throw new Error(`The task for "${word}" in ${file} needs a different sentence with the same word and a meaning`);
  }
  return { ...task, retry, word, meaning: entry.meaning.trim() };
}

// REQ-DEMO-01, REQ-WORD-RETRY-01
// Only these public examples include the answer before grading. They never enter a player's bank.
const demoExamples = require('../tasks/demo.json').map((entry) => {
  const { tokens } = parseSentence(entry, 'demo.json');
  return { tokens, typed: entry.typed };
});

// REQ-PASSAGE-01, REQ-SCORE-02, REQ-WORD-RETRY-01
function loadTaskBanks(length, level) {
  const pointValues = length === 'sprint' ? [1] : [1, 2, 3, 4, 5];
  return new Map(pointValues.map((points) => {
    const file = path.join(__dirname, '..', 'tasks', TASK_FOLDERS.get(level), `${points}-point.json`);
    const rawTasks = JSON.parse(fs.readFileSync(file, 'utf8'))[length];
    if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
      throw new Error(`Missing ${length} tasks in ${file}`);
    }
    const bank = rawTasks.map((entry) => points === 1 ? parseSentence(entry, file) : parseTask(entry, points, file));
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
// REQ-SETUP-01, REQ-START-01, REQ-SELECT-PLAY-01
let raceMode = null;
let raceLength = null;
let difficulty = null;
let startTimer;
let startDeadline = null;
// REQ-RACE-END-01
let raceId = 0;
// REQ-PASSAGE-01
let raceTexts = null;
// REQ-SELECT-BANK-01
let selectWords = null;
// REQ-READING-TASK-01
let readingTask = null;

// REQ-HOST-01
function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }

// REQ-LOBBY-HOST-01
function getHostId() {
  // The map follows join order, so removing the host promotes the next player.
  return players.values().next().value?.id ?? null;
}

// REQ-BOARD-01, REQ-SETUP-01, REQ-START-01, REQ-DEMO-01, REQ-SCORE-01, REQ-SCORE-02, REQ-LOBBY-HOST-01, REQ-RACE-END-01, REQ-WORD-RETRY-01, REQ-SELECT-RESULT-01, REQ-READING-RESULT-01
function broadcastState() {
  const format = RACE_LENGTHS.get(raceLength);
  const isSelect = raceMode === 'select';
  const isReading = raceMode === 'reading';
  const state = {
    type: 'state',
    phase,
    raceId: phase === 'lobby' ? null : raceId,
    hostId: getHostId(),
    mode: raceMode,
    target: isReading ? readingTask.maxPoints : isSelect ? format.selectTotal : format?.target ?? null,
    difficulty,
    lengthLabel: format?.label ?? null,
    startsInMs: startDeadline === null ? null : Math.max(0, Math.ceil(startDeadline - performance.now())),
    players: finalScores ?? (isSelect || isReading
      ? [...players.values()].map(({ id, name }) => ({ id, name })) : scoreboard())
  };
  if (phase === 'starting' && raceMode === 'race') {
    state.demo = { durationMs: DEMO_COUNTDOWN_MS, turnMs: YOUR_TURN_MS, examples: demoExamples };
  }
  if (isReading) state.readingMinutes = readingTask.minutes;
  if (isSelect && phase === 'finished') state.selectWords = selectWords;
  for (const [ws, player] of players) {
    const personalState = { ...state, playerId: player.id };
    if (phase === 'finished' && raceMode === 'race') {
      personalState.missedWords = [...player.missedWords.values()];
    }
    send(ws, personalState);
  }
}

// REQ-BOARD-01, REQ-VEHICLE-01, REQ-SELECT-RESULT-01
function scoreboard(includeOutcomes = false) {
  return [...players.values()]
    .map(({ id, name, vehicle, paint, score, select }) => includeOutcomes
      ? { id, name, vehicle, paint, score, outcomes: [...select.outcomes] }
      : { id, name, vehicle, paint, score })
    .sort((a, b) => b.score - a.score);
}

// REQ-SESSION-01, REQ-PASSAGE-01, REQ-WORD-RETRY-01, REQ-SELECT-PLAY-01, REQ-RACE-END-01, REQ-READING-PLAY-01
function resetPlayer(player) {
  clearTimeout(player.select?.timer);
  clearTimeout(player.reading?.timer);
  Object.assign(player, {
    score: 0, passage: 0, nextAt: 0,
    taskBanks: new Map(raceTexts),
    seenPassages: new Set(),
    missedWords: new Map(),
    retryQueue: [],
    lastText: null,
    round: null,
    select: raceMode === 'select' ? { outcomes: [], deadline: null, timer: undefined } : null,
    reading: raceMode === 'reading' ? { answeredCount: 0, deadline: null, timer: undefined } : null
  });
}

// REQ-SESSION-01, REQ-SETUP-01, REQ-START-01, REQ-DEMO-01, REQ-PASSAGE-01, REQ-RACE-END-01, REQ-SELECT-BANK-01, REQ-READING-TASK-01
function startGame(ws, mode, length, level) {
  try {
    if (mode === 'select') {
      selectWords = loadSelectWords(level, RACE_LENGTHS.get(length).selectTotal);
    } else if (mode === 'reading') {
      readingTask = loadReadingTask(TASK_FOLDERS.get(level));
    } else {
      raceTexts = loadTaskBanks(length, level);
    }
  } catch (error) {
    console.error('Could not load race tasks:', error);
    send(ws, phase === 'finished' ? { type: 'repeat-error', raceId } : { type: 'start-error' });
    return;
  }
  raceMode = mode;
  raceLength = length;
  difficulty = level;
  raceId++;
  finalScores = null;
  for (const player of players.values()) resetPlayer(player);
  phase = 'starting';
  const countdownMs = mode === 'race' ? DEMO_COUNTDOWN_MS + YOUR_TURN_MS : START_COUNTDOWN_MS;
  startDeadline = performance.now() + countdownMs;
  startTimer = setTimeout(beginRace, countdownMs);
  broadcastState();
}

// REQ-START-01, REQ-PASSAGE-01, REQ-SELECT-PLAY-01, REQ-READING-PLAY-01
function beginRace() {
  startTimer = undefined;
  startDeadline = null;
  phase = 'running';
  for (const [ws, player] of players) sendRound(ws, player);
  broadcastState();
}

// REQ-PASSAGE-01, REQ-SELECT-PLAY-01, REQ-READING-PLAY-01
function sendRound(ws, player) {
  if (raceMode === 'select') sendSelectWord(ws, player);
  else if (raceMode === 'reading') {
    const reading = player.reading;
    reading.deadline = performance.now() + readingTask.minutes * 60_000;
    const expire = () => {
      const remaining = Math.ceil(reading.deadline - performance.now());
      if (remaining > 0) reading.timer = setTimeout(expire, remaining);
      else completeReading(ws, player);
    };
    reading.timer = setTimeout(expire, readingTask.minutes * 60_000);
    sendReadingStep(ws, player);
  } else sendPassage(ws, player);
}

// REQ-READING-PLAY-01, REQ-RACE-END-01
function sendReadingStep(ws, player) {
  const index = player.passage;
  const { title, prompt, parts, options, passage } = readingTask.steps[index];
  send(ws, {
    type: 'reading-step', raceId, index, total: readingTask.steps.length,
    timeMs: Math.max(0, Math.ceil(player.reading.deadline - performance.now())),
    title, prompt, parts, options, passage
  });
}

// REQ-READING-PLAY-01, REQ-READING-RESULT-01
function submitReading(ws, player, response) {
  const index = player.passage;
  if (index >= readingTask.steps.length || player.reading.answeredCount !== index) return;
  if (performance.now() >= player.reading.deadline) {
    completeReading(ws, player);
    return;
  }
  const results = gradeReadingStep(readingTask.steps[index], response);
  if (results === null) return;
  player.reading.answeredCount++;
  player.score += results.filter(({ correct }) => correct).length;
  send(ws, { type: 'reading-result', raceId, index, results });
}

// REQ-READING-PLAY-01, REQ-READING-RESULT-01
function continueReading(ws, player) {
  if (player.reading.answeredCount !== player.passage + 1) return;
  player.passage++;
  if (player.passage === readingTask.steps.length || performance.now() >= player.reading.deadline) {
    completeReading(ws, player);
  } else {
    sendReadingStep(ws, player);
  }
}

// REQ-READING-PLAY-01, REQ-READING-RESULT-01
function completeReading(ws, player) {
  clearTimeout(player.reading.timer);
  player.reading.timer = undefined;
  player.passage = readingTask.steps.length;
  const timedOut = player.reading.answeredCount < readingTask.steps.length;
  if (finishFixedRaceIfReady()) broadcastState();
  else send(ws, { type: 'reading-waiting', raceId, timedOut });
}

// REQ-SELECT-PLAY-01, REQ-RACE-END-01
function sendSelectWord(ws, player) {
  const { select, passage: index } = player;
  select.deadline = performance.now() + SELECT_WORD_MS;
  const expire = () => {
    const remaining = Math.ceil(select.deadline - performance.now());
    if (remaining > 0) select.timer = setTimeout(expire, remaining);
    else gradeSelectWord(ws, player, null);
  };
  select.timer = setTimeout(expire, SELECT_WORD_MS);
  send(ws, {
    type: 'select-word',
    raceId,
    index,
    total: selectWords.length,
    word: selectWords[index].word,
    timeMs: SELECT_WORD_MS
  });
}

// REQ-SELECT-PLAY-01, REQ-SELECT-RESULT-01
function gradeSelectWord(ws, player, choice) {
  const { select, passage: index } = player;
  if (select.deadline === null) return;
  const { real } = selectWords[index];
  const outcome = choice === null || performance.now() >= select.deadline ? 'timeout'
    : choice === real ? 'correct' : 'incorrect';
  clearTimeout(select.timer);
  select.timer = undefined;
  select.deadline = null;
  select.outcomes.push(outcome);
  if (outcome === 'correct') player.score++;
  send(ws, { type: 'select-result', raceId, index, real, outcome });
}

// REQ-SELECT-PLAY-01, REQ-SELECT-RESULT-01
function continueSelect(ws, player) {
  if (player.passage >= selectWords.length || player.select.outcomes.length !== player.passage + 1) return;
  player.passage++;
  if (player.passage < selectWords.length) {
    sendSelectWord(ws, player);
  } else if (finishFixedRaceIfReady()) {
    broadcastState();
  } else {
    send(ws, { type: 'select-waiting', raceId });
  }
}

// REQ-SELECT-PLAY-01, REQ-SELECT-RESULT-01, REQ-READING-PLAY-01, REQ-READING-RESULT-01
function finishFixedRaceIfReady() {
  const total = raceMode === 'select' ? selectWords.length : readingTask?.steps.length;
  if (phase !== 'running' || !total
    || ![...players.values()].every((player) => player.passage === total)) return false;
  finishGame();
  return true;
}

// REQ-SCORE-01, REQ-BOARD-01, REQ-SELECT-RESULT-01, REQ-READING-RESULT-01
function finishGame() {
  finalScores = scoreboard(raceMode === 'select');
  phase = 'finished';
}

// REQ-RACE-END-01, REQ-SESSION-01, REQ-START-01, REQ-SETUP-01, REQ-BOARD-01, REQ-PASSAGE-01, REQ-SELECT-PLAY-01, REQ-SELECT-RESULT-01, REQ-READING-PLAY-01
function resetLobby() {
  clearTimeout(startTimer);
  startTimer = undefined;
  startDeadline = null;
  phase = 'lobby';
  finalScores = null;
  raceMode = null;
  raceLength = null;
  difficulty = null;
  raceTexts = null;
  selectWords = null;
  readingTask = null;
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

    // REQ-SESSION-01, REQ-VEHICLE-01, REQ-BOARD-01, REQ-LOBBY-HOST-01, REQ-SELECT-PLAY-01, REQ-READING-PLAY-01
    if (msg.type === 'join') {
      if (players.has(ws)) return;
      const name = typeof msg.name === 'string' ? msg.name.trim().slice(0, 20) : '';
      if (!name) {
        send(ws, { type: 'join-error' });
        return;
      }
      const vehicle = VEHICLES.has(msg.vehicle) ? msg.vehicle : 'car';
      const paint = PAINTS.has(msg.paint) ? msg.paint : 'pink';
      const player = { id: nextPlayerId++, name, vehicle, paint };
      resetPlayer(player);
      players.set(ws, player);
      if (phase === 'running') sendRound(ws, player);
      broadcastState();
      return;
    }

    // REQ-SESSION-01
    const player = players.get(ws);
    if (!player) return;

    // REQ-LOBBY-HOST-01, REQ-SETUP-01, REQ-START-01, REQ-READING-TASK-01
    if (msg.type === 'start') {
      const validModeAndLength = msg.mode === 'reading' ? msg.length == null
        : (msg.mode === 'race' || msg.mode === 'select') && RACE_LENGTHS.has(msg.length);
      if (phase === 'lobby' && player.id === getHostId() && validModeAndLength && TASK_FOLDERS.has(msg.difficulty)) {
        startGame(ws, msg.mode, msg.length ?? null, msg.difficulty);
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

    // REQ-RACE-END-01, REQ-LOBBY-HOST-01, REQ-START-01
    if (msg.type === 'race-home' || msg.type === 'repeat-race') {
      if (phase !== 'finished' || msg.raceId !== raceId || player.id !== getHostId()) return;
      if (msg.type === 'race-home') {
        resetLobby();
        broadcastState();
      } else {
        startGame(ws, raceMode, raceLength, difficulty);
      }
      return;
    }

    // REQ-PASSAGE-02, REQ-RACE-END-01, REQ-SELECT-PLAY-01, REQ-READING-PLAY-01
    if (phase !== 'running' || msg.raceId !== raceId || msg.index !== player.passage) return;

    // REQ-SELECT-PLAY-01
    if (raceMode === 'select') {
      if (msg.type === 'select-answer' && typeof msg.real === 'boolean') gradeSelectWord(ws, player, msg.real);
      if (msg.type === 'select-next') continueSelect(ws, player);
      return;
    }

    // REQ-READING-PLAY-01
    if (raceMode === 'reading') {
      if (msg.type === 'reading-answer') submitReading(ws, player, msg.selection ?? msg.answers);
      if (msg.type === 'reading-next') continueReading(ws, player);
      return;
    }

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

  // REQ-SESSION-01, REQ-SETUP-01, REQ-START-01, REQ-PASSAGE-01, REQ-LOBBY-HOST-01, REQ-SELECT-PLAY-01, REQ-SELECT-RESULT-01, REQ-READING-PLAY-01, REQ-READING-RESULT-01
  ws.on('close', () => {
    const player = players.get(ws);
    if (!player) return;
    clearTimeout(player.select?.timer);
    clearTimeout(player.reading?.timer);
    players.delete(ws);
    if (players.size === 0) resetLobby();
    else finishFixedRaceIfReady();
    broadcastState();
  });
});

// REQ-HOST-01
server.listen(PORT, () => console.log(`Listening at http://localhost:${server.address().port}`));
