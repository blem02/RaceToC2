const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { on, once } = require('node:events');
const { readFileSync } = require('node:fs');
const { createServer, get } = require('node:http');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { runInNewContext } = require('node:vm');
const WebSocket = require('ws');
const { createPictureRace, pictures } = require('../game/picture-race');
const { gradePicture } = require('../game/picture-grader');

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

// REQ-HOST-01, REQ-UI-PREVIEW-01, REQ-CI-01, REQ-PICTURE-GRADE-01
async function startServer(t, env = {}) {
  const server = spawn(process.execPath, ['game/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: '0', ...env },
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
async function connectPlayer(t, address, receiveTimeout = 15_000) {
  const socket = new WebSocket(address.replace(/^http:/, 'ws:'));
  const messages = on(socket, 'message', { signal: AbortSignal.timeout(receiveTimeout) });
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

// REQ-CI-01, REQ-LOBBY-HOST-01, REQ-START-01, REQ-RACE-END-01, REQ-ENTRY-01, REQ-PICTURE-RACE-01
function loadGameView(elements, browserGlobals = {}) {
  const html = readFileSync(path.join(__dirname, '../game/index.html'), 'utf8');
  const [, script] = html.match(/<script>([\s\S]+?)<\/script>/);
  // Run the served script with just the DOM methods needed by the tested controls.
  return runInNewContext(`${script}\nrenderRaceBoard = () => {};\n({ renderState, renderPassage, renderPictureRound, renderPictureReview });`, {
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

// REQ-CI-01, REQ-PICTURE-GRADE-01
function ollamaGrade(checklist, answer) {
  const details = Object.fromEntries(checklist.map(({ id, fact }) => [id, answer.includes(fact)
    ? { status: 'supported', evidence: fact }
    : { status: 'missing', evidence: '' }]));
  return {
    details, grammar: 2, wording: 2,
    grammarCorrections: [], wordingAlternatives: []
  };
}

// REQ-CI-01, REQ-PICTURE-GRADE-01, REQ-PICTURE-REVIEW-01
test('a full grammar score can include corrections quoted from the submission', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body);
    const { checklist, answer } = JSON.parse(request.messages[1].content);
    const grade = ollamaGrade(checklist, answer);
    grade.grammarCorrections = [
      { original: 'The woman hold a book', replacement: 'The woman holds a book' },
      { original: 'The dog sleep', replacement: 'The dog sleeps' }
    ];
    grade.wordingAlternatives = [{ original: 'a book', replacement: 'a volume' }];
    return Response.json({ message: { content: JSON.stringify(grade) } });
  });

  const grade = await gradePicture('The woman hold a book.', pictures[0].facts, AbortSignal.timeout(1000));
  assert.equal(grade.grammar, 2);
  assert.deepEqual(grade.grammarCorrections, [
    { original: 'The woman hold a book', replacement: 'The woman holds a book' }
  ]);
  assert.equal(grade.wordingTip, '“a book” → “a volume”');
});

// REQ-CI-01, REQ-PICTURE-GRADE-01
test('the grader identifies the invalid evidence on retry', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const { messages } = JSON.parse(body);
    requests.push(messages);
    const { checklist, answer } = JSON.parse(messages[1].content);
    const grade = ollamaGrade(checklist, answer);
    if (requests.length === 1) {
      grade.details[2].evidence = 'A paraphrase absent from the answer';
    }
    return Response.json({ message: { content: JSON.stringify(grade) } });
  });

  const { facts } = pictures[0];
  const grade = await gradePicture(facts[1], facts, AbortSignal.timeout(1000));
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1][1], requests[0][1]);
  assert.equal(requests[1][0].role, 'system');
  assert.match(requests[1][0].content, /Reassess detail 2/);
  assert.equal(grade.details, 1);
});

