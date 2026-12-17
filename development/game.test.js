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

// REQ-HOST-01, REQ-UI-PREVIEW-01, REQ-CI-01
async function startServer(t, args = ['game/server.js']) {
  const server = spawn(process.execPath, args, {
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
  // Run the served script with just the DOM methods needed by the tested controls.
  const stubBoard = elements.board?.insertBefore ? '' : 'renderRaceBoard = () => {};';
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
  loadGameView(elements, {
    Math: Object.assign(Object.create(Math), { random: () => 0 }),
    FormData: Map,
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
  assert.equal(elements.vehicleName.textContent, 'Motorcycle');
  assert.equal(preview['aria-label'], 'Motorcycle. Switch vehicle to car');
  preview.onclick({ currentTarget: preview });
  assert.deepEqual(preview.dataset, { vehicle: 'car', paint: 'mint' });
  assert.equal(elements.vehicleName.textContent, 'Car');
  preview.onclick({ currentTarget: preview });
  elements.login.onsubmit(submit);
  connection.onopen();
  assert.deepEqual(joinMessage, { type: 'join', name: 'Busy Racer', vehicle: 'motorcycle', paint: 'mint' });
  connection.close();
  assert.equal(elements.joinFields.disabled, false);
  assert.equal(elements.joinStatus.textContent, 'Connection lost. Can’t join the lobby.');
  assert.equal(elements.nameError.textContent, '');

  elements.login.onsubmit(submit);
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

// REQ-CI-01, REQ-START-01, REQ-DEMO-01
const introduction = {
  durationMs: 9000,
  turnMs: 2000,
  examples: [
    { tokens: [{ word: 'She zipped up her' }, { prefix: 'co', len: 2, answer: 'at', after: '.' }], typed: 'at' },
    { tokens: [{ word: 'He borrowed a' }, { prefix: 'bo', len: 2, answer: 'ok', after: '' },
      { word: 'from the library.' }], typed: 'ik' }
  ]
};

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

// REQ-CI-01, REQ-START-01, REQ-DEMO-01, REQ-SCORE-01, REQ-SCORE-02, REQ-REVIEW-01, REQ-ENTRY-01
test('both race lengths demonstrate two submissions before handing the first live input to the player', () => {
  for (const { lengthLabel, target } of [
    { lengthLabel: 'Sprint', target: 5 },
    { lengthLabel: 'Long-distance', target: 20 }
  ]) {
    let now = 0;
    let tick, keydown;
    const elements = demoElements();
    const { handle, useSocket } = loadGameView(elements, {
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
    useSocket({ send: (payload) => sent.push(JSON.parse(payload)) });
    const starting = { type: 'state', phase: 'starting', mode: 'race', raceId: 7, lengthLabel,
      difficulty: 'B2', target, startsInMs: 11000, demo: introduction };
    const seek = (ms) => { now = ms; tick(); };
    const boxes = () => elements.passage.children.find((child) => child.tag === 'span').children
      .filter((child) => child.tag === 'input');
    const typed = () => boxes().map((input) => input.value).join('');
    handle(starting);
    assert.ok(!elements.raceBriefing.classList.contains('hidden'));
    assert.equal(elements.raceBriefingTitle.textContent, 'How to play');
    assert.equal(elements.raceBriefingRules.textContent, '');
    assert.equal(elements.banner.textContent, `Read and Complete · ${lengthLabel} · B2 – First to ${target} points wins!`);
    assert.equal(elements.raceCountdown.textContent, '00:09');
    assert.equal(elements.exercise.inert, true);
    assert.equal(elements.yourTurn.hidden, true);
    assert.ok(elements.demoCursor.classList.contains('visible'));
    assert.equal(elements.progress.textContent, 'Example 1 of 2');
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
    assert.equal(elements.progress.textContent, 'Example 2 of 2');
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
    assert.equal(elements.progress.textContent, 'Round 1');
    assert.equal(elements.review.children.length, 0);
    assert.equal(boxes()[0].focused, true);
    assert.equal(typed(), '');
    boxes()[0].value = 'c';
    boxes()[1].value = 'e';
    elements.submitBtn.onclick();
    assert.deepEqual(sent, [{ type: 'submit', raceId: 7, index: 0, answers: ['ce'] }]);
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
      assert.equal(elements.progress.textContent, 'Example 2 of 2');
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
  renderState({ ...running, phase: 'starting', mode: 'race', raceId: 2, playerId: 1, startsInMs: 11000, demo: introduction });
  assert.equal(elements.endRace.hidden, false);
  assert.equal(elements.finalRaceActions.hidden, true);
  assert.equal(elements.wordReview.hidden, true);
  assert.equal(elements.finalRaceError.hidden, true);
  assert.equal(elements.raceCountdown.textContent, '00:09');
  renderState({ ...finished, playerId: 1, raceId: 2 });
  elements.raceHome.onclick();
  assert.deepEqual(sent.at(-1), { type: 'race-home', raceId: 2 });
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
    'setup', 'raceLengthStep', 'difficultyStep', 'lengthHeading', 'difficultyHeading', 'raceMode', 'selectMode',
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
  elements.readingMode.onclick();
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
  handle({ ...state, phase: 'starting', startsInMs: 5000 });
  assert.equal(elements.raceBoard.hidden, true);
  assert.equal(elements.raceBriefingTitle.textContent, 'Select · Sprint · B2');
  assert.match(elements.raceBriefingRules.textContent, /10 words.*5 seconds per word.*Continue/);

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
  racer.send({ type: 'repeat-race', raceId: passage.raceId });
  const repeated = await racer.receive('state');
  assert.equal(repeated.phase, 'starting');
  assert.notEqual(repeated.raceId, initialCountdown.raceId);
  assert.equal(repeated.mode, 'race');
  assert.deepEqual(repeated.demo, initialCountdown.demo);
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

// REQ-CI-01, REQ-SELECT-BANK-01, REQ-SELECT-PLAY-01, REQ-SELECT-RESULT-01, REQ-RACE-END-01, REQ-START-01, REQ-DEMO-01, REQ-VEHICLE-01
test('Select uses shared words and per-player deadlines, then ranks only by correct answers', { timeout: 25000 }, async (t) => {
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
  for (const { real, invented, meanings } of [b2, c2]) {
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
  assert.ok(starting.startsInMs > 4500 && starting.startsInMs <= 5000);
  assert.equal(starting.demo, undefined);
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
  assert.deepEqual(repeated.players, running.players);
  assert.equal(repeated.selectWords, undefined);
  host.send({ type: 'end-race', raceId: repeated.raceId, confirmation: 'end race' });
  assert.equal((await together('lobby')).mode, null);
  host.send({ type: 'start', mode: 'select', length: 'long-distance', difficulty: 'C2' });
  const longStart = await together('starting');
  assert.equal(longStart.target, 20);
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
