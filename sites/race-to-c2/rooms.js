// REQ-SITES-ROOMS-01, REQ-SESSION-01, REQ-EXPIRY-01
function sitePlayerStorage() {
  const room = document.documentElement.dataset.room;
  if (!room || room === 'legacy') return localStorage;

  return namedRoomStorage(room);
}

// REQ-SITES-ROOMS-01, REQ-EXPIRY-01
function namedRoomStorage(room) {
  const prefix = 'race.room.' + room + '.';
  // The shared page can clear this room's keys without touching other games.
  const keys = () => Object.keys(localStorage).filter((key) => key.startsWith(prefix));
  return {
    get length() { return keys().length; },
    key(index) { return keys()[index]?.slice(prefix.length); },
    getItem(key) { return localStorage.getItem(prefix + key); },
    setItem(key, value) { localStorage.setItem(prefix + key, value); },
    removeItem(key) { localStorage.removeItem(prefix + key); }
  };
}

// REQ-SITES-ROOMS-01
async function listSavedGames(legacyActive, currentRoom) {
  const saved = [];
  if (legacyActive && localStorage.getItem('race.lastName')) {
    saved.push({ room: 'legacy', name: localStorage.getItem('race.lastName') });
  }
  for (const key of Object.keys(localStorage)) {
    const room = /^race\.room\.([0-9]{4}|[A-F0-9]{10})\.race\.lastName$/.exec(key)?.[1];
    if (room) saved.push({ room, name: localStorage.getItem(key) });
  }
  const codes = saved.filter(({ room }) => room !== 'legacy').map(({ room }) => room);
  for (let i = 0; i < codes.length; i += 100) {
    const batch = codes.slice(i, i + 100);
    try {
      const response = await fetch('/saved-games?codes=' + batch.join(','));
      if (!response.ok) continue;
      const sessions = await response.json();
      for (const room of batch) {
        const storage = namedRoomStorage(room);
        if (sessions[room] === storage.getItem('race.session')) continue;
        for (let index = storage.length - 1; index >= 0; index--) storage.removeItem(storage.key(index));
        const game = saved.find(({ room: code }) => code === room);
        if (game) game.expired = true;
      }
    } catch {
      // Keep local records if the server could not check expiry.
    }
  }
  saved.sort((a, b) => Number(b.room === currentRoom) - Number(a.room === currentRoom));
  const links = $('siteSavedGameLinks');
  for (const { room, name, expired } of saved) {
    if (expired) continue;
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = '/game/' + room + '?resume=1';
    link.textContent = room === 'legacy' ? name + ' · Original lobby' : name + ' · ' + room;
    item.append(link);
    links.append(item);
  }
  $('siteSavedGames').hidden = !links.children.length;
}

// REQ-INVITE-01, REQ-SITES-ROOMS-01
async function copyLobbyLink() {
  const code = $('hostCode').textContent;
  const room = document.documentElement.dataset.room;
  if (!code || !room || $('hostInvite').hidden) return;
  const link = new URL('/game/' + room, location.origin);
  if (room === 'legacy') link.searchParams.set('code', code);
  const label = $('copyInviteLabel');
  const manual = $('manualInvite');
  try {
    await navigator.clipboard.writeText(link.href);
    manual.hidden = true;
    label.textContent = 'Copied!';
    setTimeout(() => { label.textContent = 'copy link'; }, 2000);
  } catch {
    manual.value = link.href;
    manual.hidden = false;
    manual.focus();
    manual.select();
  }
}

// REQ-SITES-ROOMS-01, REQ-JOIN-01, REQ-INVITE-01
function initializeSiteRooms() {
  $('copyInvite').onclick = (event) => {
    event.preventDefault();
    return copyLobbyLink();
  };
  const { entry, room, legacyActive, invite } = document.documentElement.dataset;
  const url = new URL(location.href);
  let name;
  try {
    syncSession();
    name = sitePlayerStorage().getItem('race.lastName');
  } catch {
    // The Join form reports blocked browser storage when submitted.
  }
  if (entry === 'guest' && name && url.searchParams.has('resume')) {
    history.replaceState(null, '', url.pathname);
    resumeLastPlayer();
    return;
  }
  if (entry === 'host' || (entry === 'guest' && !name)) {
    const role = entry === 'host' ? 'host' : 'guest';
    $('siteEntryRole').value = role;
    $('siteEntryCode').value = role === 'guest' ? invite ?? room : '';
    $('joinBtn').textContent = role === 'host' ? 'Host game' : 'Join game';
    return;
  }
  $('login').classList.add('hidden');
  $('siteRoomMenu').classList.remove('hidden');
  if (entry === 'missing') {
    $('siteRoomStatus').textContent = 'This game has ended or the invite code is incorrect.';
    $('siteRoomStatus').hidden = false;
  }
  listSavedGames(legacyActive === 'true', room).catch(() => {});
}

// REQ-SITES-ROOMS-01
function toggleSiteInviteForm() {
  const form = $('siteInviteForm');
  form.hidden = !form.hidden;
  $('siteJoinAnother').setAttribute('aria-expanded', String(!form.hidden));
  if (!form.hidden) $('siteInviteCode').focus();
}

// REQ-SITES-ROOMS-01, REQ-EXPIRY-01
async function leaveForGameOptions(event) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !ws) return;
  event.preventDefault();
  const destination = event.currentTarget.href;
  await Promise.race([ws.leave(), new Promise((resolve) => setTimeout(resolve, 1200))]);
  location.assign(destination);
}
