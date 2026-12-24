// REQ-SITES-ROOMS-01, REQ-EXPIRY-01
const SITE_ROOM_IDLE_MS = 3 * 60_000;
const CONNECTION_IDLE_MS = 30_000;
// Older rows can still carry a five-minute deadline. Use their last presence to cap it.
const roomActiveSql = "expires_at > ? AND COALESCE(json_extract(snapshot, '$.lastPresence'), expires_at - ?) > ?";

// REQ-SITES-01, REQ-SESSION-01
// Store each shuffled bank once. Player-specific reshuffles only need the order of its entries.
function encode(state) {
  const raceTexts = state.raceTexts ? [...state.raceTexts] : null;
  const players = Array.from(state.players, ([hash, player]) => {
    const { ws, taskBanks, seenPassages, missedWords, ...fields } = player;
    const orders = [];
    for (const [points, bank] of taskBanks) {
      const original = state.raceTexts.get(points);
      if (bank !== original) orders.push([points, bank.map((task) => original.indexOf(task))]);
    }
    return [hash, { ...fields, orders, seen: [...seenPassages], missed: [...missedWords],
      connection: ws ? { tab: ws.tab, seenAt: ws.seenAt } : null }];
  });
  return JSON.stringify({ ...state, raceTexts, players, admitted: [...state.admitted] });
}

// REQ-SITES-01, REQ-SESSION-01
function decode(snapshot) {
  const state = JSON.parse(snapshot);
  state.admitted = new Set(state.admitted);
  if (state.raceTexts) state.raceTexts = new Map(state.raceTexts);
  state.players = new Map(state.players.map(([hash, entry]) => {
    const { orders, seen, missed, connection, ...player } = entry;
    player.taskBanks = new Map(state.raceTexts);
    for (const [points, order] of orders) {
      const bank = state.raceTexts.get(points);
      player.taskBanks.set(points, order.map((index) => bank[index]));
    }
    player.seenPassages = new Set(seen);
    player.missedWords = new Map(missed);
    player.ws = connection && { ...connection, player, playerHash: hash, close() {} };
    return [hash, player];
  }));
  return state;
}

// REQ-SITES-01, REQ-LOBBY-HOST-01, REQ-SESSION-01
async function digest(key) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

// REQ-SITES-01, REQ-SESSION-01, REQ-START-01, REQ-SELECT-PLAY-01, REQ-READING-PLAY-01, REQ-INVITE-01, REQ-LISTEN-01
function applyRequest(saved, hash, { tab, action, view }, now, roomCode) {
  const createRoomCode = () => roomCode ?? crypto.randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase();
  const migrating = saved.hostHash && !saved.roomCode;
  if (migrating) saved.roomCode = createRoomCode();
  const game = createGame({
    readTask: (file) => banks[file],
    loadReadingTask: (folder) => parseReadingTask(folder, banks[folder + '/interactive-reading.json']),
    gradeReadingStep, createRoomCode,
    identify: () => ({ hash }),
    saveHost() {}, // hostHash is committed atomically with the lobby below.
    now: () => now,
    setTimeout() {}, clearTimeout() {} // tick checks persisted deadlines on each request.
  }, saved);
  const { players } = game.snapshot();
  const joining = action?.type === 'join';
  const ws = joining ? { tab, seenAt: now, close() {} } : players.get(hash)?.ws;
  if (!ws) return { expired: true };
  if (ws.tab !== tab) return null;
  let changed = Boolean(action || migrating);
  if (now - ws.seenAt >= 6000) {
    ws.seenAt = now;
    changed = true;
  }
  for (const player of players.values()) {
    if (player.ws && now - player.ws.seenAt > CONNECTION_IDLE_MS) {
      game.disconnect(player.ws);
      changed = true;
    }
  }
  if (game.tick()) changed = true;
  const messages = [];
  ws.send = (raw) => messages.push(JSON.parse(raw));
  ws.readyState = 1;
  if (action?.type === 'leave') {
    game.disconnect(ws);
    return { state: game.snapshot(), changed, messages: [] };
  }
  if (action) game.receive(ws, action);
  const state = game.snapshot();
  const { phase, raceId, startDeadline } = state;
  const player = ws.player;
  if (joining && !player) return { state, changed: false, messages };
  // A poll may discover a new round or timeout first. Only replay on an actual view change.
  const current = player && phase === 'running'
    ? [raceId, player.passage, player.nextAt, player.select?.outcomes.length, player.reading?.answeredCount, player.listen?.plays, player.listen?.feedback?.outcome].join('/')
    : null;
  if (player && current && current !== view && !messages.some((m) => m.type !== 'state')) {
    game.resumeRound(ws, player);
  }
  if (player && !messages.some((m) => m.type === 'state')) game.broadcastState();
  const deadline = startDeadline ?? player?.select?.deadline ?? player?.reading?.deadline ?? player?.listen?.deadline;
  const pollAfter = deadline > now ? Math.min(850, Math.max(100, deadline - now)) : 1000;
  return { state, changed, messages, view: current, pollAfter };
}

