// REQ-SITES-01, REQ-HOST-01
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = existsSync(join(here, 'game/index.html')) ? here : resolve(here, '../..');
const shared = ['game/index.html', 'game/engine.js', 'game/reading-bank.js',
  'assets/game.css', 'assets/reading-spiral.png', 'assets/listen', 'tasks'];

// Stage a self-contained Sites checkout without the npm host file or the parent Git repository.
if (process.argv[2] === '--stage') {
  const target = resolve(process.argv[3]);
  mkdirSync(target, { recursive: true });
  for (const file of ['build.mjs', 'worker.js', 'connection.js', 'rooms.js', 'rooms.html', 'entry.html', '.openai/hosting.json', '.gitignore', 'drizzle']) {
    cpSync(join(here, file), join(target, file), { recursive: true });
  }
  for (const file of shared) cpSync(join(root, file), join(target, file), { recursive: true });
  process.exit(0);
}

// REQ-SITES-01
const text = (file) => readFileSync(join(root, file), 'utf8');
const connection = readFileSync(join(here, 'connection.js'), 'utf8');
const rooms = readFileSync(join(here, 'rooms.js'), 'utf8');
const menu = readFileSync(join(here, 'rooms.html'), 'utf8');
const entry = readFileSync(join(here, 'entry.html'), 'utf8');
// REQ-SITES-ROOMS-01
function gameOptionsLink(inLobby) {
  const attributes = inLobby ? 'id="lobbyOptions" class="race-action"' : 'class="race-action site-game-home"';
  return `<a ${attributes} href="/" aria-label="Game options" title="Game options"${inLobby ? ' hidden' : ''}>` +
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.6 10.1 21.9 10.4 21.9 13.6 19.6 13.9 18.7 16.0 20.1 17.9 17.9 20.1 16.0 18.7 13.9 19.6 13.6 21.9 10.4 21.9 10.1 19.6 8.0 18.7 6.1 20.1 3.9 17.9 5.3 16.0 4.4 13.9 2.1 13.6 2.1 10.4 4.4 10.1 5.3 8.0 3.9 6.1 6.1 3.9 8.0 5.3 10.1 4.4 10.4 2.1 13.6 2.1 13.9 4.4 16.0 5.3 17.9 3.9 20.1 6.1 18.7 8.0Z"/><circle cx="12" cy="12" r="3"/></svg></a>';
}

// REQ-SITES-01, REQ-SITES-ROOMS-01
const page = text('game/index.html')
  .replace('<fieldset id="joinFields">', () => '<fieldset id="joinFields">\n' + entry)
  .replace('<div id="main" class="hidden">', () => '<div id="main" class="hidden">\n  <div class="lobby-row">' +
    '\n  <div id="hostInvite" hidden><span>Invite code <strong id="hostCode"></strong></span> or ' +
    '<a id="copyInvite" href="#manualInvite"><span id="copyInviteLabel" aria-live="polite">copy link</span>' +
    '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2">' +
    '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M15 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h1"/></svg></a>' +
    '<input id="manualInvite" aria-label="Lobby link to copy" readonly hidden></div>' + gameOptionsLink(true) + '</div>')
  .replace('<form id="login"', () => menu + gameOptionsLink(false) + '<form id="login"')
  .replace('function gameStorage() {\n  return localStorage;', 'function gameStorage() {\n  return sitePlayerStorage();')
  .replace('<script>', () => '<script>\n' + connection + '\n' + rooms)
  .replace(/new WebSocket\([^\n]+\);/, 'new SiteConnection();')
  .replace('\nresumeLastPlayer();\n</script>',
    '\n$("siteJoinAnother").onclick = toggleSiteInviteForm;\n$("lobbyOptions").onclick = leaveForGameOptions;\ninitializeSiteRooms();\n</script>');
if (!page.includes('new SiteConnection();')) throw new Error('Missing Sites connection');
const banks = { 'demo.json': JSON.parse(text('tasks/demo.json')), 'listen.json': JSON.parse(text('tasks/listen.json')) };
// REQ-LISTEN-01, REQ-SITES-01
const listeningAudio = Object.fromEntries(banks['listen.json'].tasks.map(({ audio }) =>
  [audio, readFileSync(join(root, audio.slice(1)), 'base64')]));
for (const level of ['b1', 'b2', 'c1', 'c2']) {
  for (const file of readdirSync(join(root, 'tasks', level))) {
    if (file.endsWith('.json')) banks[level + '/' + file] = JSON.parse(text('tasks/' + level + '/' + file));
  }
}

// REQ-SITES-01, REQ-READING-TASK-01
function commonJS(file, names) {
  return `const { ${names} } = (() => {
    const module = { exports: {} };
    ${text(file)}
    return module.exports;
  })();`;
}

const output = [
  '// REQ-SITES-01',
  commonJS('game/engine.js', 'createGame'),
  commonJS('game/reading-bank.js', 'parseReadingTask, gradeReadingStep'),
  'const listeningAudio = ' + JSON.stringify(listeningAudio) + ';',
  'const banks = ' + JSON.stringify(banks) + ';',
  'const page = ' + JSON.stringify(page) + ';',
  'const style = ' + JSON.stringify(text('assets/game.css')) + ';',
  'const illustration = ' + JSON.stringify(readFileSync(join(root, 'assets/reading-spiral.png'), 'base64')) + ';',
  readFileSync(join(here, 'worker.js'), 'utf8')
].join('\n');
mkdirSync(join(here, 'dist/server'), { recursive: true });
cpSync(join(here, '.openai/hosting.json'), join(here, 'dist/.openai/hosting.json'));
writeFileSync(join(here, 'dist/server/index.js'), output);
