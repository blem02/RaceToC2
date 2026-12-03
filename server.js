// REQ-HOST-01
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

// REQ-HOST-01
const PORT = process.env.PORT || 3000;
// REQ-UI-PREVIEW-01
const retroUi = process.argv.includes('--retro-ui');
const retroAssets = new Map([
  ['/ui-preview/game.css', 'text/css; charset=utf-8'],
  ['/ui-preview/assets/reading-spiral.png', 'image/png'],
]);
// REQ-SCORE-01
const SPRINT_TARGET = 5;
const MARATHON_TARGET = 15;
// REQ-PASSAGE-01
const SPRINT_ROUNDS = 5;
// REQ-SCORE-02
const LONG_DISTANCE_TARGET = 20;
// REQ-REVIEW-01
const REVIEW_MS_PER_ERROR = 1000;
const SPRINT_REVIEW_MS_PER_ERROR = 5000;
const LONG_DISTANCE_REVIEW_BASE_MS = 5000;

// REQ-SETUP-01
const RACE_LENGTHS = new Map([
  ['sprint', 'Sprint'],
  ['long-distance', 'Long-distance']
]);

// REQ-PASSAGE-01
// A pipe separates the visible prefix from the missing letters.
const RAW_TEXTS = {
  B2: {
    sprintTasks: [
      `We borrowed an umb|rella from the hotel when it started to rain.`,
      `The technician repa|ired my laptop by replacing its faulty keyboard.`,
      `Passengers were asked to fast|en their seat belts before the plane took off.`,
      `The website lets you comp|are the prices of several hotels on one page.`,
      `Her driving instructor advi|sed her to practise parking on a quiet street.`,
      `The museum has a separate entr|ance for visitors who have already bought tickets.`,
      `If the parcel arrives while I am out, please lea|ve it with my neighbour.`,
      `The shop agreed to ref|und the full price when I returned the faulty lamp.`,
      `We asked the waiter to recom|mend a local dish because we had never eaten there before.`,
      `The volunteers coll|ected rubbish along the river and filled twelve bags by lunchtime.`
    ],
    passages: [
      `When the library exten|ded its opening hours, the staff expec|ted more evening visitors. The first week was qui|et. Then a group of students asked to reser|ve a table for a study session. Soon the reading room was full on Thurs|days. The library began to lend char|gers and keep a few desks avail|able for people who preferred to work alone.`,
      `A local bakery stopped using plastic bags last spr|ing. At first, some custo|mers forgot to bring their own. The owner put a remin|der on the door and offered paper bags for a small ch|arge. Within a month, most regulars had chan|ged their habits. The owner now spends less on pack|aging and donates the savings to a neigh|bourhood garden.`,
      `The train was cancel|led just as Nina reached the station. She had allo|wed extra time, but the next service would still get her there late. A bus driver sug|gested a different route. The ride took lon|ger than expected, yet she arrived in time for her inter|view. On the way home, she wrote down the route in case the same thing happ|ened again.`,
      `Our building started a tool-shar|ing scheme in June. A notice in the hall expla|ined how to borrow a drill or a ladder. Each item had a label showing who ow|ned it. At first, people were reluc|tant to lend expensive equipment. After a few months without any prob|lems, several neighbours added more tools. Someone even volun|teered to repair broken items.`
    ],
    finalTasks: [
      `The café offers a dis|count to customers who bring their own cup.`,
      `We post|poned the picnic because heavy rain was expected.`,
      `Please keep your rec|eipt in case you need to return the jacket.`,
      `The council repl|aced the broken lights along the footpath.`,
      `The coach encour|aged everyone to try a different position.`
    ]
  },
  C2: {
    sprintTasks: [
      `The spokesperson prevar|icated when pressed for a date, offering three different answers without committing to any of them.`,
      `To obv|iate the need for a second hearing, the judge asked both sides to settle the disputed facts in advance.`,
      `The two clauses are irrec|oncilable because one expressly prohibits what the other requires.`,
      `The revised foreword exc|ises every reference to the dispute, leaving readers unaware that it took place.`,
      `By answering a question about causation with figures that showed only correlation, the witness confl|ated two distinct claims.`,
      `Although the rules never expressly forbade the practice, the board's silence amounted to tac|it approval.`,
      `The minister's equiv|ocation allowed both factions to leave the meeting convinced she had endorsed their opposing proposals.`,
      `The editor expun|ged every reference to the witness from the official record, including the footnotes that named her.`,
      `Rather than address the substance of the complaint, the reply rehearsed the same threadbare plat|itudes about listening and learning.`,
      `The witness's account was inad|missible because the evidence had been obtained without a warrant.`
    ],
    passages: [
      `The archive was surpri|singly quiet. Its catalogue, however, was a patch|work of descriptions written over a century. Early entries treated anonymous letters as negl|igible, while later ones teased out clues about their authors. A new search tool made the discrep|ancy obvious. It also exposed a dilemma: standardising the entries would make them easier to find, but could eff|ace evidence of how the collection had been interpreted. The archivist kept both versions and annot|ated the differences.`,
      `The mayor called the proposal modest. It was any|thing but. By redefining which buildings qualified as vacant, it would make dozens of proper|ties liable for a new levy. Critics seized on the apparent incon|sistency. Supporters countered that an exemption for renovation had become a loop|hole for speculative owners. The committee asked for clearer criteria, though it remained equiv|ocal about when they should take effect. For now, the old rules pre|vail.`,
      `A translator was asked to tidy up the witness's account. She dem|urred. The repetitions were cumbersome, but they conv|eyed a hesitation that a smoother version would have erased. There was also an ambig|uity about who had opened the door. She retained the repetitions and foot|noted the ambiguity. The editor conceded that flu|ency could come at the expense of fidelity, and the published account left that question unres|olved.`,
      `The field notes seemed to corrobor|ate the original report. There was one snag. The observers had all used the same reference photographs, whose captions had inadv|ertently reversed two labels. The apparent agreement was therefore spuri|ous. Correcting the labels did not invalidate the entire survey, but it underm|ined its most widely cited finding. The team issued a retrac|tion of that claim and made the underlying records avail|able for independent scrutiny.`
    ],
    finalTasks: [
      `Her apology sounded perfunc|tory, as though some rule obliged her to make it.`,
      `The chair refused to countenance a proced|ural change halfway through the vote.`,
      `The witness's ost|ensibly neutral account omitted the most damaging detail.`,
      `The panel was ch|ary of drawing firm conclusions from such fragmentary evidence.`,
      `His praise was so ful|some that several colleagues suspected he wanted a favour.`
    ]
  }
};