// REQ-CI-01, REQ-PICTURE-GRADE-01
async function startOllamaStub(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    assert.equal(body.model, 'test-model');
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/show') {
      res.end('{}');
      return;
    }
    assert.equal(req.url, '/api/chat');
    assert.equal(body.stream, false);
    assert.equal(body.format.type, 'object');
    const { checklist, answer } = JSON.parse(body.messages[1].content);
    assert.equal(checklist.length, 6);
    requests.push(answer);
    const grade = ollamaGrade(checklist, answer);
    if (requests.length === 1) {
      grade.details[1].evidence = 'Evidence absent from the answer';
    } else if (answer === pictures[0].facts[0]) {
      grade.details[1].evidence = 'A woman sits ... facing the viewer.';
    }
    res.end(JSON.stringify({ message: { content: JSON.stringify(grade) } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { requests, url: `http://127.0.0.1:${server.address().port}` };
}

// REQ-CI-01, REQ-PICTURE-RACE-01, REQ-PICTURE-ASSET-01, REQ-PICTURE-GRADE-01, REQ-PICTURE-REVIEW-01
test('both racers score together and finish after reviewing three shared pictures', { timeout: 60_000 }, async (t) => {
  const grader = await startOllamaStub(t);
  const address = await startServer(t, { OLLAMA_BASE_URL: grader.url, OLLAMA_MODEL: 'test-model' });
  const host = await connectPlayer(t, address, 60_000);
  const guest = await connectPlayer(t, address, 60_000);
  host.send({ type: 'join', name: 'Host' });
  const { playerId: hostId } = await host.receive('state');
  guest.send({ type: 'join', name: 'Guest' });
  await host.receive('state');
  const { playerId: guestId } = await guest.receive('state');
  guest.send({ type: 'start', mode: 'picture' });
  await guest.flush();
  host.send({ type: 'start', mode: 'picture' });
  const starting = await host.receive('state');
  const raceId = starting.raceId;
  assert.equal(starting.mode, 'picture');
  assert.equal(starting.phase, 'starting');
  assert.equal(starting.startsInMs, null);
  assert.equal(starting.target, 30);
  assert.equal((await guest.receive('state')).raceId, raceId);

  const spectator = await connectPlayer(t, address, 60_000);

  for (const [index, picture] of pictures.entries()) {
    const currentHost = await host.receive('picture-round');
    const currentGuest = await guest.receive('picture-round');
    assert.equal(currentHost.index, index);
    assert.equal(currentGuest.index, index);
    assert.equal(currentHost.total, 3);
    assert.equal(currentHost.maxPoints, 10);
    assert.ok(currentHost.previewMs > 14_000 && currentHost.previewMs <= 15_000);
    assert.equal(currentHost.writingMs, 60_000);
    assert.equal(currentHost.image, picture.image);
    assert.equal(currentGuest.image, currentHost.image);
    assert.equal(currentHost.facts, undefined);
    assert.equal(currentHost.title, undefined);
    const [asset] = await once(get(address + currentHost.image, { agent: false }), 'response');
    assert.equal(asset.headers['content-type'], 'image/jpeg');
    let imageBytes = 0;
    for await (const chunk of asset) imageBytes += chunk.length;
    assert.ok(imageBytes > 0);

    if (index === 0) {
      await host.receive('state');
      await guest.receive('state');
      spectator.send({ type: 'join', name: 'Spectator' });
      const watching = await spectator.receive('state');
      assert.equal(watching.phase, 'running');
      assert.equal(watching.spectator, true);
      assert.deepEqual(watching.players.map(({ id }) => id), [hostId, guestId]);
      await host.receive('state');
      await guest.receive('state');
    }

    for (const racer of [host, guest]) {
      const writing = await racer.receive('picture-writing');
      assert.equal(writing.index, index);
      assert.ok(writing.writingMs > 59_000 && writing.writingMs <= 60_000);
    }

    const answer = picture.facts.slice(0, 2).join(' ');
    const secondAnswer = picture.facts[0];
    const submissionsBefore = grader.requests.length;
    spectator.send({ type: 'picture-submit', raceId, index, answer: 'Spectator answer' });
    host.send({ type: 'picture-submit', raceId, index, answer });
    assert.equal((await host.receive('picture-wait')).stage, 'submitted');
    host.send({ type: 'picture-submit', raceId, index, answer: 'Duplicate answer' });
    guest.send({ type: 'picture-submit', raceId, index: index + 1, answer: 'Wrong round' });
    await Promise.all([host.flush(), guest.flush(), spectator.flush()]);
    assert.equal(grader.requests.length, submissionsBefore);

    guest.send({ type: 'picture-submit', raceId, index, answer: secondAnswer });
    for (const racer of [host, guest]) assert.equal((await racer.receive('picture-wait')).stage, 'grading');
    const state = await host.receive('state');
    assert.equal(state.phase, 'running');
    assert.deepEqual(state.players.map(({ score }) => score), [6 * (index + 1), 5 * (index + 1)]);
    assert.deepEqual((await guest.receive('state')).players, state.players);
    assert.deepEqual((await spectator.receive('state')).players, state.players);
    const review = await host.receive('picture-review');
    const guestReview = await guest.receive('picture-review');
    assert.equal(review.answer, answer);
    assert.equal(guestReview.answer, secondAnswer);
    assert.equal(review.grade.score, 6);
    assert.equal(guestReview.grade.score, 5);
    assert.deepEqual(review.grade.missing, picture.facts.slice(2));
    assert.equal(review.grade.wordingTip, '');
    assert.equal(review.source, picture.source);
    assert.ok(review.reviewMs > 59_000 && review.reviewMs <= 60_000);
    assert.equal(review.final, index === 2);

    host.send({ type: 'picture-ready', raceId, index });
    host.send({ type: 'picture-ready', raceId, index });
    await host.flush();
    guest.send({ type: 'picture-ready', raceId, index });
  }

  const finished = await host.receive('state');
  assert.equal(finished.phase, 'finished');
  assert.deepEqual(finished.players.map(({ id, score }) => [id, score]), [[hostId, 18], [guestId, 15]]);
  assert.deepEqual((await guest.receive('state')).players, finished.players);
  assert.equal(grader.requests.length, 7);
  assert.equal(grader.requests.includes('Duplicate answer'), false);
  assert.equal(grader.requests.includes('Wrong round'), false);
  assert.equal(grader.requests.includes('Spectator answer'), false);
});

// REQ-CI-01, REQ-PICTURE-RACE-01, REQ-PICTURE-REVIEW-01
test('one player can start, submit, and review all three pictures alone', { timeout: 60_000 }, async (t) => {
  const grader = await startOllamaStub(t);
  const address = await startServer(t, { OLLAMA_BASE_URL: grader.url, OLLAMA_MODEL: 'test-model' });
  const player = await connectPlayer(t, address, 60_000);
  player.send({ type: 'join', name: 'Solo' });
  const { playerId } = await player.receive('state');
  player.send({ type: 'start', mode: 'picture' });
  const { raceId, phase, target } = await player.receive('state');
  assert.equal(phase, 'starting');
  assert.equal(target, 30);

  for (const [index, picture] of pictures.entries()) {
    assert.equal((await player.receive('picture-round')).index, index);
    if (index === 0) assert.equal((await player.receive('state')).phase, 'running');
    assert.equal((await player.receive('picture-writing')).index, index);
    const answer = picture.facts[0];
    player.send({ type: 'picture-submit', raceId, index, answer });
    assert.equal((await player.receive('picture-wait')).stage, 'grading');
    assert.equal((await player.receive('state')).players[0].score, (index + 1) * 5);
    const review = await player.receive('picture-review');
    assert.equal(review.grade.score, 5);
    assert.equal(review.reviewMs, null);
    player.send({ type: 'picture-ready', raceId, index });
  }

  const finished = await player.receive('state');
  assert.equal(finished.phase, 'finished');
  assert.deepEqual(finished.players, [{ id: playerId, name: 'Solo', score: 15 }]);
});

// REQ-CI-01, REQ-PICTURE-RACE-01, REQ-PICTURE-REVIEW-01, REQ-PICTURE-GRADE-01
test('the preview locks writing for 15 seconds before the writing and review deadlines', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const { checklist, answer } = JSON.parse(JSON.parse(body).messages[1].content);
    return Response.json({ message: { content: JSON.stringify(ollamaGrade(checklist, answer)) } });
  });
  const host = { id: 1, score: 0 };
  const guest = { id: 2, score: 0 };
  const events = [];
  const race = createPictureRace({
    raceId: 7, entrants: [[1, host], [2, guest]],
    send: (id, message) => events.push({ id, ...message }), broadcast() {}, finish() {}
  });
  t.after(() => race.cancel());
  race.start();
  race.handle(1, 1, { type: 'picture-submit', raceId: 7, index: 0, answer: 'An early submission.' });
  race.handle(2, 2, { type: 'picture-draft', raceId: 7, index: 0, answer: 'An early draft.' });
  t.mock.timers.tick(14_999);
  assert.deepEqual(events.map(({ type }) => type), ['picture-round', 'picture-round']);
  t.mock.timers.tick(1);
  assert.deepEqual(events.slice(2).map(({ type }) => type), ['picture-writing', 'picture-writing']);
  race.handle(1, 1, { type: 'picture-draft', raceId: 7, index: 0, answer: 'An earlier draft.' });
  race.handle(1, 1, { type: 'picture-draft', raceId: 7, index: 0, answer: pictures[0].facts[0] });
  t.mock.timers.tick(59_999);
  assert.equal(events.length, 4);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  const reviews = events.filter(({ type }) => type === 'picture-review');
  assert.deepEqual(reviews.map(({ answer, grade }) => [answer, grade.score]), [[pictures[0].facts[0], 5], ['', 0]]);
  assert.deepEqual([host.score, guest.score], [5, 0]);

  race.handle(1, 1, { type: 'picture-ready', raceId: 7, index: 0 });
  t.mock.timers.tick(59_999);
  assert.equal(events.filter(({ type, index }) => type === 'picture-round' && index === 1).length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(events.filter(({ type, index }) => type === 'picture-round' && index === 1).map(({ id }) => id), [1, 2]);

  race.cancel();
  t.mock.timers.tick(15_000);
  assert.equal(events.some(({ type, index }) => type === 'picture-writing' && index === 1), false);
});

