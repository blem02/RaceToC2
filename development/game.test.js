const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { on, once } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { runInNewContext } = require('node:vm');
const WebSocket = require('ws');

// REQ-PASSAGE-01, REQ-SCORE-01
const b2SprintAnswers = {
  umb: 'rella',
  repa: 'ired',
  fast: 'en',
  comp: 'are',
  advi: 'sed',
  entr: 'ance',
  lea: 've',
  ref: 'und',
  recom: 'mend',
  coll: 'ected'
};

// REQ-HOST-01, REQ-UI-PREVIEW-01
async function startServer(t) {
  const server = spawn(process.execPath, ['game/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  const closed = once(server, 'close');
  t.after(async () => {
    server.kill();
    await closed;
  });

  const output = createInterface({ input: server.stdout });
  try {
    const [line] = await Promise.race([
      once(output, 'line', { signal: AbortSignal.timeout(5000) }),
      closed.then(([code, signal]) => assert.fail(`Server exited during startup (${signal ?? code})`))
    ]);
    const address = line.match(/^Listening at http:\/\/localhost:(\d+)$/);
    assert.ok(address, `Unexpected server startup output: ${line}`);
    return `http://127.0.0.1:${address[1]}`;
  } finally {
    output.close();
  }
}

// REQ-HOST-01, REQ-SESSION-01, REQ-RACE-END-01
async function connectPlayer(t, address) {
  const socket = new WebSocket(address.replace(/^http:/, 'ws:'));
  const messages = on(socket, 'message', { signal: AbortSignal.timeout(30000) });
  t.after(async () => {
    socket.terminate();
    await messages.return();
  });
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) });

  return {
    socket,
    send(message) {
      socket.send(JSON.stringify(message));
    },
    async flush() {
      // The pong follows the application messages already sent on this socket.
      const pong = once(socket, 'pong', { signal: AbortSignal.timeout(5000) });
      socket.ping();
      await pong;
    },
    async receive(type) {
      const { value: [raw] } = await messages.next();
      const message = JSON.parse(raw);
      assert.equal(message.type, type);
      return message;
    }
  };
}

// REQ-HOST-01, REQ-UI-PREVIEW-01
test('serves the playable game, stylesheet, and illustration', { timeout: 10000 }, async (t) => {
  const address = await startServer(t);
  const page = await fetch(address);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  const html = await page.text();

  for (const [asset, contentType] of [
    ['/assets/game.css', 'text/css'],
    ['/assets/reading-spiral.png', 'image/png']
  ]) {
    assert.ok(html.includes(`"${asset}"`), `Page should link to ${asset}`);
    const response = await fetch(address + asset);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type').split(';')[0], contentType);
    assert.ok((await response.arrayBuffer()).byteLength > 0);
  }
});

// REQ-SESSION-01
test('assigns an animal name when a player joins without a name', { timeout: 10000 }, async (t) => {
  const address = await startServer(t);
  for (const name of [undefined, '', '   ']) {
    const player = await connectPlayer(t, address);
    player.send({ type: 'join', name });
    const state = await player.receive('state');
    const joined = state.players.find(({ id }) => id === state.playerId);
    assert.match(joined.name, /^[a-z]+ [a-z]+$/i);
    assert.ok(joined.name.length <= 20);
  }
});

// REQ-CI-01, REQ-LOBBY-HOST-01, REQ-START-01, REQ-RACE-END-01, REQ-ENTRY-01
function loadGameView(elements, browserGlobals = {}) {
  const html = readFileSync(path.join(__dirname, '../game/index.html'), 'utf8');
  const [, script] = html.match(/<script>([\s\S]+?)<\/script>/);
  // Run the served script with just the DOM methods needed by the tested controls.
  return runInNewContext(`${script}\nrenderRaceBoard = () => {};\n({ renderState, renderPassage });`, {
    ...browserGlobals,
    document: {
      getElementById: (id) => (elements[id] ??= {}),
      addEventListener() {},
      ...browserGlobals.document
    }
  });
}

