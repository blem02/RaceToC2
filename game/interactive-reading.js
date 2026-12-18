// REQ-READING-TASK-01
const fs = require('node:fs');
const path = require('node:path');
const { parseReadingTask, gradeReadingStep } = require('./reading-bank');

// REQ-READING-TASK-01
function loadReadingTask(folder) {
  const file = path.join(__dirname, '..', 'tasks', folder, 'interactive-reading.json');
  return parseReadingTask(folder, JSON.parse(fs.readFileSync(file, 'utf8')));
}

// REQ-READING-TASK-01, REQ-READING-PLAY-01
module.exports = { loadReadingTask, gradeReadingStep };