// REQ-CI-01, REQ-PICTURE-REVIEW-01
test('a solo review stays open until the player is ready', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const player = { id: 1, score: 0 };
  const events = [];
  const race = createPictureRace({
    raceId: 7, entrants: [[1, player]],
    send: (_id, message) => events.push(message), broadcast() {}, finish() {}
  });
  t.after(() => race.cancel());
  race.start();
  t.mock.timers.tick(15_000);
  race.handle(1, 1, { type: 'picture-submit', raceId: 7, index: 0, answer: '' });
  await new Promise(setImmediate);
  const review = events.at(-1);
  assert.equal(review.type, 'picture-review');
  assert.equal(review.reviewMs, null);

  t.mock.timers.tick(120_000);
  assert.equal(events.at(-1), review);

  race.handle(1, 1, { type: 'picture-ready', raceId: 7, index: 0 });
  assert.equal(events.at(-1).type, 'picture-round');
  assert.equal(events.at(-1).index, 1);
});

// REQ-CI-01, REQ-PICTURE-RACE-01
test('the picture form opens at the preview deadline and supports writing-only rounds from older servers', () => {
  let now = 0;
  let tick;
  const elements = {
    setup: lobbyElement(),
    raceBriefing: lobbyElement(),
    pictureProgress: lobbyElement(),
    pictureAnswer: lobbyElement(),
    pictureAnswerForm: {},
    pictureTimer: {},
    pictureGrade: lobbyElement(),
    pictureGrammarCorrections: { replaceChildren() {} },
    pictureMissingList: { replaceChildren() {} }
  };
  const { renderPictureRound, renderPictureReview } = loadGameView(elements, {
    performance: { now: () => now },
    setInterval(callback) { tick = callback; },
    clearInterval() { tick = undefined; }
  });
  const picture = { index: 0, total: 3, image: pictures[0].image, writingMs: 60_000 };

  renderPictureRound(picture);
  assert.equal(elements.pictureAnswerForm.hidden, false);
  assert.equal(elements.pictureTimer.textContent, '60 s to write');
  renderPictureReview({
    answer: 'The woman holds a book.', reviewMs: null,
    grade: { score: 5, details: 1, grammar: 2, wording: 2, grammarTip: 'Clear description.', missing: [] }
  });
  assert.equal(elements.pictureAnswer.readOnly, true);
  assert.equal(elements.pictureGrammarTip.textContent, 'Clear description.');
  assert.equal(elements.pictureReady.disabled, false);

  renderPictureRound({ ...picture, previewMs: 15_000 });
  assert.equal(elements.pictureAnswerForm.hidden, true);
  assert.equal(elements.pictureTimer.textContent, '15 s until writing starts');
  now = 14_999;
  tick();
  assert.equal(elements.pictureAnswerForm.hidden, true);

  now = 16_100;
  tick();
  assert.equal(elements.pictureAnswerForm.hidden, false);
  assert.equal(elements.pictureAnswer.readOnly, false);
  assert.equal(elements.pictureTimer.textContent, '59 s to write');
});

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