// REQ-CI-01, REQ-LOBBY-HOST-01, REQ-START-01
function lobbyElement(...classNames) {
  const classes = new Set(classNames);
  return {
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle(name, force) {
        if (force) classes.add(name);
        else classes.delete(name);
      }
    },
    focus() {}
  };
}

// REQ-CI-01, REQ-LOBBY-HOST-01
test('the lobby script switches from the guest hint to setup when the guest becomes host', () => {
  const elements = { banner: {}, setup: lobbyElement('hidden') };
  const { renderState } = loadGameView(elements);

  const players = [{ id: 1, name: 'Racer' }, { id: 2, name: 'Guest' }];
  const lobby = { phase: 'lobby', hostId: 1, playerId: 2, players };
  renderState(lobby);
  assert.ok(elements.setup.classList.contains('hidden'));
  assert.equal(elements.banner.textContent, 'Waiting for Racer to start the race.');

  renderState({ ...lobby, hostId: 2, players: players.slice(1) });
  assert.ok(!elements.setup.classList.contains('hidden'));
  assert.equal(elements.banner.textContent, "You're the host. Start when everyone is ready.");
});

// REQ-CI-01, REQ-START-01, REQ-SCORE-01, REQ-SCORE-02
test('the countdown explains the selected race format and clears when the race starts', () => {
  for (const { lengthLabel, target, format } of [
    { lengthLabel: 'Sprint', target: 5, format: /one gap/ },
    { lengthLabel: 'Long-distance', target: 20, format: /fewer gaps/ }
  ]) {
    let now = 0;
    let tick;
    const elements = {
      banner: lobbyElement(),
      setup: lobbyElement('hidden'),
      raceBriefing: lobbyElement('hidden'),
      raceBriefingTitle: lobbyElement()
    };
    const { renderState } = loadGameView(elements, {
      performance: { now: () => now },
      setInterval(callback) { tick = callback; },
      clearInterval() { tick = undefined; }
    });

    const starting = { phase: 'starting', lengthLabel, difficulty: 'B2', target, startsInMs: 5000 };
    renderState(starting);
    assert.ok(!elements.raceBriefing.classList.contains('hidden'));
    assert.equal(elements.raceBriefingTitle.textContent, `Read and Complete · ${lengthLabel} · B2`);
    assert.match(elements.raceBriefingRules.textContent, format);
    assert.ok(elements.raceBriefingRules.textContent.includes(`First to ${target} points wins`));
    assert.equal(elements.raceCountdown.textContent, 'Starts in 5 s');

    now = 4000;
    tick();
    assert.equal(elements.raceCountdown.textContent, 'Starts in 1 s');

    renderState({ ...starting, phase: 'running' });
    assert.ok(elements.raceBriefing.classList.contains('hidden'));
    assert.equal(tick, undefined);
  }
});

