// REQ-LISTEN-01, REQ-CI-01
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { setImmediate: settlePlayback } = require('node:timers/promises');
const { runInNewContext } = require('node:vm');
const { createGame } = require('../game/engine');
const bank = require('../tasks/listen.json');

// REQ-LISTEN-01, REQ-CI-01
function listeningGame() {
  let now = 0;
  const game = createGame({
    readTask: (file) => require('../tasks/' + file),
    identify: (key) => ({ hash: key ?? 'host' }), saveHost() {},
    now: () => now, setTimeout() {}, clearTimeout() {}
  });
  const connect = (key = 'host') => {
    const messages = [];
    const ws = { readyState: 1, send(raw) { messages.push(JSON.parse(raw)); }, close() {} };
    game.receive(ws, { type: 'join', name: key, resumeKey: key });
    return { ws, messages, last: (type) => messages.filter((m) => m.type === type).at(-1) };
  };
  const host = connect();
  game.receive(host.ws, { type: 'start', mode: 'listen' });
  const raceId = game.snapshot().raceId;
  now = 5000;
  game.tick();
  return { game, host, connect, raceId,
    advance(ms) { now += ms; game.tick(); },
    send(client, type, index, fields = {}) { game.receive(client.ws, { type, raceId, index, ...fields }); }
  };
}

// REQ-LISTEN-01, REQ-CI-01, REQ-SESSION-01, REQ-RACE-END-01
test('listening preserves its minute and two replays, grades exactly once, and finishes all 15 tasks', () => {
  const f = listeningGame();
  const { host, game, raceId } = f;
  const tasks = game.snapshot().listenTasks;
  assert.deepEqual([...tasks].sort((a, b) => a.audio.localeCompare(b.audio)),
    [...bank.tasks].sort((a, b) => a.audio.localeCompare(b.audio)));
  assert.equal(bank.tasks.length, 15);
  for (const { audio } of bank.tasks) {
    const bytes = readFileSync(join(__dirname, '..', audio));
    assert.ok(bytes.length > 1000);
    assert.ok(bytes.subarray(0, 3).toString() === 'ID3' || bytes[0] === 0xff);
  }
  assert.equal(host.last('listen-task').sentence, undefined);
  assert.equal(host.last('listen-task').feedback, null);
  assert.equal(host.last('listen-task').plays, 0);
  f.advance(10000); // Blocked autoplay does not spend the answer minute.
  assert.equal(host.ws.player.listen.deadline, null);
  f.send(host, 'listen-answer', 0, { answer: tasks[0].sentence });
  assert.equal(host.ws.player.score, 0);
  f.send(host, 'listen-start', 0);
  f.send(host, 'listen-replay', 0);
  f.send(host, 'listen-replay', 0);
  f.send(host, 'listen-replay', 0);
  assert.equal(host.ws.player.listen.plays, 3);
  assert.equal(host.messages.filter((m) => m.type === 'listen-playback').length, 2);
  f.advance(17000);
  game.disconnect(host.ws);
  const resumed = f.connect();
  assert.equal(resumed.last('listen-task').plays, 3);
  assert.equal(resumed.last('listen-task').timeMs, 43000);
  f.send(resumed, 'listen-start', 0);
  assert.equal(resumed.ws.player.listen.deadline, 75000);
  f.send(resumed, 'listen-answer', 0, { answer: tasks[0].sentence });
  f.send(resumed, 'listen-answer', 0, { answer: tasks[0].sentence });
  assert.equal(resumed.ws.player.score, 1);
  assert.equal(resumed.messages.filter((m) => m.type === 'listen-result').length, 1);
  assert.equal(resumed.last('listen-result').outcome, 'correct');
  const guest = f.connect('guest');
  f.send(resumed, 'listen-next', 0);
  f.send(resumed, 'listen-answer', 0, { answer: tasks[0].sentence }); // Stale index.
  assert.equal(resumed.ws.player.passage, 1);
  f.send(resumed, 'listen-start', 1);
  f.send(resumed, 'listen-answer', 1, { answer: tasks[1].sentence.toLowerCase() });
  assert.equal(resumed.last('listen-result').outcome, 'incorrect');
  assert.equal(resumed.ws.player.score, 1);
  f.send(resumed, 'listen-next', 1);
  f.send(resumed, 'listen-start', 2);
  f.advance(60000);
  assert.equal(resumed.last('listen-result').outcome, 'timeout');
  assert.equal(resumed.last('listen-result').sentence, tasks[2].sentence);
  f.send(resumed, 'listen-next', 2);
  for (let index = 3; index < tasks.length; index++) {
    f.send(resumed, "listen-start", index);
    f.send(resumed, "listen-answer", index, { answer: tasks[index].sentence });
    f.send(resumed, "listen-next", index);
  }
  assert.equal(resumed.ws.player.score, 13);
  assert.equal(resumed.last('listen-waiting').raceId, raceId);
  game.disconnect(guest.ws);
  assert.equal(game.snapshot().phase, 'finished');
  game.receive(resumed.ws, { type: 'repeat-race', raceId });
  assert.equal(game.snapshot().phase, 'starting');
  assert.equal(resumed.last('state').startsInMs, 2000);
  f.advance(2000);
  assert.equal(resumed.ws.player.listen.plays, 0);
  assert.equal(resumed.ws.player.score, 0);
  game.receive(resumed.ws, { type: 'listen-start', raceId, index: 0 }); // Old race.
  assert.equal(resumed.ws.player.listen.plays, 0);
  game.receive(resumed.ws, { type: 'end-race', raceId: game.snapshot().raceId, confirmation: 'end race' });
  assert.equal(game.snapshot().phase, 'lobby');
});

