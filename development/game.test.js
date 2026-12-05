const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { on, once } = require('node:events');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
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

// REQ-HOST-01, REQ-SESSION-01
async function connectPlayer(t, address) {
  const socket = new WebSocket(address.replace(/^http:/, 'ws:'));
  const messages = on(socket, 'message', { signal: AbortSignal.timeout(15000) });
  t.after(async () => {
    socket.terminate();
    await messages.return();
  });
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) });

  return {
    send(message) {
      socket.send(JSON.stringify(message));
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
    assert.match(joined.name, /^[a-z]+ [a-z]+$/);
    assert.ok(joined.name.length <= 20);
  }
});

// REQ-SESSION-01, REQ-SETUP-01, REQ-START-01, REQ-PASSAGE-01,
// REQ-PASSAGE-02, REQ-SCORE-01, REQ-REVIEW-01, REQ-BOARD-01
test('two players share a Sprint and duplicate submissions score once', { timeout: 15000 }, async (t) => {
  const address = await startServer(t);
  const racer = await connectPlayer(t, address);
  const opponent = await connectPlayer(t, address);

  racer.send({ type: 'join', name: 'Racer' });
  const joined = await racer.receive('state');
  assert.equal(joined.phase, 'lobby');

  opponent.send({ type: 'join', name: 'Opponent' });
  const lobby = await racer.receive('state');
  assert.deepEqual(lobby.players.map(({ name }) => name), ['Racer', 'Opponent']);
  const opponentLobby = await opponent.receive('state');
  assert.deepEqual(opponentLobby.players, lobby.players);

  racer.send({ type: 'start', mode: 'race', length: 'sprint', difficulty: 'B2' });
  for (const player of [racer, opponent]) {
    const starting = await player.receive('state');
    assert.equal(starting.phase, 'starting');
    assert.equal(starting.lengthLabel, 'Sprint');
    assert.equal(starting.difficulty, 'B2');
  }

  let passage = await racer.receive('passage');
  assert.deepEqual(await opponent.receive('passage'), passage);
  for (const player of [racer, opponent]) {
    assert.equal((await player.receive('state')).phase, 'running');
  }

  const prefixes = new Set();
  for (let index = 0; index < 5; index++) {
    assert.equal(passage.index, index);
    assert.equal(passage.total, 5);
    assert.equal(passage.maxPoints, 1);
    const gaps = passage.tokens.filter((token) => Object.hasOwn(token, 'prefix'));
    assert.equal(gaps.length, 1);
    const [gap] = gaps;
    assert.equal(Object.hasOwn(gap, 'answer'), false);
    const answer = b2SprintAnswers[gap.prefix];
    assert.ok(answer, `Missing test answer for B2 Sprint prefix "${gap.prefix}"`);
    assert.equal(gap.len, answer.length);
    prefixes.add(gap.prefix);

    const submission = { type: 'submit', index, answers: [answer.toUpperCase()] };
    racer.send(submission);
    if (index === 0) racer.send(submission);

    if (index < 4) {
      const result = await racer.receive('result');
      assert.deepEqual(result.results, [{ answer, correct: true }]);
      assert.equal(result.reviewMs, 0);
    }

    const standings = await racer.receive('state');
    const opponentStandings = await opponent.receive('state');
    assert.deepEqual(opponentStandings.players, standings.players);
    assert.equal(opponentStandings.phase, standings.phase);
    assert.equal(standings.players[0].id, joined.playerId);
    assert.deepEqual(standings.players.map(({ score }) => score), [index + 1, 0]);

    if (index < 4) {
      assert.equal(standings.phase, 'running');
      racer.send({ type: 'next', index });
      passage = await racer.receive('passage');
    } else {
      assert.equal(standings.phase, 'finished');
    }
  }
  assert.equal(prefixes.size, 5);
});

// REQ-CI-01, REQ-PASSAGE-01, REQ-SCORE-02, REQ-REVIEW-01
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
    assert.equal(round.total, null);
    assert.equal(round.maxPoints, points);
    assert.equal(round.finalTask, points === 1);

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
    player.send({ type: 'submit', index, answers });
    if (index === pointValues.length - 1) {
      const state = await player.receive('state');
      assert.equal(state.phase, 'finished');
      assert.equal(state.players[0].score, 20);
    } else {
      const result = await player.receive('result');
      await player.receive('state');
      if (result.reviewMs) await delay(result.reviewMs);
      player.send({ type: 'next', index });
    }
  }
});