// REQ-CI-01, REQ-RACE-END-01, REQ-SETUP-01, REQ-WORD-RETRY-01
test('the host sees the end-race confirmation and returns to a fresh setup', () => {
  const elements = {
    banner: lobbyElement(),
    setup: { ...lobbyElement('hidden'), inert: true },
    exercise: lobbyElement(),
    lengthStep: { ...lobbyElement(), reset() { this.wasReset = true; } },
    raceMode: { ...lobbyElement(), setAttribute(name, value) { this[name] = value; } },
    difficultyStep: lobbyElement(),
    raceBriefing: lobbyElement('hidden'),
    passage: { replaceChildren() {} },
    review: { replaceChildren() {} },
    wordReview: { hidden: false },
    wordReviewList: { replaceChildren() { this.cleared = true; } },
    endRaceDialog: {
      showModal() { this.open = true; },
      close() { this.open = false; }
    }
  };
  const { renderState } = loadGameView(elements, { clearInterval() {} });
  const running = { phase: 'running', raceId: 1, hostId: 1, lengthLabel: 'Sprint', difficulty: 'B2', target: 5 };
  renderState({ ...running, playerId: 2 });
  assert.equal(elements.endRace.hidden, true);
  renderState({ ...running, playerId: 1 });
  assert.equal(elements.endRace.hidden, false);

  elements.endRace.onclick();
  assert.equal(elements.endRaceDialog.open, true);
  assert.equal(elements.confirmEndRace.disabled, true);
  for (const [value, disabled] of [['End race', true], ['end race', false]]) {
    const input = elements.endRaceConfirmation;
    input.value = value;
    input.oninput({ currentTarget: input });
    assert.equal(elements.confirmEndRace.disabled, disabled);
  }

  renderState({ phase: 'lobby', raceId: null, playerId: 1, hostId: 1 });
  assert.equal(elements.endRace.hidden, true);
  assert.equal(elements.endRaceDialog.open, false);
  assert.equal(elements.setup.inert, false);
  assert.ok(!elements.setup.classList.contains('hidden'));
  assert.ok(elements.exercise.classList.contains('hidden'));
  assert.ok(elements.lengthStep.classList.contains('hidden'));
  assert.ok(elements.difficultyStep.classList.contains('hidden'));
  assert.equal(elements.lengthStep.wasReset, true);
  assert.equal(elements.raceMode['aria-expanded'], 'false');
  assert.equal(elements.startRace.hidden, true);
  assert.equal(elements.startRace.disabled, false);
  assert.equal(elements.wordReview.hidden, true);
  assert.equal(elements.wordReviewList.cleared, true);
});

// REQ-CI-01, REQ-WORD-RETRY-01
test('final standings show one personal list of words and meanings', () => {
  const elements = {
    banner: lobbyElement(),
    setup: lobbyElement('hidden'),
    exercise: lobbyElement(),
    raceBriefing: lobbyElement('hidden'),
    wordReview: { hidden: true },
    wordReviewList: {
      replaceChildren() { this.children = []; },
      append(...children) { this.children.push(...children); }
    }
  };
  const { renderState } = loadGameView(elements, {
    clearInterval() {},
    document: { createElement: (tag) => ({ tag }) }
  });
  const finished = { phase: 'finished', players: [{ name: 'Racer', score: 5 }], lengthLabel: 'Sprint' };
  renderState({
    ...finished,
    missedWords: [
      { word: 'refund', meaning: 'give back money that someone paid' },
      { word: 'compare', meaning: 'look at things to see how they differ' }
    ]
  });
  assert.equal(elements.wordReview.hidden, false);
  assert.equal(elements.wordReviewEmpty.hidden, true);
  assert.deepEqual(elements.wordReviewList.children, [
    { tag: 'dt', textContent: 'refund' },
    { tag: 'dd', textContent: 'give back money that someone paid' },
    { tag: 'dt', textContent: 'compare' },
    { tag: 'dd', textContent: 'look at things to see how they differ' }
  ]);
  renderState({ ...finished, missedWords: [] });
  assert.equal(elements.wordReviewList.hidden, true);
  assert.equal(elements.wordReviewEmpty.hidden, false);
});

// REQ-CI-01, REQ-ENTRY-01
test('answer boxes disable mobile automatic capitalization and display lowercase letters', () => {
  const elements = {
    passage: { replaceChildren() {}, append() {} },
    review: { replaceChildren() {} },
    exercise: lobbyElement('hidden'),
    submitBtn: lobbyElement('hidden'),
    nextBtn: lobbyElement()
  };
  const inputs = [];
  const { renderPassage } = loadGameView(elements, {
    clearInterval() {},
    document: {
      createElement(tagName) {
        if (tagName === 'span') return { append() {} };
        assert.equal(tagName, 'input');
        const input = {
          attributes: new Map(),
          setAttribute(name, value) { this.attributes.set(name, value); },
          focus() { this.focused = true; }
        };
        inputs.push(input);
        return input;
      }
    }
  });

  renderPassage({ index: 0, maxPoints: 1, tokens: [{ prefix: 'ra', len: 2, after: '.' }] });
  assert.equal(inputs.length, 2);
  assert.deepEqual(inputs.map((input) => input.attributes.get('autocapitalize')), ['off', 'off']);
  inputs[0].value = 'C';
  inputs[0].oninput();
  assert.equal(inputs[0].value, 'c');
  assert.equal(inputs[1].focused, true);
});