// REQ-LISTEN-01, REQ-CI-01
test('listening accepts surrounding whitespace with or without the final period', () => {
  for (const withPeriod of [true, false]) {
    const f = listeningGame();
    const sentence = f.game.snapshot().listenTasks[0].sentence;
    const answer = withPeriod ? sentence : sentence.slice(0, -1);
    f.send(f.host, 'listen-start', 0);
    f.send(f.host, 'listen-answer', 0, { answer: ' ' + answer + ' ' });
    assert.equal(f.host.last('listen-result').outcome, 'correct');
    assert.equal(f.host.ws.player.score, 1);
  }
});

// REQ-LISTEN-01, REQ-CI-01
test('listening rejects other punctuation and spacing differences without partial points', () => {
  for (const mistake of [
    sentence => sentence.slice(0, -1) + '!',
    sentence => sentence + '.',
    sentence => sentence.replace(' ', '  '),
    sentence => sentence.replace(/^\w+/, 'Wrong')
  ]) {
    const f = listeningGame();
    const answer = mistake(f.game.snapshot().listenTasks[0].sentence);
    f.send(f.host, 'listen-start', 0);
    f.send(f.host, 'listen-answer', 0, { answer });
    assert.equal(f.host.last('listen-result').outcome, 'incorrect');
    assert.equal(f.host.ws.player.score, 0);
  }
});

// REQ-LISTEN-01, REQ-CI-01
function listeningView({ blocked = false } = {}) {
  const elements = {};
  const node = () => ({ value: '', hidden: false, disabled: false, children: [],
    get textContent() { return this.children.length ? this.children.map(child => typeof child === 'string' ? child : child.textContent).join('') : this.text ?? ''; },
    set textContent(value) { this.children = []; this.text = value; },
    append(...children) { this.children.push(...children); },
    classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
    setAttribute(name, value) { this[name] = value; }, focus() { this.focused = true; },
    reset() {}, replaceChildren(...children) { this.children = children; this.text = ''; }, removeAttribute() {} });
  const $ = (id) => elements[id] ??= node();
  // REQ-VEHICLE-01
  $('vehiclePreview').dataset = {};
  $('vehiclePaint').elements = [{ value: 'pink', getAttribute: () => 'Blush pink' }];
  const sent = [], audios = [], intervals = new Map();
  let time = 0, intervalId = 0;
  const script = readFileSync(join(__dirname, '../game/index.html'), 'utf8').match(/<script>([\s\S]+?)<\/script>/)[1];
  const view = runInNewContext(script + '\n({ handle, useSocket(socket) { ws = socket; } });', {
    document: { getElementById: $, createElement: node, addEventListener() {} },
    performance: { now: () => time }, WebSocket: { OPEN: 1 },
    clearInterval(id) { intervals.delete(id); },
    setInterval(fn) { intervals.set(++intervalId, fn); return intervalId; },
    Audio: class {
      constructor(src) { this.src = src; this.count = 0; audios.push(this); }
      play() { this.count++; return blocked ? Promise.reject(new Error('Autoplay blocked')) : Promise.resolve(); }
      pause() { this.paused = true; }
    }
  });
  view.useSocket({ readyState: 1, send(raw) { sent.push(JSON.parse(raw)); } });
  return { ...view, $, sent, audios, unblock() { blocked = false; },
    advance(ms) { time += ms; for (const fn of [...intervals.values()]) fn(); } };
}

