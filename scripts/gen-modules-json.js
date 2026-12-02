// Generates public/modules.json from lessons.js (the single source of
// truth for the curriculum). The logged-out homepage cannot call
// /api/modules (it requires auth), so it fetches this static catalogue
// instead — same titles/descriptions/levels/lesson counts as the API
// returns, with no hand-typed copies. Re-run after any lessons.js change:
//   node scripts/gen-modules-json.js
const fs = require('fs');
const path = require('path');
const lessons = require('../lessons.js');
const arr = Array.isArray(lessons) ? lessons : lessons.modules;
const out = {
  generatedFrom: 'lessons.js',
  modules: arr.map(m => ({
    id: m.id,
    title: m.title,
    level: m.level,
    description: m.description,
    lessonCount: m.lessons.length,
    lessonTitles: m.lessons.map(l => l.title),
    quizCount: (m.quiz || []).length,
  })),
};
fs.writeFileSync(
  path.join(__dirname, '..', 'public', 'modules.json'),
  JSON.stringify(out, null, 2) + '\n'
);
console.log('Wrote public/modules.json:', out.modules.length, 'modules,',
  out.modules.reduce((a, m) => a + m.lessonCount, 0), 'lessons');
