// REQ-READING-TASK-01
const fs = require('node:fs');
const path = require('node:path');

// REQ-READING-TASK-01, REQ-READING-PLAY-01
function loadReadingTask(folder) {
  const file = path.join(__dirname, '..', 'tasks', folder, 'interactive-reading.json');
  const { opening, words, bridge, ending, highlights, idea, title } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const parts = opening.split('{}');
  const choices = [...words, bridge, idea, title];
  if (words.length < 3 || parts.length !== words.length + 1 || !ending.trim()
    || !choices.every(({ options, answer }) => Array.isArray(options) && options.length >= 2
      && new Set(options).size === options.length
      && options.every((option) => typeof option === 'string' && option.trim())
      && options.includes(answer))) {
    throw new Error(`Incomplete reading passage or choices in ${file}`);
  }

  const first = words.map(({ answer }, index) => parts[index] + answer).join('') + parts.at(-1);
  const passage = `${first}\n\n${bridge.answer}\n\n${ending}`;
  if (highlights.length !== 2 || !highlights.every(({ prompt, answer }) =>
    prompt.trim() && answer.trim() && passage.split(answer).length === 2)) {
    throw new Error(`Expected two questions with unique excerpts in ${file}`);
  }

  const steps = [
    { title: 'Complete the Sentences', prompt: 'Choose the best word for each blank.',
      parts, options: words.map(({ options }) => options), answers: words.map(({ answer }) => answer) },
    { title: 'Complete the Passage', prompt: 'Choose the sentence that fits between the two parts.',
      passage: `${first}\n\n[Missing sentence]\n\n${ending}`, options: [bridge.options], answers: [bridge.answer] },
    ...highlights.map(({ prompt, answer }) => ({ title: 'Highlight the Answer', prompt, passage, answers: [answer] })),
    { title: 'Identify the Idea', prompt: 'Choose the main idea of the passage.',
      passage, options: [idea.options], answers: [idea.answer] },
    { title: 'Title the Passage', prompt: 'Choose the best title for the passage.',
      passage, options: [title.options], answers: [title.answer] }
  ];
  return {
    steps,
    maxPoints: steps.reduce((total, { answers }) => total + answers.length, 0),
    minutes: folder === 'b2' ? 7 : 8
  };
}

// REQ-READING-PLAY-01, REQ-READING-RESULT-01
function gradeReadingStep({ options, passage, answers }, response) {
  if (options) {
    if (!Array.isArray(response) || response.length !== answers.length
      || !options.every((list, index) => list.includes(response[index]))) return null;
    return answers.map((answer, index) => ({ answer, correct: answer === response[index] }));
  }
  const { start, end } = response ?? {};
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > passage.length) return null;
  const excerpt = passage.slice(start, end);
  if (!excerpt.trim()) return null;
  const normalize = (text) => text.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, '').replace(/\s+/g, ' ').toLowerCase();
  return [{ answer: answers[0], correct: normalize(excerpt) === normalize(answers[0]) }];
}

// REQ-READING-TASK-01, REQ-READING-PLAY-01, REQ-READING-RESULT-01
module.exports = { loadReadingTask, gradeReadingStep };
