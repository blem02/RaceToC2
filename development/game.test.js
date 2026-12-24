const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { on, once } = require('node:events');
const { tmpdir } = require('node:os');
const { readFileSync, mkdtempSync, rmSync, utimesSync } = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { runInNewContext } = require('node:vm');
const WebSocket = require('ws');

// REQ-HOST-01, REQ-UI-PREVIEW-01, REQ-CI-01
async function startServer(t, args = ['game/server.js'], hostFile) {
  if (!hostFile) {
    const directory = mkdtempSync(path.join(tmpdir(), 'race-host-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    hostFile = path.join(directory, 'host');
  }
  const server = spawn(process.execPath, args, {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: '0', HOST_KEY_FILE: hostFile },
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

// REQ-HOST-01, REQ-SESSION-01, REQ-RACE-END-01, REQ-DEMO-01
async function connectPlayer(t, address) {
  const socket = new WebSocket(address.replace(/^http:/, 'ws:'));
  const messages = on(socket, 'message', { signal: AbortSignal.timeout(45000) });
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

// REQ-HOST-01, REQ-UI-PREVIEW-01, REQ-READING-PLAY-01, REQ-RACE-END-01
test('serves the playable game, stylesheet, and illustration', { timeout: 10000 }, async (t) => {
  const address = await startServer(t);
  const page = await fetch(address);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  const html = await page.text();
  assert.match(html, /<output id="readingExcerpt"/);
  assert.doesNotMatch(html, /id="(?:entryOptions|roomCodeField|hostInvite)"/);
  assert.doesNotMatch(html, /id="readingReview"/);
  assert.match(html, /id="raceHome"[^>]+aria-label="Home"[^>]*>\s*<svg[^>]+aria-hidden="true"/);
  assert.match(html, /id="repeatRace"[^>]+aria-label="Repeat race"[^>]*>\s*<svg[^>]+aria-hidden="true"/);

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

// REQ-CI-01, REQ-SESSION-01, REQ-VEHICLE-01, REQ-LOBBY-HOST-01
test('requires a display name and shares validated vehicle choices', { timeout: 10000 }, async (t) => {
  const address = await startServer(t);
  const host = await connectPlayer(t, address);
  for (const name of [undefined, '', '   ', 42]) {
    host.send({ type: 'join', name });
    await host.receive('join-error');
  }
  host.send({ type: 'join', name: '  Dapper Duck  ', vehicle: 'motorcycle', paint: 'lilac' });
  const { playerId: hostId, players } = await host.receive('state');
  assert.deepEqual(players, [{ id: hostId, name: 'Dapper Duck', vehicle: 'motorcycle', paint: 'lilac', score: 0 }]);

  const guest = await connectPlayer(t, address);
  guest.send({ type: 'join', name: 'Guest', vehicle: 'truck', paint: '#ffffff' });
  const lobby = await guest.receive('state');
  assert.equal(lobby.hostId, hostId);
  assert.deepEqual(lobby.players, [
    ...players, { id: lobby.playerId, name: 'Guest', vehicle: 'car', paint: 'pink', score: 0 }
  ]);
  assert.deepEqual((await host.receive('state')).players, lobby.players);
});

// REQ-CI-01, REQ-LOBBY-HOST-01, REQ-START-01, REQ-RACE-END-01, REQ-ENTRY-01, REQ-SELECT-PLAY-01, REQ-SELECT-RESULT-01, REQ-BOARD-01
function loadGameView(elements, browserGlobals = {}) {
  const html = readFileSync(path.join(__dirname, '../game/index.html'), 'utf8');
  const [, script] = html.match(/<script>([\s\S]+?)<\/script>/);
  // REQ-LISTEN-01: include the fourth mode in the shared browser fixture.
  elements.listenMode ??= { setAttribute() {} };
  elements.modeChoices ??= {
    children: ['raceMode', 'selectMode', 'readingMode', 'listenMode'].map(id => elements[id] ??= {}),
    style: { setProperty() {} }
  };
  // REQ-VEHICLE-01
  elements.vehiclePreview ??= { dataset: {} };
  elements.vehiclePaint ??= {
    elements: Array.from(html.matchAll(/name="paint" value="([^"]+)" aria-label="([^"]+)"/g),
      ([, value, label]) => ({ value, getAttribute: () => label }))
  };
  elements.nextMode ??= { setAttribute() {} };
  // Run the served script with just the DOM methods needed by the tested controls.
  const stubBoard = elements.board?.insertBefore ? '' : 'renderRaceBoard = (...args) => globalThis.onBoardRender?.(...args);';
  return runInNewContext(`${script}
    ${stubBoard}
    ({ renderState, renderPassage, handle, useSocket: (socket) => { ws = socket; } });`, {
    ...browserGlobals,
    document: {
      getElementById: (id) => (elements[id] ??= {}),
      addEventListener() {},
      ...browserGlobals.document
    }
  });
}

// REQ-CI-01, REQ-VEHICLE-01
test('each paint can start checked with its matching vehicle preview and name', () => {
  for (let index = 0; index < 6; index++) {
    const elements = {};
    loadGameView(elements, { Math: Object.assign(Object.create(Math), { random: () => index / 6 }) });
    const paints = elements.vehiclePaint.elements;
    assert.equal(paints.length, 6);
    assert.deepEqual(paints.filter(paint => paint.checked), [paints[index]]);
    assert.equal(elements.vehiclePreview.dataset.paint, paints[index].value);
    assert.equal(elements.paintName.textContent, paints[index].getAttribute('aria-label'));
  }
});

// REQ-CI-01, REQ-JOIN-01, REQ-SESSION-01, REQ-VEHICLE-01
test('the join form suggests editable names, switches vehicles on the preview, and submits both choices', () => {
  const name = {
    value: '   ',
    focus() { this.focused = true; },
    setAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; }
  };
  const preview = {
    dataset: { vehicle: 'car', paint: 'pink' },
    setAttribute(name, value) { this[name] = value; }
  };
  const elements = {
    name,
    vehiclePreview: preview,
    joinBtn: { replaceChildren() {} }
  };
  let connection;
  let joinMessage;
  const storage = new Map();
  loadGameView(elements, {
    Math: Object.assign(Object.create(Math), { random: () => 0 }),
    FormData: Map,
    localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    crypto: require('node:crypto').webcrypto,
    document: { createElement: () => ({ setAttribute() {} }) },
    location: { protocol: 'http:', host: 'localhost' },
    setTimeout() {},
    clearTimeout() {},
    WebSocket: class {
      constructor() { connection = this; }
      send(payload) { joinMessage = JSON.parse(payload); }
      close() { this.onclose(); }
    }
  });
  const submit = { preventDefault() {}, currentTarget: [['paint', 'mint']] };
  elements.login.onsubmit(submit);
  assert.equal(connection, undefined);
  assert.equal(name.focused, true);
  assert.equal(name['aria-invalid'], 'true');
  assert.equal(elements.nameError.textContent, 'Enter a name to join.');

  elements.randomName.onclick();
  assert.equal(name.value, 'Lazy Sloth');
  assert.equal(elements.nameError.textContent, '');
  assert.equal(name['aria-invalid'], undefined);
  elements.randomName.onclick();
  assert.equal(name.value, 'Busy Bee');
  name.value = '  Busy Racer  ';

  elements.vehiclePaint.onchange({ target: { value: 'mint', getAttribute: () => 'Mint green' } });
  assert.equal(elements.paintName.textContent, 'Mint green');
  preview.onclick({ currentTarget: preview });
  assert.deepEqual(preview.dataset, { vehicle: 'motorcycle', paint: 'mint' });
  assert.equal(preview['aria-label'], 'Motorcycle. Switch vehicle to car');
  preview.onclick({ currentTarget: preview });
  assert.deepEqual(preview.dataset, { vehicle: 'car', paint: 'mint' });
  assert.equal(preview['aria-label'], 'Car. Switch vehicle to motorcycle');
  preview.onclick({ currentTarget: preview });
  elements.login.onsubmit(submit);
  connection.onopen();
  const resumeKey = storage.get('race.player.Busy Racer');
  assert.match(resumeKey, /^[a-f0-9]{64}$/);
  assert.equal(storage.has('race.lastName'), false, 'An unanswered join cannot enable automatic rejoining');
  assert.deepEqual(joinMessage, { type: 'join', sessionId: 'initial', name: 'Busy Racer', vehicle: 'motorcycle', paint: 'mint', resumeKey });
  connection.close();
  assert.equal(elements.joinFields.disabled, false);
  assert.equal(elements.joinStatus.textContent, 'Connection lost. Can’t join the lobby.');
  assert.equal(elements.nameError.textContent, '');

  elements.login.onsubmit(submit);
  connection.onopen();
  assert.equal(joinMessage.resumeKey, resumeKey);
  connection.onmessage({ data: JSON.stringify({ type: 'join-error' }) });
  assert.equal(elements.joinStatus.textContent, '');
  assert.equal(elements.nameError.textContent, 'Enter a name to join.');
});

// REQ-CI-01, REQ-LOBBY-HOST-01, REQ-START-01
function lobbyElement(...classNames) {
  const classes = new Set(classNames);
  return {
    classList: {
      add: (name) => classes.add(name),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
      toggle(name, force) {
        if (force) classes.add(name);
        else classes.delete(name);
      }
    },
    focus() {}
  };
}

// REQ-CI-01, REQ-SESSION-01, REQ-JOIN-01, REQ-VEHICLE-01
test('reopening resumes the saved player immediately with the same private key', () => {
  const key = 'a'.repeat(64);
  const saved = new Map([['race.lastName', 'Sam'], ['race.player.Sam', key]]);
  let socket, request;
  const open = () => {
    const elements = { joinPanels: lobbyElement(), main: lobbyElement('hidden'), setup: lobbyElement('hidden') };
    socket = undefined;
    loadGameView(elements, {
      localStorage: {
        getItem: (name) => saved.get(name),
        setItem: (name, value) => saved.set(name, value)
      },
      location: { protocol: 'https:', host: 'game.example' },
      setTimeout() {}, clearTimeout() {},
      WebSocket: class {
        constructor() { socket = this; }
        send(data) { request = JSON.parse(data); }
      }
    });
    return elements;
  };

  // Previously joined browsers only have a name and a key.
  const legacy = open();
  assert.equal(legacy.joinFields.hidden, true);
  socket.onopen();
  assert.deepEqual(request, { type: 'join', sessionId: 'initial', automatic: true, name: 'Sam', resumeKey: key, vehicle: 'car', paint: 'pink' });
  socket.onclose();
  assert.equal(legacy.joinFields.hidden, false);
  assert.equal(legacy.joinFields.disabled, false);

  const restarted = open();
  socket.onopen();
  socket.onclose({ code: 4002 });
  assert.equal(restarted.name.value, 'Sam');
  assert.equal(restarted.joinFields.hidden, false);
  assert.equal(restarted.joinFields.disabled, false);
  assert.equal(restarted.joinStatus.textContent, '');
  assert.equal(saved.get('race.player.Sam'), key);

  saved.set('race.vehicle', 'motorcycle');
  saved.set('race.paint', 'lilac');
  const returning = open();
  socket.onopen();
  assert.equal(request.vehicle, 'motorcycle');
  assert.equal(request.paint, 'lilac');
  socket.onmessage({ data: JSON.stringify({ type: 'state', phase: 'lobby', hostId: 1, playerId: 1 }) });
  assert.ok(returning.joinPanels.classList.contains('hidden'));
  assert.ok(!returning.main.classList.contains('hidden'));
  assert.ok(!returning.setup.classList.contains('hidden'));
  assert.equal(saved.get('race.lastName'), 'Sam');
  assert.equal(saved.get('race.player.Sam'), key);
  saved.delete('race.lastName');
  open();
  assert.equal(socket, undefined);
  saved.set('race.lastName', 'Unknown');
  open();
  assert.equal(socket, undefined);
});

// REQ-CI-01, REQ-LOBBY-HOST-01
test('the lobby keeps guests waiting when the host is offline and shows setup on host return', () => {
  const elements = { banner: {}, setup: lobbyElement('hidden') };
  const { renderState } = loadGameView(elements);

  const players = [{ id: 1, name: 'Racer' }, { id: 2, name: 'Guest' }];
  const lobby = { phase: 'lobby', hostId: 1, playerId: 2, players };
  renderState(lobby);
  assert.equal(elements.lobbyOptions.hidden, false);
  assert.ok(elements.setup.classList.contains('hidden'));
  assert.equal(elements.banner.textContent, 'Waiting for Racer to start the race.');

  renderState({ ...lobby, players: players.slice(1) });
  assert.ok(elements.setup.classList.contains('hidden'));
  assert.equal(elements.banner.textContent, 'Waiting for the host to reconnect.');
  renderState({ ...lobby, playerId: 1 });
  assert.ok(!elements.setup.classList.contains('hidden'));
  assert.equal(elements.banner.textContent, "You're the host. Start when everyone is ready.");
});

// REQ-CI-01, REQ-START-01, REQ-DEMO-01
const selectIntro = {
  durationMs: 9000, turnMs: 2000, examples: [{ word: 'garden', real: true }, { word: 'plimble', real: false }]
};

// REQ-CI-01, REQ-DEMO-01
const introduction = {
  durationMs: 9000,
  turnMs: 2000,
  examples: [
    { tokens: [{ word: 'She zipped up her' }, { prefix: 'co', len: 2, answer: 'at', after: '.' }], typed: 'at' },
    { tokens: [{ word: 'He borrowed a' }, { prefix: 'bo', len: 2, answer: 'ok', after: '' },
      { word: 'from the library.' }], typed: 'ik' }
  ]
};

// REQ-CI-01, REQ-START-01, REQ-RACE-END-01
const repeatCue = { durationMs: 0, turnMs: 2000, examples: [] };

// REQ-CI-01, REQ-DEMO-01
function demoElement(tag) {
  return {
    ...lobbyElement(), tag, children: [], style: {}, dataset: {},
    setAttribute(name, value) { this[name] = value; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 20, height: 30 }; },
    scrollIntoView() {},
    focus() { this.focused = true; }
  };
}

// REQ-CI-01, REQ-DEMO-01
function demoElements() {
  const elements = Object.fromEntries([
    'banner', 'setup', 'raceBriefing', 'raceBriefingTitle', 'exercise', 'passage', 'review',
    'demoSummary', 'demoCursor', 'submitBtn', 'nextBtn'
  ].map((id) => [id, demoElement(id)]));
  for (const id of ['setup', 'raceBriefing', 'exercise']) elements[id].classList.add('hidden');
  return elements;
}

// REQ-CI-01, REQ-START-01, REQ-DEMO-01, REQ-BOARD-01, REQ-SCORE-01, REQ-SCORE-02, REQ-REVIEW-01, REQ-ENTRY-01
test('both race lengths demonstrate two submissions before handing the first live input to the player', () => {
  for (const { lengthLabel, target } of [
    { lengthLabel: 'Sprint', target: 5 },
    { lengthLabel: 'Long-distance', target: 20 }
  ]) {
    let now = 0;
    let tick, keydown;
    let boardRenders = 0;
    const elements = demoElements();
    const { handle, useSocket } = loadGameView(elements, {
      WebSocket: { OPEN: 1 },
      onBoardRender() { boardRenders++; },
      performance: { now: () => now },
      setInterval(callback) { tick = callback; },
      clearInterval() { tick = undefined; },
      matchMedia: () => ({ matches: true }),
      document: {
        createElement: demoElement,
        addEventListener(type, handler) { if (type === 'keydown') keydown = handler; }
      }
    });
    const sent = [];
    useSocket({ readyState: 1, send: (payload) => sent.push(JSON.parse(payload)) });
    const starting = { type: 'state', phase: 'starting', mode: 'race', raceId: 7, lengthLabel,
      difficulty: 'B2', target, startsInMs: 11000, demo: introduction, players: [{ id: 1, score: 0 }] };
    const seek = (ms) => { now = ms; tick(); };
    const boxes = () => elements.passage.children.find((child) => child.tag === 'span').children
      .filter((child) => child.tag === 'input');
    const typed = () => boxes().map((input) => input.value).join('');
    handle(starting);
    assert.ok(!elements.raceBriefing.classList.contains('hidden'));
    assert.equal(elements.raceBriefingTitle.textContent, 'How to play');
    assert.equal(elements.raceBriefingRules.textContent, '');
    assert.equal(elements.lobbyOptions.hidden, true);
    assert.ok(elements.banner.classList.contains('hidden'));
    assert.equal(elements.raceCountdown.textContent, '00:09');
    assert.equal(elements.exercise.inert, true);
    assert.equal(elements.yourTurn.hidden, true);
    assert.ok(elements.demoCursor.classList.contains('visible'));
    assert.equal(elements.progress.hidden, true);
    assert.equal(typed(), '');
    assert.ok(!boxes()[0].focused);
    seek(1200);
    assert.equal(typed(), 'a');
    assert.ok(boxes()[1].classList.contains('demo-focus'));
    seek(2350);
    assert.equal(typed(), 'at');
    assert.ok(elements.submitBtn.classList.contains('demo-pressed'));
    elements.submitBtn.onclick();
    seek(2800);
    assert.ok(boxes().every((input) => input.classList.contains('ok')));
    assert.equal(elements.review.children[0].textContent, '✓');
    assert.equal(elements.nextBtn.textContent, 'Next exercise');
    seek(3900);
    assert.ok(elements.nextBtn.classList.contains('demo-pressed'));
    keydown({ key: 'Enter' });
    elements.nextBtn.onclick();
    seek(4200);
    assert.equal(elements.progress.hidden, true);
    assert.equal(typed(), '');
    assert.equal(elements.review.children.length, 0);
    seek(6000);
    assert.equal(typed(), 'ik');
    seek(7000);
    handle({ ...starting, startsInMs: 4000 });
    assert.equal(elements.raceCountdown.textContent, '00:02');
    assert.ok(boxes().every((input) => input.classList.contains('bad')));
    assert.equal(elements.review.children.length, 2);
    const correction = elements.review.children[1].children.find((child) => child.tag === 'mark');
    assert.equal(correction.textContent, 'book');
    seek(8999);
    assert.equal(elements.raceCountdown.textContent, '00:01');
    assert.equal(elements.yourTurn.hidden, true);
    seek(9000);
    assert.equal(elements.raceBoard.hidden, false);
    assert.equal(boardRenders, 1);
    assert.equal(tick, undefined);
    assert.equal(elements.yourTurn.hidden, false);
    assert.ok(elements.raceBriefing.classList.contains('hidden'));
    assert.ok(elements.exercise.classList.contains('hidden'));
    assert.equal(elements.demoSummary.hidden, true);
    assert.equal(elements.passage.children.length, 0);
    assert.equal(elements.review.children.length, 0);
    assert.ok(!elements.demoCursor.classList.contains('visible'));
    now = 10500;
    handle({ ...starting, startsInMs: 500 });
    assert.equal(elements.yourTurn.hidden, false);
    assert.ok(elements.exercise.classList.contains('hidden'));
    elements.submitBtn.onclick();
    assert.deepEqual(sent, []);

    now = 11000;
    handle({ type: 'passage', raceId: 7, index: 0, maxPoints: 1, tokens: [{ prefix: 'ra', len: 2, after: '.' }] });
    handle({ ...starting, phase: 'running', startsInMs: null, demo: undefined });
    assert.ok(elements.raceBriefing.classList.contains('hidden'));
    assert.equal(tick, undefined);
    assert.equal(elements.exercise.inert, false);
    assert.equal(elements.yourTurn.hidden, true);
    assert.equal(elements.progress.textContent, 'Read and complete the sentences');
    assert.ok(elements.banner.classList.contains('hidden'));
    assert.equal(elements.roundPoints, undefined);
    assert.equal(boardRenders, 1, 'Round 1 keeps the tutorial standings');
    handle({ ...starting, phase: 'running', players: [{ id: 1, score: 1 }] });
    assert.equal(boardRenders, 2, 'Score changes still update the standings');
    assert.equal(elements.review.children.length, 0);
    assert.equal(boxes()[0].focused, true);
    assert.equal(typed(), '');
    boxes()[0].value = 'c';
    boxes()[1].value = 'e';
    elements.submitBtn.onclick();
    assert.deepEqual(sent, [{ type: 'submit', raceId: 7, index: 0, answers: ['ce'] }]);
    handle({ type: 'passage', raceId: 7, index: 0, maxPoints: 1, tokens: [{ prefix: 'ra', len: 2, after: '.' }] });
    handle({ type: 'result', index: 0, answers: ['ce'], results: [{ correct: true, answer: 'ce' }], reviewMs: 0 });
    assert.equal(typed(), 'ce');
    assert.ok(boxes().every((input) => input.disabled));
    assert.equal(elements.nextBtn.disabled, false);
  }
});

// REQ-CI-01, REQ-START-01, REQ-DEMO-01
test('late arrivals see the current correction or both static examples with reduced motion', () => {
  for (const reduced of [true, false]) {
    const elements = demoElements();
    const { renderState } = loadGameView(elements, {
      performance: { now: () => 0 }, setInterval() {}, clearInterval() {},
      matchMedia: () => ({ matches: !reduced }), document: { createElement: demoElement }
    });
    renderState({ phase: 'starting', mode: 'race', raceId: 4, lengthLabel: 'Long-distance',
      difficulty: 'C2', target: 20, startsInMs: 3200, demo: introduction });
    assert.equal(elements.demoSummary.classList.contains('visually-hidden'), !reduced);
    assert.equal(elements.exercise.classList.contains('hidden'), reduced);
    assert.match(elements.demoSummary.children[0].textContent, /coat/);
    assert.match(elements.demoSummary.children[1].textContent, /boik.*book/);
    if (!reduced) {
      assert.equal(elements.progress.hidden, true);
      assert.equal(elements.review.children[0].textContent, 'Corrected text');
    }
  }
});

// REQ-CI-01, REQ-START-01, REQ-DEMO-01
test('joining during Your turn skips the demo and waits for the shared first passage', () => {
  const elements = demoElements();
  const { handle } = loadGameView(elements, { clearInterval() {}, document: { createElement: demoElement } });
  handle({ type: 'state', phase: 'starting', mode: 'race', raceId: 4, lengthLabel: 'Sprint',
    difficulty: 'C2', target: 5, startsInMs: 1250, demo: introduction });
  assert.equal(elements.yourTurn.hidden, false);
  assert.ok(elements.banner.classList.contains('hidden'));
  assert.ok(elements.exercise.classList.contains('hidden'));
  assert.ok(elements.raceBriefing.classList.contains('hidden'));
  assert.equal(elements.passage.children.length, 0);
  handle({ type: 'passage', raceId: 4, index: 0, maxPoints: 1, tokens: [{ prefix: 'ra', len: 2, after: '.' }] });
  assert.equal(elements.yourTurn.hidden, true);
  assert.ok(!elements.exercise.classList.contains('hidden'));
});

// REQ-CI-01, REQ-RACE-END-01, REQ-SETUP-01, REQ-WORD-RETRY-01, REQ-SELECT-RESULT-01, REQ-DEMO-01
test('the host can end an active race and gets Home and Repeat after results', () => {
  const elements = {
    ...demoElements(),
    setup: { ...lobbyElement('hidden'), inert: true },
    lengthStep: { ...lobbyElement(), reset() { this.wasReset = true; } },
    raceMode: { ...lobbyElement(), setAttribute(name, value) { this[name] = value; } },
    selectMode: { setAttribute(name, value) { this[name] = value; } },
    readingMode: { setAttribute(name, value) { this[name] = value; } },
    difficultyStep: lobbyElement(),
    raceBoard: { hasAttribute: () => false, removeAttribute() {} },
    raceBriefingTitle: lobbyElement(),
    repeatRace: lobbyElement(),
    selectReviewList: { replaceChildren() {} },
    wordReview: { hidden: false },
    wordReviewList: { replaceChildren() { this.cleared = true; } },
    endRaceDialog: {
      showModal() { this.open = true; },
      close() { this.open = false; }
    }
  };
  const { renderState, handle, useSocket } = loadGameView(elements, {
    clearInterval() {}, setInterval() {}, performance: { now: () => 0 }, WebSocket: { OPEN: 1 },
    matchMedia: () => ({ matches: true }), document: { createElement: demoElement }
  });
  const sent = [];
  useSocket({ readyState: 1, send: (payload) => sent.push(JSON.parse(payload)) });
  const running = { phase: 'running', raceId: 1, hostId: 1, lengthLabel: 'Sprint', difficulty: 'B2', target: 5 };
  renderState({ ...running, playerId: 2 });
  assert.equal(elements.endRace.hidden, true);
  renderState({ ...running, playerId: 1 });
  assert.equal(elements.endRace.hidden, false);
  assert.equal(elements.finalRaceActions.hidden, true);

  elements.endRace.onclick();
  assert.equal(elements.endRaceDialog.open, true);
  assert.equal(elements.confirmEndRace.disabled, true);
  for (const [value, disabled] of [['End race', true], ['end race', false]]) {
    const input = elements.endRaceConfirmation;
    input.value = value;
    input.oninput({ currentTarget: input });
    assert.equal(elements.confirmEndRace.disabled, disabled);
  }

  const finished = { ...running, phase: 'finished', mode: 'race', players: [{ name: 'Racer', score: 5 }] };
  renderState({ ...finished, playerId: 2 });
  assert.equal(elements.finalRaceActions.hidden, true);
  elements.raceHome.onclick();
  assert.deepEqual(sent, []);
  renderState({ ...finished, playerId: 1 });
  assert.equal(elements.endRace.hidden, true);
  assert.equal(elements.endRaceDialog.open, false);
  assert.equal(elements.finalRaceActions.hidden, false);
  elements.repeatRace.onclick();
  elements.raceHome.onclick();
  assert.deepEqual(sent, [{ type: 'repeat-race', raceId: 1 }]);
  handle({ type: 'repeat-error', raceId: 1 });
  assert.equal(elements.finalRaceError.hidden, false);
  assert.equal(elements.repeatRace.disabled, false);
  elements.repeatRace.onclick();
  renderState({ ...running, phase: 'starting', mode: 'race', raceId: 2, playerId: 1, startsInMs: 2000, demo: repeatCue });
  assert.equal(elements.endRace.hidden, false);
  assert.equal(elements.finalRaceActions.hidden, true);
  assert.equal(elements.wordReview.hidden, true);
  assert.equal(elements.finalRaceError.hidden, true);
  assert.equal(elements.yourTurn.hidden, false);
  assert.ok(elements.raceBriefing.classList.contains('hidden'));
  assert.ok(elements.exercise.classList.contains('hidden'));
  assert.equal(elements.demoSummary.children.length, 0);
  handle({ type: 'passage', raceId: 2, index: 0, maxPoints: 1, tokens: [{ prefix: 'ra', len: 2, after: '.' }] });
  assert.equal(elements.yourTurn.hidden, true);
  assert.ok(!elements.exercise.classList.contains('hidden'));
  renderState({ ...finished, playerId: 1, raceId: 2 });
  elements.repeatRace.onclick();
  handle({ type: 'passage', raceId: 3, index: 0, maxPoints: 1, tokens: [{ prefix: 'ra', len: 2, after: '.' }] });
  renderState({ ...running, mode: 'race', raceId: 3, playerId: 1 });
  assert.equal(elements.wordReview.hidden, true);
  assert.ok(!elements.exercise.classList.contains('hidden'));
  renderState({ ...finished, playerId: 1, raceId: 3 });
  elements.raceHome.onclick();
  assert.deepEqual(sent.at(-1), { type: 'race-home', raceId: 3 });
  renderState({ phase: 'lobby', raceId: null, playerId: 1, hostId: 1 });
  assert.equal(elements.endRace.hidden, true);
  assert.equal(elements.finalRaceActions.hidden, true);
  assert.equal(elements.endRaceDialog.open, false);
  assert.equal(elements.setup.inert, false);
  assert.ok(!elements.setup.classList.contains('hidden'));
  assert.ok(elements.exercise.classList.contains('hidden'));
  assert.ok(elements.lengthStep.classList.contains('hidden'));
  assert.ok(elements.difficultyStep.classList.contains('hidden'));
  assert.equal(elements.lengthStep.wasReset, true);
  assert.equal(elements.raceMode['aria-expanded'], 'false');
  assert.equal(elements.selectMode['aria-expanded'], 'false');
  assert.equal(elements.readingMode['aria-expanded'], 'false');
  assert.equal(elements.startRace.hidden, true);
  assert.equal(elements.startRace.disabled, false);
  assert.equal(elements.wordReview.hidden, true);
  assert.equal(elements.wordReviewList.cleared, true);
});

// REQ-CI-01, REQ-READING-TASK-01, REQ-READING-PLAY-01, REQ-READING-RESULT-01, REQ-RACE-END-01
test('Interactive Reading previews the bridge and highlights and shows feedback before continuing', () => {
  const node = () => ({
    ...lobbyElement(),
    children: [],
    dataset: {},
    get firstElementChild() { return this.children[0] ?? null; },
    setAttribute(name, value) { this[name] = value; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; }
  });
  const elements = Object.fromEntries([
    'setup', 'raceLengthStep', 'difficultyStep', 'difficultyChoices', 'lengthHeading', 'difficultyHeading', 'raceMode', 'selectMode',
    'readingMode', 'raceBriefing', 'readingTitle', 'readingChoices', 'lengthStep', 'startRace',
    'banner', 'readingFeedback', 'readingContinue'
  ].map((id) => [id, node()]));
  elements.lengthStep.reset = () => {};
  elements.lengthStep.matches = (selector) => selector === ':valid';
  const text = {};
  elements.readingPassage = { firstChild: text };
  let selection;
  const listeners = new Map();
  const { handle, useSocket } = loadGameView(elements, {
    performance: { now: () => 0 },
    setInterval() {},
    clearInterval() {},
    matchMedia: () => ({ matches: false }),
    document: {
      createElement: node,
      getSelection: () => selection,
      addEventListener: (type, callback) => listeners.set(type, callback)
    },
    WebSocket: { OPEN: 1 },
    FormData: class {
      get(key) {
        if (key === 'difficulty') return 'B2';
        return elements.readingChoices.children.find((label) => label.firstElementChild.checked)?.firstElementChild.value;
      }
    }
  });
  const sent = [];
  useSocket({ readyState: 1, send: (payload) => sent.push(JSON.parse(payload)) });
  const submit = { preventDefault() {}, currentTarget: elements.lengthStep };
  const newLevels = [{ disabled: false }, { disabled: false }];
  elements.difficultyChoices.querySelectorAll = () => newLevels;
  elements.readingMode.onclick();
  assert.ok(newLevels.every(({ disabled }) => disabled));
  assert.ok(elements.raceLengthStep.classList.contains('hidden'));
  assert.equal(elements.raceLengthFields.disabled, true);
  assert.ok(!elements.difficultyStep.classList.contains('hidden'));
  assert.equal(elements.startRace.hidden, true);
  elements.difficultyStep.onchange({ currentTarget: elements.difficultyStep });
  elements.lengthStep.onsubmit(submit);
  assert.deepEqual(sent[0], { type: 'start', mode: 'reading', length: null, difficulty: 'B2' });

  const passageWithGap = 'The room was dark.\n\n[Missing sentence]\n\nNow she could see the shelf.';
  const bridgeOptions = ['Lena turned on the lamp.', 'Lena opened the curtains.', 'Lena went outside.'];
  const bridgeStep = {
    type: 'reading-step', raceId: 7, index: 1, total: 6, title: 'Complete the Passage',
    prompt: 'Choose the sentence that fits.', passage: passageWithGap, options: [bridgeOptions], timeMs: 380_000
  };
  handle({ ...bridgeStep });
  assert.equal(elements.readingPassage.textContent, passageWithGap);
  elements.readingChoices.children.forEach((label, index) => {
    label.children[0].onchange();
    assert.equal(elements.readingPassage.textContent, passageWithGap.replace('[Missing sentence]', bridgeOptions[index]));
  });
  assert.equal(sent.length, 1, 'Previewing a sentence leaves it unsubmitted');

  const readingSubmit = {
    preventDefault() {},
    currentTarget: { querySelectorAll: () => elements.readingChoices.children.map((label) => label.firstElementChild) }
  };
  const outcomes = () => elements.readingChoices.children.map(({ dataset }) => dataset.outcome);
  for (const [chosen, expected] of [[1, ['correct', 'incorrect', undefined]], [0, ['correct', undefined, undefined]]]) {
    handle({ ...bridgeStep });
    const option = elements.readingChoices.children[chosen].firstElementChild;
    option.checked = true;
    option.onchange();
    elements.readingForm.onsubmit(readingSubmit);
    assert.deepEqual(sent.pop(), { type: 'reading-answer', raceId: 7, index: 1, answers: [bridgeOptions[chosen]] });
    assert.ok(outcomes().every((outcome) => outcome === undefined));
    handle({ type: 'reading-result', raceId: 7, index: 1, results: [{ answer: bridgeOptions[0], correct: chosen === 0 }] });
    assert.deepEqual(outcomes(), expected);
  }

  handle({ ...bridgeStep });
  elements.readingForm.querySelectorAll = readingSubmit.currentTarget.querySelectorAll;
  handle({ type: 'reading-result', raceId: 7, index: 1, response: [bridgeOptions[1]],
    results: [{ answer: bridgeOptions[0], correct: false }] });
  assert.deepEqual(outcomes(), ['correct', 'incorrect', undefined]);
  assert.ok(elements.readingChoices.children.every((label) => label.firstElementChild.disabled));
  assert.equal(elements.readingPassage.textContent, passageWithGap.replace('[Missing sentence]', bridgeOptions[1]));

  handle({
    type: 'reading-step', raceId: 7, index: 2, total: 6, title: 'Highlight the Answer',
    prompt: 'Where was the lamp?', passage: 'The lamp was on the shelf.', timeMs: 370_000
  });
  assert.equal(elements.readingTimer.textContent, 'Time left 6:10');
  assert.equal(elements.readingProgress.textContent, 'Question 3 of 6');
  assert.equal(elements.readingHighlight.hidden, false);
  assert.equal(elements.readingContinue.disabled, true);
  const start = 'The lamp was on '.length;
  const end = 'The lamp was on the shelf.'.length;
  selection = { anchorNode: {}, focusNode: text, anchorOffset: end, focusOffset: start };
  listeners.get('selectionchange')();
  assert.equal(elements.readingExcerpt.textContent, 'No text selected.');
  selection.anchorNode = text;
  listeners.get('selectionchange')();
  assert.equal(elements.readingExcerpt.textContent, 'the shelf.');
  assert.equal(elements.readingContinue.disabled, false);
  elements.readingForm.onsubmit(readingSubmit);
  elements.readingForm.onsubmit(readingSubmit);
  assert.deepEqual(sent.slice(1), [{ type: 'reading-answer', raceId: 7, index: 2, selection: { start, end } }]);
  handle({ type: 'reading-result', raceId: 6, index: 2, results: [{ answer: 'on the shelf', correct: false }] });
  assert.equal(elements.readingFeedback.hidden, true);
  handle({ type: 'reading-result', raceId: 7, index: 2, results: [{ answer: 'on the shelf', correct: false }] });
  assert.equal(elements.readingFeedback.hidden, false);
  assert.equal(elements.readingFeedback.children[0].textContent, 'Incorrect');
  assert.equal(elements.readingFeedback.children[1].textContent, 'Correct answer · on the shelf');
  assert.equal(elements.readingContinue.textContent, 'Continue');
  assert.equal(elements.readingProgress.textContent, 'Question 3 of 6');
  elements.readingForm.onsubmit(readingSubmit);
  assert.deepEqual(sent[2], { type: 'reading-next', raceId: 7, index: 2 });
  handle({ type: 'reading-waiting', raceId: 7, timedOut: true });
  assert.equal(elements.readingQuestion.hidden, false);
  assert.equal(elements.readingFeedback.hidden, false);
  assert.equal(elements.readingContinue.hidden, true);
  assert.match(elements.readingWaiting.textContent, /Time’s up/);

  handle({
    type: 'state', phase: 'finished', mode: 'reading', raceId: 7, hostId: 1, playerId: 1,
    players: [{ name: 'Racer', score: 1 }, { name: 'Guest', score: 1 }]
  });
  assert.equal(elements.readingExercise.hidden, true);
  assert.equal(elements.raceBoard.hidden, false);
  assert.equal(elements.endRace.hidden, true);
  assert.equal(elements.finalRaceActions.hidden, false);
  assert.match(elements.banner.textContent, /Racer, Guest share first place with 1 point/);
});

// REQ-CI-01, REQ-SETUP-01, REQ-START-01, REQ-SELECT-PLAY-01, REQ-SELECT-RESULT-01, REQ-BOARD-01, REQ-RACE-END-01, REQ-VEHICLE-01
test('Select enables Continue after feedback and reorders every lane before revealing the final ranks', () => {
  const node = () => ({
    ...lobbyElement(),
    dataset: {},
    children: [],
    style: { setProperty() {} },
    setAttribute(name, value) { this[name] = value; },
    getAttribute(name) { return this[name]; },
    hasAttribute(name) { return Object.hasOwn(this, name); },
    toggleAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; },
    replaceChildren(...children) { this.children = children; },
    append(...children) { this.children.push(...children); }
  });
  const board = {
    ...node(),
    get firstElementChild() { return this.children[0] ?? null; },
    insertBefore(lane, before) {
      lane.remove();
      const index = before ? this.children.indexOf(before) : this.children.length;
      this.children.splice(index, 0, lane);
    }
  };
  for (const playerId of [1, 2, 3, 4, 5]) {
    const parts = Object.fromEntries(['rank', 'name', 'you', 'score', 'outcomes', 'course'].map((part) => [`.race-${part}`, node()]));
    const lane = {
      ...node(),
      dataset: { playerId },
      get nextElementSibling() { return board.children[board.children.indexOf(lane) + 1] ?? null; },
      remove() { board.children.splice(board.children.indexOf(lane), 1); },
      querySelector: (selector) => parts[selector]
    };
    board.append(lane);
  }
  const elements = {
    banner: lobbyElement(),
    setup: { ...lobbyElement('hidden'), inert: true },
    raceBriefing: lobbyElement('hidden'),
    raceBriefingTitle: lobbyElement(),
    selectQuestion: lobbyElement(),
    selectFeedback: node(),
    selectContinue: lobbyElement(),
    raceBoard: node(),
    board,
    selectReviewList: node()
  };
  let now = 0;
  let tick;
  let reduceMotion = false;
  const { handle, useSocket } = loadGameView(elements, {
    performance: { now: () => now },
    setInterval(callback) { tick = callback; },
    clearInterval() { tick = undefined; },
    matchMedia: () => ({ matches: reduceMotion }),
    document: { createElement: node },
    WebSocket: { OPEN: 1 }
  });
  const sent = [];
  useSocket({ readyState: 1, send: (payload) => sent.push(JSON.parse(payload)) });
  const state = {
    type: 'state', mode: 'select', raceId: 7, lengthLabel: 'Sprint',
    difficulty: 'B2', target: 10, playerId: 1, hostId: 1
  };
  handle({ type: 'select-word', raceId: 7, index: 0, total: 10, word: 'adequate', timeMs: 5000 });
  assert.equal(elements.selectProgress.textContent, 'Word 1 of 10');
  assert.equal(elements.selectWord.textContent, 'adequate');
  assert.equal(elements.selectTimer.textContent, '5 s');
  assert.equal(elements.selectContinue.hidden, true);
  elements.selectNo.onclick();
  elements.selectYes.onclick();
  assert.equal(elements.selectYes.disabled, true);
  assert.deepEqual(sent, [{ type: 'select-answer', raceId: 7, index: 0, real: false }]);
  handle({ type: 'select-result', raceId: 7, index: 0, real: true, outcome: 'incorrect' });
  assert.match(elements.selectFeedback.textContent, /Incorrect.*a real English word/);
  assert.equal(elements.selectContinue.hidden, false);
  elements.selectContinue.onclick();
  assert.deepEqual(sent[1], { type: 'select-next', raceId: 7, index: 0 });

  const finished = { ...state, phase: 'finished',
    players: [
      { id: 3, name: 'Taylor', score: 3, outcomes: ['timeout', 'incorrect', 'correct', 'correct', ...Array(5).fill('incorrect'), 'correct'] },
      { id: 1, name: 'Racer', vehicle: 'motorcycle', paint: 'mint', score: 2, outcomes: ['incorrect', 'correct', 'correct', 'timeout', ...Array(6).fill('incorrect')] },
      { id: 2, name: 'Guest', score: 1, outcomes: ['correct', ...Array(9).fill('incorrect')] },
      { id: 4, name: 'Robin', score: 1, outcomes: [...Array(9).fill('incorrect'), 'correct'] },
      { id: 5, name: 'Sam', score: 0, outcomes: Array(10).fill('incorrect') }
    ],
    selectWords: [
      { word: 'adequate', real: true, meaning: 'good enough for what is needed' },
      { word: 'reliable', real: true, meaning: 'able to be trusted' },
      { word: 'cautious', real: true, meaning: 'careful to avoid risks or mistakes' },
      { word: 'cordevate', real: false },
      { word: 'efficient', real: true },
      ...Array(5).fill({ word: 'cordevate', real: false })
    ]
  };
  const order = () => board.children.map((lane) => lane.dataset.playerId);
  const ranks = () => board.children.map((lane) => lane.querySelector('.race-rank').textContent);
  handle(finished);
  elements.repeatRace.onclick();
  assert.equal(sent.length, 2, 'Repeat becomes available when the results are revealed');
  assert.equal(elements.selectExercise.hidden, true);
  assert.equal(elements.raceBoard.hidden, false);
  assert.deepEqual(order(), [1, 2, 3, 4, 5]);
  assert.equal(board.children[0].dataset.vehicle, 'motorcycle');
  assert.equal(board.children[0].dataset.paint, 'mint');
  assert.deepEqual(ranks(), Array(5).fill(''));
  assert.ok(board.children.every((lane) => lane.querySelector('.race-course')['aria-valuenow'] === 0));
  now = 500;
  tick();
  assert.deepEqual(order(), [2, 1, 3, 4, 5]);
  assert.equal(board.children[0].querySelector('.race-score').textContent, '1 / 10');
  now = 1000;
  tick();
  assert.deepEqual(order(), [2, 1, 3, 4, 5], 'Tied players keep their current lane order');
  now = 1500;
  tick();
  assert.deepEqual(order(), [1, 2, 3, 4, 5]);
  assert.equal(board.children[0].querySelector('.race-course')['aria-valuenow'], 2);
  assert.ok(board.children.every((lane) => lane.querySelector('.race-outcomes').hidden));
  assert.equal(elements.replayLegend.hidden, true);
  now = 5000;
  tick();
  assert.deepEqual(order(), [3, 1, 2, 4, 5]);
  assert.deepEqual(ranks(), Array(5).fill(''), 'The last replay move still hides ranks');
  now = 5500;
  tick();
  assert.equal(tick, undefined);
  assert.deepEqual(order(), [3, 1, 2, 4, 5]);
  assert.deepEqual(ranks(), ['#1', '#2', '#3', '#3', '#5']);
  assert.equal(board.children[1].dataset.vehicle, 'motorcycle');
  assert.equal(board.children[1].dataset.paint, 'mint');
  const racerOutcomes = board.children[1].querySelector('.race-outcomes');
  assert.equal(racerOutcomes.hidden, false);
  assert.match(racerOutcomes.children[0].title, /Word 1, adequate, Incorrect/);
  assert.equal(elements.banner.textContent, 'Taylor wins with 3 points!');
  assert.equal(elements.selectReviewList.children.length, 8);
  const [missedReal, missedInvented, missedWithoutMeaning] = elements.selectReviewList.children;
  assert.equal(missedReal.children[0].textContent, 'adequate');
  assert.equal(missedReal.children[1], ' · good enough for what is needed');
  assert.equal(missedInvented.children[0].textContent, 'cordevate');
  assert.equal(missedInvented.children[1], ' · Made-up word');
  assert.equal(missedWithoutMeaning.children[0].textContent, 'efficient');
  assert.equal(missedWithoutMeaning.children[1], ' · Real word');
  elements.repeatRace.onclick();
  assert.deepEqual(sent[2], { type: 'repeat-race', raceId: 7 });

  reduceMotion = true;
  handle({ ...finished, raceId: 8 });
  assert.equal(tick, undefined);
  assert.deepEqual(order(), [3, 1, 2, 4, 5]);
  assert.deepEqual(ranks(), ['#1', '#2', '#3', '#3', '#5']);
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

// REQ-CI-01, REQ-ENTRY-01, REQ-SPELLING-01
test('answer boxes handle lowercase letters, optional characters, and hyphenated spellings', () => {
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

  renderPassage({ index: 0, maxPoints: 2, tokens: [
    { prefix: 'trad', len: 5, minLen: 4, allowHyphen: true, after: '' },
    { prefix: 'ra', len: 2, after: '.' }
  ] });
  assert.equal(inputs.length, 7);
  assert.ok(inputs.every((input) => input.attributes.get('autocapitalize') === 'off'));
  assert.equal(inputs[0].className, undefined);
  assert.equal(inputs[4].className, 'optional');
  assert.match(inputs[4].attributes.get('aria-label'), /optional/);
  inputs[0].value = 'C';
  inputs[0].oninput();
  assert.equal(inputs[0].value, 'c');
  assert.equal(inputs[1].focused, true);
  inputs[1].value = '-';
  inputs[1].oninput();
  assert.equal(inputs[1].value, '-');
  inputs[5].value = '-';
  inputs[5].oninput();
  assert.equal(inputs[5].value, '');
});

// REQ-CI-01, REQ-LOBBY-HOST-01, REQ-START-01
test('only the original host can start, even after leaving and returning', { timeout: 10000 }, async (t) => {
  const address = await startServer(t);
  const host = await connectPlayer(t, address);
  host.send({ type: 'join', name: 'Racer' });
  const first = await host.receive('state');
  assert.equal(first.hostId, first.playerId);

  const sameName = await connectPlayer(t, address);
  sameName.send({ type: 'join', name: 'Racer' });
  const second = await sameName.receive('state');
  assert.equal(second.hostId, first.playerId);
  assert.notEqual(second.hostId, second.playerId);

  const guest = await connectPlayer(t, address);
  guest.send({ type: 'join', name: 'Guest' });
  const guestLobby = await guest.receive('state');
  assert.equal(guestLobby.hostId, first.playerId);
  assert.equal((await sameName.receive('state')).hostId, first.playerId);

  const start = { type: 'start', mode: 'race', length: 'sprint', difficulty: 'B2' };
  sameName.send({ ...start, playerId: first.playerId });
  await sameName.flush();

  host.socket.close();
  for (const player of [sameName, guest]) {
    const lobby = await player.receive('state');
    assert.equal(lobby.phase, 'lobby');
    assert.equal(lobby.hostId, first.playerId);
    assert.deepEqual(lobby.players.map(({ id }) => id), [second.playerId, guestLobby.playerId]);
  }

  sameName.send(start);
  await sameName.flush();
  assert.ok(first.resumeKey);
  assert.notEqual(first.resumeKey, second.resumeKey);
  const returning = await connectPlayer(t, address);
  returning.send({ type: 'join', name: 'Racer', resumeKey: first.resumeKey });
  assert.equal((await returning.receive('state')).playerId, first.playerId);
  for (const player of [sameName, guest]) {
    const lobby = await player.receive('state');
    assert.equal(lobby.phase, 'lobby');
    assert.equal(lobby.resumeKey, undefined);
  }
  returning.send(start);
  for (const player of [sameName, guest, returning]) {
    const starting = await player.receive('state');
    assert.equal(starting.phase, 'starting');
    assert.equal(starting.hostId, first.playerId);
    assert.equal(starting.lengthLabel, 'Sprint');
    assert.equal(starting.difficulty, 'B2');
  }
});

// REQ-CI-01, REQ-RACE-END-01, REQ-START-01, REQ-DEMO-01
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
  assert.ok(first.startsInMs > 10500 && first.startsInMs <= 11000);
  assert.equal(first.demo.durationMs, 9000);
  assert.equal(first.demo.turnMs, 2000);
  assert.deepEqual(first.demo.examples.map(({ tokens, typed }) => {
    const { prefix, answer } = tokens.find((token) => token.prefix !== undefined);
    return [prefix + typed, prefix + answer];
  }), [['coat', 'coat'], ['boik', 'book']]);
  // Separate the two countdown deadlines so a surviving old timer would start Sprint early.
  await delay(200);
  host.send({ ...confirm, raceId: first.raceId });
  const canceled = await sharedState('lobby');
  assert.equal(canceled.demo, undefined);
  assert.equal(canceled.startsInMs, null);
  assert.equal(canceled.lengthLabel, null);

  const restartedAt = performance.now();
  host.send(sprint);
  const second = await sharedState('starting');
  assert.deepEqual(second.demo, first.demo);
  assert.notEqual(second.raceId, first.raceId);
  assert.equal(second.lengthLabel, 'Sprint');
  assert.equal(second.difficulty, 'B2');
  guest.send({ type: 'submit', raceId: second.raceId, index: 0, answers: ['at'] });
  guest.send({ type: 'next', raceId: second.raceId, index: 0 });
  const round = await host.receive('passage');
  assert.deepEqual(await guest.receive('passage'), round);
  assert.equal(round.raceId, second.raceId);
  assert.ok(performance.now() - restartedAt >= 10950, 'The aborted countdown must stay canceled');
  const live = await sharedState('running');
  assert.equal(live.demo, undefined);
  assert.deepEqual(live.players, players);

  host.send({ ...confirm, raceId: round.raceId, confirmation: 'End race' });
  host.send({ ...confirm, raceId: first.raceId });
  await host.flush();
  guest.send({ ...confirm, raceId: round.raceId });
  const submission = { type: 'submit', raceId: round.raceId, index: round.index };
  guest.send({ ...submission, raceId: first.raceId, answers: [''] });
  guest.send({ ...submission, answers: [b2SprintAnswer(round)] });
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
function b2SprintAnswer(round) {
  const visible = visiblePassage(round);
  const prompts = require('../tasks/b2/1-point.json').sprint.flatMap(({ sentence, retry }) => [sentence, retry]);
  return prompts.find((prompt) => maskedSentence(prompt) === visible)?.match(/\|([a-z]+)/i)?.[1];
}

// REQ-CI-01, REQ-PASSAGE-01, REQ-SCORE-02
function passageForPoints(text, points) {
  const keep = new Set(Array.from({ length: points }, (_, index) => Math.floor((index + 0.5) * 5 / points)));
  let index = 0;
  return text.replaceAll('|', () => keep.has(index++) ? '|' : '');
}

// REQ-CI-01, REQ-SPELLING-01, REQ-SCORE-01, REQ-REVIEW-01, REQ-SESSION-01
test('Read and Complete scores both regional spellings and preserves the accepted form in review', (t) => {
  const { createGame } = require('../game/engine');
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const game = createGame({
    readTask(file) {
      if (file !== 'c1/5-point.json') return require('../tasks/' + file);
      return { 'long-distance': [
        'We will prior|itise our neig|hbour. The trad|eoff is that we prom|ise to fix the ty|res later.'
      ] };
    },
    identify: () => ({ hash: 'host' }), saveHost() {},
    now: () => now, setTimeout() {}, clearTimeout() {}
  });
  const messages = [];
  const ws = { readyState: 1, send: (data) => messages.push(JSON.parse(data)) };
  game.receive(ws, { type: 'join', name: 'Racer' });
  game.receive(ws, { type: 'start', mode: 'race', length: 'long-distance', difficulty: 'C1' });
  now = 11000;
  game.tick();

  const round = messages.at(-2);
  assert.equal(round.type, 'passage');
  assert.deepEqual(round.tokens.filter((token) => Object.hasOwn(token, 'prefix')), [
    { prefix: 'prior', len: 5, after: '' },
    { prefix: 'neig', len: 5, after: '.', minLen: 4 },
    { prefix: 'trad', len: 5, after: '', minLen: 4, allowHyphen: true },
    { prefix: 'prom', len: 3, after: '' },
    { prefix: 't', len: 4, after: '' }
  ]);
  const { raceId, index } = round;
  const answers = ['ITIZE', 'hbor', 'e-off', 'ize', 'ires'];
  game.receive(ws, { type: 'submit', raceId, index, answers });
  const feedback = messages.at(-2);
  assert.equal(feedback.type, 'result');
  assert.deepEqual(feedback.results, [
    { answer: 'itize', correct: true },
    { answer: 'hbor', correct: true },
    { answer: 'e-off', correct: true },
    { answer: 'ise', correct: false },
    { answer: 'ires', correct: true }
  ]);
  assert.equal(feedback.reviewMs, 6000);
  assert.equal(messages.at(-1).players[0].score, 4);

  game.resumeRound(ws, ws.player);
  assert.deepEqual(messages.at(-2), round);
  assert.deepEqual(messages.at(-1), { ...feedback, answers });

  now += feedback.reviewMs;
  game.receive(ws, { type: 'next', raceId, index });
  game.receive(ws, { type: 'submit', raceId, index: index + 1, answers: ['itise', 'hbour', 'eoff', 'ise', 'yres'] });
  assert.equal(messages.at(-2).results.every(({ correct }) => correct), true);
  assert.equal(messages.at(-1).players[0].score, 9);
});

// REQ-CI-01, REQ-PASSAGE-01, REQ-SETUP-01, REQ-SELECT-BANK-01
test('B1 and C1 can start both expanded modes and keep the bank private', () => {
  const { createGame } = require('../game/engine');
  for (const difficulty of ['B1', 'C1']) {
    for (const [mode, length] of [['race', 'sprint'], ['race', 'long-distance'], ['select', 'sprint']]) {
      let now = 0;
      const game = createGame({
        readTask: (file) => require('../tasks/' + file),
        identify: () => ({ hash: 'host' }), saveHost() {},
        now: () => now, setTimeout() {}, clearTimeout() {}
      });
      const messages = [];
      const ws = { readyState: 1, send: (data) => messages.push(JSON.parse(data)) };
      game.receive(ws, { type: 'join', name: 'Racer' });
      game.receive(ws, { type: 'start', mode: 'reading', difficulty });
      assert.equal(game.snapshot().phase, 'lobby');
      game.receive(ws, { type: 'start', mode, length, difficulty });
      assert.equal(messages.at(-1).difficulty, difficulty);
      assert.equal(messages.at(-1).phase, 'starting');
      now = 11000;
      game.tick();
      const first = messages.at(-2);
      assert.equal(first.type, mode === 'select' ? 'select-word' : 'passage');
      if (mode === 'race') {
        assert.equal(first.tokens.filter((token) => token.prefix !== undefined).length, length === 'sprint' ? 1 : 5);
        assert.ok(first.tokens.every((token) => !Object.hasOwn(token, 'answer')));
      } else {
        const bank = require('../tasks/' + difficulty.toLowerCase() + '/select.json');
        assert.ok([...bank.real, ...bank.invented].includes(first.word));
        assert.equal(Object.hasOwn(first, 'real'), false);
      }
    }
  }
});

// REQ-CI-01, REQ-PASSAGE-01, REQ-SCORE-02
test('B1 and C1 Long-distance draw each shorter round from its own ten tasks', (t) => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const { createGame } = require('../game/engine');
  for (const difficulty of ['B1', 'C1']) {
    const bank = points => require(`../tasks/${difficulty.toLowerCase()}/${points}-point.json`)['long-distance'];
    const texts = new Set(bank(5).map(text => text.replaceAll('|', '')));
    for (const points of [2, 3, 4]) {
      assert.equal(bank(points).length, 10);
      for (const passage of bank(points)) {
        assert.equal(passage.match(/[a-z]+\|[a-z]+/gi)?.length, points);
        const text = passage.replaceAll('|', '');
        assert.ok(!texts.has(text));
        texts.add(text);
      }
    }
    now = 0;
    const game = createGame({
      readTask: file => require('../tasks/' + file), identify: () => ({ hash: 'host' }),
      saveHost() {}, now: () => now, setTimeout() {}, clearTimeout() {}
    });
    let round;
    const ws = { readyState: 1, send(data) {
      const message = JSON.parse(data);
      if (message.type === 'passage') round = message;
    } };
    game.receive(ws, { type: 'join', name: 'Racer' });
    game.receive(ws, { type: 'start', mode: 'race', length: 'long-distance', difficulty });
    now = 11000;
    game.tick();
    for (const [index, points] of [5, 5, 4, 3, 2].entries()) {
      assert.equal(round.index, index);
      assert.equal(round.maxPoints, points);
      const source = bank(points).find(text => maskedSentence(text) === visiblePassage(round));
      assert.ok(source, difficulty + ' ' + points + '-point task');
      const answers = [...source.matchAll(/\|([a-z]+)/gi)].map(match => match[1]);
      if (index === 1) answers.fill('', 3);
      const raceId = round.raceId;
      game.receive(ws, { type: 'submit', raceId, index, answers });
      now += 60000;
      game.receive(ws, { type: 'next', raceId, index });
    }
    assert.equal(round.maxPoints, 1);
  }
});

// REQ-CI-01, REQ-PASSAGE-01, REQ-WORD-RETRY-01
test('all one-point banks pair each sentence with a new context and a meaning', () => {
  for (const level of ['b1', 'b2', 'c1', 'c2']) {
    const multi = require(`../tasks/${level}/5-point.json`)['long-distance'];
    assert.equal(new Set(multi.map((text) => text.replaceAll('|', ''))).size, 50);
    assert.ok(multi.every((text) => text.split('|').length === 6));
    const banks = require(`../tasks/${level}/1-point.json`);
    for (const length of ['sprint', 'long-distance']) {
      const bank = banks[length];
      assert.equal(new Set(bank.map(({ sentence }) => sentence.replaceAll('|', ''))).size, 50);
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
// REQ-REVIEW-01, REQ-WORD-RETRY-01, REQ-BOARD-01, REQ-CI-01, REQ-RACE-END-01, REQ-DEMO-01
test('Sprint schedules overlapping retries once, keeps reviews private, and scores duplicate submissions once', { timeout: 44000 }, async (t) => {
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
  assert.ok(initialCountdown.startsInMs > 10500 && initialCountdown.startsInMs <= 11000);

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
  assert.deepEqual(opponentCountdown.demo, initialCountdown.demo);

  let passage = await racer.receive('passage');
  assert.ok(performance.now() - startRequestedAt >= 10950, 'The first passage must wait for the demo and turn cue');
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
    const answer = b2SprintAnswer(passage);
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
  racer.send({ type: 'repeat-race', raceId: passage.raceId });
  const repeated = await racer.receive('state');
  assert.equal(repeated.phase, 'starting');
  assert.notEqual(repeated.raceId, initialCountdown.raceId);
  assert.equal(repeated.mode, 'race');
  assert.deepEqual(repeated.demo, repeatCue);
  assert.ok(repeated.startsInMs > 0 && repeated.startsInMs <= repeatCue.turnMs);
  assert.equal(repeated.lengthLabel, 'Sprint');
  assert.equal(repeated.difficulty, 'B2');
  assert.deepEqual(repeated.players, opponentCountdown.players);
  assert.deepEqual(await opponent.receive('state'), { ...repeated, playerId: opponentCountdown.playerId });
  const freshPassage = await racer.receive('passage');
  assert.equal(freshPassage.index, 0);
  assert.equal(freshPassage.raceId, repeated.raceId);
  assert.deepEqual(await opponent.receive('passage'), freshPassage);
  assert.equal((await racer.receive('state')).phase, 'running');
  await opponent.receive('state');
  racer.send({ type: 'end-race', raceId: repeated.raceId, confirmation: 'end race' });
  const lobby = await racer.receive('state');
  assert.equal(lobby.phase, 'lobby');
  assert.equal(Object.hasOwn(lobby, 'missedWords'), false);
});

// REQ-CI-01, REQ-PASSAGE-01, REQ-SCORE-02, REQ-REVIEW-01, REQ-RACE-END-01, REQ-WORD-RETRY-01
test('Long-distance uses every point bank and a correct retry can win the race', { timeout: 30000 }, async (t) => {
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

    const bank = require(`../tasks/c2/${points === 1 ? 1 : 5}-point.json`)['long-distance'];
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
      source = bank.map((text) => passageForPoints(text, points)).find((text) => maskedSentence(text) === visible);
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

// REQ-CI-01, REQ-SELECT-BANK-01, REQ-SELECT-PLAY-01, REQ-SELECT-RESULT-01, REQ-RACE-END-01, REQ-START-01, REQ-DEMO-01, REQ-VEHICLE-01
test('Select uses shared words and per-player deadlines, then ranks only by correct answers', { timeout: 36000 }, async (t) => {
  const address = await startServer(t);
  const host = await connectPlayer(t, address);
  const guest = await connectPlayer(t, address);
  host.send({ type: 'join', name: 'Host', vehicle: 'motorcycle', paint: 'yellow' });
  const { playerId: hostId } = await host.receive('state');
  guest.send({ type: 'join', name: 'Guest' });
  const { playerId: guestId } = await guest.receive('state');
  await host.receive('state');

  const together = async (phase) => {
    const state = await host.receive('state');
    assert.equal(state.phase, phase);
    assert.deepEqual(await guest.receive('state'), { ...state, playerId: guestId });
    return state;
  };
  const continueWord = (player, { raceId, index }) => player.send({ type: 'select-next', raceId, index });
  const answer = (player, { raceId, index }, real) => player.send({ type: 'select-answer', raceId, index, real });
  const checkResult = async (player, { raceId, index }, real, outcome) => {
    assert.deepEqual(await player.receive('select-result'), { type: 'select-result', raceId, index, real, outcome });
  };
  const b2 = require('../tasks/b2/select.json');
  const c2 = require('../tasks/c2/select.json');
  for (const { real, invented, meanings } of [require('../tasks/b1/select.json'), b2, require('../tasks/c1/select.json'), c2]) {
    assert.equal(new Set([...real, ...invented]).size, 50);
    assert.equal(real.length, 25);
    assert.equal(invented.length, 25);
    assert.ok(Array.isArray(real) && Array.isArray(invented), 'Both Select word lists must stay compatible with older running servers');
    assert.deepEqual(Object.keys(meanings).sort(), [...real].sort());
    assert.ok(Object.values(meanings).every((meaning) => typeof meaning === 'string' && meaning.trim()));
  }
  const verifyBank = ({ selectWords }, bank, total) => {
    assert.equal(new Set(selectWords.map(({ word }) => word)).size, total);
    assert.equal(selectWords.filter(({ real }) => real).length, total / 2);
    for (const { word, real, meaning } of selectWords) {
      if (real) {
        assert.ok(bank.real.includes(word));
        assert.equal(meaning, bank.meanings[word]);
      } else {
        assert.ok(bank.invented.includes(word));
        assert.equal(meaning, undefined);
      }
    }
  };

  host.send({ type: 'start', mode: 'select', length: 'sprint', difficulty: 'B2' });
  const starting = await together('starting');
  assert.equal(starting.mode, 'select');
  assert.ok(starting.startsInMs > 10500 && starting.startsInMs <= 11000);
  assert.deepEqual(starting.demo, selectIntro);
  for (const { word } of starting.demo.examples) {
    for (const bank of [b2, c2]) assert.ok(![...bank.real, ...bank.invented].includes(word));
  }
  assert.equal(starting.target, 10);
  const first = await host.receive('select-word');
  const firstShown = performance.now();
  assert.deepEqual(await guest.receive('select-word'), first);
  assert.equal(first.total, 10);
  assert.equal(first.timeMs, 5000);
  assert.equal(first.index, 0);
  assert.equal(Object.hasOwn(first, 'real'), false);
  assert.equal(Object.hasOwn(first, 'meaning'), false);
  const running = await together('running');
  assert.deepEqual(running.players, [{ id: hostId, name: 'Host' }, { id: guestId, name: 'Guest' }]);
  assert.equal(Object.hasOwn(running, 'selectWords'), false);

  const firstReal = b2.real.includes(first.word);
  continueWord(host, first);
  answer(host, { ...first, raceId: first.raceId - 1 }, !firstReal);
  answer(host, first, firstReal);
  answer(host, first, !firstReal);
  await checkResult(host, first, firstReal, 'correct');
  continueWord(host, first);
  let round = await host.receive('select-word');
  assert.equal(round.index, 1);
  const secondReal = b2.real.includes(round.word);
  answer(host, round, !secondReal);
  await checkResult(host, round, secondReal, 'incorrect');

  await checkResult(guest, first, firstReal, 'timeout');
  assert.ok(performance.now() - firstShown >= 4900);
  answer(guest, first, firstReal);
  continueWord(guest, first);
  assert.deepEqual(await guest.receive('select-word'), round);
  answer(guest, round, secondReal);
  await checkResult(guest, round, secondReal, 'correct');

  for (let index = 2; index < 10; index++) {
    continueWord(host, round);
    continueWord(guest, round);
    round = await host.receive('select-word');
    assert.deepEqual(await guest.receive('select-word'), round);
    assert.equal(round.index, index);
    for (const player of [host, guest]) {
      const real = b2.real.includes(round.word);
      answer(player, round, real);
      await checkResult(player, round, real, 'correct');
    }
  }
  continueWord(host, round);
  assert.equal((await host.receive('select-waiting')).raceId, first.raceId);
  continueWord(guest, round);
  const finished = await together('finished');
  verifyBank(finished, b2, 10);
  assert.deepEqual(finished.players.map(({ id, score, outcomes }) => [id, score, ...outcomes.slice(0, 2)]), [
    [hostId, 9, 'correct', 'incorrect'],
    [guestId, 9, 'timeout', 'correct']
  ]);
  assert.ok(finished.players.every(({ outcomes }) => outcomes.length === 10));

  host.send({ type: 'repeat-race', raceId: first.raceId });
  const repeated = await together('starting');
  assert.notEqual(repeated.raceId, first.raceId);
  assert.equal(repeated.mode, 'select');
  assert.equal(repeated.lengthLabel, 'Sprint');
  assert.equal(repeated.difficulty, 'B2');
  assert.equal(repeated.target, 10);
  assert.deepEqual(repeated.demo, repeatCue);
  assert.ok(repeated.startsInMs > 0 && repeated.startsInMs <= repeatCue.turnMs);
  assert.deepEqual(repeated.players, running.players);
  assert.equal(repeated.selectWords, undefined);
  const replayWord = await host.receive('select-word');
  assert.equal(replayWord.raceId, repeated.raceId);
  assert.equal(replayWord.index, 0);
  assert.equal(replayWord.timeMs, 5000);
  assert.deepEqual(await guest.receive('select-word'), replayWord);
  await together('running');
  host.send({ type: 'end-race', raceId: repeated.raceId, confirmation: 'end race' });
  assert.equal((await together('lobby')).mode, null);
  host.send({ type: 'start', mode: 'select', length: 'long-distance', difficulty: 'C2' });
  const longStart = await together('starting');
  assert.equal(longStart.target, 20);
  assert.deepEqual(longStart.demo, selectIntro);
  assert.equal(longStart.difficulty, 'C2');
  for (let index = 0; index < 20; index++) {
    round = await host.receive('select-word');
    assert.equal(round.index, index);
    assert.equal(round.total, 20);
    if (index === 0) {
      assert.deepEqual(await guest.receive('select-word'), round);
      await together('running');
      continueWord(host, { ...round, raceId: first.raceId });
    }
    const real = c2.real.includes(round.word);
    answer(host, round, real);
    await checkResult(host, round, real, 'correct');
    continueWord(host, round);
  }
  await host.receive('select-waiting');
  guest.socket.close();
  const longFinish = await host.receive('state');
  assert.equal(longFinish.phase, 'finished');
  verifyBank(longFinish, c2, 20);
  const hostVehicle = { vehicle: 'motorcycle', paint: 'yellow' };
  assert.deepEqual(longFinish.players, [{ id: hostId, name: 'Host', ...hostVehicle, score: 20, outcomes: Array(20).fill('correct') }]);
  host.send({ type: 'race-home', raceId: longFinish.raceId });
  const lobby = await host.receive('state');
  assert.equal(lobby.phase, 'lobby');
  assert.deepEqual(lobby.players, [{ id: hostId, name: 'Host', ...hostVehicle, score: 0 }]);
});

// REQ-CI-01, REQ-READING-TASK-01, REQ-READING-PLAY-01, REQ-READING-RESULT-01, REQ-RACE-END-01, REQ-START-01, REQ-DEMO-01
for (const [level, minutes] of [['B2', 7], ['C2', 8]]) {
  test(`Interactive Reading serves all six ${level} questions and shares only final scores`, { timeout: 12_000 }, async (t) => {
    const bank = require(`../tasks/${level.toLowerCase()}/interactive-reading.json`);
    const address = await startServer(t);
    const host = await connectPlayer(t, address);
    const guest = await connectPlayer(t, address);
    host.send({ type: 'join', name: 'Host' });
    const { playerId: hostId } = await host.receive('state');
    guest.send({ type: 'join', name: 'Guest' });
    const { playerId: guestId } = await guest.receive('state');
    await host.receive('state');

    const start = { type: 'start', mode: 'reading', difficulty: level };
    guest.send(start);
    await guest.flush();
    host.send({ ...start, length: 'sprint' });
    await host.flush();
    host.send(start);
    const starting = await host.receive('state');
    assert.deepEqual(await guest.receive('state'), { ...starting, playerId: guestId });
    assert.equal(starting.phase, 'starting');
    assert.ok(starting.startsInMs > 4500 && starting.startsInMs <= 5000);
    assert.equal(starting.demo, undefined);
    assert.equal(starting.lengthLabel, null);
    assert.equal(starting.readingMinutes, minutes);
    assert.equal(starting.target, bank.words.length + 5);

    const { raceId } = starting;
    const names = ['Complete the Sentences', 'Complete the Passage', 'Highlight the Answer',
      'Highlight the Answer', 'Identify the Idea', 'Title the Passage'];
    const correctWords = bank.words.map(({ answer }) => answer);
    const answers = [correctWords, [bank.bridge.answer], ...bank.highlights.map(({ answer }) => [answer]),
      [bank.idea.answer], [bank.title.answer]];
    let gap = 0;
    const firstParagraph = bank.opening.replaceAll('{}', () => correctWords[gap++]);
    const fullPassage = [firstParagraph, bank.bridge.answer, bank.ending].join('\n\n');
    const submit = (player, index, picks, id = raceId) =>
      player.send({ type: 'reading-answer', raceId: id, index, answers: picks });
    const highlight = (player, index, start, end) =>
      player.send({ type: 'reading-answer', raceId, index, selection: { start, end } });
    const advance = (player, index, id = raceId) => player.send({ type: 'reading-next', raceId: id, index });
    const expectFeedback = async (player, index, wrongAnswerIndex) => {
      assert.deepEqual(await player.receive('reading-result'), {
        type: 'reading-result', raceId, index,
        results: answers[index].map((answer, answerIndex) => ({ answer, correct: answerIndex !== wrongAnswerIndex }))
      });
    };
    let remaining = minutes * 60_000;

    for (let index = 0; index < names.length; index++) {
      const { timeMs, ...step } = await host.receive('reading-step');
      const { timeMs: guestRemaining, ...guestStep } = await guest.receive('reading-step');
      assert.deepEqual(guestStep, step);
      assert.equal(step.index, index);
      assert.equal(step.title, names[index]);
      assert.equal(step.total, names.length);
      assert.ok(!Object.hasOwn(step, 'answers'));
      assert.ok(timeMs <= remaining && timeMs > minutes * 60_000 - 10_000);
      if (index === 1) assert.ok(remaining - timeMs >= 40, 'Advancing preserves the passage deadline');
      assert.ok(Math.abs(guestRemaining - timeMs) < 1000);
      remaining = timeMs;

      if (index === 0) {
        assert.deepEqual(step.parts, bank.opening.split('{}'));
        assert.equal(step.passage, undefined);
        const running = await host.receive('state');
        assert.deepEqual(await guest.receive('state'), { ...running, playerId: guestId });
        assert.equal(running.phase, 'running');
        assert.deepEqual(running.players, [{ id: hostId, name: 'Host' }, { id: guestId, name: 'Guest' }]);
        assert.equal(running.readingReview, undefined);
        submit(host, index, answers[index], raceId - 1);
        submit(host, index, ['not a valid choice']);
        await delay(50);
      } else {
        assert.equal(step.passage, index === 1
          ? [firstParagraph, '[Missing sentence]', bank.ending].join('\n\n') : fullPassage);
      }

      advance(host, index);
      if (index === 2 || index === 3) {
        const answer = answers[index][0];
        const start = fullPassage.indexOf(answer);
        const end = start + answer.length;
        submit(host, index, [answer]);
        highlight(host, index, -1, end);
        highlight(host, index, start, fullPassage.length + 1);
        highlight(host, index, start, index === 2 ? end + 1 : end);
        highlight(host, index, start, end);
        highlight(guest, index, start, end);
      } else {
        submit(host, index, answers[index]);
        submit(host, index, answers[index]);
        const guestPicks = [...answers[index]];
        if (index < 2) guestPicks[0] = step.options[0].find((option) => option !== guestPicks[0]);
        submit(guest, index, guestPicks);
      }
      await expectFeedback(host, index);
      await expectFeedback(guest, index, index < 2 ? 0 : undefined);
      if (index === 0) advance(host, index, raceId - 1);
      advance(host, index);
      if (index === 5) assert.equal((await host.receive('reading-waiting')).timedOut, false);
      advance(guest, index);
    }

    const finished = await host.receive('state');
    const guestFinished = await guest.receive('state');
    assert.equal(finished.phase, 'finished');
    assert.deepEqual(finished.players, [
      { id: hostId, name: 'Host', vehicle: 'car', paint: 'pink', score: starting.target },
      { id: guestId, name: 'Guest', vehicle: 'car', paint: 'pink', score: starting.target - 2 }
    ]);
    assert.equal(finished.readingReview, undefined);
    assert.deepEqual(guestFinished, { ...finished, playerId: guestId });
    guest.send({ type: 'race-home', raceId });
    guest.send({ type: 'repeat-race', raceId });
    await guest.flush();
    host.send({ type: 'race-home', raceId: raceId - 1 });
    host.send({ type: 'repeat-race', raceId: raceId - 1 });
    await host.flush();

    if (level === 'C2') {
      host.send({ type: 'repeat-race', raceId });
      host.send({ type: 'repeat-race', raceId });
      const repeated = await host.receive('state');
      assert.equal(repeated.phase, 'starting');
      assert.equal(repeated.raceId, raceId + 1);
      assert.equal(repeated.mode, 'reading');
      assert.equal(repeated.difficulty, 'C2');
      assert.equal(repeated.lengthLabel, null);
      assert.equal(repeated.readingMinutes, minutes);
      assert.deepEqual(repeated.demo, repeatCue);
      assert.ok(repeated.startsInMs > 0 && repeated.startsInMs <= repeatCue.turnMs);
      assert.deepEqual(await guest.receive('state'), { ...repeated, playerId: guestId });
      host.send({ type: 'race-home', raceId: repeated.raceId });
      host.send({ type: 'end-race', raceId: repeated.raceId, confirmation: 'end race' });
    } else {
      host.send({ type: 'race-home', raceId });
    }
    const lobby = await host.receive('state');
    assert.equal(lobby.mode, null);
    assert.equal(lobby.phase, 'lobby');
  });
}

// REQ-CI-01, REQ-READING-PLAY-01, REQ-READING-RESULT-01
test('Interactive Reading ends when the shared question timer expires and keeps earned points', { timeout: 12_000 }, async (t) => {
  const address = await startServer(t, ['-e', `
    const reading = require('./game/interactive-reading');
    const loadTask = reading.loadReadingTask;
    reading.loadReadingTask = (folder) => ({ ...loadTask(folder), minutes: 0.02 });
    require('./game/server');
  `]);
  const player = await connectPlayer(t, address);
  player.send({ type: 'join', name: 'Racer' });
  await player.receive('state');
  player.send({ type: 'start', mode: 'reading', difficulty: 'B2' });
  await player.receive('state');
  const { raceId } = await player.receive('reading-step');
  await player.receive('state');

  const { words, bridge } = require('../tasks/b2/interactive-reading.json');
  player.send({ type: 'reading-answer', raceId, index: 0, answers: words.map(({ answer }) => answer) });
  const feedback = await player.receive('reading-result');
  assert.equal(feedback.index, 0);
  assert.ok(feedback.results.every(({ correct }) => correct));
  const finished = await player.receive('state');
  assert.equal(finished.phase, 'finished');
  assert.equal(finished.players[0].score, words.length);
  assert.equal(finished.readingReview, undefined);
  player.send({ type: 'reading-next', raceId, index: 0 });
  player.send({ type: 'reading-answer', raceId, index: 1, answers: [bridge.answer] });
  player.send({ type: 'end-race', raceId, confirmation: 'end race' });
  assert.equal((await player.receive('state')).phase, 'lobby');
});

// REQ-CI-01, REQ-LOBBY-HOST-01, REQ-SESSION-01
test('host ownership survives a server restart and an empty lobby', async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'race-restart-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'host');
  const original = await startServer(t, undefined, file);
  const host = await connectPlayer(t, original);
  host.send({ type: 'join', name: 'First' });
  const first = await host.receive('state');
  host.socket.close();
  await once(host.socket, 'close');
  assert.notEqual(readFileSync(file, 'utf8'), first.resumeKey);
  const automatic = { type: 'join', name: 'First', resumeKey: first.resumeKey, automatic: true };
  const refresh = await connectPlayer(t, original);
  refresh.send(automatic);
  assert.equal((await refresh.receive('state')).playerId, first.hostId);
  const address = await startServer(t, undefined, file);
  const stale = await connectPlayer(t, address);
  const closed = once(stale.socket, 'close');
  stale.send(automatic);
  assert.equal((await closed)[0], 4002);
  const guest = await connectPlayer(t, address);
  guest.send({ type: 'join', name: 'First' });
  const state = await guest.receive('state');
  assert.equal(state.players.length, 1);
  assert.notEqual(state.playerId, state.hostId);
  const back = await connectPlayer(t, address);
  back.send({ type: 'join', name: 'First', resumeKey: first.resumeKey });
  assert.equal((await back.receive('state')).playerId, state.hostId);
  const old = new Date(Date.now() - 301000);
  utimesSync(file, old, old);
  const expired = await startServer(t, undefined, file);
  const newHost = await connectPlayer(t, expired);
  newHost.send({ type: 'join', name: 'New host' });
  const cleanLobby = await newHost.receive('state');
  assert.equal(cleanLobby.playerId, cleanLobby.hostId);
  assert.deepEqual(cleanLobby.players.map(({ name }) => name), ['New host']);

});

// REQ-CI-01, REQ-SESSION-01, REQ-REVIEW-01, REQ-SELECT-PLAY-01, REQ-READING-PLAY-01
for (const mode of ['race', 'select', 'reading']) {
  test(`${mode} restores the same round and feedback after everyone leaves`, { timeout: 16000 }, async (t) => {
    const address = await startServer(t);
    const join = { type: 'join', name: 'Player', resumeKey: 'b'.repeat(64) };
    const reconnect = async (previous) => {
      if (previous) {
        previous.socket.close();
        await once(previous.socket, 'close');
      }
      const client = await connectPlayer(t, address);
      client.send(join);
      return client;
    };
    let player = await reconnect();
    const lobby = await player.receive('state');
    player.send({ type: 'start', mode, length: mode === 'reading' ? null : 'sprint', difficulty: 'B2' });
    const { raceId } = await player.receive('state');
    const type = { race: 'passage', select: 'select-word', reading: 'reading-step' }[mode];
    const first = await player.receive(type);
    await player.receive('state');
    await delay(50);
    player = await reconnect(player);
    const resumed = await player.receive(type);
    if (mode !== 'race') assert.ok(resumed.timeMs < first.timeMs);
    assert.deepEqual({ ...resumed, timeMs: first.timeMs }, { ...first, timeMs: first.timeMs });
    assert.equal((await player.receive('state')).playerId, lobby.playerId);
    const answers = mode === 'race' ? [b2SprintAnswer(first)]
      : require('../tasks/b2/interactive-reading.json').words.map(({ answer }) => answer);
    const submit = { type: mode === 'race' ? 'submit' : mode + '-answer', raceId, index: 0, answers, real: true };
    const result = mode === 'race' ? 'result' : mode + '-result';
    player.send(submit);
    const feedback = await player.receive(result);
    if (mode === 'race') await player.receive('state');
    player = await reconnect(player);
    assert.equal((await player.receive(type)).index, 0);
    const replay = await player.receive(result);
    assert.deepEqual(replay.results ?? replay.outcome, feedback.results ?? feedback.outcome);
    const state = await player.receive('state');
    if (mode === 'race') {
      assert.equal(state.players[0].score, 1);
      assert.deepEqual(replay.answers, answers);
    }
    if (mode === 'reading') assert.deepEqual(replay.response, answers);
    player.send(submit);
    player.send({ type: mode === 'race' ? 'next' : mode + '-next', raceId, index: 0 });
    assert.equal((await player.receive(type)).index, 1);
  });
}

// REQ-CI-01, REQ-LOBBY-HOST-01, REQ-SESSION-01, REQ-SELECT-PLAY-01
test('a guest resumes a timed word while the host stays online and only the newest tab can play', { timeout: 22000 }, async (t) => {
  const address = await startServer(t);
  const host = await connectPlayer(t, address);
  host.send({ type: 'join', name: 'Host' });
  const { playerId: hostId } = await host.receive('state');
  const guest = await connectPlayer(t, address);
  guest.send({ type: 'join', name: 'Guest' });
  const { playerId, resumeKey } = await guest.receive('state');
  await host.receive('state');
  host.send({ type: 'start', mode: 'select', length: 'sprint', difficulty: 'B2' });
  await host.receive('state');
  await guest.receive('state');
  const first = await guest.receive('select-word');
  await guest.receive('state');
  await host.receive('select-word');
  await host.receive('state');
  guest.send({ type: 'select-answer', raceId: first.raceId, index: 0, real: true });
  await guest.receive('select-result');
  guest.send({ type: 'select-next', raceId: first.raceId, index: 0 });
  const second = await guest.receive('select-word');
  guest.socket.close();
  assert.equal((await host.receive('state')).players.length, 1);
  const rejoin = async () => {
    const client = await connectPlayer(t, address);
    client.send({ type: 'join', name: 'Guest', resumeKey });
    const word = await client.receive('select-word');
    assert.equal(word.index, 1);
    assert.equal(word.word, second.word);
    const state = await client.receive('state');
    assert.equal(state.playerId, playerId);
    assert.equal(state.hostId, hostId);
    assert.equal((await host.receive('state')).players.length, 2);
    return client;
  };
  const oldTab = await rejoin();
  const closed = once(oldTab.socket, 'close');
  const newTab = await rejoin();
  assert.equal((await closed)[0], 4001);
  assert.equal((await newTab.receive('select-result')).outcome, 'timeout');
  newTab.send({ type: 'select-next', raceId: first.raceId, index: 1 });
  assert.equal((await newTab.receive('select-word')).index, 2);
});

// REQ-CI-01, REQ-SELECT-DEMO-01, REQ-SELECT-PLAY-01
test('Select demonstrates both choices and Continue before enabling a timed word', () => {
  for (const reduced of [false, true]) {
    const elements = demoElements();
    for (const id of ['selectExercise', 'selectYes', 'selectNo', 'selectFeedback', 'selectContinue', 'selectQuestion']) {
      elements[id] = demoElement(id);
    }
    elements.selectExercise.hidden = true;
    let now = 0, tick;
    const { handle } = loadGameView(elements, {
      document: { createElement: demoElement }, performance: { now: () => now },
      matchMedia: () => ({ matches: !reduced }),
      setInterval(callback) { tick = callback; }, clearInterval() { tick = undefined; }
    });
    const starting = { type: 'state', mode: 'select', phase: 'starting', startsInMs: 11000,
      demo: selectIntro, raceId: 7, target: 10, lengthLabel: 'Sprint', difficulty: 'B2' };
    handle(starting);
    assert.equal(elements.raceCountdown.textContent, '00:09');
    assert.equal(elements.raceBriefingTitle.textContent, 'How to play');
    assert.match(elements.selectDemoRules.textContent, /10 words.*5 seconds per word.*Continue/s);
    assert.equal(elements.raceBoard.hidden, true);
    assert.equal(elements.selectExercise.inert, true);
    assert.equal(elements.selectExercise.hidden, reduced);
    assert.equal(elements.demoSummary.classList.contains('visually-hidden'), !reduced);
    assert.match(elements.demoSummary.children[0].textContent, /Yes.*garden/);
    assert.match(elements.demoSummary.children[1].textContent, /No.*plimble/);
    if (!reduced) {
      assert.equal(elements.selectWord.textContent, 'garden');
      assert.equal(elements.selectProgress.hidden, true);
      assert.equal(elements.selectTimer.textContent, '5 s');
      now = 1850; tick();
      assert.ok(elements.selectYes.classList.contains('demo-pressed'));
      elements.selectYes.onclick();
      now = 3900; tick();
      assert.match(elements.selectFeedback.textContent, /Correct.*real/);
      assert.ok(elements.selectContinue.classList.contains('demo-pressed'));
      assert.ok(!elements.selectContinue.focused);
      elements.selectContinue.onclick();
      now = 5850; tick();
      assert.ok(elements.selectNo.classList.contains('demo-pressed'));
      elements.selectNo.onclick();
      now = 7000;
      handle({ ...starting, startsInMs: 4000 });
      assert.equal(elements.selectWord.textContent, 'plimble');
      assert.match(elements.selectFeedback.textContent, /Correct.*invented/);
      assert.ok(elements.selectNo.classList.contains('demo-choice'));
      assert.ok(!elements.selectYes.classList.contains('demo-choice'));
    }
    now = 9000; tick();
    assert.equal(elements.yourTurn.hidden, false);
    assert.equal(elements.selectExercise.hidden, true);
    assert.equal(elements.selectDemoRules.hidden, true);
    assert.equal(elements.selectExercise.inert, false);
    assert.ok(!elements.selectNo.classList.contains('demo-choice'));
    handle({ type: 'select-word', raceId: 7, index: 0, total: 10, word: 'adequate', timeMs: 5000 });
    assert.equal(elements.yourTurn.hidden, true);
    assert.equal(elements.selectProgress.textContent, 'Word 1 of 10');
    assert.equal(elements.selectProgress.hidden, false);
    assert.equal(elements.selectTimer.textContent, '5 s');
    assert.equal(elements.selectYes.disabled, false);
    assert.equal(elements.selectQuestion.focused, true);
  }
});