// REQ-CI-01, REQ-LOBBY-HOST-01, REQ-START-01
test('only the lobby host can start and the next player takes over when they leave', { timeout: 10000 }, async (t) => {
  const address = await startServer(t);
  const host = await connectPlayer(t, address);
  host.send({ type: 'join', name: 'Racer' });
  const first = await host.receive('state');
  assert.equal(first.hostId, first.playerId);

  const nextHost = await connectPlayer(t, address);
  nextHost.send({ type: 'join', name: 'Racer' });
  const second = await nextHost.receive('state');
  assert.equal(second.hostId, first.playerId);
  assert.notEqual(second.hostId, second.playerId);

  const guest = await connectPlayer(t, address);
  guest.send({ type: 'join', name: 'Guest' });
  const guestLobby = await guest.receive('state');
  assert.equal(guestLobby.hostId, first.playerId);
  assert.equal((await nextHost.receive('state')).hostId, first.playerId);

  const start = { type: 'start', mode: 'race', length: 'sprint', difficulty: 'B2' };
  nextHost.send({ ...start, playerId: first.playerId });
  await nextHost.flush();

  host.socket.close();
  for (const player of [nextHost, guest]) {
    const lobby = await player.receive('state');
    assert.equal(lobby.phase, 'lobby');
    assert.equal(lobby.hostId, second.playerId);
    assert.deepEqual(lobby.players.map(({ id }) => id), [second.playerId, guestLobby.playerId]);
  }

  nextHost.send(start);
  for (const player of [nextHost, guest]) {
    const starting = await player.receive('state');
    assert.equal(starting.phase, 'starting');
    assert.equal(starting.hostId, second.playerId);
    assert.equal(starting.lengthLabel, 'Sprint');
    assert.equal(starting.difficulty, 'B2');
  }
});

// REQ-CI-01, REQ-RACE-END-01, REQ-START-01
test('only the host can end a countdown or race and start again with the same players', { timeout: 15000 }, async (t) => {
  const address = await startServer(t);
  const host = await connectPlayer(t, address);
  const guest = await connectPlayer(t, address);
  host.send({ type: 'join', name: 'Host' });
  const { playerId: hostId } = await host.receive('state');
  guest.send({ type: 'join', name: 'Guest' });
  const { players } = await guest.receive('state');
  await host.receive('state');

  const sharedState = async (phase) => {
    const state = await host.receive('state');
    const guestState = await guest.receive('state');
    assert.equal(state.phase, phase);
    assert.deepEqual(guestState, { ...state, playerId: players[1].id });
    return state;
  };
  const confirm = { type: 'end-race', confirmation: 'end race' };
  const sprint = { type: 'start', mode: 'race', length: 'sprint', difficulty: 'B2' };
  host.send({ ...sprint, length: 'long-distance', difficulty: 'C2' });
  const first = await sharedState('starting');
  // Separate the two countdown deadlines so a surviving old timer would start Sprint early.
  await delay(200);
  host.send({ ...confirm, raceId: first.raceId });
  const canceled = await sharedState('lobby');
  assert.equal(canceled.startsInMs, null);
  assert.equal(canceled.lengthLabel, null);

  const restartedAt = performance.now();
  host.send(sprint);
  const second = await sharedState('starting');
  assert.notEqual(second.raceId, first.raceId);
  assert.equal(second.lengthLabel, 'Sprint');
  assert.equal(second.difficulty, 'B2');
  const round = await host.receive('passage');
  assert.deepEqual(await guest.receive('passage'), round);
  assert.equal(round.raceId, second.raceId);
  assert.ok(performance.now() - restartedAt >= 4950, 'The aborted countdown must stay canceled');
  await sharedState('running');

  host.send({ ...confirm, raceId: round.raceId, confirmation: 'End race' });
  host.send({ ...confirm, raceId: first.raceId });
  await host.flush();
  guest.send({ ...confirm, raceId: round.raceId });
  const { prefix } = round.tokens.find((token) => Object.hasOwn(token, 'prefix'));
  const submission = { type: 'submit', raceId: round.raceId, index: round.index };
  guest.send({ ...submission, raceId: first.raceId, answers: [''] });
  guest.send({ ...submission, answers: [b2SprintAnswers[prefix]] });
  const result = await guest.receive('result');
  assert.equal(result.results[0].correct, true);
  assert.equal((await sharedState('running')).players[0].score, 1);

  host.send({ ...confirm, raceId: round.raceId });
  const lobby = await sharedState('lobby');
  assert.equal(lobby.hostId, hostId);
  assert.equal(lobby.raceId, null);
  assert.equal(lobby.difficulty, null);
  assert.equal(lobby.lengthLabel, null);
  assert.deepEqual(lobby.players, players);

  host.send({ ...sprint, length: 'long-distance', difficulty: 'C2' });
  const third = await sharedState('starting');
  assert.equal(third.lengthLabel, 'Long-distance');
  assert.equal(third.difficulty, 'C2');
});