// REQ-CI-01, REQ-RACE-END-01, REQ-SETUP-01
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

  renderState({ phase: 'lobby', raceId: null, playerId: 1, hostId: 1, players: [{ id: 1, name: 'Racer' }] });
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

// REQ-SESSION-01, REQ-SETUP-01, REQ-START-01, REQ-PASSAGE-01,
// REQ-PASSAGE-02, REQ-SCORE-01, REQ-REVIEW-01, REQ-BOARD-01, REQ-CI-01, REQ-RACE-END-01
test('Sprint continues past five rounds after a miss and duplicate submissions score once', { timeout: 15000 }, async (t) => {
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

  const prefixes = new Set();
  const correctByRound = [true, true, true, true, false, true];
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
    prefixes.add(gap.prefix);

    const submission = { type: 'submit', raceId: passage.raceId, index, answers: [correct ? answer.toUpperCase() : ''] };
    racer.send(submission);
    if (index === 0) racer.send(submission);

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

    if (!won) {
      if (reviewMs) await delay(reviewMs);
      racer.send({ type: 'next', raceId: passage.raceId, index });
      passage = await racer.receive('passage');
    }
  }
  assert.equal(prefixes.size, correctByRound.length);
});

// REQ-CI-01, REQ-PASSAGE-01, REQ-SCORE-02, REQ-REVIEW-01, REQ-RACE-END-01
test('Long-distance uses every point bank and keeps passages fresh across score bands', { timeout: 15000 }, async (t) => {
  const player = await connectPlayer(t, await startServer(t));
  player.send({ type: 'join', name: 'Racer' });
  await player.receive('state');
  player.send({ type: 'start', mode: 'race', length: 'long-distance', difficulty: 'C2' });
  assert.equal((await player.receive('state')).phase, 'starting');

  const seen = new Set();
  const pointValues = [5, 5, 4, 3, 2, 1, 1];
  for (const [index, points] of pointValues.entries()) {
    const round = await player.receive('passage');
    if (index === 0) assert.equal((await player.receive('state')).phase, 'running');
    assert.equal(round.index, index);
    assert.ok(!Object.hasOwn(round, 'total'));
    assert.equal(round.maxPoints, points);

    const bank = require(`../tasks/c2/${points}-point.json`)['long-distance'];
    const visible = round.tokens.map(({ word, prefix, after }) => word ?? prefix + '|' + after).join(' ');
    const source = bank.find((text) => text.replace(/\|[a-z]+/gi, '|') === visible);
    assert.ok(source, `Expected a task from the C2 ${points}-point bank`);
    const text = source.replaceAll('|', '');
    assert.ok(!seen.has(text), 'Expected each round to use a fresh passage');
    seen.add(text);

    const answers = [...source.matchAll(/\|([a-z]+)/gi)].map(([, answer]) => answer);
    assert.equal(answers.length, points);
    // Drop one point to reach the four-point score band on the third round.
    if (index === 0) answers[0] = '';
    player.send({ type: 'submit', raceId: round.raceId, index, answers });
    if (index === pointValues.length - 1) {
      const state = await player.receive('state');
      assert.equal(state.phase, 'finished');
      assert.equal(state.players[0].score, 20);
    } else {
      const result = await player.receive('result');
      await player.receive('state');
      if (result.reviewMs) await delay(result.reviewMs);
      player.send({ type: 'next', raceId: round.raceId, index });
    }
  }
});
