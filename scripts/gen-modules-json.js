// Generates public/modules.json from lessons.js (the single source of
// truth for the curriculum). The logged-out homepage cannot call
// /api/modules (it requires auth), so it fetches this static catalogue
// instead — same titles/descriptions/levels/lesson counts as the API
// returns, with no hand-typed copies. Re-run after any lessons.js change:
//   node scripts/gen-modules-json.js
//
// lessons.js v2 shape: { version, levels: [{ id, title, order, courses:
// [{ id, title, order, level, description, prerequisites, lessons: [...],
// assessment: { questions: [...] } }] }], LEGACY_MODULES: {...} }.
// The file keeps a flat `modules` array (one entry per COURSE) so the
// current homepage — which renders one card per entry in `modules` —
// keeps working with accurate counts until the frontend is rewritten
// against `levels`. The `levels` tree is the canonical new structure.
const fs = require('fs');
const path = require('path');
const curriculum = require('../lessons.js');
const levels = curriculum.levels || [];
const courses = levels.flatMap(lv => (lv.courses || []).map(c => ({ ...c, levelId: lv.id })));
const totalLessons = courses.reduce((s, c) => s + (c.lessons || []).length, 0);
const totalMinutes = courses.reduce((s, c) => s + (c.lessons || []).reduce((a, l) => a + (l.estMinutes || 0), 0), 0);

const courseEntry = c => ({
  id: c.id,
  title: c.title,
  level: c.level,
  description: c.description,
  prerequisites: c.prerequisites || [],
  lessonCount: (c.lessons || []).length,
  lessonTitles: (c.lessons || []).map(l => l.title),
  estMinutes: (c.lessons || []).reduce((a, l) => a + (l.estMinutes || 0), 0),
  quizCount: (c.assessment && c.assessment.questions ? c.assessment.questions.length : 0), // per-course assessment questions
});

const out = {
  generatedFrom: 'lessons.js',
  version: curriculum.version || 2,
  totalLevels: levels.length,
  totalCourses: courses.length,
  totalLessons,
  totalMinutes,
  levels: levels.map(lv => ({
    id: lv.id,
    title: lv.title,
    order: lv.order,
    courses: (lv.courses || []).map(courseEntry),
  })),
  // Homepage compatibility: the current homepage renders j.modules, one
  // card per entry. Each course is one learning path (37 paths, 203 lessons).
  modules: courses.map(courseEntry),
};
fs.writeFileSync(
  path.join(__dirname, '..', 'public', 'modules.json'),
  JSON.stringify(out, null, 2) + '\n'
);
console.log('Wrote public/modules.json:', out.totalLevels, 'levels,', out.totalCourses, 'courses,',
  out.totalLessons, 'lessons,', out.totalMinutes, 'minutes');