// REQ-LISTEN-01, REQ-CI-01
test('Enter submits the listening draft once', () => {
  const v = listeningView();
  v.handle({ type: 'listen-task', raceId: 1, index: 0, total: 3,
    audio: bank.tasks[0].audio, plays: 1, timeMs: 60000, feedback: null });
  const input = v.$('listenAnswer');
  const form = v.$('listenForm');
  form.requestSubmit = () => form.onsubmit({ preventDefault() {} });
  input.value = 'The library will close early tomorrow   ';
  input.onkeydown({ key: 'Enter', isComposing: true });
  assert.equal(v.sent.length, 0);
  input.onkeydown({ key: 'Enter', preventDefault() {} });
  input.onkeydown({ key: 'Enter', preventDefault() {} });
  assert.equal(v.sent.length, 1);
  assert.equal(v.sent[0].type, 'listen-answer');
  assert.equal(v.sent[0].answer, 'The library will close early tomorrow');
});

// REQ-LISTEN-01, REQ-CI-01
test('listening UI handles blocked autoplay, two replays, polling timeout feedback, and reconnects', async () => {
  const v = listeningView({ blocked: true });
  const task = { type: 'listen-task', raceId: 1, index: 0, total: 3,
    audio: bank.tasks[0].audio, plays: 0, timeMs: null, feedback: null };
  v.handle(task);
  await settlePlayback();
  assert.equal(v.audios[0].count, 1);
  assert.equal(v.sent.length, 0);
  assert.equal(v.$('listenTimer').textContent, '1:00');
  assert.equal(v.$('listenPlay').disabled, false);
  v.unblock();
  await v.$('listenPlay').onclick();
  assert.equal(v.sent.at(-1).type, 'listen-start');
  v.handle({ type: 'listen-started', raceId: 1, index: 0, plays: 1, timeMs: 60000 });
  v.audios[0].onended();
  assert.equal(v.$('listenPlay').disabled, false);
  for (const plays of [2, 3]) {
    v.$('listenPlay').onclick();
    assert.equal(v.sent.at(-1).type, 'listen-replay');
    v.handle({ type: 'listen-playback', raceId: 1, index: 0, plays });
    await settlePlayback();
    v.audios[0].onended();
  }
  assert.equal(v.audios[0].count, 4); // One blocked attempt plus three successful plays.
  assert.equal(v.$('listenPlay').disabled, true);
  v.$('listenAnswer').value = 'My draft';
  v.advance(60000);
  assert.equal(v.$('listenSubmit').disabled, true);
  v.handle({ ...task, plays: 3, feedback: { outcome: 'timeout', sentence: bank.tasks[0].sentence } });
  assert.equal(v.$('listenFeedback').children[0].textContent, 'Corrected text');
  assert.ok(v.$('listenFeedback').textContent.includes(bank.tasks[0].sentence));
  assert.equal(v.$('listenAnswer').value, 'My draft');
  assert.equal(v.$('listenAnswerReview').textContent, 'My draft');
  assert.equal(v.$('listenContinue').disabled, false);
  const resumed = listeningView();
  resumed.handle({ ...task, plays: 3, timeMs: 12000, feedback: null });
  assert.equal(resumed.audios[0].count, 0);
  assert.equal(resumed.$('listenPlay').disabled, true);
  assert.equal(resumed.$('listenTimer').textContent, '0:12');
});

// REQ-SETUP-01, REQ-CI-01
test('the mode arrow pages from the original three to listening alone and back', () => {
  const v = listeningView();
  const ids = ['raceMode', 'selectMode', 'readingMode', 'listenMode'];
  const picker = v.$('modeChoices');
  picker.children = ids.map(v.$);
  picker.style = { setProperty(key, value) { this[key] = value; } };
  const visible = () => ids.filter(id => !v.$(id).hidden);
  v.$('listenMode').hidden = true;
  v.$('raceMode').onclick();
  assert.deepEqual(visible(), ids.slice(0, 3));
  v.$('nextMode').onclick();
  assert.deepEqual(visible(), ['listenMode']);
  assert.equal(picker.style['--segments'], 1);
  assert.equal(v.$('raceMode')['aria-expanded'], 'true');
  v.$('listenMode').onclick();
  assert.equal(v.$('startRace').hidden, false);
  v.$('nextMode').onclick();
  assert.deepEqual(visible(), ids.slice(0, 3));
  assert.equal(picker.style['--segments'], 3);
  assert.equal(v.$('listenMode')['aria-expanded'], 'true');
});

