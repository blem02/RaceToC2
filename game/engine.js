// REQ-EXPIRY-01
const EMPTY_LOBBY_MS = 5 * 60_000;

// REQ-SPELLING-01
// Match complete words so a spelling change cannot accidentally accept a different word.
const SPELLING_VARIANTS = new Map([
  ...[
    ['amortised', 'amortized'],
    ['apologise', 'apologize'],
    ['apologised', 'apologized'],
    ['cancelled', 'canceled'],
    ['candour', 'candor'],
    ['catalogue', 'catalog'],
    ['centre', 'center'],
    ['colour', 'color'],
    ['digitised', 'digitized'],
    ['enquiries', 'inquiries'],
    ['enquiry', 'inquiry'],
    ['kilometres', 'kilometers'],
    ['neighbour', 'neighbor'],
    ['neighbourhood', 'neighborhood'],
    ['non-committal', 'noncommittal'],
    ['organise', 'organize'],
    ['organiser', 'organizer'],
    ['organisers', 'organizers'],
    ['prioritise', 'prioritize'],
    ['recognise', 'recognize'],
    ['re-identified', 'reidentified'],
    ['regularise', 'regularize'],
    ['trade-off', 'tradeoff'],
    ['travelling', 'traveling'],
    ['tyres', 'tires']
  ].flatMap(([british, american]) => [[british, american], [american, british]]),
  // The British spelling identifies the noun. An authored "license" could be a verb.
  ['licence', 'license']
]);

// REQ-SPELLING-01
function fitSpellingPrefix(token) {
  const { prefix, answer } = token;
  const shown = prefix.match(/[a-z-]*$/i)[0];
  const variant = SPELLING_VARIANTS.get(shown.toLowerCase() + answer);
  if (!variant) return token;

  // Older banks may have a gap that starts after the spellings first differ.
  let length = shown.length;
  while (length >= variant.length || !variant.startsWith(shown.slice(0, length).toLowerCase())) length--;
  if (length === shown.length) return token;

  const hidden = shown.slice(length);
  return { ...token, prefix: prefix.slice(0, -hidden.length), answer: hidden.toLowerCase() + answer,
    len: token.len + hidden.length };
}

// REQ-SPELLING-01
function gapOptions({ prefix, answer, len }) {
  const shown = prefix.match(/[a-z-]*$/i)[0].toLowerCase();
  const variant = SPELLING_VARIANTS.get(shown + answer);
  const alternate = variant?.startsWith(shown) ? variant.slice(shown.length) : '';
  return {
    alternate,
    minLen: Math.min(len, alternate.length || len),
    maxLen: Math.max(len, alternate.length),
    allowHyphen: answer.includes('-') || alternate.includes('-')
  };
}