// REQ-SITES-ROOMS-01
function newRoomCode() {
  const random = new Uint16Array(1);
  // Discard the incomplete range so all 10,000 codes have the same chance.
  do { crypto.getRandomValues(random); } while (random[0] >= 60000);
  return String(random[0] % 10000).padStart(4, '0');
}

// REQ-SITES-ROOMS-01, REQ-EXPIRY-01
function unusedLobby(state) {
  return state.phase === 'lobby' && state.raceId === 0 && state.admitted.size === 1;
}

// REQ-SITES-ROOMS-01, REQ-EXPIRY-01
function deleteRoom(db, code, version, snapshot) {
  return db.prepare('DELETE FROM game_rooms WHERE code = ? AND version = ? AND snapshot = ?')
    .bind(code, version, snapshot).run();
}

// REQ-SITES-ROOMS-01, REQ-EXPIRY-01
async function currentRoom(db, code) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await db.prepare('SELECT version, snapshot, expires_at FROM game_rooms WHERE code = ?').bind(code).first();
    if (!row) return { version: 0, sessionId: 'initial', saved: {} };
    const saved = decode(row.snapshot);
    const expiresAt = Math.min(row.expires_at, (saved.lastPresence ?? row.expires_at - SITE_ROOM_IDLE_MS) + SITE_ROOM_IDLE_MS);
    if (expiresAt > Date.now()) return { version: row.version, sessionId: saved.sessionId, saved, snapshot: row.snapshot };
    const result = await deleteRoom(db, code, row.version, row.snapshot);
    if (result.meta.changes) return { version: 0, sessionId: 'initial', saved: {} };
  }
  throw new Error('Could not read the current room revision');
}

// REQ-SITES-ROOMS-01, REQ-EXPIRY-01
function writeRoom(db, code, version, snapshot, expiresAt, sessionId) {
  if (version) {
    return db.prepare("UPDATE game_rooms SET version = version + 1, snapshot = ?, expires_at = ? WHERE code = ? AND version = ? AND json_extract(snapshot, '$.sessionId') = ?")
      .bind(snapshot, expiresAt, code, version, sessionId).run();
  }
  return db.prepare('INSERT OR IGNORE INTO game_rooms (code, version, snapshot, expires_at) VALUES (?, 1, ?, ?)')
    .bind(code, snapshot, expiresAt).run();
}

// REQ-EXPIRY-01, REQ-SITES-01
// A Worker may be idle for the entire deadline. Expire the snapshot before either
// the page or a player request can reuse it, without overwriting a concurrent join.
async function currentLobby(db) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await db.prepare('SELECT version, snapshot FROM lobby WHERE id = 1').first();
    if (!row) return { version: 0, sessionId: 'initial', saved: {} };
    const saved = decode(row.snapshot);
    const sessionId = saved.sessionId ?? 'initial';
    if (!saved.hostHash) return { version: row.version, sessionId, saved };
    // Existing lobbies may predate lastPresence. Use the last recorded connection
    // or give a lobby with no timestamp one full grace period during migration.
    const now = Date.now();
    const lastPresence = saved.lastPresence ?? Math.max(0,
      ...Array.from(saved.players.values(), (player) => player.ws?.seenAt ?? 0));
    if (lastPresence && now - lastPresence < SITE_ROOM_IDLE_MS) {
      return { version: row.version, sessionId, saved };
    }
    const replacement = lastPresence
      ? { sessionId: crypto.randomUUID(), players: [] }
      : { ...JSON.parse(row.snapshot), lastPresence: now };
    const result = await db.prepare('UPDATE lobby SET version = version + 1, snapshot = ? WHERE id = 1 AND version = ?')
      .bind(JSON.stringify(replacement), row.version).run();
    if (result.meta.changes) {
      return { version: row.version + 1, sessionId: replacement.sessionId ?? sessionId,
        saved: lastPresence ? {} : saved };
    }
  }
  throw new Error('Could not read the current lobby revision');
}