// REQ-PASSAGE-01, REQ-WORD-RETRY-01
function maskedSentence(text) {
  return text.replace(/\|[a-z]+/gi, '|');
}

// REQ-PASSAGE-01
function visiblePassage({ tokens }) {
  return tokens.map(({ word, prefix, after }) => word ?? prefix + '|' + after).join(' ');
}

// REQ-CI-01, REQ-PASSAGE-01, REQ-WORD-RETRY-01
test('all one-point banks pair each sentence with a new context and a meaning', () => {
  for (const level of ['b2', 'c2']) {
    const banks = require(`../tasks/${level}/1-point.json`);
    for (const length of ['sprint', 'long-distance']) {
      const bank = banks[length];
      assert.ok(Array.isArray(bank) && bank.length > 0, `Missing ${level} ${length} bank`);
      for (const [index, { sentence, retry, meaning }] of bank.entries()) {
        const label = `${level} ${length}, entry ${index + 1}`;
        for (const prompt of [sentence, retry]) {
          assert.equal(typeof prompt, 'string', label);
          assert.equal(prompt.split('|').length, 2, `Expected exactly one gap in ${label}`);
          assert.match(prompt, /[a-z]+\|[a-z]+/i, label);
        }
        const word = sentence.match(/[a-z]+\|[a-z]+/i)[0].replace('|', '').toLowerCase();
        const retryWord = retry.match(/[a-z]+\|[a-z]+/i)[0].replace('|', '').toLowerCase();
        assert.equal(retryWord, word, `Retry must test the same word in ${label}`);
        assert.notEqual(
          retry.replace('|', '').trim().toLowerCase().replace(/\s+/g, ' '),
          sentence.replace('|', '').trim().toLowerCase().replace(/\s+/g, ' '),
          `Retry must use a different sentence in ${label}`
        );
        assert.match(meaning, /\S/, `Missing meaning in ${label}`);
      }
    }
  }
});

