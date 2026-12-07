// REQ-PICTURE-ASSET-01, REQ-PICTURE-RACE-01, REQ-PICTURE-REVIEW-01
const pictures = require('../tasks/pictures.json');
const { gradePicture } = require('./picture-grader');

const PICTURE_POINTS = 10;
const PREVIEW_MS = 15_000;
const WRITING_MS = 60_000;
const MULTIPLAYER_REVIEW_MS = 60_000;
const GRADING_TIMEOUT_MS = 75_000;
const MAX_DESCRIPTION_LENGTH = 1000;

// REQ-PICTURE-RACE-01, REQ-PICTURE-ASSET-01, REQ-PICTURE-GRADE-01, REQ-PICTURE-REVIEW-01, REQ-RACE-END-01
function createPictureRace({ raceId, entrants, send, broadcast, finish }) {
  const playerIds = new Set(entrants.map(([, player]) => player.id));
  let round;

  // REQ-PICTURE-ASSET-01, REQ-PICTURE-RACE-01
  function showPicture(index) {
    const picture = pictures[index];
    const current = {
      index, picture, phase: 'preview', deadline: performance.now() + PREVIEW_MS,
      entries: new Map(entrants.map(([, { id }]) => [id, { draft: '', submitted: false, ready: false }]))
    };
    round = current;
    current.timer = setTimeout(() => beginWriting(current), PREVIEW_MS);
    for (const [ws] of entrants) {
      send(ws, {
        type: 'picture-round', raceId, index, image: picture.image,
        total: pictures.length, maxPoints: PICTURE_POINTS, maxLength: MAX_DESCRIPTION_LENGTH,
        previewMs: Math.max(0, Math.ceil(current.deadline - performance.now())),
        writingMs: WRITING_MS
      });
    }
  }

  // REQ-PICTURE-RACE-01, REQ-RACE-END-01
  function beginWriting(current) {
    if (round !== current || current.phase !== 'preview') return;
    clearTimeout(current.timer);
    current.phase = 'writing';
    current.deadline = performance.now() + WRITING_MS;
    current.timer = setTimeout(() => closeWriting(current), WRITING_MS);
    for (const [ws] of entrants) {
      send(ws, {
        type: 'picture-writing', raceId, index: current.index,
        writingMs: Math.max(0, Math.ceil(current.deadline - performance.now()))
      });
    }
  }

  // REQ-PICTURE-RACE-01, REQ-PICTURE-GRADE-01, REQ-PICTURE-REVIEW-01, REQ-RACE-END-01
  async function closeWriting(current) {
    if (round !== current || current.phase !== 'writing') return;
    clearTimeout(current.timer);
    current.phase = 'grading';
    current.grading = new AbortController();
    const signal = AbortSignal.any([current.grading.signal, AbortSignal.timeout(GRADING_TIMEOUT_MS)]);
    const answers = entrants.map(([, { id }]) => current.entries.get(id).draft.trim());
    for (const [ws] of entrants) {
      send(ws, { type: 'picture-wait', raceId, index: current.index, stage: 'grading' });
    }

    let grades;
    try {
      grades = await Promise.all(answers.map((answer) => gradePicture(answer, current.picture.facts, signal)));
    } catch (error) {
      current.grading.abort();
      if (round !== current) return;
      console.warn('Ollama grading failed for a picture round:', error.message);
    }

    if (round !== current) return;
    current.grading = null;
    if (grades) {
      entrants.forEach(([, player], index) => { player.score += grades[index].score; });
      broadcast();
    }

    const { title, artist, source } = current.picture;
    const timedReview = entrants.length > 1;
    current.phase = 'review';
    current.deadline = timedReview ? performance.now() + MULTIPLAYER_REVIEW_MS : null;
    current.timer = timedReview ? setTimeout(() => advance(current), MULTIPLAYER_REVIEW_MS) : undefined;
    entrants.forEach(([ws], index) => {
      send(ws, {
        type: 'picture-review', raceId, index: current.index,
        reviewMs: timedReview ? Math.max(0, Math.ceil(current.deadline - performance.now())) : null,
        final: current.index === pictures.length - 1,
        answer: answers[index], grade: grades?.[index] ?? null, title, artist, source
      });
    });
  }

  // REQ-PICTURE-RACE-01, REQ-PICTURE-REVIEW-01
  function advance(current) {
    if (round !== current) return;
    cancel();
    if (current.index + 1 === pictures.length) finish();
    else showPicture(current.index + 1);
  }

  // REQ-PICTURE-RACE-01, REQ-RACE-END-01
  function cancel() {
    clearTimeout(round?.timer);
    round?.grading?.abort();
    round = undefined;
  }

  // REQ-PICTURE-RACE-01, REQ-PICTURE-REVIEW-01, REQ-RACE-END-01
  function handle(ws, playerId, message) {
    const current = round;
    if (!current || message.raceId !== raceId || message.index !== current.index) return;
    const entry = current.entries.get(playerId);
    if (!entry) return;

    if (current.phase === 'preview' && performance.now() >= current.deadline) beginWriting(current);

    if (current.phase === 'writing') {
      if (performance.now() >= current.deadline) {
        void closeWriting(current);
        return;
      }
      if (entry.submitted || (message.type !== 'picture-draft' && message.type !== 'picture-submit')
        || typeof message.answer !== 'string' || message.answer.length > MAX_DESCRIPTION_LENGTH) return;
      entry.draft = message.answer;
      if (message.type === 'picture-draft') return;

      entry.submitted = true;
      if (Array.from(current.entries.values()).every(({ submitted }) => submitted)) {
        void closeWriting(current);
      } else {
        send(ws, { type: 'picture-wait', raceId, index: current.index, stage: 'submitted' });
      }
    } else if (current.phase === 'review' && message.type === 'picture-ready') {
      entry.ready = true;
      const reviewExpired = current.deadline !== null && performance.now() >= current.deadline;
      if (reviewExpired || Array.from(current.entries.values()).every(({ ready }) => ready)) {
        advance(current);
      }
    }
  }

  return { start: () => showPicture(0), hasPlayer: (id) => playerIds.has(id), handle, cancel };
}

module.exports = { createPictureRace, pictures, PICTURE_POINTS };