// REQ-HOST-01, REQ-SITES-01
// One rule set for the Node socket server and the request-scoped Sites Worker.
function createGame({
  readTask, loadReadingTask, gradeReadingStep, identify, saveHost, createRoomCode,
  now = () => performance.now(), setTimeout = globalThis.setTimeout, clearTimeout = globalThis.clearTimeout
}, saved = {}) {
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
  const selectExamples = [{ word: 'garden', real: true }, { word: 'plimble', real: false }];
  const START_COUNTDOWN_MS = 5000;
  const DEMO_COUNTDOWN_MS = 9000;
  const YOUR_TURN_MS = 2000;
  // REQ-SELECT-PLAY-01
  const SELECT_WORD_MS = 5000;

  // REQ-SETUP-01, REQ-PASSAGE-01, REQ-SELECT-BANK-01
  const TASK_FOLDERS = new Map([
    ['B1', 'b1'], ['B2', 'b2'], ['C1', 'c1'], ['C2', 'c2']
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
    const file = `${TASK_FOLDERS.get(level)}/select.json`;
    const { real, invented, meanings } = readTask(file);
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
  const demoExamples = readTask('demo.json').map((entry) => {
    const { tokens } = parseSentence(entry, 'demo.json');
    return { tokens, typed: entry.typed };
  });

  // REQ-PASSAGE-01, REQ-SCORE-02, REQ-WORD-RETRY-01
  function loadTaskBanks(length, level) {
    const dedicated = level === 'B1' || level === 'C1';
    const pointValues = length === 'sprint' ? [1] : dedicated ? [1, 2, 3, 4, 5] : [1, 5];
    return new Map(pointValues.map((points) => {
      const file = `${TASK_FOLDERS.get(level)}/${points}-point.json`;
      const rawTasks = readTask(file)[length];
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

  // REQ-PASSAGE-01, REQ-SCORE-02
  function selectTaskGaps(task, points) {
    if (task.gaps.length === points) return task;
    // Keep an evenly spaced subset from the same five-gap passage.
    const selected = new Set(Array.from({ length: points }, (_, index) =>
      Math.floor((index + 0.5) * task.gaps.length / points)));
    let gapIndex = 0;
    const tokens = task.tokens.map((token) => token.word !== undefined || selected.has(gapIndex++)
      ? token : { word: token.prefix + token.answer + token.after });
    return { ...task, tokens, gaps: tokens.filter((token) => token.answer !== undefined) };
  }

  // REQ-PASSAGE-01, REQ-WORD-RETRY-01, REQ-SCORE-02
  function nextTask(player, points) {
    // B2, C2 and older saved races draw shorter rounds from the five-point bank.
    const bankPoints = player.taskBanks.has(points) ? points : 5;
    const bank = player.taskBanks.get(bankPoints);
    let available = bank.filter(({ text }) => !player.seenPassages.has(text));
    if (available.length === 0) {
      for (const { text } of bank) player.seenPassages.delete(text);
      available = shuffle(bank);
      player.taskBanks.set(bankPoints, available);
    }
    const fresh = available.filter(({ text }) => text !== player.lastText);
    const task = fresh.find(({ word }) => !player.retryQueue.some((retry) => retry.word === word?.toLowerCase()))
      ?? fresh[0] ?? available[0];
    player.seenPassages.add(task.text);
    return selectTaskGaps(task, points);
  }

  // REQ-PASSAGE-01, REQ-SCORE-02, REQ-WORD-RETRY-01, REQ-SPELLING-01
  function prepareRound(player) {
    const maxPoints = raceLength === 'long-distance' ? longDistanceGapCount(player.score) : 1;
    const task = player.retryQueue[0]?.index === player.passage
      ? player.retryQueue.shift().task
      : nextTask(player, maxPoints);
    player.lastText = task.text;
    const tokens = task.tokens.map((token) => token.word !== undefined ? token : fitSpellingPrefix(token));
    player.round = { ...task, tokens, gaps: tokens.filter((token) => token.answer !== undefined), maxPoints };
  }

  // REQ-PASSAGE-01, REQ-SCORE-02, REQ-RACE-END-01, REQ-SPELLING-01
  function sendPassage(ws, player) {
    if (!player.round) prepareRound(player);
    const { maxPoints, tokens } = player.round;
    send(ws, {
      type: 'passage',
      raceId,
      index: player.passage,
      maxPoints,
      tokens: tokens.map((token) => {
        if (token.word !== undefined) return token;
        const { prefix, after } = token;
        const { minLen, maxLen, allowHyphen } = gapOptions(token);
        return { prefix, len: maxLen, after, ...(minLen < maxLen && { minLen }), ...(allowHyphen && { allowHyphen }) };
      })
    });
  }

  // ---------------------------------------------------------------
  // Game state (one shared lobby)
  // ---------------------------------------------------------------
  // REQ-SESSION-01, REQ-BOARD-01, REQ-START-01, REQ-LOBBY-HOST-01
  const HOST_ID = 1;
  let {
    phase = 'lobby', finalScores = null, hostHash = null, roomCode = null, admitted = new Set(), players = new Map(), nextPlayerId = 2,
    raceMode = null, raceLength = null, difficulty = null, startDeadline = null, repeatStart = false,
    raceId = 0, raceTexts = null, selectWords = null, readingTask = null, listenTasks = null
  } = saved;
  let startTimer;

  // REQ-HOST-01
  function send(ws, obj) { if (ws?.readyState === 1) ws.send(JSON.stringify(obj)); }

  // REQ-SESSION-01, REQ-LOBBY-HOST-01
  function connectedPlayers() {
    return [...players.values()].filter((player) => player.ws);
  }

  // REQ-BOARD-01, REQ-SETUP-01, REQ-START-01, REQ-DEMO-01, REQ-SCORE-01, REQ-SCORE-02, REQ-LOBBY-HOST-01, REQ-RACE-END-01, REQ-WORD-RETRY-01, REQ-SELECT-RESULT-01, REQ-READING-RESULT-01, REQ-INVITE-01, REQ-LISTEN-01
  function broadcastState(joiningSocket, issuedKey) {
    const format = RACE_LENGTHS.get(raceLength);
    const isSelect = raceMode === 'select';
    const isReading = raceMode === 'reading';
    const isListen = raceMode === 'listen';
    const state = {
      type: 'state',
      phase,
      raceId: phase === 'lobby' ? null : raceId,
      hostId: HOST_ID,
      mode: raceMode,
      target: isListen ? listenTasks.length : isReading ? readingTask.maxPoints : isSelect ? format.selectTotal : format?.target ?? null,
      difficulty,
      lengthLabel: format?.label ?? null,
      startsInMs: startDeadline === null ? null : Math.max(0, Math.ceil(startDeadline - now())),
      players: finalScores ?? (isSelect || isReading || isListen
        ? connectedPlayers().map(({ id, name }) => ({ id, name })) : scoreboard())
    };
    if (phase === 'starting' && repeatStart) {
      state.demo = { durationMs: 0, turnMs: YOUR_TURN_MS, examples: [] };
    } else if (phase === 'starting' && !isReading && !isListen) {
      state.demo = { durationMs: DEMO_COUNTDOWN_MS, turnMs: YOUR_TURN_MS, examples: isSelect ? selectExamples : demoExamples };
    }
    if (isReading) state.readingMinutes = readingTask.minutes;
    if (isSelect && phase === 'finished') state.selectWords = selectWords;
    for (const player of connectedPlayers()) {
      const { ws } = player;
      const personalState = { ...state, playerId: player.id };
      if (player.id === HOST_ID && createRoomCode) personalState.roomCode = roomCode;
      if (ws === joiningSocket && issuedKey) personalState.resumeKey = issuedKey;
      if (phase === 'finished' && raceMode === 'race') {
        personalState.missedWords = [...player.missedWords.values()];
      }
      send(ws, personalState);
    }
  }

  // REQ-BOARD-01, REQ-VEHICLE-01, REQ-SELECT-RESULT-01
  function scoreboard(includeOutcomes = false) {
    return connectedPlayers()
      .map(({ id, name, vehicle, paint, score, select }) => includeOutcomes
        ? { id, name, vehicle, paint, score, outcomes: [...select.outcomes] }
        : { id, name, vehicle, paint, score })
      .sort((a, b) => b.score - a.score);
  }

  // REQ-SESSION-01, REQ-PASSAGE-01, REQ-WORD-RETRY-01, REQ-SELECT-PLAY-01, REQ-RACE-END-01, REQ-READING-PLAY-01, REQ-LISTEN-01
  function resetPlayer(player) {
    clearTimeout(player.select?.timer);
    clearTimeout(player.reading?.timer);
    clearTimeout(player.listen?.timer);
    Object.assign(player, {
      score: 0, passage: 0, nextAt: 0,
      taskBanks: new Map(raceTexts),
      seenPassages: new Set(),
      missedWords: new Map(),
      retryQueue: [],
      lastText: null,
      round: null,
      select: raceMode === 'select' ? { outcomes: [], deadline: null, timer: undefined } : null,
      reading: raceMode === 'reading' ? { answeredCount: 0, deadline: null, timer: undefined } : null,
      listen: raceMode === 'listen' ? { deadline: null, plays: 0, feedback: null } : null
    });
  }

  // REQ-SESSION-01, REQ-RACE-END-01
  function resetRoster() {
    for (const [hash, player] of players) {
      resetPlayer(player);
      if (!player.ws) players.delete(hash);
    }
  }

  // REQ-SESSION-01, REQ-SETUP-01, REQ-START-01, REQ-DEMO-01, REQ-PASSAGE-01, REQ-RACE-END-01, REQ-SELECT-BANK-01, REQ-READING-TASK-01, REQ-LISTEN-01
  function startGame(ws, mode, length, level) {
    try {
      if (mode === 'listen') {
        listenTasks = readTask('listen.json').tasks;
        if (!Array.isArray(listenTasks) || listenTasks.length !== 15 || listenTasks.some((task) =>
          typeof task.sentence !== 'string' || !task.sentence || !/^\/assets\/listen\/sentence-(?:[1-9]|1[0-5])\.mp3$/.test(task.audio))) {
          throw new Error('Listen and Repeat needs 15 sentences and local audio files');
        }
        listenTasks = shuffle(listenTasks);
      } else if (mode === 'select') {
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
    resetRoster();
    repeatStart = phase === 'finished';
    phase = 'starting';
    const countdownMs = repeatStart ? YOUR_TURN_MS
      : (mode === 'reading' || mode === 'listen') ? START_COUNTDOWN_MS : DEMO_COUNTDOWN_MS + YOUR_TURN_MS;
    startDeadline = now() + countdownMs;
    startTimer = setTimeout(beginRace, countdownMs);
    broadcastState();
  }

  // REQ-START-01, REQ-PASSAGE-01, REQ-SELECT-PLAY-01, REQ-READING-PLAY-01
  function beginRace() {
    const startedAt = startDeadline;
    startTimer = undefined;
    startDeadline = null;
    repeatStart = false;
    phase = 'running';
    for (const player of players.values()) sendRound(player.ws, player, startedAt);
    broadcastState();
  }

  // REQ-PASSAGE-01, REQ-SELECT-PLAY-01, REQ-READING-PLAY-01, REQ-LISTEN-01
  function sendRound(ws, player, startedAt = now()) {
    if (raceMode === 'listen') sendListenTask(ws, player);
    else if (raceMode === 'select') sendSelectWord(ws, player, startedAt);
    else if (raceMode === 'reading') {
      const reading = player.reading;
      reading.deadline = startedAt + readingTask.minutes * 60_000;
      const expire = () => {
        const remaining = Math.ceil(reading.deadline - now());
        if (remaining > 0) reading.timer = setTimeout(expire, remaining);
        else completeReading(player.ws, player);
      };
      reading.timer = setTimeout(expire, readingTask.minutes * 60_000);
      sendReadingStep(ws, player);
    } else sendPassage(ws, player);
  }

  // REQ-LISTEN-01, REQ-SESSION-01
  function sendListenTask(ws, player) {
    const index = Math.min(player.passage, listenTasks.length - 1);
    const { listen } = player;
    send(ws, { type: 'listen-task', raceId, index, total: listenTasks.length,
      audio: listenTasks[index].audio, plays: listen.plays,
      timeMs: listen.deadline === null ? null : Math.max(0, listen.deadline - now()),
      feedback: listen.feedback, waiting: player.passage === listenTasks.length });
  }

  // REQ-LISTEN-01
  function startListen(ws, player) {
    const { listen } = player;
    if (listen.plays || listen.feedback || player.passage >= listenTasks.length) return;
    listen.plays = 1;
    listen.deadline = now() + 60_000;
    const expire = () => {
      const remaining = listen.deadline - now();
      if (remaining > 0) listen.timer = setTimeout(expire, Math.ceil(remaining));
      else gradeListen(player.ws, player, null);
    };
    listen.timer = setTimeout(expire, 60_000);
    send(ws, { type: 'listen-started', raceId, index: player.passage, timeMs: 60_000, plays: 1 });
  }

  // REQ-LISTEN-01
  function replayListen(ws, player) {
    const { listen } = player;
    if (!listen.plays || listen.plays >= 3 || listen.feedback || player.passage >= listenTasks.length) return;
    if (now() >= listen.deadline) return gradeListen(ws, player, null);
    listen.plays++;
    send(ws, { type: 'listen-playback', raceId, index: player.passage, plays: listen.plays });
  }

  // REQ-LISTEN-01
  function gradeListen(ws, player, answer) {
    const { listen, passage: index } = player;
    if (listen.deadline === null || listen.feedback || index >= listenTasks.length) return;
    answer = answer?.trim() ?? null;
    clearTimeout(listen.timer);
    listen.timer = undefined;
    const sentence = listenTasks[index].sentence;
    const outcome = answer === null || now() >= listen.deadline ? 'timeout'
      : (answer === sentence || (sentence.endsWith('.') && answer === sentence.slice(0, -1))) ? 'correct' : 'incorrect';
    listen.feedback = { type: 'listen-result', raceId, index, outcome, sentence, answer: answer ?? '' };
    listen.deadline = null;
    if (outcome === 'correct') player.score++;
    send(ws, listen.feedback);
  }

  // REQ-LISTEN-01, REQ-RACE-END-01
  function continueListen(ws, player) {
    if (!player.listen.feedback || player.passage >= listenTasks.length) return;
    player.passage++;
    if (player.passage === listenTasks.length) {
      if (finishFixedRaceIfReady()) broadcastState();
      else send(ws, { type: 'listen-waiting', raceId });
    } else {
      player.listen = { deadline: null, plays: 0, feedback: null };
      sendListenTask(ws, player);
    }
  }

  // REQ-READING-PLAY-01, REQ-RACE-END-01
  function sendReadingStep(ws, player, index = player.passage) {
    const { title, prompt, parts, options, passage } = readingTask.steps[index];
    send(ws, {
      type: 'reading-step', raceId, index, total: readingTask.steps.length,
      timeMs: Math.max(0, Math.ceil(player.reading.deadline - now())),
      title, prompt, parts, options, passage
    });
  }

  // REQ-READING-PLAY-01, REQ-READING-RESULT-01
  function submitReading(ws, player, response) {
    const index = player.passage;
    if (index >= readingTask.steps.length || player.reading.answeredCount !== index) return;
    if (now() >= player.reading.deadline) {
      completeReading(ws, player);
      return;
    }
    const results = gradeReadingStep(readingTask.steps[index], response);
    if (results === null) return;
    player.reading.answeredCount++;
    player.score += results.filter(({ correct }) => correct).length;
    player.reading.feedback = { type: 'reading-result', raceId, index, results };
    player.reading.response = response;
    send(ws, player.reading.feedback);
  }

  // REQ-READING-PLAY-01, REQ-READING-RESULT-01
  function continueReading(ws, player) {
    if (player.reading.answeredCount !== player.passage + 1) return;
    player.passage++;
    if (player.passage === readingTask.steps.length || now() >= player.reading.deadline) {
      completeReading(ws, player);
    } else {
      player.reading.feedback = null;
      player.reading.response = null;
      sendReadingStep(ws, player);
    }
  }

  // REQ-READING-PLAY-01, REQ-READING-RESULT-01
  function completeReading(ws, player) {
    clearTimeout(player.reading.timer);
    player.reading.timer = undefined;
    player.reading.lastIndex = Math.min(player.passage, readingTask.steps.length - 1);
    player.passage = readingTask.steps.length;
    const timedOut = player.reading.answeredCount < readingTask.steps.length;
    if (finishFixedRaceIfReady()) broadcastState();
    else send(ws, { type: 'reading-waiting', raceId, timedOut });
  }

  // REQ-SELECT-PLAY-01, REQ-RACE-END-01
  function sendSelectWord(ws, player, startedAt = now()) {
    const { select } = player;
    select.deadline = startedAt + SELECT_WORD_MS;
    const expire = () => {
      const remaining = Math.ceil(select.deadline - now());
      if (remaining > 0) select.timer = setTimeout(expire, remaining);
      else gradeSelectWord(player.ws, player, null);
    };
    select.timer = setTimeout(expire, SELECT_WORD_MS);
    showSelectWord(ws, player, player.passage, SELECT_WORD_MS);
  }

  // REQ-SESSION-01, REQ-SELECT-PLAY-01
  function showSelectWord(ws, player, index, timeMs) {
    send(ws, {
      type: 'select-word',
      raceId,
      index,
      total: selectWords.length,
      word: selectWords[index].word,
      timeMs
    });
  }

  // REQ-SELECT-PLAY-01, REQ-SELECT-RESULT-01
  function gradeSelectWord(ws, player, choice) {
    const { select, passage: index } = player;
    if (select.deadline === null) return;
    const { real } = selectWords[index];
    const outcome = choice === null || now() >= select.deadline ? 'timeout'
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

  // REQ-SELECT-PLAY-01, REQ-SELECT-RESULT-01, REQ-READING-PLAY-01, REQ-READING-RESULT-01, REQ-LISTEN-01
  function finishFixedRaceIfReady() {
    const total = raceMode === 'listen' ? listenTasks.length : raceMode === 'select' ? selectWords.length : readingTask?.steps.length;
    const connected = connectedPlayers();
    if (phase !== 'running' || !total || !connected.length
      || !connected.every((player) => player.passage === total)) return false;
    finishGame();
    return true;
  }

  // REQ-SCORE-01, REQ-BOARD-01, REQ-SELECT-RESULT-01, REQ-READING-RESULT-01, REQ-LISTEN-01
  function finishGame() {
    for (const player of players.values()) {
      clearTimeout(player.select?.timer);
      clearTimeout(player.reading?.timer);
      clearTimeout(player.listen?.timer);
    }
    finalScores = scoreboard(raceMode === 'select');
    phase = 'finished';
  }

  // REQ-RACE-END-01, REQ-SESSION-01, REQ-START-01, REQ-SETUP-01, REQ-BOARD-01, REQ-PASSAGE-01, REQ-SELECT-PLAY-01, REQ-SELECT-RESULT-01, REQ-READING-PLAY-01, REQ-LISTEN-01
  function resetLobby() {
    clearTimeout(startTimer);
    startTimer = undefined;
    startDeadline = null;
    repeatStart = false;
    phase = 'lobby';
    finalScores = null;
    raceMode = null;
    raceLength = null;
    difficulty = null;
    raceTexts = null;
    selectWords = null;
    readingTask = null;
    listenTasks = null;
    resetRoster();
  }

  // REQ-EXPIRY-01, REQ-LOBBY-HOST-01, REQ-INVITE-01
  function expireSession() {
    resetLobby();
    players.clear();
    hostHash = roomCode = null;
    admitted.clear();
    nextPlayerId = 2;
    raceId = 0;
  }

  // REQ-SESSION-01, REQ-REVIEW-01, REQ-SELECT-PLAY-01, REQ-READING-PLAY-01, REQ-LISTEN-01
  // Replay the private view without dealing a new task, awarding points or restarting clocks.
  function resumeRound(ws, player) {
    const { passage: index, select, reading } = player;
    if (player.listen) {
      sendListenTask(ws, player);
    } else if (select) {
      const wordIndex = Math.min(index, selectWords.length - 1);
      const remaining = Math.max(0, Math.ceil(select.deadline - now()));
      showSelectWord(ws, player, wordIndex, remaining);
      const outcome = select.outcomes[wordIndex];
      if (outcome) send(ws, { type: 'select-result', raceId, index: wordIndex, real: selectWords[wordIndex].real, outcome });
      if (index === selectWords.length) send(ws, { type: 'select-waiting', raceId });
    } else if (reading) {
      sendReadingStep(ws, player, reading.lastIndex ?? index);
      if (reading.feedback) send(ws, { ...reading.feedback, response: reading.response });
      if (index === readingTask.steps.length) {
        send(ws, { type: 'reading-waiting', raceId, timedOut: reading.answeredCount < index });
      }
    } else {
      sendPassage(ws, player);
      if (player.nextAt) {
        send(ws, { type: 'result', index, results: player.round.results, answers: player.round.answers,
          reviewMs: Math.max(0, player.nextAt - Date.now()) });
      }
    }
  }

  // REQ-SESSION-01, REQ-LOBBY-HOST-01, REQ-VEHICLE-01, REQ-INVITE-01
  function joinPlayer(ws, msg, name) {
    const { hash, issuedKey } = identify(msg.resumeKey);
    if (createRoomCode && hostHash !== null) {
      if (msg.role === 'host' && hash !== hostHash) {
        return send(ws, { type: 'join-error', reason: 'host-taken' });
      }
      const returning = hash === hostHash || admitted.has(hash) || players.has(hash);
      if (msg.code !== roomCode && !(returning && (msg.automatic || hash === hostHash))) {
        return send(ws, { type: 'join-error', reason: 'invalid-code' });
      }
    }
    if (hostHash === null) {
      if (createRoomCode && (msg.role !== 'host' || msg.automatic)) {
        return send(ws, { type: 'join-error', reason: 'invalid-code' });
      }
      try {
        roomCode = createRoomCode?.() ?? null;
        saveHost(hash, roomCode);
        hostHash = hash;
      } catch (error) {
        console.error('Could not save host ownership:', error);
        ws.close(1011, 'Could not save host ownership');
        return;
      }
    }
    admitted.add(hash);
    let player = players.get(hash);
    const returning = Boolean(player);
    if (!player) {
      const vehicle = VEHICLES.has(msg.vehicle) ? msg.vehicle : 'car';
      const paint = PAINTS.has(msg.paint) ? msg.paint : 'pink';
      player = { id: hash === hostHash ? HOST_ID : nextPlayerId++, name, vehicle, paint };
      resetPlayer(player);
      players.set(hash, player);
    }
    // A refresh can arrive before the previous socket has closed.
    player.ws?.close(4001, 'Joined elsewhere');
    player.ws = ws;
    ws.player = player;
    ws.playerHash = hash;
    if (phase === 'running') {
      if (returning) resumeRound(ws, player);
      else sendRound(ws, player);
      finishFixedRaceIfReady();
    }
    broadcastState(ws, issuedKey);
  }

  // REQ-HOST-01, REQ-SITES-01, REQ-LISTEN-01
  function receive(ws, msg) {
    if (!msg || typeof msg !== 'object') return;

    // REQ-SESSION-01, REQ-VEHICLE-01, REQ-BOARD-01, REQ-LOBBY-HOST-01, REQ-SELECT-PLAY-01, REQ-READING-PLAY-01
    if (msg.type === 'join') {
      if (ws.player) return;
      const name = typeof msg.name === 'string' ? msg.name.trim().slice(0, 20) : '';
      if (!name) {
        send(ws, { type: 'join-error' });
        return;
      }
      joinPlayer(ws, msg, name);
      return;
    }

    // REQ-SESSION-01
    const player = ws.player;
    if (player?.ws !== ws) return;

    // REQ-LOBBY-HOST-01, REQ-SETUP-01, REQ-START-01, REQ-READING-TASK-01
    if (msg.type === 'start') {
      const validModeAndLength = msg.mode === 'listen' ? msg.length == null && msg.difficulty == null : msg.mode === 'reading' ? msg.length == null
        : (msg.mode === 'race' || msg.mode === 'select') && RACE_LENGTHS.has(msg.length);
      const validLevel = msg.mode === 'listen' ? msg.difficulty == null : msg.mode === 'reading' ? ['B2', 'C2'].includes(msg.difficulty) : TASK_FOLDERS.has(msg.difficulty);
      if (phase === 'lobby' && player.id === HOST_ID && validModeAndLength && validLevel) {
        startGame(ws, msg.mode, msg.length ?? null, msg.difficulty);
      }
      return;
    }

    // REQ-RACE-END-01, REQ-LOBBY-HOST-01
    if (msg.type === 'end-race') {
      if (phase !== 'lobby' && msg.raceId === raceId && player.id === HOST_ID
        && msg.confirmation === 'end race') {
        resetLobby();
        broadcastState();
      }
      return;
    }

    // REQ-RACE-END-01, REQ-LOBBY-HOST-01, REQ-START-01
    if (msg.type === 'race-home' || msg.type === 'repeat-race') {
      if (phase !== 'finished' || msg.raceId !== raceId || player.id !== HOST_ID) return;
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

    // REQ-LISTEN-01
    if (raceMode === 'listen') {
      if (msg.type === 'listen-start') startListen(ws, player);
      if (msg.type === 'listen-replay') replayListen(ws, player);
      if (msg.type === 'listen-answer' && typeof msg.answer === 'string' && msg.answer.length <= 1000) gradeListen(ws, player, msg.answer);
      if (msg.type === 'listen-next') continueListen(ws, player);
      return;
    }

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

    // REQ-PASSAGE-02, REQ-WORD-RETRY-01, REQ-SPELLING-01
    if (msg.type === 'submit' && !player.nextAt) {
      const { gaps, retry, word, meaning } = player.round;
      if (!Array.isArray(msg.answers) || msg.answers.length !== gaps.length) return;
      const options = gaps.map(gapOptions);
      if (!options.every(({ maxLen, allowHyphen }, i) => {
        const disallowed = allowHyphen ? /[^a-z-]/i : /[^a-z]/i;
        const typed = msg.answers[i];
        return typeof typed === 'string' && typed.length <= maxLen && !disallowed.test(typed);
      })) return;

      // REQ-SCORE-01, REQ-SPELLING-01
      const results = gaps.map(({ answer }, i) => {
        const typed = msg.answers[i].toLowerCase();
        const { alternate } = options[i];
        const correct = typed === answer || (alternate !== '' && typed === alternate);
        return { answer: correct ? typed : answer, correct };
      });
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
      player.round.results = results;
      player.round.answers = msg.answers;
      player.nextAt = Date.now() + reviewMs;
      send(ws, { type: 'result', index: player.passage, results, reviewMs });
      broadcastState();
    }

    // REQ-REVIEW-01, REQ-PASSAGE-02
    if (msg.type === 'next' && player.nextAt && Date.now() >= player.nextAt) {
      player.passage++;
      player.nextAt = 0;
      player.round = null;
      sendPassage(ws, player);
    }
  }

  // REQ-SESSION-01, REQ-SETUP-01, REQ-START-01, REQ-PASSAGE-01, REQ-LOBBY-HOST-01, REQ-SELECT-PLAY-01, REQ-SELECT-RESULT-01, REQ-READING-PLAY-01, REQ-READING-RESULT-01
  function disconnect(ws) {
    const player = ws.player;
    if (player?.ws !== ws) return;
    player.ws = null;
    if (phase === 'lobby') players.delete(ws.playerHash);
    finishFixedRaceIfReady();
    broadcastState();
  }

  // REQ-SITES-01, REQ-START-01, REQ-SELECT-PLAY-01, REQ-READING-PLAY-01, REQ-LISTEN-01
  // A request-driven host catches up on the same deadlines as the Node timers.
  function tick() {
    let changed = false;
    if (phase === 'starting' && now() >= startDeadline) {
      beginRace();
      changed = true;
    }
    for (const player of players.values()) {
      if (phase !== 'running') break;
      if (player.select && player.select.deadline !== null && now() >= player.select.deadline) {
        gradeSelectWord(player.ws, player, null);
        changed = true;
      }
      if (player.listen?.deadline !== null && player.listen?.deadline !== undefined && now() >= player.listen.deadline) {
        gradeListen(player.ws, player, null);
        changed = true;
      }
      if (player.reading && player.passage < readingTask.steps.length && now() >= player.reading.deadline) {
        completeReading(player.ws, player);
        changed = true;
      }
    }
    return changed;
  }

  // REQ-SITES-01, REQ-SESSION-01, REQ-INVITE-01, REQ-RACE-END-01, REQ-START-01, REQ-LISTEN-01
  function snapshot() {
    return { phase, finalScores, hostHash, roomCode, admitted, players, nextPlayerId, raceMode, raceLength, difficulty, repeatStart,
      startDeadline, raceId, raceTexts, selectWords, readingTask, listenTasks };
  }

  return { receive, disconnect, tick, snapshot, broadcastState, resumeRound, expireSession };
}

// REQ-HOST-01, REQ-SITES-01
module.exports = { createGame, EMPTY_LOBBY_MS };