// REQ-SESSION-01, REQ-SETUP-01, REQ-START-01, REQ-PASSAGE-01, REQ-PASSAGE-02, REQ-SCORE-01,
// REQ-REVIEW-01, REQ-WORD-RETRY-01, REQ-BOARD-01, REQ-CI-01, REQ-RACE-END-01
test('Sprint schedules overlapping retries once, keeps reviews private, and scores duplicate submissions once', { timeout: 30000 }, async (t) => {
  const address = await startServer(t);
  const racer = await connectPlayer(t, address);
  const opponent = await connectPlayer(t, address);

  racer.send({ type: 'join', name: 'Racer' });
  const joined = await racer.receive('state');
  assert.equal(joined.phase, 'lobby');

  const startRequestedAt = performance.now();
  racer.send({ type: 'start', mode: 'race', length: 'sprint', difficulty: 'B2' });

  const initialCountdown = await racer.receive('state');
  assert.equal(initialCountdown.phase, 'starting');
  assert.equal(initialCountdown.target, 5);
  assert.ok(initialCountdown.startsInMs > 4500 && initialCountdown.startsInMs <= 5000);

  opponent.send({ type: 'join', name: 'Opponent' });
  const racerCountdown = await racer.receive('state');
  const opponentCountdown = await opponent.receive('state');
  for (const starting of [racerCountdown, opponentCountdown]) {
    assert.equal(starting.phase, 'starting');
    assert.equal(starting.lengthLabel, 'Sprint');
    assert.equal(starting.difficulty, 'B2');
  }
  assert.deepEqual(racerCountdown.players.map(({ name }) => name), ['Racer', 'Opponent']);
  assert.deepEqual(opponentCountdown.players, racerCountdown.players);
  assert.ok(racerCountdown.startsInMs > 0 && racerCountdown.startsInMs <= initialCountdown.startsInMs);
  assert.equal(opponentCountdown.startsInMs, racerCountdown.startsInMs);

  let passage = await racer.receive('passage');
  assert.ok(performance.now() - startRequestedAt >= 4950, 'The first passage should wait for the countdown');
  assert.deepEqual(await opponent.receive('passage'), passage);
  for (const player of [racer, opponent]) {
    const running = await player.receive('state');
    assert.equal(running.phase, 'running');
    assert.equal(running.startsInMs, null);
  }

  const bank = require('../tasks/b2/1-point.json').sprint;
  const seen = new Set();
  const correctByRound = [false, false, true, false, true, true, true, true];
  const missedTasks = [];
  const expectedReview = [];
  let score = 0;
  for (const [index, correct] of correctByRound.entries()) {
    assert.equal(passage.index, index);
    assert.ok(!Object.hasOwn(passage, 'total'));
    assert.equal(passage.maxPoints, 1);
    const gaps = passage.tokens.filter((token) => Object.hasOwn(token, 'prefix'));
    assert.equal(gaps.length, 1);
    const [gap] = gaps;
    assert.equal(Object.hasOwn(gap, 'answer'), false);
    const answer = b2SprintAnswers[gap.prefix];
    assert.ok(answer, `Missing test answer for B2 Sprint prefix "${gap.prefix}"`);
    assert.equal(gap.len, answer.length);
    const visible = visiblePassage(passage);
    assert.ok(!seen.has(visible));
    seen.add(visible);
    if (index === 3 || index === 4) {
      assert.equal(visible, maskedSentence(missedTasks[index - 3].retry));
    } else {
      const task = bank.find(({ sentence }) => maskedSentence(sentence) === visible);
      assert.ok(task, 'Expected a regular sentence outside the two scheduled retries');
      if (index < 2) {
        missedTasks.push(task);
        expectedReview.push({ word: gap.prefix + answer, meaning: task.meaning });
      }
    }
    assert.equal(Object.hasOwn(passage, 'meaning'), false);

    const submission = { type: 'submit', raceId: passage.raceId, index, answers: [correct ? answer.toUpperCase() : ''] };
    racer.send(submission);
    if (index === 2) racer.send(submission);

    if (correct) score++;
    const won = score === initialCountdown.target;
    let reviewMs = 0;
    if (!won) {
      const result = await racer.receive('result');
      assert.deepEqual(result.results, [{ answer, correct }]);
      assert.equal(result.reviewMs, correct ? 0 : 5000);
      reviewMs = result.reviewMs;
    }

    const standings = await racer.receive('state');
    const opponentStandings = await opponent.receive('state');
    assert.deepEqual(opponentStandings.players, standings.players);
    assert.equal(opponentStandings.phase, standings.phase);
    assert.equal(standings.players[0].id, joined.playerId);
    assert.deepEqual(standings.players.map(({ score }) => score), [score, 0]);
    assert.equal(standings.phase, won ? 'finished' : 'running');
    if (won) {
      assert.deepEqual(standings.missedWords, expectedReview);
      assert.deepEqual(opponentStandings.missedWords, []);
      assert.ok(standings.players.every((player) => !Object.hasOwn(player, 'missedWords')));
    } else {
      assert.equal(Object.hasOwn(standings, 'missedWords'), false);
      assert.equal(Object.hasOwn(opponentStandings, 'missedWords'), false);
    }

    if (!won) {
      if (reviewMs) await delay(reviewMs);
      racer.send({ type: 'next', raceId: passage.raceId, index });
      passage = await racer.receive('passage');
    }
  }
  racer.send({ type: 'end-race', raceId: passage.raceId, confirmation: 'end race' });
  const lobby = await racer.receive('state');
  assert.equal(lobby.phase, 'lobby');
  assert.equal(Object.hasOwn(lobby, 'missedWords'), false);
});