// REQ-SITES-01, REQ-SESSION-01, REQ-LOBBY-HOST-01
async function race(request, db, code) {
  if (!request.headers.get('content-type')?.startsWith('application/json')) return new Response(null, { status: 415 });
  const raw = await request.text();
  if (raw.length > 16384) return new Response(null, { status: 413 });
  let input;
  try { input = JSON.parse(raw); } catch { return new Response(null, { status: 400 }); }
  if (typeof input?.key !== 'string' || !/^[a-f0-9]{64}$/.test(input.key)
    || typeof input.tab !== 'string' || input.tab.length > 64) return new Response(null, { status: 400 });
  const hash = await digest(input.key);
  // Only return a result if our update won. Retry simultaneous joins and submissions on fresh state.
  for (let attempt = 0; attempt < 8; attempt++) {
    const lobby = code ? await currentRoom(db, code) : await currentLobby(db);
    const { saved, sessionId, version: revision } = lobby;
    if (code && !revision) return new Response(null, { status: 412 });
    if (input.action?.type === 'join' &&
        ((input.action.sessionId !== undefined && input.action.sessionId !== sessionId)
          || (input.action.automatic && (!saved.hostHash || input.action.sessionId !== sessionId)))) {
      return new Response(null, { status: 412 });
    }
    const now = Date.now();
    const update = applyRequest(saved, hash, input, now, code);
    if (!update) return new Response(null, { status: 409 });
    if (update.expired) return new Response(null, { status: 410 });
    const { state, changed, ...reply } = update;
    let version = revision;
    if (code && input.action?.type === 'leave' && unusedLobby(state)) {
      const result = await deleteRoom(db, code, revision, lobby.snapshot);
      if (!result.meta.changes) continue;
      return Response.json({ messages: [], version: revision }, { headers: { 'Cache-Control': 'no-store' } });
    }
    if (changed) {
      const snapshot = encode({ ...state, sessionId, lastPresence: now });
      const expiresAt = now + (unusedLobby(state) ? CONNECTION_IDLE_MS : SITE_ROOM_IDLE_MS);
      const result = code ? await writeRoom(db, code, version, snapshot, expiresAt, sessionId) : version
        ? await db.prepare('UPDATE lobby SET version = version + 1, snapshot = ? WHERE id = 1 AND version = ?')
          .bind(snapshot, version).run()
        : await db.prepare('INSERT OR IGNORE INTO lobby (id, version, snapshot) VALUES (1, 1, ?)').bind(snapshot).run();
      if (!result.meta.changes) continue;
      version++;
    }
    if (input.version === version && !changed) reply.messages = [];
    return Response.json({ ...reply, version }, { headers: { 'Cache-Control': 'no-store' } });
  }
  return new Response(null, { status: 503 });
}

// REQ-SITES-ROOMS-01, REQ-EXPIRY-01
function clearExpiredRooms(db, now) {
  return db.prepare('DELETE FROM game_rooms WHERE NOT (' + roomActiveSql + ')')
    .bind(now, SITE_ROOM_IDLE_MS, now - SITE_ROOM_IDLE_MS).run();
}