// REQ-LISTEN-01, REQ-CI-01
test('listening accepts each sentence with or without its final period', () => {
  for (const withPeriod of [true, false]) {
    const f = listeningGame();
    for (const [index, task] of f.game.snapshot().listenTasks.entries()) {
      f.send(f.host, 'listen-start', index);
      f.send(f.host, 'listen-answer', index, { answer: withPeriod ? task.sentence : task.sentence.slice(0, -1) });
      assert.equal(f.host.last('listen-result').outcome, 'correct');
      assert.equal(f.host.ws.player.score, index + 1);
      f.send(f.host, 'listen-next', index);
    }
  }
});

// REQ-LISTEN-01, REQ-REVIEW-01, REQ-CI-01
test('listening feedback uses the shared green checkmark and highlighted corrected text', () => {
  const task = { type: 'listen-task', raceId: 1, index: 0, total: 3,
    audio: bank.tasks[0].audio, plays: 1, timeMs: 60000, feedback: null };
  for (const outcome of ['correct', 'incorrect']) {
    const v = listeningView();
    v.handle({ ...task });
    v.handle({ type: 'listen-result', raceId: 1, index: 0, outcome,
      sentence: bank.tasks[0].sentence, answer: 'The libraries will close early tomorrow.' });
    const feedback = v.$('listenFeedback');
    assert.equal(v.$('listenSubmit').hidden, true);
    if (outcome === 'correct') {
      assert.equal(v.$('listenAnswerReview').hidden, true);
      assert.equal(feedback.children.length, 1);
      assert.equal(feedback.children[0].className, 'perfect');
      assert.equal(feedback.textContent, '✓');
      assert.equal(feedback.children[0]['aria-label'], 'All answers correct');
    } else {
      const review = v.$('listenAnswerReview');
      assert.equal(v.$('listenAnswer').hidden, true);
      assert.equal(review.hidden, false);
      assert.equal(review.textContent, 'The libraries will close early tomorrow.');
      assert.deepEqual(review.children.filter(child => typeof child !== 'string').map(child => child.textContent), ['libraries']);
      assert.equal(feedback.children[0].textContent, 'Corrected text');
      const correction = feedback.children[1];
      assert.equal(correction.className, 'text');
      assert.equal(correction.textContent, bank.tasks[0].sentence);
      assert.deepEqual(correction.children.filter(child => typeof child !== 'string').map(child => child.textContent), ['library']);
    }
  }
});

// REQ-LISTEN-01, REQ-SESSION-01, REQ-CI-01
test('listening review preserves the submitted text, flags omissions and clears marks on advance', () => {
  const task = { type: 'listen-task', raceId: 1, index: 0, total: 3,
    audio: bank.tasks[0].audio, plays: 1, timeMs: null };
  for (const [answer, marked] of [
    ['The library will close tomorrow.', ['']],
    ['The library will close very early tomorrow.', [' ', 'very']],
    ['The library will close early tomorow', ['tomorow']],
    ['The library will close early tomorrow!', ['!']],
    ['The  library will close early tomorrow', [' ']]
  ]) {
    const v = listeningView();
    v.handle({ ...task, feedback: { outcome: 'incorrect', sentence: bank.tasks[0].sentence, answer } });
    const review = v.$('listenAnswerReview');
    assert.equal(review.textContent, answer);
    const marks = review.children.filter(child => typeof child !== 'string');
    assert.deepEqual(marks.map(mark => mark.textContent), marked);
    if (marked[0] === '') assert.equal(marks[0]['aria-label'], 'Missing text');
    v.handle({ ...task, index: 1, audio: bank.tasks[1].audio, timeMs: 60000 });
    assert.equal(review.hidden, true);
    assert.equal(v.$('listenAnswer').hidden, false);
    assert.equal(v.$('listenAnswer').value, '');
  }
});