// REQ-CI-01, REQ-PASSAGE-01, REQ-SCORE-02, REQ-REVIEW-01, REQ-RACE-END-01, REQ-WORD-RETRY-01
test('Long-distance uses every point bank and a correct retry can win the race', { timeout: 25000 }, async (t) => {
  const player = await connectPlayer(t, await startServer(t));
  player.send({ type: 'join', name: 'Racer' });
  await player.receive('state');
  player.send({ type: 'start', mode: 'race', length: 'long-distance', difficulty: 'C2' });
  assert.equal((await player.receive('state')).phase, 'starting');

  const seen = new Set();
  const pointValues = [5, 5, 4, 3, 2, 1, 1, 1, 1];
  let missedTask;
  for (const [index, points] of pointValues.entries()) {
    const round = await player.receive('passage');
    if (index === 0) assert.equal((await player.receive('state')).phase, 'running');
    assert.equal(round.index, index);
    assert.ok(!Object.hasOwn(round, 'total'));
    assert.equal(round.maxPoints, points);

    const bank = require(`../tasks/c2/${points}-point.json`)['long-distance'];
    const visible = visiblePassage(round);
    let source;
    if (index === 8) {
      source = missedTask.retry;
      assert.equal(visible, maskedSentence(source));
    } else if (points === 1) {
      const task = bank.find(({ sentence }) => maskedSentence(sentence) === visible);
      source = task?.sentence;
      if (index === 5) missedTask = task;
    } else {
      source = bank.find((text) => maskedSentence(text) === visible);
    }
    assert.ok(source, `Expected a task from the C2 ${points}-point bank`);
    const text = source.replaceAll('|', '');
    assert.ok(!seen.has(text), 'Expected each round to use a fresh passage');
    seen.add(text);

    const answers = [...source.matchAll(/\|([a-z]+)/gi)].map(([, answer]) => answer);
    assert.equal(answers.length, points);
    // Drop two points to enter the single-sentence rounds at 17 and leave room for a retry.
    if (index === 0) answers.fill('', 0, 2);
    if (index === 5) answers[0] = '';
    player.send({ type: 'submit', raceId: round.raceId, index, answers });
    if (index === pointValues.length - 1) {
      const state = await player.receive('state');
      assert.equal(state.phase, 'finished');
      assert.equal(state.players[0].score, 20);
      const { prefix } = round.tokens.find((token) => Object.hasOwn(token, 'prefix'));
      assert.deepEqual(state.missedWords, [{ word: prefix + answers[0], meaning: missedTask.meaning }]);
    } else {
      const result = await player.receive('result');
      await player.receive('state');
      if (result.reviewMs) await delay(result.reviewMs);
      player.send({ type: 'next', raceId: round.raceId, index });
    }
  }
});