// REQ-SITES-ROOMS-01, REQ-EXPIRY-01
async function savedGames(db, url) {
  const codes = (url.searchParams.get('codes') ?? '').split(',');
  if (codes.length > 100 || codes.some((code) => !/^(?:[0-9]{4}|[A-F0-9]{10})$/.test(code))) {
    return new Response(null, { status: 400 });
  }
  const now = Date.now();
  const { results } = await db.prepare(
    "SELECT code, json_extract(snapshot, '$.sessionId') AS session_id FROM game_rooms " +
    "WHERE " + roomActiveSql + " AND code IN (SELECT value FROM json_each(?)) AND json_extract(snapshot, '$.hostHash') IS NOT NULL"
  ).bind(now, SITE_ROOM_IDLE_MS, now - SITE_ROOM_IDLE_MS, JSON.stringify(codes)).all();
  return Response.json(Object.fromEntries(results.map(({ code, session_id }) => [code, session_id])),
    { headers: { 'Cache-Control': 'no-store' } });
}

// REQ-SITES-ROOMS-01
function roomPage({ entry, room = '', sessionId = 'initial', legacyActive = false, invite = '' }) {
  // All fields originate from validated codes, generated IDs, or fixed labels.
  const html = page.replace('data-session="initial"',
    `data-session="${sessionId}" data-entry="${entry}" data-room="${room}" data-legacy-active="${legacyActive}" data-invite="${invite}"`);
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

// REQ-SITES-01, REQ-HOST-01, REQ-SITES-ROOMS-01
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const match = /^\/game\/([0-9]{4}|[A-F0-9]{10}|legacy)(\/race)?$/.exec(path);
    if (request.method === 'POST' && path === '/race') return race(request, env.DB);
    if (request.method === 'POST' && match?.[2] && match[1] !== 'legacy') return race(request, env.DB, match[1]);
    if (request.method === 'POST' && path === '/new-game') {
      await clearExpiredRooms(env.DB, Date.now());
      for (let attempt = 0; attempt < 8; attempt++) {
        const code = newRoomCode();
        const snapshot = JSON.stringify({ sessionId: crypto.randomUUID(), players: [] });
        const result = await writeRoom(env.DB, code, 0, snapshot, Date.now() + SITE_ROOM_IDLE_MS);
        if (result.meta.changes) return Response.redirect(new URL('/game/' + code + '?host=1', url), 303);
      }
      return new Response('Could not open a game. Try again.', { status: 503 });
    }
    if (request.method === 'GET') {
      if (path === '/saved-games') return savedGames(env.DB, url);
      if (path === '/join-game') {
        const code = url.searchParams.get('code')?.trim().toUpperCase();
        if (!/^[0-9]{4}$/.test(code)) return Response.redirect(new URL('/?missing=1', url), 302);
        return Response.redirect(new URL('/game/' + code + '?resume=1', url), 302);
      }
      if (path === '/' || path === '/index.html') {
        await clearExpiredRooms(env.DB, Date.now());
        const legacy = await currentLobby(env.DB);
        return roomPage({ sessionId: legacy.sessionId, legacyActive: Boolean(legacy.saved.hostHash),
          entry: url.searchParams.has('missing') ? 'missing' : 'menu' });
      }
      if (match && !match[2]) {
        const room = match[1];
        const legacy = await currentLobby(env.DB);
        const lobby = room === 'legacy' ? legacy : await currentRoom(env.DB, room);
        const hosting = room !== 'legacy' && lobby.version && !lobby.saved.hostHash && url.searchParams.get('host') === '1';
        const entry = hosting ? 'host' : lobby.saved.hostHash ? 'guest' : 'missing';
        const invite = room !== 'legacy' ? room :
          (url.searchParams.get('code') === lobby.saved.roomCode ? lobby.saved.roomCode : '');
        return roomPage({ room, entry, invite, legacyActive: Boolean(legacy.saved.hostHash),
          sessionId: entry === 'missing' && room !== 'legacy' ? 'expired' : lobby.sessionId });
      }
    }
    // REQ-LISTEN-01, REQ-SITES-01
    if (Object.hasOwn(listeningAudio, path)) {
      const binary = atob(listeningAudio[path]);
      const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
      return new Response(bytes, { headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'public, max-age=86400' } });
    }
    if (path === '/assets/game.css') return new Response(style, { headers: { 'Content-Type': 'text/css; charset=utf-8' } });
    if (path === '/assets/reading-spiral.png') {
      const binary = atob(illustration);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
      return new Response(bytes,
        { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=86400' } });
    }
    return new Response('Not found', { status: 404 });
  }
};
