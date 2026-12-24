// REQ-HOST-01
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

// REQ-READING-TASK-01, REQ-READING-PLAY-01
const { loadReadingTask, gradeReadingStep } = require('./interactive-reading');

// REQ-HOST-01
const PORT = process.env.PORT || 3000;
// REQ-UI-PREVIEW-01, REQ-LISTEN-01
const gameAssets = new Map([
  ['/assets/game.css', 'text/css; charset=utf-8'],
  ['/assets/reading-spiral.png', 'image/png'],
  ...require("../tasks/listen.json").tasks.map(({ audio }) => [audio, "audio/mpeg"]),
]);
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
    headers['Cache-Control'] = 'no-store';
    res.writeHead(200, headers);
    if (assetType) return res.end(data);
    checkExpiry();
    res.end(data.toString().replace('data-session="initial"', `data-session="${sessionId}"`));
  });
});

// REQ-HOST-01
const wss = new WebSocketServer({ server });

// REQ-HOST-01, REQ-SESSION-01, REQ-LOBBY-HOST-01
const { createGame, EMPTY_LOBBY_MS } = require('./engine');
// Automatic joins require a prior join in this process.
const joinedThisRun = new Set();

// REQ-SESSION-01, REQ-LOBBY-HOST-01
function keyDigest(key) {
  return createHash('sha256').update(key).digest('hex');
}

// REQ-HOST-01, REQ-SESSION-01, REQ-LOBBY-HOST-01
const hostFile = process.env.HOST_KEY_FILE || path.join(__dirname, '..', '.race-host');
// REQ-EXPIRY-01, REQ-LOBBY-HOST-01
// A legacy host file contains just the digest. Preserve it until the inactivity deadline.
let sessionId = randomUUID();
let expiresAt = null;
let expiryTimer;

// REQ-EXPIRY-01, REQ-LOBBY-HOST-01, REQ-INVITE-01
function loadHost() {
  if (!fs.existsSync(hostFile)) return {};
  expiresAt = fs.statSync(hostFile).mtimeMs + EMPTY_LOBBY_MS;
  const data = fs.readFileSync(hostFile, 'utf8').trim();
  const saved = data.startsWith('{') ? JSON.parse(data) : { hostHash: data, sessionId: 'initial' };
  sessionId = saved.sessionId;
  return { hostHash: saved.hostHash };
}

// REQ-EXPIRY-01, REQ-SESSION-01, REQ-LOBBY-HOST-01
const game = createGame({
  loadReadingTask, gradeReadingStep,
  readTask: (file) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'tasks', file), 'utf8')),
  saveHost: (hash) => fs.writeFileSync(hostFile, JSON.stringify({ hostHash: hash, sessionId }), { flag: 'wx', mode: 0o600 }),
  identify(key) {
    const issuedKey = typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)
      ? undefined : randomBytes(32).toString('hex');
    return { hash: keyDigest(issuedKey ?? key), issuedKey };
  }
}, loadHost());

// REQ-EXPIRY-01
function checkExpiry() {
  if (expiresAt === null) return;
  clearTimeout(expiryTimer);
  const remaining = expiresAt - Date.now();
  if (remaining > 0) {
    expiryTimer = setTimeout(checkExpiry, Math.ceil(remaining));
    return;
  }
  fs.rmSync(hostFile, { force: true });
  game.expireSession();
  joinedThisRun.clear();
  sessionId = randomUUID();
  expiresAt = null;
}
checkExpiry();

// REQ-EXPIRY-01
function hasPlayers() {
  return [...game.snapshot().players.values()].some((player) => player.ws);
}

// REQ-EXPIRY-01
function recordPresence() {
  const now = new Date();
  fs.utimesSync(hostFile, now, now);
  expiresAt = hasPlayers() ? null : now.getTime() + EMPTY_LOBBY_MS;
  clearTimeout(expiryTimer);
  checkExpiry();
}

// REQ-EXPIRY-01, REQ-HOST-01
// Detect vanished mobile sockets and checkpoint presence in case the process stops.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.player || ws.readyState !== 1) continue;
    if (ws.waitingForPong) ws.terminate();
    else {
      ws.waitingForPong = true;
      ws.ping();
    }
  }
  if (hasPlayers()) recordPresence();
}, 15000).unref();

// REQ-HOST-01, REQ-SESSION-01
wss.on('connection', (ws) => {
  ws.on('pong', () => { ws.waitingForPong = false; });
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const joining = msg?.type === 'join' && !ws.player;
    if (joining) checkExpiry();
    if (joining && msg.sessionId !== undefined && msg.sessionId !== sessionId) {
      ws.close(4003, 'Session expired');
      return;
    }
    if (joining && msg.automatic &&
        (typeof msg.resumeKey !== 'string' || !joinedThisRun.has(keyDigest(msg.resumeKey)))) {
      ws.close(4002, 'Manual join required');
      return;
    }
    game.receive(ws, msg);
    if (joining && ws.player) {
      joinedThisRun.add(ws.playerHash);
      recordPresence();
    }
  });
  ws.on('close', () => {
    if (ws.player?.ws !== ws) return;
    game.disconnect(ws);
    recordPresence();
  });
});

// REQ-HOST-01
server.listen(PORT, '127.0.0.1', () => console.log(`Listening at http://localhost:${server.address().port}`));