// REQ-PASSAGE-01
function parseText(raw) {
  return raw.split(/\s+/).map((token) => {
    const match = token.match(/^(.*?)\|([a-z]+)(\W*)$/i);
    if (!match) return { word: token };
    const [, prefix, answer, after] = match;
    return { prefix, answer: answer.toLowerCase(), len: answer.length, after };
  });
}

// REQ-PASSAGE-01
function shuffle(items) {
  const shuffled = [...items];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

// REQ-SCORE-02
function longDistanceGapCount(score) {
  if (score <= 5) return 5;
  if (score <= 9) return 4;
  if (score <= 14) return 3;
  if (score <= 16) return 2;
  return 1;
}

// REQ-PASSAGE-01, REQ-SCORE-02
function prepareRound(player) {
  const longDistance = raceLength === 'long-distance';
  const finalTask = longDistance && player.score >= 17;
  const bank = finalTask ? raceTexts.finalTasks : raceTexts.passages;
  const queueKey = finalTask ? 'finalQueue' : 'passageQueue';
  if (!player[queueKey].length) {
    player[queueKey] = shuffle(bank);
    if (player[queueKey][0] === player.lastText) {
      player[queueKey].push(player[queueKey].shift());
    }
  }

  player.lastText = player[queueKey].shift();
  const tokens = player.lastText;
  const candidates = tokens.flatMap((token, index) => token.answer === undefined ? [] : [index]);
  const maxPoints = longDistance ? longDistanceGapCount(player.score) : candidates.length;
  const gaps = new Set(longDistance ? shuffle(candidates).slice(0, maxPoints) : candidates);
  player.round = {
    finalTask,
    maxPoints,
    tokens: tokens.map((token, index) => {
      if (token.word !== undefined || gaps.has(index)) return token;
      return { word: token.prefix + token.answer + token.after };
    })
  };
}

// REQ-PASSAGE-01, REQ-SCORE-02
function sendPassage(ws, player) {
  prepareRound(player);
  const { finalTask, maxPoints, tokens } = player.round;
  send(ws, {
    type: 'passage',
    index: player.passage,
    total: raceLength === 'long-distance' ? null : raceTexts.passages.length,
    finalTask,
    maxPoints,
    tokens: tokens.map((token) => {
      if (token.word !== undefined) return token;
      const { prefix, len, after } = token;
      return { prefix, len, after };
    })
  });
}

// ---------------------------------------------------------------
// Game state (one shared lobby)
// ---------------------------------------------------------------
// REQ-SESSION-01, REQ-BOARD-01, REQ-START-01
let phase = 'lobby'; // lobby | starting | running | finished
let finalScores = null;
const players = new Map();
// REQ-SETUP-01, REQ-START-01
let raceLength = null;
let difficulty = null;
let startTimer;
// REQ-PASSAGE-01
let raceTexts = null;

// REQ-SCORE-01, REQ-SCORE-02
function scoreTarget() {
  if (raceLength === 'sprint') return SPRINT_TARGET;
  return raceLength === 'long-distance' ? LONG_DISTANCE_TARGET : MARATHON_TARGET;
}

// REQ-HOST-01
function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
// REQ-BOARD-01
function broadcast(obj) { for (const ws of players.keys()) send(ws, obj); }

// REQ-BOARD-01, REQ-SETUP-01, REQ-START-01, REQ-SCORE-01, REQ-SCORE-02
function stateMsg() {
  return {
    type: 'state',
    phase,
    target: scoreTarget(),
    difficulty,
    lengthLabel: RACE_LENGTHS.get(raceLength) ?? null,
    players: finalScores ?? scoreboard()
  };
}

// REQ-BOARD-01
function scoreboard() {
  return [...players.values()]
    .map((p) => ({ name: p.name, score: p.score }))
    .sort((a, b) => b.score - a.score);
}

// REQ-SESSION-01, REQ-PASSAGE-01
function resetPlayer(player) {
  Object.assign(player, {
    score: 0, passage: 0, nextAt: 0, done: false,
    passageQueue: [...(raceTexts?.passages ?? [])],
    finalQueue: [...(raceTexts?.finalTasks ?? [])],
    lastText: null,
    round: null
  });
}

// REQ-SESSION-01, REQ-SETUP-01, REQ-START-01
function startGame(length, level) {
  raceLength = length;
  difficulty = level;
  phase = 'starting';
  startTimer = setTimeout(beginRace, 2000);
  broadcast(stateMsg());
}

// REQ-START-01, REQ-PASSAGE-01
function beginRace() {
  startTimer = undefined;
  const { passages, sprintTasks, finalTasks } = RAW_TEXTS[difficulty];
  const sprint = raceLength === 'sprint';
  const shuffledPassages = shuffle((sprint ? sprintTasks : passages).map(parseText));
  raceTexts = {
    passages: sprint ? shuffledPassages.slice(0, SPRINT_ROUNDS) : shuffledPassages,
    finalTasks: shuffle(finalTasks.map(parseText))
  };
  phase = 'running';
  for (const [ws, player] of players) {
    resetPlayer(player);
    sendPassage(ws, player);
  }
  broadcast(stateMsg());
}

// REQ-SCORE-01
function finishIfComplete() {
  if (phase !== 'running' || [...players.values()].some((player) => !player.done)) return;
  finishGame();
}

// REQ-SCORE-01, REQ-BOARD-01
function finishGame() {
  finalScores = scoreboard();
  phase = 'finished';
}

// ---------------------------------------------------------------
// HTTP + WebSocket
// ---------------------------------------------------------------
// REQ-HOST-01, REQ-UI-PREVIEW-01
const server = http.createServer((req, res) => {
  const assetPath = req.url.split('?')[0];
  const assetType = retroUi && retroAssets.get(assetPath);
  if (assetType) {
    fs.readFile(path.join(__dirname, assetPath), (err, data) => {
      if (err) { res.writeHead(500); return res.end('Internal server error'); }
      res.writeHead(200, { 'Content-Type': assetType, 'Cache-Control': 'no-store' });
      res.end(data);
    });
    return;
  }

  fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
    if (err) { res.writeHead(500); return res.end('Internal server error'); }
    if (retroUi) {
      data = data.toString().replace('</head>', '<link rel="stylesheet" href="/ui-preview/game.css">\n</head>');
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
});

// REQ-HOST-01
const wss = new WebSocketServer({ server });

// REQ-HOST-01
wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    // REQ-SESSION-01
    if (msg.type === 'join') {
      if (players.has(ws)) return;
      const name = String(msg.name || '').trim().slice(0, 20) || 'Player';
      const player = { name };
      resetPlayer(player);
      players.set(ws, player);
      if (phase === 'running') sendPassage(ws, player);
      broadcast(stateMsg());
      return;
    }

    // REQ-SESSION-01
    const player = players.get(ws);
    if (!player) return;

    // REQ-SESSION-01, REQ-SETUP-01, REQ-START-01
    if (msg.type === 'start') {
      if (phase === 'lobby' && msg.mode === 'race' && RACE_LENGTHS.has(msg.length)
        && typeof msg.difficulty === 'string' && Object.hasOwn(RAW_TEXTS, msg.difficulty)) {
        startGame(msg.length, msg.difficulty);
      }
      return;
    }

    // REQ-PASSAGE-02
    if (phase !== 'running' || player.done || msg.index !== player.passage) return;

    // REQ-PASSAGE-02
    if (msg.type === 'submit' && !player.nextAt) {
      const gaps = player.round.tokens.filter((token) => token.answer !== undefined);
      if (!Array.isArray(msg.answers) || msg.answers.length !== gaps.length) return;
      if (!gaps.every((gap, i) => typeof msg.answers[i] === 'string'
        && /^[a-z]*$/i.test(msg.answers[i]) && msg.answers[i].length <= gap.len)) return;

      // REQ-SCORE-01
      const results = gaps.map(({ answer }, i) => ({
        answer,
        correct: msg.answers[i].toLowerCase() === answer
      }));
      const correctCount = results.filter((result) => result.correct).length;
      // REQ-REVIEW-01
      const errorCount = results.length - correctCount;
      const reviewMsPerError = raceLength === 'sprint' ? SPRINT_REVIEW_MS_PER_ERROR : REVIEW_MS_PER_ERROR;
      const baseReviewMs = raceLength === 'long-distance' && errorCount > 0 ? LONG_DISTANCE_REVIEW_BASE_MS : 0;
      const reviewMs = baseReviewMs + errorCount * reviewMsPerError;
      // REQ-SCORE-01, REQ-SCORE-02
      player.score += correctCount;
      if (player.score >= scoreTarget()) {
        finishGame();
        broadcast(stateMsg());
        return;
      }
      // REQ-REVIEW-01
      player.nextAt = Date.now() + reviewMs;
      send(ws, { type: 'result', index: player.passage, results, reviewMs });
      broadcast(stateMsg());
    }

    // REQ-REVIEW-01, REQ-PASSAGE-02, REQ-SCORE-02
    if (msg.type === 'next' && player.nextAt && Date.now() >= player.nextAt) {
      player.passage++;
      player.nextAt = 0;
      if (raceLength === 'long-distance' || player.passage < raceTexts.passages.length) {
        sendPassage(ws, player);
      } else {
        player.done = true;
        send(ws, { type: 'complete', score: player.score });
        finishIfComplete();
        broadcast(stateMsg());
      }
    }
  });

  // REQ-SESSION-01, REQ-SETUP-01, REQ-START-01, REQ-PASSAGE-01
  ws.on('close', () => {
    players.delete(ws);
    if (players.size === 0) {
      clearTimeout(startTimer);
      startTimer = undefined;
      phase = 'lobby';
      finalScores = null;
      raceLength = null;
      difficulty = null;
      raceTexts = null;
    } else finishIfComplete();
    broadcast(stateMsg());
  });
});

// REQ-HOST-01
server.listen(PORT, () => console.log(`Listening at http://localhost:${PORT}`));
