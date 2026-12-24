// REQ-SITES-01, REQ-CI-01
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, renameSync, rmSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

// REQ-SITES-01, REQ-CI-01, REQ-LOBBY-HOST-01, REQ-SESSION-01, REQ-SELECT-PLAY-01, REQ-START-01, REQ-RACE-END-01
test('Sites builds independently and preserves one host and timed progress across requests', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'race-site-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(process.execPath, [join(__dirname, '../sites/race-to-c2/build.mjs'), '--stage', dir]);
  execFileSync(process.execPath, [join(dir, 'build.mjs')]);
  const entry = join(dir, 'dist/server/index');
  renameSync(entry + '.js', entry + '.mjs');
  const { default: worker } = await import(pathToFileURL(entry + '.mjs'));

  // REQ-CI-01, REQ-SITES-ROOMS-01
  // Preserve revision checks in a small D1 substitute for the legacy lobby and named rooms.
  let row;
  const rooms = new Map();
  const DB = {
    prepare(sql) {
      const roomQuery = sql.includes('game_rooms');
      // REQ-CI-01
      function bind(...args) {
        return {
          async first() { return roomQuery ? rooms.get(args[0]) : row; },
          async all() {
            const [now, duration, cutoff, codes] = args;
            const results = JSON.parse(codes).flatMap((code) => {
              const room = rooms.get(code);
              if (!room || room.expires_at <= now) return [];
              const snapshot = JSON.parse(room.snapshot);
              return snapshot.hostHash && (snapshot.lastPresence ?? room.expires_at - duration) > cutoff
                ? [{ code, session_id: snapshot.sessionId }] : [];
            });
            return { results };
          },
          async run() {
            if (sql.startsWith('DELETE FROM game_rooms WHERE NOT')) {
              for (const [code, room] of rooms) {
                if (room.expires_at <= args[0] || (JSON.parse(room.snapshot).lastPresence ?? room.expires_at - args[1]) <= args[2]) rooms.delete(code);
              }
              return { meta: { changes: 0 } };
            }
            if (sql.startsWith('DELETE FROM game_rooms WHERE code')) {
              const room = rooms.get(args[0]);
              const matches = room?.version === args[1] && room.snapshot === args[2];
              if (matches) rooms.delete(args[0]);
              return { meta: { changes: Number(matches) } };
            }
            const insert = sql.startsWith('INSERT');
            if (roomQuery) {
              const [code, snapshot, expires_at, version] = insert ? args : [args[2], args[0], args[1], args[3]];
              const prior = rooms.get(code);
              const matches = insert ? !prior : prior?.version === version && JSON.parse(prior.snapshot).sessionId === args[4];
              if (matches) rooms.set(code, { version: (version ?? 0) + 1, snapshot, expires_at });
              return { meta: { changes: Number(matches) } };
            }
            const [snapshot, version] = args;
            const matches = insert ? !row : row?.version === version;
            if (matches) row = { version: (version ?? 0) + 1, snapshot };
            return { meta: { changes: Number(matches) } };
          }
        };
      }
      return { ...bind(), bind };
    }
  };
  const origin = 'https://race.example';
  const page = await worker.fetch(new Request(origin), { DB });
  const html = await page.text();
  assert.match(html, /new SiteConnection\(\)/);
  assert.match(html, /id="siteEntryRole"/);
  assert.match(html, /id="hostInvite"/);
  assert.match(html, / or <a id="copyInvite"[^>]*><span[^>]*>copy link<\/span><svg/);
  assert.match(html, /<a id="lobbyOptions"[^>]+aria-label="Game options"[^>]+hidden>/);
  // REQ-SITES-ROOMS-01
  const gear = html.match(/<a id="lobbyOptions"[^>]*>(<svg.*?<\/svg>)<\/a>/)[1];
  const characterLink = html.match(/<a class="race-action site-game-home" href="\/" aria-label="Game options"[^>]*>(.*?)<\/a>/);
  assert.equal(characterLink[1], gear);
  assert.doesNotMatch(html, /Back to game options/i);
  assert.match(html, /function gameStorage\(\) \{\s+return sitePlayerStorage\(\);/);
  assert.match(html, /if \(!room \|\| room === 'legacy'\) return localStorage;/);
  assert.equal((await worker.fetch(new Request(origin + '/tasks/b2/select.json'), { DB })).status, 404);

  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const post = async (key, tab, action, endpoint = '/race') => {
    const response = await worker.fetch(new Request(origin + endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: key.repeat(64), tab, action })
    }), { DB });
    assert.equal(response.status, 200);
    return (await response.json()).messages;
  };
  const host = 'a', guest = 'b';
  const create = { type: 'join', name: 'Racer', role: 'host' };
  const [[first], [second]] = await Promise.all(['a', 'b'].map((key) => post(key, key, create)));
  const owner = first.roomCode ? first : second;
  const hostKey = first.roomCode ? host : guest;
  const guestKey = first.roomCode ? guest : host;
  assert.match(owner.roomCode, /^[0-9A-F]{10}$/);
  assert.equal((first.roomCode ? second : first).reason, 'host-taken');
  const login = { type: 'join', name: 'Racer', role: 'guest', code: owner.roomCode };
  assert.equal((await post(guestKey, guestKey, { ...login, code: 'BAD' }))[0].reason, 'invalid-code');
  assert.equal((await post(guestKey, guestKey, login))[0].roomCode, undefined);
  const start = { type: 'start', mode: 'select', length: 'sprint', difficulty: 'B2' };
  await post(hostKey, hostKey, { type: 'leave' });
  assert.equal((await post(guestKey, guestKey, start))[0].phase, 'lobby');
  await post(hostKey, 'back', login);
  const [starting] = await post(hostKey, 'back', start);
  assert.equal(starting.phase, 'starting');
  assert.equal(starting.demo.durationMs, 9000);
  now += 9600;
  const [cue] = await post(guestKey, guestKey);
  assert.equal(cue.phase, 'starting');
  assert.equal(cue.startsInMs, 1400);
  now += 1500;
  const [word] = await post(guestKey, guestKey);
  assert.equal(word.type, 'select-word');
  assert.equal(word.timeMs, 4900);
  await post(guestKey, guestKey, { type: 'leave' });
  now += 5000;
  const poll = (tab) => worker.fetch(new Request(origin + '/race', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: guestKey.repeat(64), tab })
  }), { DB });
  assert.equal((await poll(guestKey)).status, 410, 'A suspended player can reconnect');
  const [same, feedback] = await post(guestKey, 'again', login);
  assert.equal((await poll(guestKey)).status, 409, 'The replaced tab must not take over');
  assert.equal(same.word, word.word);
  assert.equal(feedback.outcome, 'timeout');
  const [next] = await post(guestKey, 'again', { type: 'select-next', raceId: starting.raceId, index: 0 });
  assert.equal(next.index, 1);
  now += 180000;
  const fresh = await worker.fetch(new Request(origin), { DB });
  const sessionId = (await fresh.text()).match(/data-session="([^"]+)"/)[1];
  assert.notEqual(sessionId, 'initial');
  assert.deepEqual(JSON.parse(row.snapshot), { sessionId, players: [] });
  const [newHost] = await post('c', 'new', { ...create, sessionId });
  assert.equal(newHost.playerId, newHost.hostId);
  assert.equal(newHost.phase, 'lobby');
  assert.equal(newHost.players.length, 1);
  const [soloStart] = await post('c', 'new', start);
  now += 11000;
  await post('c', 'new');
  for (let index = 0; index < soloStart.target; index++) {
    now += 5000;
    await post('c', 'new', { type: 'select-next', raceId: soloStart.raceId, index });
  }
  const [replay] = await post('c', 'new', { type: 'repeat-race', raceId: soloStart.raceId });
  assert.equal(replay.phase, 'starting');
  assert.deepEqual(replay.demo, { durationMs: 0, turnMs: 2000, examples: [] });
  now += 1200;
  const [remainingCue] = await post('c', 'new');
  assert.equal(remainingCue.startsInMs, 800);
  assert.deepEqual(remainingCue.demo, replay.demo);
  now += 800;
  const [replayWord] = await post('c', 'new');
  assert.equal(replayWord.type, 'select-word');
  assert.equal(replayWord.index, 0);
  assert.equal(replayWord.raceId, replay.raceId);

  // Room creation and rejoining never attach a player to another room.
  const allocate = async () => {
    const draft = await worker.fetch(new Request(origin + '/new-game', { method: 'POST' }), { DB });
    assert.equal(draft.status, 303);
    const url = new URL(draft.headers.get('location'));
    assert.match(url.pathname, /^\/game\/[0-9]{4}$/);
    const html = await (await worker.fetch(new Request(url), { DB })).text();
    assert.match(html, /data-entry="host"/);
    return { code: url.pathname.split('/').at(-1), endpoint: url.pathname + '/race',
      sessionId: html.match(/data-session="([^"]+)"/)[1] };
  };
  const tooLong = await worker.fetch(new Request(origin + '/join-game?code=AB12CD34EF'), { DB });
  assert.equal(new URL(tooLong.headers.get('location')).pathname, '/');
  const roomA = await allocate();
  const roomB = await allocate();
  assert.notEqual(roomA.code, roomB.code);
  await post('a', 'host-a', { ...create, name: 'Room A', sessionId: roomA.sessionId }, roomA.endpoint);
  const [roomBHost] = await post('a', 'host-b', { ...create, name: 'Room B', sessionId: roomB.sessionId }, roomB.endpoint);
  assert.deepEqual(roomBHost.players.map(({ name }) => name), ['Room B']);
  // REQ-INVITE-01, REQ-CI-01
  let copied;
  const controls = {
    hostInvite: { hidden: false }, hostCode: { textContent: roomBHost.roomCode }, copyInviteLabel: {},
    manualInvite: { hidden: true, focus() {}, select() { this.selected = true; } }
  };
  const clipboard = { writeText(value) { copied = value; } };
  const copy = runInNewContext(readFileSync(join(dir, 'rooms.js'), 'utf8') + '\ncopyLobbyLink', {
    URL, location: { origin }, document: { documentElement: { dataset: { room: roomB.code } } },
    navigator: { clipboard }, $: id => controls[id], setTimeout() {}
  });
  await copy();
  assert.equal(controls.copyInviteLabel.textContent, 'Copied!');
  assert.equal(copied, origin + '/game/' + roomB.code);
  const invited = await worker.fetch(new Request(copied), { DB });
  const guestPage = await invited.text();
  assert.match(guestPage, /data-entry="guest"/);
  assert.ok(guestPage.includes('data-session="' + roomB.sessionId + '"'));
  delete clipboard.writeText;
  await copy();
  assert.equal(controls.manualInvite.hidden, false);
  assert.equal(controls.manualInvite.value, copied);
  assert.equal(controls.manualInvite.selected, true);
  const target = await worker.fetch(new Request(origin + '/join-game?code=' + roomA.code.toLowerCase()), { DB });
  assert.equal(new URL(target.headers.get('location')).pathname, '/game/' + roomA.code);
  const [inA] = await post('b', 'guest-a', { ...login, code: roomA.code, sessionId: roomA.sessionId }, roomA.endpoint);
  assert.deepEqual(inA.players.map(({ name }) => name), ['Room A', 'Racer']);
  assert.equal((await post('b', 'guest-b', { ...login, code: roomA.code, sessionId: roomB.sessionId }, roomB.endpoint))[0].reason, 'invalid-code');
  await post('b', 'guest-b', { ...login, code: roomB.code, sessionId: roomB.sessionId }, roomB.endpoint);
  await post('b', 'guest-b', { type: 'leave' }, roomB.endpoint);
  await post('a', 'host-a', { ...start, difficulty: 'B1' }, roomA.endpoint);
  now += 11200;
  const [liveWord] = await post('a', 'host-a', undefined, roomA.endpoint);
  assert.equal(liveWord.type, 'select-word');
  await post('a', 'host-a', { type: 'leave' }, roomA.endpoint);
  const [resumed] = await post('a', 'host-a-return', { type: 'join', name: 'Room A', automatic: true,
    sessionId: roomA.sessionId }, roomA.endpoint);
  assert.equal(resumed.word, liveWord.word);
  assert.equal((await post('a', 'host-b', undefined, roomB.endpoint))[0].phase, 'lobby');

  now += 120000;
  await post('a', 'host-b', undefined, roomB.endpoint);
  // Older deployments wrote a five-minute deadline. The three-minute cap still applies.
  rooms.get(roomA.code).expires_at += 120000;
  now += 59999;
  const stillSaved = await worker.fetch(new Request(origin + '/saved-games?codes=' + roomA.code), { DB });
  assert.deepEqual(await stillSaved.json(), { [roomA.code]: roomA.sessionId });
  now++;
  const expiredRoom = await worker.fetch(new Request(origin + '/game/' + roomA.code + '?resume=1'), { DB });
  assert.match(await expiredRoom.text(), /data-entry="missing"/);
  assert.equal(rooms.has(roomA.code), false);
  assert.equal(rooms.has(roomB.code), true);
  const savedGames = await worker.fetch(new Request(origin + '/saved-games?codes=' + roomA.code + ',' + roomB.code), { DB });
  assert.deepEqual(await savedGames.json(), { [roomB.code]: roomB.sessionId });

  const emptyRoom = await allocate();
  const unattended = await allocate();
  await post('c', 'alone', { ...create, sessionId: emptyRoom.sessionId }, emptyRoom.endpoint);
  await post('c', 'unattended', { ...create, sessionId: unattended.sessionId }, unattended.endpoint);
  await post('c', 'alone', { type: 'leave' }, emptyRoom.endpoint);
  assert.equal(rooms.has(emptyRoom.code), false, 'A host leaving an unused lobby deletes it immediately');
  assert.equal(rooms.has(roomB.code), true, 'A room that previously had a guest is retained');

  now += 30000;
  await worker.fetch(new Request(origin), { DB });
  assert.equal(rooms.has(unattended.code), false, 'An unused lobby with no leave request expires when its connection is lost');

  // REQ-LISTEN-01, REQ-CI-01: use the built Worker and real persisted snapshots.
  const listenRoom = await allocate();
  await post('d', 'listen-host', { ...create, sessionId: listenRoom.sessionId }, listenRoom.endpoint);
  const [listenStart] = await post('d', 'listen-host', { type: 'start', mode: 'listen' }, listenRoom.endpoint);
  assert.equal(listenStart.phase, 'starting');
  assert.equal(listenStart.startsInMs, 5000);
  now += 5000;
  const listenTasks = require('../tasks/listen.json').tasks;
  const [firstSentence] = await post('d', 'listen-host', undefined, listenRoom.endpoint);
  assert.equal(firstSentence.type, 'listen-task');
  assert.equal(firstSentence.sentence, undefined);
  assert.equal(firstSentence.plays, 0);
  const listenAction = (type, index, fields = {}) => post('d', 'listen-host',
    { type, raceId: listenStart.raceId, index, ...fields }, listenRoom.endpoint);
  await listenAction('listen-start', 0);
  await listenAction('listen-replay', 0);
  await listenAction('listen-replay', 0);
  await listenAction('listen-replay', 0);
  now += 20000;
  const [restoredSentence] = await post('d', 'listen-return', { type: 'join', name: 'Listener',
    sessionId: listenRoom.sessionId, automatic: true }, listenRoom.endpoint);
  assert.equal(restoredSentence.plays, 3);
  assert.equal(restoredSentence.timeMs, 40000);
  // Continue with the new tab identity so the old connection cannot submit.
  const answerListen = (type, index, fields = {}) => post('d', 'listen-return',
    { type, raceId: listenStart.raceId, index, ...fields }, listenRoom.endpoint);
  const transcript = task => listenTasks.find(item => item.audio === task.audio).sentence;
  await answerListen('listen-answer', 0, { answer: transcript(firstSentence) });
  await answerListen('listen-next', 0);
  await answerListen('listen-start', 1);
  now += 60000;
  const [expiredSentence] = await post('d', 'listen-return', undefined, listenRoom.endpoint);
  assert.equal(expiredSentence.feedback.outcome, 'timeout');
  assert.equal(expiredSentence.feedback.sentence, transcript(expiredSentence));
  let [currentTask] = await answerListen('listen-next', 1);
  for (let index = 2; index < listenTasks.length; index++) {
    await answerListen("listen-start", index);
    await answerListen("listen-answer", index, { answer: transcript(currentTask) });
    [currentTask] = await answerListen("listen-next", index);
  }
  assert.equal(currentTask.phase, 'finished');
  assert.equal(currentTask.players[0].score, 14);
  for (const { audio } of listenTasks) {
    const audioResponse = await worker.fetch(new Request(origin + audio), { DB });
    assert.equal(audioResponse.headers.get('content-type'), 'audio/mpeg');
    assert.deepEqual(Buffer.from(await audioResponse.arrayBuffer()), readFileSync(join(dir, audio)));
  }
  assert.equal((await worker.fetch(new Request(origin + '/tasks/listen.json'), { DB })).status, 404);

});
