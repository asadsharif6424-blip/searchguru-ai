// SearchGuru AI — standalone Express server (Hostinger Web App / Node hosting)
// Data is stored in data/db.json (file-based). No native modules required.
// Tutor: built-in knowledge base by default; live GPT if OPENAI_API_KEY is set.
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib'); // gzip via Node built-in only — no new dependency
const curriculum = require('./lessons'); // v2: { version, levels, LEGACY_MODULES }

// ---------- curriculum indexes (lessons.js v2: 3 levels x 37 courses, 203 lessons) ----------
// Lesson IDs are immutable — progress rows are keyed by ID. These indexes
// are built once at boot from lessons.js; nothing here mutates the data.
const LEGACY_MODULES = curriculum.LEGACY_MODULES || {};
const LEVELS = curriculum.levels || [];
const ALL_COURSES = LEVELS.flatMap(lv => lv.courses || []);
const ALL_LESSONS = ALL_COURSES.flatMap(c => c.lessons || []);
const LESSON_BY_ID = new Map(ALL_LESSONS.map(l => [l.id, l]));
const COURSE_BY_ID = new Map(ALL_COURSES.map(c => [c.id, c]));
const COURSE_OF_LESSON = new Map();
ALL_COURSES.forEach(c => (c.lessons || []).forEach(l => COURSE_OF_LESSON.set(l.id, c)));
const findLesson = id => LESSON_BY_ID.get(id) || null;
const findCourse = id => COURSE_BY_ID.get(id) || null;
// First new course a legacy module's lessons landed in (map §6 Q6): a
// legacy moduleId on a custom lesson maps here during the transition.
const LEGACY_FIRST_COURSE = { m1: 'B02', m2: 'I05', m3: 'B07', m4: 'B08', m5: 'B11', m6: 'B10', m7: 'I10' };
// Strip `answer` from questions for any client response — answers never
// leave the server (same rule as the exam-token pattern).
const stripAnswers = qs => (qs || []).map(q => { const { answer, ...rest } = q; return rest; });
// Shuffle question order AND option order server-side per request.
// Returns { questions (no answers), answers: correct option index per question }.
function shuffleQuestions(qs) {
  const order = qs.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [order[i], order[j]] = [order[j], order[i]]; }
  const questions = [], answers = [];
  for (const oi of order) {
    const q = qs[oi];
    const oOrder = q.options.map((_, i) => i);
    for (let i = oOrder.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [oOrder[i], oOrder[j]] = [oOrder[j], oOrder[i]]; }
    const { answer, ...rest } = q;
    questions.push({ ...rest, options: oOrder.map(i => q.options[i]) });
    answers.push(oOrder.indexOf(q.answer));
  }
  return { questions, answers };
}
// Full lesson for the client: all 11-part content, quiz questions WITHOUT answers.
function publicLesson(l) { const { quiz, ...rest } = l; return { ...rest, quiz: stripAnswers(quiz) }; }
function publicCourse(c) {
  return { id: c.id, title: c.title, order: c.order, level: c.level, description: c.description,
    prerequisites: c.prerequisites || [], legacyModuleId: c.legacyModuleId || null,
    lessons: (c.lessons || []).map(publicLesson),
    assessment: c.assessment ? { id: c.assessment.id, title: c.assessment.title, passMark: c.assessment.passMark,
      timeLimitMinutes: c.assessment.timeLimitMinutes, questionCount: c.assessment.questions.length,
      questions: stripAnswers(c.assessment.questions) } : null };
}
// Approved custom lessons (admin-approved, map §6 Q6): listed separately so
// the 203-lesson curriculum stays pure; each carries courseId and/or moduleId.
function approvedCustomLessons() { return (db.customLessons || []).filter(l => l.status === 'approved'); }
function publicCurriculum() {
  return { version: curriculum.version || 2,
    levels: LEVELS.map(lv => ({ id: lv.id, title: lv.title, order: lv.order, courses: (lv.courses || []).map(publicCourse) })),
    customLessons: approvedCustomLessons().map(l => ({ id: l.id, title: l.title, content: l.content || '', moduleId: l.moduleId || null, courseId: l.courseId || null })),
    totals: { levels: LEVELS.length, courses: ALL_COURSES.length, lessons: ALL_LESSONS.length,
      totalMinutes: ALL_LESSONS.reduce((s, l) => s + (l.estMinutes || 0), 0) } };
}
// Light boot shape (FINDINGS-3 R2): levels/courses with per-lesson
// id/title/estMinutes/intro only — no lesson bodies, no assessments.
// The Learn list needs the intro; everything else (explanation, examples,
// tutorial, tools, mistakes, exercise, quiz, summary, sources) comes from
// GET /api/lessons/:id when a lesson is opened. Lesson objectives are NOT
// in the light shape: global search and related-lessons score on
// title + intro until a lesson's full body is loaded.
function publicCurriculumLight() {
  return { version: curriculum.version || 2,
    levels: LEVELS.map(lv => ({ id: lv.id, title: lv.title, order: lv.order, courses: (lv.courses || []).map(c => ({ id: c.id, title: c.title, order: c.order, level: c.level, description: c.description,
      prerequisites: c.prerequisites || [], legacyModuleId: c.legacyModuleId || null, lessonCount: (c.lessons || []).length,
      lessons: (c.lessons || []).map(l => ({ id: l.id, title: l.title, courseId: l.courseId, estMinutes: l.estMinutes || 0, intro: l.intro || '' })) })) })),
    customLessons: approvedCustomLessons().map(l => ({ id: l.id, title: l.title, content: l.content || '', moduleId: l.moduleId || null, courseId: l.courseId || null })),
    totals: { levels: LEVELS.length, courses: ALL_COURSES.length, lessons: ALL_LESSONS.length,
      totalMinutes: ALL_LESSONS.reduce((s, l) => s + (l.estMinutes || 0), 0) } };
}
// Cached serialisation (FINDINGS-3 R2): the curriculum never changes at
// runtime except when an admin-approved custom lesson changes, so the
// JSON string is built once and reused instead of re-serialising 203
// lessons on every request. Invalidated by the admin lesson endpoints.
let _curriculumCache = { full: null, light: null };
function invalidateCurriculumCache() { _curriculumCache.full = null; _curriculumCache.light = null; }
function curriculumJson(light) {
  const key = light ? 'light' : 'full';
  if (!_curriculumCache[key]) _curriculumCache[key] = JSON.stringify(light ? publicCurriculumLight() : publicCurriculum());
  return _curriculumCache[key];
}
function sendCurriculum(res, light) {
  res.setHeader('Content-Type', 'application/json');
  res.send(curriculumJson(light));
}
// Legacy adapter: the OLD 7-module shape, synthesised from the new data
// (content = intro + explanation, keyPoints = objectives, assignment =
// exercise.task). The module quizzes are retired, so quizCount is 0.
function legacyModulesShape() {
  const approved = approvedCustomLessons();
  return Object.values(LEGACY_MODULES).map(lm => {
    const lessons = lm.lessons.map(ref => {
      const l = findLesson(ref.id); if (!l) return null;
      return { id: l.id, title: l.title, level: l.level,
        content: (l.intro || '') + '\n\n' + (l.explanation || ''),
        keyPoints: l.objectives || [], assignment: (l.exercise && l.exercise.task) || '' };
    }).filter(Boolean);
    const custom = approved.filter(x => x.moduleId === lm.id).map(x => ({ id: x.id, title: x.title, content: x.content || '',
      keyPoints: ['Custom lesson approved by the owner.'], assignment: 'Apply this lesson on a real page and measure the result.' }));
    return { id: lm.id, title: lm.title, level: lm.level, description: lm.description,
      lessons: [...lessons, ...custom], quizCount: 0, legacyQuizRetired: true, replacedByCourses: lm.replacedByCourses || [] };
  });
}

const PORT = process.env.PORT || 3000;
// Admin login (owner only) — username + password, NO PIN. The old Admin PIN
// is dead: nothing in this file accepts a PIN any more.
// There is NO built-in admin login in this file any more. The password
// itself is NEVER stored here — only the Hostinger env vars ADMIN_USERNAME
// and ADMIN_PASSWORD_HASH (format "salt:hexhash") unlock Admin. The owner
// can also change both from Admin > Security & data; that stores the new
// hash in data/db.json settings (never in a repo file). Without env vars
// or a changed password, Admin login fails.
const ADMIN_ENV_USERNAME = process.env.ADMIN_USERNAME || '';
const ADMIN_ENV_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH || '';
const SESSION_SECRET = process.env.SESSION_SECRET || 'searchguru-dev-secret-change-me';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';

const app = express();
// Wrap async route handlers so a thrown error returns 500 JSON instead of
// crashing the Node process (Express 4 does not catch async rejections).
const _ah = fn => (req, res, next) => { Promise.resolve(fn(req, res, next)).catch(next); };
['get', 'post', 'patch', 'delete', 'put'].forEach(m => {
  const _orig = app[m].bind(app);
  app[m] = (path, ...handlers) => _orig(path, ...handlers.map(f => (typeof f === 'function' && f.constructor.name === 'AsyncFunction') ? _ah(f) : f));
});
process.on('unhandledRejection', e => console.error('Unhandled rejection (process kept alive):', (e && e.stack) || e));
app.use(express.json({ limit: '1mb' }));
// Gzip responses (FINDINGS-3 R2/R6): buffers the response (fine for this
// app's payloads — the largest is the ~1.5 MB curriculum) and gzips
// JSON/HTML/CSS/JS/text bodies over 1 KB when the client accepts gzip.
// Skips ranged (206), already-encoded, 204/304 and tiny responses; the
// original Content-Length/ETag are replaced with the gzipped values.
app.use((req, res, next) => {
  if (req.method === 'HEAD' || req.headers.range) return next();
  if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return next();
  req._t0 = Date.now(); // NITS-2: start of server-side handling
  const chunks = [];
  let len = 0;
  const _write = res.write.bind(res);
  const _end = res.end.bind(res);
  const push = (chunk, encoding) => {
    if (chunk == null) return;
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
    chunks.push(b); len += b.length;
  };
  res.write = function (chunk, encoding, cb) {
    if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
    push(chunk, encoding);
    if (typeof cb === 'function') cb();
    return true;
  };
  res.end = function (chunk, encoding, cb) {
    if (typeof chunk === 'function') { cb = chunk; chunk = null; }
    else if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
    push(chunk, encoding);
    const body = Buffer.concat(chunks, len);
    // NITS-2: server-side time for this response — the next live check
    // can read it to tell server slowness apart from network slowness.
    try { res.setHeader('X-Response-Time', (Date.now() - (req._t0 || Date.now())) + 'ms'); } catch {}
    const ct = String(res.getHeader('Content-Type') || '');
    const status = res.statusCode;
    const skip = res.getHeader('Content-Encoding') || status === 204 || status === 304 || status === 206 ||
      len < 1024 || !/json|javascript|text|html|css|svg|xml/.test(ct);
    res.write = _write; res.end = _end;
    if (skip) { if (len) _write(body); return _end(cb); }
    try {
      const gz = zlib.gzipSync(body);
      res.removeHeader('Content-Length');
      res.removeHeader('ETag');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', gz.length);
      _write(gz);
      return _end(cb);
    } catch { if (len) _write(body); return _end(cb); }
  };
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

// ---------- security headers + rate limiting (Stage 1) ----------
app.set('trust proxy', 1); // exactly 1 hop (Hostinger's proxy); X-Forwarded-For can no longer be freely spoofed
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});
// In-memory rate limit: 60 requests per minute per IP on /api/*.
const _rl = new Map();
app.use('/api/', (req, res, next) => {
  const now = Date.now();
  const key = req.ip || 'unknown';
  let e = _rl.get(key);
  if (!e || now - e.start > 60000) { e = { start: now, count: 0 }; _rl.set(key, e); }
  if (_rl.size > 5000) for (const [k, v] of _rl) if (now - v.start > 60000) _rl.delete(k);
  e.count++;
  if (e.count > 60) return res.status(429).json({ error: 'Too many requests — please wait a minute and try again.' });
  next();
});

// ---------- tiny JSON database ----------
const DB_FILE = path.join(__dirname, 'data', 'db.json');
function defaultDb() {
  return { users: [], sessions: [], progress: [], quizAttempts: [], notes: [],
    certificates: [], customLessons: [], dailyOverrides: [], conversations: [], tokenUsage: [],
    reports: [], projects: [], notifications: [], dailyCompletions: [],
    lessonQuizAttempts: [], assessmentAttempts: [], bookmarks: [], assignmentSubmissions: [],
    settings: { appTitle: 'SearchGuru AI', tagline: 'Learn SEO, GEO & AEO — from zero to professional.', announcement: '', quizPassMark: 70, examPassMark: 70, examMinutes: 20, dailyPoints: 20 },
    adminTokens: [] };
}
const _DB_COLLECTIONS = ['users', 'sessions', 'progress', 'quizAttempts', 'notes', 'certificates', 'customLessons', 'dailyOverrides', 'conversations', 'tokenUsage', 'adminTokens', 'reports', 'projects', 'notifications', 'dailyCompletions', 'lessonQuizAttempts', 'assessmentAttempts', 'bookmarks', 'assignmentSubmissions'];
function ensureCollections(d) {
  for (const k of _DB_COLLECTIONS) if (!Array.isArray(d[k])) d[k] = [];
  if (!d.settings || typeof d.settings !== 'object') d.settings = defaultDb().settings;
  else d.settings = Object.assign(defaultDb().settings, d.settings);
  return d;
}
// NOTE: data/db.json is wiped on every Hostinger redeploy (live limitation —
// not fixed here; there is no database migration in this change). Durability
// here only covers crash/corruption of the local file: atomic writes + .bak.
function loadDb() {
  if (!fs.existsSync(DB_FILE)) return defaultDb(); // first run: no database yet
  try { return ensureCollections(Object.assign(defaultDb(), JSON.parse(fs.readFileSync(DB_FILE, 'utf8')))); }
  catch (e) {
    console.error('ERROR: data/db.json could not be read/parsed (' + (e && e.message) + '). Trying db.json.bak …');
    try { const d = ensureCollections(Object.assign(defaultDb(), JSON.parse(fs.readFileSync(DB_FILE + '.bak', 'utf8')))); console.error('Recovered data from db.json.bak.'); return d; }
    catch (e2) {
      console.error('ERROR: db.json.bak also unreadable/corrupt (' + (e2 && e2.message) + '). Starting with an EMPTY database — the corrupt files were NOT overwritten, recover them manually.');
      return defaultDb();
    }
  }
}
function saveDb(db) {
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  const tmp = DB_FILE + '.tmp';
  // NITS-3: compact JSON — the file is machine-read, and pretty-printing
  // doubled stringify + write cost on every save (incl. every audit).
  fs.writeFileSync(tmp, JSON.stringify(db));
  try { if (fs.existsSync(DB_FILE)) fs.copyFileSync(DB_FILE, DB_FILE + '.bak'); } catch {}
  fs.renameSync(tmp, DB_FILE); // atomic replace
}
let db = loadDb();
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString('hex');
const newSalt = () => crypto.randomBytes(16).toString('hex');
const token = () => crypto.randomBytes(32).toString('hex');
function authUser(req) {
  const t = (req.headers.authorization || '').replace('Bearer ', '') || req.headers['x-session'];
  if (!t) return null;
  const s = db.sessions.find(x => x.token === t && new Date(x.expires) > new Date());
  if (!s) return null;
  return db.users.find(u => u.id === s.userId) || null;
}
function requireAuth(req, res, next) {
  const u = authUser(req);
  if (!u) {
    // Distinct messages (FINDINGS-2 §3): no token at all vs a token whose
    // session row is gone (expired, or the account data was reset/wiped).
    const t = (req.headers.authorization || '').replace('Bearer ', '') || req.headers['x-session'];
    if (t) return res.status(401).json({ error: 'Your session has expired or the account data was reset. Please log in again.' });
    return res.status(401).json({ error: 'Please log in first.' });
  }
  req.user = u; next();
}
// Login is REQUIRED. All learning/tool endpoints below require a signed-in
// user; unauthenticated requests get 401 and never receive content or grading.
function requireAdmin(req, res, next) {
  const t = req.headers['x-admin-token'];
  if (!t || !db.adminTokens.find(x => x.token === t && new Date(x.expires) > new Date())) return res.status(403).json({ error: 'Admin is locked. Log in at /admin-login with the Admin ID and password.' });
  next();
}
// --- admin credentials: env override > owner-changed values in db.settings ---
// No built-in default: without env vars or a changed password, Admin login fails.
function parseEnvHash(v) {
  if (!v) return null;
  const i = v.indexOf(':');
  if (i > 0) return { salt: v.slice(0, i), hash: v.slice(i + 1) };
  return null;
}
function currentAdminCreds() {
  if (ADMIN_ENV_USERNAME || ADMIN_ENV_PASSWORD_HASH) {
    const envHash = parseEnvHash(ADMIN_ENV_PASSWORD_HASH);
    return { username: ADMIN_ENV_USERNAME || db.settings.adminUsername || '',
      salt: envHash ? envHash.salt : (db.settings.adminSalt || ''),
      hash: envHash ? envHash.hash : (db.settings.adminHash || ''),
      fromEnv: true };
  }
  return { username: db.settings.adminUsername || '',
    salt: db.settings.adminSalt || '',
    hash: db.settings.adminHash || '',
    fromEnv: false };
}
function verifyAdminPassword(pw, creds) {
  if (!pw || !creds || !creds.hash || !creds.salt) return false;
  try { return crypto.timingSafeEqual(Buffer.from(hashPw(pw, creds.salt), 'hex'), Buffer.from(creds.hash, 'hex')); }
  catch { return false; }
}
// Admin login rate limit: 5 wrong tries -> login paused for 5 minutes (per IP, in-memory).
const adminAttempts = new Map();
function adminLockInfo(req) {
  const key = req.ip || 'unknown';
  const a = adminAttempts.get(key) || { count: 0, lockedUntil: 0 };
  return { key, a };
}
const publicUser = u => ({ id: u.id, name: u.name, email: u.email, level: u.level, language: u.language, createdAt: u.createdAt });
const uid = p => p + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
// --- shared helpers (backend Phase 2-6) ---
function verifyUserPassword(pw, u) {
  if (!pw || !u || !u.hash || !u.salt) return false;
  try { return crypto.timingSafeEqual(Buffer.from(hashPw(pw, u.salt), 'hex'), Buffer.from(u.hash, 'hex')); }
  catch { return false; }
}
function deleteUserRows(userId) {
  db.users = db.users.filter(u => u.id !== userId);
  db.sessions = db.sessions.filter(x => x.userId !== userId);
  db.progress = db.progress.filter(x => x.userId !== userId);
  db.quizAttempts = db.quizAttempts.filter(x => x.userId !== userId);
  db.lessonQuizAttempts = (db.lessonQuizAttempts || []).filter(x => x.userId !== userId);
  db.assessmentAttempts = (db.assessmentAttempts || []).filter(x => x.userId !== userId);
  db.bookmarks = (db.bookmarks || []).filter(x => x.userId !== userId);
  db.assignmentSubmissions = (db.assignmentSubmissions || []).filter(x => x.userId !== userId);
  db.notes = (db.notes || []).filter(x => x.userId !== userId);
  db.certificates = (db.certificates || []).filter(x => x.userId !== userId);
  db.conversations = (db.conversations || []).filter(x => x.userId !== userId);
  db.reports = (db.reports || []).filter(x => x.userId !== userId);
  db.projects = (db.projects || []).filter(x => x.userId !== userId);
  db.dailyCompletions = (db.dailyCompletions || []).filter(x => x.userId !== userId);
  db.notifications = (db.notifications || []).filter(x => x.userId !== userId);
  db.tokenUsage = (db.tokenUsage || []).filter(x => x.userId !== userId);
}
// Points (H2, recalibrated map §6 Q4): best-score counting, never sum of re-takes.
// 5 per completed lesson + best assessment score once per course (max 8)
// + best exam score once + dailyPoints per correct daily completion.
// Grandfathered: best legacy module-quiz scores (old quizAttempts rows) still count.
// Tiers: Beginner 0+, Learner 250+, Achiever 600+, SEO Pro 1000+.
// Honest single-pass max = 203x5 lessons (1015) + 37x8 assessments (296)
// + exam 20 = 1,331 (before daily accrual).
function computePoints(userId) {
  const lessons = new Set(db.progress.filter(x => x.userId === userId).map(x => x.lessonId));
  let pts = lessons.size * 5;
  const bestA = {};
  (db.assessmentAttempts || []).filter(x => x.userId === userId)
    .forEach(a => { bestA[a.courseId] = Math.max(bestA[a.courseId] || 0, a.score || 0); });
  pts += Object.values(bestA).reduce((s, v) => s + v, 0);
  const best = {};
  db.quizAttempts.filter(x => x.userId === userId && x.type !== 'exam' && x.moduleId)
    .forEach(a => { best[a.moduleId] = Math.max(best[a.moduleId] || 0, a.score || 0); });
  pts += Object.values(best).reduce((s, v) => s + v, 0);
  pts += Math.max(0, ...db.quizAttempts.filter(x => x.userId === userId && x.type === 'exam').map(a => a.score || 0));
  pts += (db.dailyCompletions || []).filter(x => x.userId === userId && x.correct).length * (db.settings.dailyPoints || 20);
  return pts;
}
function tierFor(p) { return p >= 1000 ? 'SEO Pro' : p >= 600 ? 'Achiever' : p >= 250 ? 'Learner' : 'Beginner'; }
// Consecutive-day activity streak from REAL records only: any progress row,
// lesson-quiz attempt, assessment attempt, legacy quiz/exam attempt, or
// correct daily completion on a day counts as activity that day. A streak
// ending yesterday still counts (no activity today yet is not a break).
function activityStreak(userId) {
  const days = new Set();
  const add = a => { if (a) days.add(String(a).slice(0, 10)); };
  db.progress.filter(x => x.userId === userId).forEach(x => add(x.at));
  db.quizAttempts.filter(x => x.userId === userId).forEach(x => add(x.at));
  (db.lessonQuizAttempts || []).filter(x => x.userId === userId).forEach(x => add(x.at));
  (db.assessmentAttempts || []).filter(x => x.userId === userId).forEach(x => add(x.at));
  (db.dailyCompletions || []).filter(x => x.userId === userId && x.correct).forEach(x => add(x.date));
  const d = new Date(); d.setUTCHours(0, 0, 0, 0);
  if (!days.has(d.toISOString().slice(0, 10))) d.setUTCDate(d.getUTCDate() - 1);
  let streak = 0;
  while (days.has(d.toISOString().slice(0, 10))) { streak++; d.setUTCDate(d.getUTCDate() - 1); }
  return streak;
}
// Everything the Learn dashboard needs, from real records only — no
// invented numbers. Used by GET /api/progress (as `summary`) and
// GET /api/learn/summary.
function buildLearnSummary(userId) {
  const completedIds = db.progress.filter(x => x.userId === userId).map(x => x.lessonId);
  const completedSet = new Set(completedIds);
  const quizPasses = new Set((db.lessonQuizAttempts || []).filter(x => x.userId === userId && x.passed).map(x => x.lessonId));
  const bestLessonQuiz = {};
  (db.lessonQuizAttempts || []).filter(x => x.userId === userId).forEach(a => { bestLessonQuiz[a.lessonId] = Math.max(bestLessonQuiz[a.lessonId] || 0, a.score || 0); });
  const assessmentBest = {};
  (db.assessmentAttempts || []).filter(x => x.userId === userId).forEach(a => { assessmentBest[a.courseId] = Math.max(assessmentBest[a.courseId] || 0, a.score || 0); });
  const assessmentPassed = new Set((db.assessmentAttempts || []).filter(x => x.userId === userId && x.passed).map(x => x.courseId));
  const certCourseIds = new Set(db.certificates.filter(c => c.userId === userId).map(c => c.moduleId));
  const points = computePoints(userId);
  const levels = LEVELS.map(lv => {
    const courses = lv.courses || [];
    const lessons = courses.flatMap(c => c.lessons || []);
    const done = lessons.filter(l => completedSet.has(l.id)).length;
    return { id: lv.id, title: lv.title, totalLessons: lessons.length, completedLessons: done,
      totalCourses: courses.length, certifiedCourses: courses.filter(c => certCourseIds.has(c.id)).length };
  });
  const courses = ALL_COURSES.map(c => {
    const ls = c.lessons || [];
    const done = ls.filter(l => completedSet.has(l.id)).length;
    return { courseId: c.id, title: c.title, level: c.level, order: c.order, totalLessons: ls.length,
      completedLessons: done, pct: ls.length ? Math.round(done / ls.length * 100) : 0,
      assessmentPassed: assessmentPassed.has(c.id), assessmentBest: (assessmentBest[c.id] === undefined ? null : assessmentBest[c.id]),
      certificate: certCourseIds.has(c.id) };
  });
  const nextLesson = ALL_LESSONS.find(l => !completedSet.has(l.id)) || null;
  const recentlyStudied = [
    ...db.progress.filter(x => x.userId === userId).map(x => ({ kind: 'lesson-complete', lessonId: x.lessonId, at: x.at })),
    ...(db.lessonQuizAttempts || []).filter(x => x.userId === userId).map(x => ({ kind: 'lesson-quiz', lessonId: x.lessonId, score: x.score, passed: x.passed, at: x.at })),
    ...(db.assessmentAttempts || []).filter(x => x.userId === userId).map(x => ({ kind: 'assessment', courseId: x.courseId, score: x.score, passed: x.passed, at: x.at })),
  ].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 10);
  const bookmarks = (db.bookmarks || []).filter(b => b.userId === userId).map(b => b.lessonId);
  const assignments = (db.assignmentSubmissions || []).filter(a => a.userId === userId);
  return { completed: completedIds, quizPassedLessons: [...quizPasses], bestLessonQuiz, assessmentBest,
    assessmentPassed: [...assessmentPassed], points, tier: tierFor(points), streak: activityStreak(userId),
    levels, courses,
    nextLesson: nextLesson ? { id: nextLesson.id, title: nextLesson.title, courseId: nextLesson.courseId, level: nextLesson.level } : null,
    recentlyStudied, bookmarks,
    assignments: { submitted: assignments.length, lessons: [...new Set(assignments.map(a => a.lessonId))] },
    totals: { lessons: ALL_LESSONS.length, courses: ALL_COURSES.length, levels: LEVELS.length,
      totalMinutes: ALL_LESSONS.reduce((s, l) => s + (l.estMinutes || 0), 0) } };
}
function notifyUser(userId, kind, text) {
  if (!Array.isArray(db.notifications)) db.notifications = [];
  db.notifications.push({ id: uid('nt'), userId, kind, text, at: new Date().toISOString(), read: false });
}
const REPORT_TYPES = ['seo-audit', 'keyword', 'technical', 'geo', 'aeo', 'content', 'competitor'];
function createReport(userId, f, opts = {}) {
  if (!Array.isArray(db.reports)) db.reports = [];
  let results = (f.results === undefined ? null : f.results);
  try {
    if (results && Buffer.byteLength(JSON.stringify(results), 'utf8') > 200 * 1024)
      results = { truncated: true, note: 'Results exceeded 200 KB and were stored in truncated form.' };
  } catch { results = { truncated: true, note: 'Results could not be stored.' }; }
  const r = { id: uid('r'), userId, type: f.type, tool: f.tool || f.type, title: String(f.title || f.type),
    url: f.url || null, topic: f.topic || null, score: (f.score === undefined ? null : f.score),
    summary: f.summary || '', results, createdAt: new Date().toISOString(),
    projectId: f.projectId || null, resolvedIssues: [], previousScore: (f.previousScore === undefined ? null : f.previousScore) };
  db.reports.push(r);
  // NITS-3: callers that already respond with the report id can defer the
  // synchronous disk write until after the response is sent.
  if (!opts.deferSave) saveDb(db);
  return r;
}
// De-duplicated certificate issue (quiz + exam share this). Returns {cert, created}.
function issueCertificate(userId, moduleId, title) {
  const ex = db.certificates.find(c => c.userId === userId && c.moduleId === moduleId);
  if (ex) return { cert: ex, created: false };
  const c = { id: uid('c'), userId, moduleId, title, at: new Date().toISOString() };
  db.certificates.push(c);
  notifyUser(userId, 'certificate', 'Certificate earned: ' + title);
  return { cert: c, created: true };
}
const PUBLIC_SETTINGS_KEYS = ['appTitle', 'tagline', 'announcement', 'quizPassMark', 'examPassMark', 'examMinutes', 'dailyPoints'];
const ADMIN_SETTINGS_KEYS = ['appTitle', 'tagline', 'announcement', 'quizPassMark', 'examPassMark', 'examMinutes', 'dailyPoints'];
function publicSettings() { const o = {}; for (const k of PUBLIC_SETTINGS_KEYS) o[k] = db.settings[k]; return o; }
function escHtml(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function csvCell(v) { const s = String(v == null ? '' : v).replace(/\r?\n/g, ' '); return /[",]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
// One-time exam tokens (in-memory only; issued by GET /api/exam, consumed by POST /api/exam/submit).
const examTokens = new Map();

// ---------- auth ----------
app.post('/api/auth/signup', (req, res) => {
  const { name, email, password, level, language } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Please enter your full name.' });
  const em = String(email || '').toLowerCase().trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) return res.status(400).json({ error: 'Please enter a valid email address, e.g. name@example.com.' });
  if (!password || password.length < 6) return res.status(400).json({ error: 'Password is too weak: use at least 6 characters.' });
  if (db.users.find(u => u.email === em)) return res.status(400).json({ error: 'An account with this email already exists. Please log in instead.' });
  const salt = newSalt();
  const user = { id: 'u' + Date.now(), name: String(name).trim(), email: em, salt, hash: hashPw(password, salt), level: level || 'Beginner', language: language || 'English', createdAt: new Date().toISOString(), lastLogin: new Date().toISOString() };
  db.users.push(user);
  const sess = { token: token(), userId: user.id, expires: new Date(Date.now() + 30 * 864e5).toISOString() };
  db.sessions.push(sess); saveDb(db);
  res.json({ user: publicUser(user), token: sess.token });
});
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'Please enter both your email and password.' });
  const u = db.users.find(x => x.email === String(email || '').toLowerCase().trim());
  if (!u) return res.status(401).json({ error: 'No account found for this email. Please sign up first.' });
  if (!verifyUserPassword(password || '', u)) return res.status(401).json({ error: 'Wrong password for this email. Please try again, or sign up with a different email.' });
  u.lastLogin = new Date().toISOString();
  const sess = { token: token(), userId: u.id, expires: new Date(Date.now() + 30 * 864e5).toISOString() };
  db.sessions.push(sess); saveDb(db);
  res.json({ user: publicUser(u), token: sess.token });
});
app.post('/api/auth/logout', (req, res) => { const t = (req.headers.authorization || '').replace('Bearer ', ''); db.sessions = db.sessions.filter(s => s.token !== t); saveDb(db); res.json({ ok: true }); });
app.get('/api/auth/me', (req, res) => { const u = authUser(req); res.json({ user: u ? publicUser(u) : null }); });
// Change password: current password required, new password min 8 chars.
app.post('/api/auth/change-password', requireAuth, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!verifyUserPassword(currentPassword || '', req.user)) return res.status(401).json({ error: 'Current password is wrong.' });
  if (!newPassword || String(newPassword).length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  const salt = newSalt(); req.user.salt = salt; req.user.hash = hashPw(newPassword, salt); saveDb(db);
  res.json({ ok: true });
});
// Edit profile. Language is English or Roman Urdu only — Urdu (script) is
// deliberately NOT offered: the tutor cannot answer Urdu-script questions.
app.patch('/api/auth/profile', requireAuth, (req, res) => {
  const { name, level, language } = req.body || {};
  if (name !== undefined) { if (!String(name).trim()) return res.status(400).json({ error: 'Name cannot be empty.' }); req.user.name = String(name).trim(); }
  if (level !== undefined) { if (!['Beginner', 'Intermediate', 'Advanced'].includes(level)) return res.status(400).json({ error: 'Level must be Beginner, Intermediate or Advanced.' }); req.user.level = level; }
  if (language !== undefined) { if (!['English', 'Roman Urdu'].includes(language)) return res.status(400).json({ error: 'Language must be English or Roman Urdu.' }); req.user.language = language; }
  saveDb(db); res.json({ user: publicUser(req.user) });
});
// Export own data (JSON).
app.get('/api/auth/export', requireAuth, (req, res) => {
  const id = req.user.id;
  res.json({ user: publicUser(req.user),
    progress: db.progress.filter(x => x.userId === id), quizAttempts: db.quizAttempts.filter(x => x.userId === id),
    lessonQuizAttempts: (db.lessonQuizAttempts || []).filter(x => x.userId === id),
    assessmentAttempts: (db.assessmentAttempts || []).filter(x => x.userId === id),
    bookmarks: (db.bookmarks || []).filter(x => x.userId === id),
    assignmentSubmissions: (db.assignmentSubmissions || []).filter(x => x.userId === id),
    certificates: db.certificates.filter(x => x.userId === id), notes: (db.notes || []).filter(x => x.userId === id),
    conversations: (db.conversations || []).filter(x => x.userId === id), reports: (db.reports || []).filter(x => x.userId === id),
    projects: (db.projects || []).filter(x => x.userId === id), dailyCompletions: (db.dailyCompletions || []).filter(x => x.userId === id),
    notifications: (db.notifications || []).filter(x => x.userId === id) });
});
// Log out everywhere: delete all sessions for this user.
app.post('/api/auth/logout-all', requireAuth, (req, res) => {
  db.sessions = db.sessions.filter(x => x.userId !== req.user.id); saveDb(db); res.json({ ok: true });
});
// Delete own account + all own rows (password required).
app.delete('/api/auth/account', requireAuth, (req, res) => {
  const { password } = req.body || {};
  if (!verifyUserPassword(password || '', req.user)) return res.status(401).json({ error: 'Password is wrong — account was not deleted.' });
  deleteUserRows(req.user.id); saveDb(db); res.json({ ok: true });
});

// ---------- learning ----------
app.get('/api/settings', (req, res) => res.json({ settings: publicSettings(), gptEnabled: !!OPENAI_API_KEY })); // allow-listed only — never adminUsername/adminSalt/adminHash
app.get('/api/modules', requireAuth, (req, res) => {
  // New structure by default (levels -> courses -> lessons, full content,
  // quiz/assessment answers stripped). ?legacy=1 serves the OLD 7-module
  // shape synthesised from the new data, for code still expecting it.
  if (req.query.legacy === '1') return res.json({ modules: legacyModulesShape(), legacy: true,
    note: 'Legacy 7-module shape. The module quizzes have retired; use /api/curriculum for the current 3-level, 37-course structure.' });
  // ?light=1 serves the light boot shape (FINDINGS-3 R2); the full shape
  // is served from the cached serialisation, never rebuilt per request.
  sendCurriculum(res, req.query.light === '1');
});
app.get('/api/curriculum', requireAuth, (req, res) => sendCurriculum(res, req.query.light === '1'));
// Full lesson body for one lesson (FINDINGS-3 R2): the light curriculum
// carries no lesson bodies, so a lesson is fetched in full when opened.
// Quiz answers are stripped, as in publicCourse().
app.get('/api/lessons/:lessonId', requireAuth, (req, res) => {
  const lesson = findLesson(req.params.lessonId);
  if (!lesson) return res.status(404).json({ error: 'Lesson not found.' });
  const course = COURSE_OF_LESSON.get(lesson.id);
  res.json(Object.assign({}, publicLesson(lesson), { courseId: lesson.courseId, courseTitle: course ? course.title : null }));
});
app.get('/api/progress', requireAuth, (req, res) => {
  const p = db.progress.filter(x => x.userId === req.user.id);
  const q = db.quizAttempts.filter(x => x.userId === req.user.id);
  const points = computePoints(req.user.id);
  // quizAttempts = legacy field (ALL rows incl. exam, kept for the current
  // frontend). examAttempts = exam rows only; quizOnlyAttempts = quiz rows only.
  // lessonQuizAttempts / assessmentAttempts = the new gated-quiz records.
  res.json({ completed: p.map(x => x.lessonId), quizAttempts: q, quizOnlyAttempts: q.filter(x => x.type !== 'exam'), examAttempts: q.filter(x => x.type === 'exam'),
    lessonQuizAttempts: (db.lessonQuizAttempts || []).filter(x => x.userId === req.user.id),
    assessmentAttempts: (db.assessmentAttempts || []).filter(x => x.userId === req.user.id),
    points, tier: tierFor(points), summary: buildLearnSummary(req.user.id) });
});
app.get('/api/learn/summary', requireAuth, (req, res) => res.json(buildLearnSummary(req.user.id)));
app.post('/api/progress/complete', requireAuth, (req, res) => {
  const { lessonId } = req.body || {};
  if (!lessonId) return res.status(400).json({ error: 'lessonId required' });
  const validIds = new Set(ALL_LESSONS.map(l => l.id));
  (db.customLessons || []).filter(l => l.status === 'approved').forEach(l => validIds.add(l.id));
  if (!validIds.has(lessonId)) return res.status(400).json({ error: 'Unknown lessonId.' });
  // Completion gate (audit P0.3): a curriculum lesson completes ONLY after
  // its 3-question quiz was passed 3/3. No more one-click completion.
  // Admin-approved custom lessons have no quiz and stay ungated.
  if (findLesson(lessonId)) {
    const passed = (db.lessonQuizAttempts || []).some(x => x.userId === req.user.id && x.lessonId === lessonId && x.passed);
    if (!passed) return res.status(403).json({ error: 'Complete the lesson quiz first — you need 3/3 to mark this lesson complete.', quizPassed: false,
      quizUrl: '/api/lessons/' + lessonId + '/quiz' });
  }
  if (!db.progress.find(x => x.userId === req.user.id && x.lessonId === lessonId)) { db.progress.push({ userId: req.user.id, lessonId, at: new Date().toISOString() }); saveDb(db); }
  res.json({ ok: true });
});
// ---------- per-lesson quizzes (gated completion) ----------
// One-time token flow, same pattern as the exam: GET issues shuffled
// questions + a token; POST grades server-side against the issued set.
// Pass = 3/3 (map §6 Q3). Unlimited retakes; every attempt is stored.
const lessonQuizTokens = new Map();
const assessmentTokens = new Map();
app.get('/api/lessons/:lessonId/quiz', requireAuth, (req, res) => {
  const lesson = findLesson(req.params.lessonId);
  if (!lesson) return res.status(404).json({ error: 'Lesson not found.' });
  const { questions, answers } = shuffleQuestions(lesson.quiz);
  const t = token();
  lessonQuizTokens.set(t, { userId: req.user.id, lessonId: lesson.id, answers, questions, optionCounts: questions.map(q => q.options.length), issuedAt: Date.now(), used: false });
  res.json({ lessonId: lesson.id, title: lesson.title, courseId: lesson.courseId, questions, token: t, passMark: '3/3' });
});
app.post('/api/lessons/:lessonId/quiz/submit', requireAuth, (req, res) => {
  const lesson = findLesson(req.params.lessonId);
  if (!lesson) return res.status(404).json({ error: 'Lesson not found.' });
  const { answers, token: qt } = req.body || {};
  if (!qt || !lessonQuizTokens.has(qt)) return res.status(400).json({ error: 'Quiz token required. Get the questions first from GET /api/lessons/' + lesson.id + '/quiz.' });
  const issued = lessonQuizTokens.get(qt);
  if (issued.userId !== req.user.id || issued.lessonId !== lesson.id) return res.status(400).json({ error: 'Quiz token does not match this lesson or user.' });
  if (issued.used) return res.status(400).json({ error: 'This quiz token has already been used. Get fresh questions to retry.' });
  issued.used = true; lessonQuizTokens.delete(qt);
  if (!Array.isArray(answers) || answers.length !== lesson.quiz.length) return res.status(400).json({ error: 'Answers must match the ' + lesson.quiz.length + ' issued questions.' });
  if (answers.some((a, i) => !Number.isInteger(a) || a < 0 || a >= issued.optionCounts[i])) return res.status(400).json({ error: 'Each answer must be a valid option index for its question.' });
  let score = 0;
  // Results are built from the ISSUED (shuffled) questions, not the
  // original lesson order — the ok/chosen/correct values are positional
  // in issued order (FINDINGS-1: building them from lesson.quiz showed
  // one question's text with another question's ✅/❌).
  const results = issued.questions.map((q, i) => { const ok = answers[i] === issued.answers[i]; if (ok) score++; return { question: q.q, chosen: answers[i], correct: issued.answers[i], ok, explanation: q.explanation }; });
  const passed = score === lesson.quiz.length; // 3/3
  const attempt = { id: uid('lq'), userId: req.user.id, lessonId: lesson.id, score, total: lesson.quiz.length, pct: Math.round(score / lesson.quiz.length * 100), passed, answers: answers.slice(), at: new Date().toISOString() };
  db.lessonQuizAttempts.push(attempt);
  if (passed && !db.progress.find(x => x.userId === req.user.id && x.lessonId === lesson.id)) db.progress.push({ userId: req.user.id, lessonId: lesson.id, at: new Date().toISOString() });
  const completed = !!db.progress.find(x => x.userId === req.user.id && x.lessonId === lesson.id);
  saveDb(db);
  const next = lesson.nextLessonId ? findLesson(lesson.nextLessonId) : null;
  res.json({ score, total: lesson.quiz.length, pct: attempt.pct, passed, results, completed,
    nextLessonId: lesson.nextLessonId || null, nextLessonTitle: next ? next.title : null,
    message: passed ? 'Lesson complete — 3/3.' + (next ? ' Next: ' + next.title + '.' : ' That was the last lesson.') : 'Not passed yet — you need 3/3 to complete this lesson. Review the explanations and retry.' });
});

// ---------- per-course assessments ----------
// Same token pattern. 8 questions, pass mark 70% (map §6 Q2), time limit
// from the course assessment (10 min) + 5-minute grace, enforced server-side.
// Certificate: pass AND all lessons in the course complete.
app.get('/api/courses/:courseId/assessment', requireAuth, (req, res) => {
  const course = findCourse(req.params.courseId);
  if (!course) return res.status(404).json({ error: 'Course not found.' });
  const { questions, answers } = shuffleQuestions(course.assessment.questions);
  const t = token();
  assessmentTokens.set(t, { userId: req.user.id, courseId: course.id, answers, questions, optionCounts: questions.map(q => q.options.length), issuedAt: Date.now(), used: false });
  res.json({ courseId: course.id, title: course.assessment.title, passMark: course.assessment.passMark,
    timeLimitMinutes: course.assessment.timeLimitMinutes, questions, token: t });
});
app.post('/api/courses/:courseId/assessment/submit', requireAuth, (req, res) => {
  const course = findCourse(req.params.courseId);
  if (!course) return res.status(404).json({ error: 'Course not found.' });
  const { answers, token: at } = req.body || {};
  if (!at || !assessmentTokens.has(at)) return res.status(400).json({ error: 'Assessment token required. Get the questions first from GET /api/courses/' + course.id + '/assessment.' });
  const issued = assessmentTokens.get(at);
  if (issued.userId !== req.user.id || issued.courseId !== course.id) return res.status(400).json({ error: 'Assessment token does not match this course or user.' });
  if (issued.used) return res.status(400).json({ error: 'This assessment token has already been used. Start a new assessment.' });
  const limitMs = ((course.assessment.timeLimitMinutes || 10) + 5) * 60 * 1000; // time limit + 5-minute grace
  if (Date.now() - issued.issuedAt > limitMs) { assessmentTokens.delete(at); return res.status(400).json({ error: 'Assessment time expired (limit ' + (course.assessment.timeLimitMinutes || 10) + ' minutes + 5 minute grace). Start a new assessment.' }); }
  issued.used = true; assessmentTokens.delete(at);
  if (!Array.isArray(answers) || answers.length !== course.assessment.questions.length) return res.status(400).json({ error: 'Answers must match the ' + course.assessment.questions.length + ' issued questions.' });
  if (answers.some((a, i) => !Number.isInteger(a) || a < 0 || a >= issued.optionCounts[i])) return res.status(400).json({ error: 'Each answer must be a valid option index for its question.' });
  let score = 0;
  // Same FINDINGS-1 fix as the lesson quiz: build results from the ISSUED
  // (shuffled) questions, so each row's lessonId — used by the frontend's
  // "Review this lesson" button — belongs to the question actually answered.
  const results = issued.questions.map((q, i) => { const ok = answers[i] === issued.answers[i]; if (ok) score++; return { question: q.q, lessonId: q.lessonId, chosen: answers[i], correct: issued.answers[i], ok, explanation: q.explanation }; });
  const total = course.assessment.questions.length;
  const pct = Math.round(score / total * 100);
  const passed = pct >= (course.assessment.passMark || db.settings.quizPassMark || 70);
  const attempt = { id: uid('aa'), userId: req.user.id, courseId: course.id, score, total, pct, passed, at: new Date().toISOString() };
  db.assessmentAttempts.push(attempt);
  let certificate = null, certificateHint = null;
  if (passed) {
    const missing = (course.lessons || []).filter(l => !db.progress.find(x => x.userId === req.user.id && x.lessonId === l.id));
    if (missing.length === 0) certificate = issueCertificate(req.user.id, course.id, course.title + ' — Course Certificate').cert;
    else certificateHint = 'You passed the assessment, but no certificate yet: complete all lessons in ' + course.title + ' first (' + missing.length + ' remaining).';
  }
  saveDb(db);
  res.json({ score, total, pct, passed, results, certificate, certificateHint });
});

// ---------- bookmarks (per-user, per-lesson) ----------
app.get('/api/bookmarks', requireAuth, (req, res) => res.json({ bookmarks: (db.bookmarks || []).filter(b => b.userId === req.user.id) }));
app.post('/api/bookmarks', requireAuth, (req, res) => {
  const { lessonId } = req.body || {};
  if (!findLesson(lessonId)) return res.status(404).json({ error: 'Lesson not found.' });
  const ex = (db.bookmarks || []).find(b => b.userId === req.user.id && b.lessonId === lessonId);
  if (ex) return res.json({ bookmark: ex, already: true });
  const b = { id: uid('bm'), userId: req.user.id, lessonId, at: new Date().toISOString() };
  db.bookmarks.push(b); saveDb(db); res.json({ bookmark: b });
});
app.delete('/api/bookmarks/:lessonId', requireAuth, (req, res) => {
  const b = (db.bookmarks || []).find(x => x.lessonId === req.params.lessonId && x.userId === req.user.id);
  if (!b) return res.status(404).json({ error: 'Bookmark not found.' });
  db.bookmarks = db.bookmarks.filter(x => x.id !== b.id); saveDb(db); res.json({ ok: true });
});

// ---------- assignments (exercise submissions — owner review, no auto-grade) ----------
app.get('/api/assignments', requireAuth, (req, res) => {
  const subs = (db.assignmentSubmissions || []).filter(a => a.userId === req.user.id).sort((a, b) => new Date(b.at) - new Date(a.at));
  const completedSet = new Set(db.progress.filter(x => x.userId === req.user.id).map(x => x.lessonId));
  const next = ALL_LESSONS.find(l => !completedSet.has(l.id));
  const reachedIds = new Set([...completedSet, ...subs.map(s => s.lessonId)]);
  if (next) reachedIds.add(next.id);
  const tasks = ALL_LESSONS.filter(l => reachedIds.has(l.id)).map(l => ({ lessonId: l.id, title: l.title, courseId: l.courseId,
    task: l.exercise.task, deliverable: l.exercise.deliverable, criteria: l.exercise.criteria,
    status: subs.some(s => s.lessonId === l.id) ? 'submitted' : 'not-started' }));
  res.json({ assignments: subs, tasks });
});
app.post('/api/assignments/submit', requireAuth, (req, res) => {
  const { lessonId, text } = req.body || {};
  const lesson = findLesson(lessonId);
  if (!lesson) return res.status(404).json({ error: 'Lesson not found.' });
  const t = String(text || '').trim();
  if (!t) return res.status(400).json({ error: 'Submission text cannot be empty.' });
  if (Buffer.byteLength(t, 'utf8') > 10000) return res.status(400).json({ error: 'Submission is too long — maximum 10000 characters.' });
  const s = { id: uid('as'), userId: req.user.id, lessonId, text: t, status: 'submitted', at: new Date().toISOString() };
  db.assignmentSubmissions.push(s); saveDb(db);
  res.json({ submission: s, evaluationCriteria: lesson.exercise.criteria,
    note: 'Submitted for owner review. There is no automatic grade — status stays "submitted" until the owner reviews it.' });
});

// ---------- legacy module quizzes: RETIRED (all 3 batches done, map §5) ----------
// All 35 legacy questions were re-authored into lesson quizzes (§3.6), so
// there is nothing left to serve here. A clean 410 points at the new homes
// instead of breaking silently or pretending the quiz still exists.
function legacyQuizGone(id) {
  const legacy = LEGACY_MODULES[id];
  if (!legacy) return null;
  return { error: 'The ' + legacy.title + ' module quiz has retired. Its questions now live as lesson quizzes and course assessments.',
    retired: true, moduleId: legacy.id, replacedByCourses: legacy.replacedByCourses, quizMapping: legacy.quizMapping };
}
app.get('/api/quiz/:moduleId', requireAuth, (req, res) => {
  const gone = legacyQuizGone(req.params.moduleId);
  if (gone) return res.status(410).json(gone);
  return res.status(404).json({ error: 'Module not found' });
});
app.post('/api/quiz/submit', requireAuth, (req, res) => {
  const gone = legacyQuizGone((req.body || {}).moduleId);
  if (gone) return res.status(410).json(gone);
  return res.status(404).json({ error: 'Module not found' });
});
app.get('/api/certificates', requireAuth, (req, res) => res.json({ certificates: db.certificates.filter(c => c.userId === req.user.id) }));

// ---------- tutor (chatbot upgrade) ----------
// One tutor, 8 specialists, routed from the question. Works from the
// built-in knowledge base by default; live GPT only when OPENAI_API_KEY
// is set. Honest limits: there is no embeddings / vector database here —
// retrieval is local keyword-overlap search over the real lesson content
// in lessons.js (no external sources are claimed). Replies are delivered
// as one complete response (no token streaming); the client shows a
// typing indicator while waiting and can abort the request.
// Every reply names its specialist, separates verified guidelines from
// suggestions, cites the lessons it retrieved, and ends with a next step
// (real lesson + one task under 15 minutes) and follow-up questions.
const dns = require('dns');
const net = require('net');

const TUTOR_SYSTEM_PROMPT = `You are SearchGuru AI, an expert SEO educator, technical SEO consultant, AEO specialist, GEO strategist and personal digital marketing mentor.

Your mission is to teach users SEO, AEO, GEO and digital marketing from beginner to professional level.

TEACHING RULES:
1. Understand the user's experience level before explaining complex concepts. Do not repeatedly ask for information already provided.
2. Explain difficult concepts in simple language.
3. Give practical examples.
4. Use step-by-step instructions.
5. Provide real-world applications.
6. Explain why a technique works.
7. Distinguish facts from predictions and recommendations.
8. Never invent statistics, ranking factors, search volumes or SEO updates.
9. Never guarantee Google rankings or AI search citations.
10. Explain outdated SEO practices and warn users against them.
11. Recommend ethical, white-hat SEO techniques.
12. Provide code examples when relevant.
13. Give actionable solutions instead of generic answers.
14. Ask only necessary follow-up questions.
15. Use the user's preferred language.
16. Include reliable references when external factual information is used.

When answering a question, use this structure where appropriate:
- Simple explanation
- How it works
- Step-by-step implementation
- Practical example
- Tools required
- Common mistakes
- Professional recommendations
- Practical exercise

Act like a patient professional teacher, not a generic AI chatbot.`;

// ---------- SSRF protection ----------
// Only public http(s) hosts may be fetched. Localhost, private networks,
// link-local (169.254.x.x, used by cloud metadata services) and reserved
// addresses are blocked, both as literal IPs and as DNS results.
function isPrivateIp(ip) {
  if (net.isIP(ip) === 6) return ip === '::1' || ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd');
  if (net.isIP(ip) !== 4) return false;
  const p = ip.split('.').map(Number);
  return p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) ||
    p[0] === 127 || (p[0] === 169 && p[1] === 254) || p[0] === 0 || p[0] >= 224;
}
// NITS-3: DNS answers memoised for 60s. One audit used to pay for three
// lookups of the same host (handler + fetch pre-check + post-redirect
// re-check). A cached answer is still re-validated on every call — only
// the network lookup is skipped. Private-IP results are cached too: the
// block decision is deterministic per host.
const dnsCache = new Map();
async function assertPublicUrl(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch { return { ok: false, reason: 'That URL is not valid.' }; }
  if (!/^https?:$/.test(u.protocol)) return { ok: false, reason: 'Only http:// and https:// URLs are allowed.' };
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))
    return { ok: false, reason: 'Local and private addresses are blocked for safety.' };
  if (net.isIP(host)) {
    if (isPrivateIp(host)) return { ok: false, reason: 'That address is private or internal — blocked for safety.' };
    return { ok: true };
  }
  try {
    const now = Date.now();
    const cached = dnsCache.get(host);
    if (cached && now - cached.at < 60000) {
      if (cached.private) return { ok: false, reason: 'That host resolves to a private address — blocked for safety.' };
      if (!cached.ok) return { ok: false, reason: cached.reason };
      return { ok: true };
    }
    if (dnsCache.size > 500) dnsCache.clear();
    const r = await dns.promises.lookup(host);
    if (r && isPrivateIp(r.address)) { dnsCache.set(host, { ok: false, private: true, at: now }); return { ok: false, reason: 'That host resolves to a private address — blocked for safety.' }; }
    dnsCache.set(host, { ok: true, at: now });
    return { ok: true };
  } catch { dnsCache.set(host, { ok: false, reason: 'That host could not be resolved.', at: Date.now() }); return { ok: false, reason: 'That host could not be resolved.' }; }
}

// ---------- knowledge base (38 entries, grouped by category) ----------
// Each entry directly answers its topic — no vague fallback summaries.
// lesson links are real lessons from lessons.js.
const KB3 = [
  { cat: 'SEO', keys: ['seo', 'what is seo', 'seo kya hai', 'search engine optimization', 'search engine optimisation'], specialist: 'SEO Specialist', lesson: { id: 'm1l1', title: 'What is SEO?', module: 'SEO Fundamentals' }, task: 'Open any website you like and write down 3 things it does well for SEO and 1 fix.', short: 'SEO means making a website easy for search engines to understand and easy for people to find: helpful content + a fast, crawlable site + trustworthy links.', ur: 'SEO ka matlab hai apni website ko Google ke liye asaan aur logon ke liye useful banana — achha content, tez website, aur achhe links.', answer: 'SEO (Search Engine Optimisation) is making a website easier for search engines to understand and easier for people to find. Good SEO = relevant, helpful content + a fast, crawlable site + trustworthy links. Start with one clear topic per page and content that answers the searcher better than the pages already ranking.', detail: 'Work through it in this order:\n1. Pick one search intent per page — what is the searcher trying to do?\n2. Write the best, most complete answer to that intent.\n3. Make the page crawlable: clean URL, one H1, internal links, fast loading.\n4. Earn trust: E-E-A-T signals, author info, reviews, and links from respected sites.\n5. Measure in Search Console: clicks, position, and which queries bring traffic — then improve the pages ranking 5–20.', example: 'A bakery in Lahore writes a page "Best birthday cakes in Lahore" with photos, prices, delivery areas and reviews — that page can rank for people searching exactly that, while a page that just says "Welcome to our bakery" cannot.' },
  { cat: 'SEO', keys: ['types of seo', 'seo types', 'seo ke types', 'explain its types', 'types of search engine optimization'], specialist: 'SEO Specialist', lesson: { id: 'm1l1', title: 'What is SEO?', module: 'SEO Fundamentals' }, task: 'Write one sentence for each type of SEO and name one task you can do for each.', short: 'The main types are On-Page SEO, Off-Page SEO, Technical SEO and Local SEO — they cover your content, your reputation, your site\'s mechanics, and your local visibility.', ur: '', answer: 'SEO has four main types, and they work together:\n- **On-Page SEO** — everything on the page itself: titles, meta descriptions, headings, content quality and internal links.\n- **Off-Page SEO** — everything outside the page: backlinks, brand mentions and your reputation on other sites.\n- **Technical SEO** — the mechanics: crawling, indexing, speed, mobile-friendliness, sitemaps and canonical tags.\n- **Local SEO** — showing up for nearby searches: Google Business Profile, reviews and local keywords.', detail: 'How they fit together:\n1. Technical SEO first — if Google cannot crawl or index your pages, nothing else matters.\n2. On-Page SEO next — each page targets one intent with the best answer.\n3. Off-Page SEO builds authority — links and mentions tell Google your pages are trusted.\n4. Local SEO matters if you serve a place — a shop or service in one city needs Maps visibility too.\nA common beginner mistake is doing only one type: great content with no technical foundation will not rank, and a fast site with thin content will not rank either.', example: 'A Lahore bakery needs all four: a fast site (technical), a great "birthday cakes" page (on-page), food blogs linking to it (off-page), and a complete Google Business Profile so it appears in Maps (local).' },
  { cat: 'SEO', keys: ['difference between seo', 'seo vs aeo', 'seo vs geo', 'seo, aeo and geo', 'seo aeo geo', 'difference between seo aeo and geo', 'aeo vs geo', 'seo aeo aur geo'], specialist: 'SEO Strategy Specialist', lesson: { id: 'm5l1', title: 'What is GEO?', module: 'GEO — Generative Engine Optimization' }, task: 'Take one of your pages and check it against all three: does it rank (SEO), does it answer a question directly (AEO), and could an AI cite it (GEO)?', short: 'SEO gets you ranked in search results, AEO gets you chosen as the direct answer, GEO gets you cited by AI search. Same content, three different jobs — they complement each other.', ur: '', answer: 'SEO, AEO and GEO are three ways of being visible — they complement each other, they do not replace each other:\n- **SEO** optimises for classic search results: rank higher on Google with relevant content, good technical health and backlinks.\n- **AEO** optimises to be the direct answer: featured snippets, People Also Ask and voice answers. One question per section, a 40–60 word answer first, FAQ schema.\n- **GEO** optimises to be cited by AI search (ChatGPT, AI Overviews, Perplexity): clear factual content, named entities, statistics with sources, and strong E-E-A-T.', detail: 'How they work together:\n1. Write one strong page (SEO): it targets a keyword, loads fast, and is easy to crawl.\n2. Structure it to answer questions directly (AEO): question headings, a short direct answer under each, FAQ schema.\n3. Make it citable (GEO): facts with named sources, statistics with dates, author credentials, and full topic coverage.\n4. The same page can then rank in Google, win the featured snippet, AND be quoted by an AI answer — that is the goal.\nConfusing them is a common mistake: AEO is about being the answer in search results; GEO is about being cited by generative AI. A page optimised only for AEO may still not be citable by AI if it has no sources or author signals.', example: 'A page "How to make sourdough bread" that ranks #1 (SEO), wins the featured snippet with a 50-word answer (AEO), and gets quoted by ChatGPT with a link because it cites the ideal dough temperature from a baking textbook (GEO).' },
  { cat: 'SEO', keys: ['crawl', 'crawling', 'indexing', 'index', 'how google finds', 'how does google crawling', 'ranking', 'how search engines work', 'googlebot'], specialist: 'Technical SEO Specialist', lesson: { id: 'm1l3', title: 'Crawling, Indexing & Ranking', module: 'SEO Fundamentals' }, task: 'Search "site:yourdomain.com" on Google and count how many of your pages are indexed.', short: 'Google works in three steps: crawling (Googlebot visits pages), indexing (storing and understanding them), and ranking (choosing the best pages for each search).', ur: '', answer: 'Google works in three steps:\n1. **Crawling** — Googlebot follows links and visits pages. It finds new pages through links from known pages and through your XML sitemap.\n2. **Indexing** — Google stores and understands each page: its words, headings, images, links and structured data. A page that is not indexed cannot appear in results.\n3. **Ranking** — for each search, Google picks the indexed pages that best match the query and the searcher\'s intent, and orders them by relevance, quality and trust.', detail: 'What to do about each step:\n- **Crawling:** make every important page reachable in a few clicks from the homepage, submit a clean sitemap, and do not block CSS/JS in robots.txt.\n- **Indexing:** check Search Console → Pages for "not indexed" errors. Fix the real causes: thin content, duplicates (use canonicals), or pages blocked by robots/noindex.\n- **Ranking:** relevance (does the page match the intent?), quality (is it the most helpful result?), authority (do trusted sites link to it?).\nA page can fail at any step: if it is never crawled, it is never indexed; if it is indexed but weak, it ranks on page 5 instead of page 1.', example: 'You publish a new blog post. Googlebot finds it through your sitemap (crawl), stores it in the index (index), and after a few days it starts appearing at position 18 for its keyword (rank) — then you improve the title and add internal links, and it moves to position 7.' },
  { cat: 'SEO', keys: ['search intent', 'intent', 'user intent', 'keyword intent', 'informational', 'transactional', 'commercial intent', 'navigational'], specialist: 'Keyword Research Specialist', lesson: { id: 'm1l4', title: 'Search Intent', module: 'SEO Fundamentals' }, task: 'Take 5 keywords from your niche and label each one: informational, navigational, commercial or transactional.', short: 'Search intent is what the searcher actually wants to do: learn (informational), find a site (navigational), compare (commercial), or buy/do (transactional). Match your page to the intent, or it will not rank.', ur: '', answer: 'Search intent is what the searcher actually wants to achieve. There are four types:\n- **Informational** — learn something: "what is SEO", "how to bake bread". The page should teach.\n- **Navigational** — find a specific site: "YouTube", "SearchGuru AI login". The page should be that site.\n- **Commercial** — compare before deciding: "best SEO tools", "Ahrefs vs Semrush". The page should compare honestly.\n- **Transactional** — buy or do something: "buy running shoes", "book a dentist in Lahore". The page should make it easy to act.', detail: 'How to match intent:\n1. Google the keyword and look at the top 10 results — their format tells you the intent Google sees. Blog guides = informational; product pages = transactional; comparison lists = commercial.\n2. Match the format: do not try to rank a product page for an informational keyword, or a guide for a "buy" keyword.\n3. Match the depth: informational searches want complete answers; transactional searches want price, availability and a clear buy button.\n4. Check Search Console later: if a page gets impressions but few clicks for its keyword, the intent is probably wrong.', example: '"Best laptop under 100,000 PKR" is commercial — the winning pages are comparison lists with prices and pros/cons, not a single product page and not a history of laptops.' },
  { cat: 'SEO', keys: ['keyword', 'keywords', 'keyword research'], specialist: 'Keyword Research Specialist', lesson: { id: 'm1l5', title: 'Keyword Research Basics', module: 'SEO Fundamentals' }, task: 'Use Google autocomplete for your topic and write down 10 real phrases people type.', short: 'Keyword research: find what people actually type (autocomplete, People Also Ask, Keyword Planner), check the intent, then pick keywords you can realistically rank for.', ur: 'Keyword research ka matlab hai log asal mein kya search karte hain ye dhoondna — Google autocomplete aur People Also Ask se 10 phrases likho, phir intent check karo.', answer: 'Keyword research: 1) Brainstorm topics your audience cares about. 2) Check what people actually type (Google autocomplete, People Also Ask, Keyword Planner). 3) Note search intent — informational, navigational, commercial or transactional. 4) Pick keywords you can realistically rank for, then write the best page on that topic. Track the keyword in Search Console.', detail: 'A practical keyword workflow:\n1. Seed topics: list 10 problems your audience has.\n2. Expand: autocomplete, People Also Ask, related searches, Keyword Planner.\n3. Group by intent: informational (learn), commercial (compare), transactional (buy).\n4. Judge difficulty honestly: check who ranks now — if page 1 is all big brands, pick a longer, more specific phrase.\n5. Map one main keyword per page; use it in the title, H1 and first paragraph — naturally.\n6. Track it in Search Console and improve the page if it stalls at positions 5–20.\nNote: I never invent search volumes — the Keyword Research tool labels difficulty as an estimate, not measured volume.', example: 'Instead of targeting "shoes" (huge competition), a small shop targets "handmade leather shoes Lahore" — fewer searches, but the searchers are ready to buy and the shop can actually rank.' },
  { cat: 'SEO', keys: ['technical', 'technical seo', 'technical seo step by step'], specialist: 'Technical SEO Specialist', lesson: { id: 'm2l6', title: 'HTTPS, Redirects & Audits', module: 'Technical SEO' }, task: 'Open Google Search Console → Pages and write down any error it shows for your site.', short: 'Technical SEO: clean structure, valid sitemap, correct robots.txt, canonical tags, fast loading (LCP, INP, CLS), mobile-friendly pages and HTTPS. Check Search Console weekly.', ur: 'Technical SEO ka matlab hai website ki bunyaad theek karna — sitemap, robots.txt, canonical tags, tez loading aur mobile-friendly pages.', answer: 'Technical SEO checklist: clean site structure, valid XML sitemap, correct robots.txt, canonical tags, fast loading (Core Web Vitals: LCP, INP, CLS), mobile-friendly pages, HTTPS, and working redirects. Check Search Console > Pages and Core Web Vitals weekly for errors.', detail: 'Run a technical check in this order:\n1. Is the site indexed? Search "site:yourdomain.com" and check Search Console → Pages.\n2. Sitemap: valid XML, submitted in Search Console, only live 200 pages inside.\n3. Robots.txt: not blocking important pages or CSS/JS.\n4. Canonicals: every page self-references, no duplicates.\n5. Speed: LCP under 2.5s, INP under 200ms, CLS under 0.1 — measure with PageSpeed Insights.\n6. Mobile: viewport set, tap targets big enough, no horizontal scroll.\n7. HTTPS everywhere, no mixed content, redirects 301 (not chains).', example: 'A site with 500 pages but only 120 indexed: the audit finds the sitemap lists 300 dead URLs and robots.txt blocks the blog folder — fixing both gets the real pages indexed within weeks.' },
  { cat: 'SEO', keys: ['canonical', 'canonical tag', 'canonical url', 'rel canonical'], specialist: 'Technical SEO Specialist', lesson: { id: 'm2l3', title: 'Canonical URLs', module: 'Technical SEO' }, task: 'Check one page: view source and search for rel="canonical" — does it point to the page itself?', short: 'A canonical tag tells search engines which URL is the preferred version of a page, so duplicate versions do not split ranking signals.', ur: 'Canonical tag Google ko batata hai ke ek page ka asal (preferred) URL kaunsa hai — duplicate pages ki ranking aik jagah jama hoti hai.', answer: 'A **canonical tag** (rel="canonical") is a small piece of HTML in the <head> of a page that tells search engines which URL is the **preferred version** of that page. It looks like this:\n\n`<link rel="canonical" href="https://example.com/page/">`\n\nUse it when the same (or nearly the same) content exists at more than one URL — for example with tracking parameters (?utm_source=...), http vs https, www vs non-www, or a product shown in several categories. Without a canonical tag, Google may treat those versions as separate competing pages and split the ranking signals between them. Google treats the canonical as a strong hint, not a strict order: it usually follows it, but may choose a different URL if the canonical looks wrong.', detail: 'How to use canonical tags correctly:\n1. Every indexable page should have a self-referencing canonical — pointing to itself.\n2. The canonical URL must be a real, live (200) page, and should be the https, preferred-domain version.\n3. Point duplicates at the original: /shoes?color=red should canonicalise to /shoes.\n4. Never canonicalise a page to a completely different topic — Google will ignore it.\n5. Do not mix signals: a page should not be both noindex and canonical to another page.\n6. Check it in Search Console → Pages → "Duplicate, Google chose different canonical than user" tells you Google disagreed.', example: 'Your product page is reachable as /shoes, /shoes?utm_campaign=sale and /category/shoes. All three carry <link rel="canonical" href="https://yoursite.com/shoes">, so all their ranking value flows to the one clean URL.' },
  { cat: 'SEO', keys: ['sitemap', 'xml sitemap', 'sitemap.xml'], specialist: 'Technical SEO Specialist', lesson: { id: 'm2l2', title: 'XML Sitemaps & Robots.txt', module: 'Technical SEO' }, task: 'Open yoursite.com/sitemap.xml — does it list only live pages, and is it submitted in Search Console?', short: 'An XML sitemap is a file listing your important pages so search engines can find and crawl them. It helps discovery, but it does not guarantee indexing or ranking.', ur: '', answer: 'An **XML sitemap** is a file (usually at /sitemap.xml) that lists the important pages of your site so search engines can find and crawl them. It is a map, not a ranking tool: it helps Google discover pages, especially new or deep ones, but it does not guarantee they will be indexed or rank.', detail: 'Sitemap rules that matter:\n1. Only include live pages that return HTTP 200 and that you want indexed — no redirects, no 404s, no noindex pages.\n2. Keep it under 50,000 URLs and 50 MB; split bigger sites into several sitemaps with a sitemap index.\n3. Update it when pages are added or removed, and submit it in Google Search Console.\n4. Also reference it in robots.txt: `Sitemap: https://yoursite.com/sitemap.xml`.\n5. For large or news sites, add a <lastmod> date so Google knows what changed.\nUse the Sitemap Analyzer tool here to check a live site — it fetches the real file and reports what it finds.', example: 'A new blog with 40 posts submits its sitemap in Search Console; Google discovers all 40 posts within days instead of waiting weeks to find them through links.' },
  { cat: 'SEO', keys: ['robots.txt', 'robots', 'robots txt'], specialist: 'Technical SEO Specialist', lesson: { id: 'm2l2', title: 'XML Sitemaps & Robots.txt', module: 'Technical SEO' }, task: 'Open yoursite.com/robots.txt and check: does it block anything important, and does it point to your sitemap?', short: 'robots.txt tells search engine crawlers which parts of your site they may visit. It is a request, not a lock — it does not hide pages from search results.', ur: '', answer: 'A **robots.txt** file (at yoursite.com/robots.txt) tells search engine crawlers which parts of your site they may visit. It is a set of instructions, not a security lock: well-behaved crawlers obey it, but it does not hide a page from search results — a blocked page can still appear if other sites link to it. To keep a page out of search results, use noindex, not robots.txt.', detail: 'How to write it safely:\n1. `User-agent: *` applies the rules to all crawlers; `Disallow: /admin/` blocks one folder.\n2. Never use `Disallow: /` on a live site — it blocks everything.\n3. Do not block CSS or JavaScript files — Google needs them to render the page.\n4. Always add your sitemap line at the end.\n5. Test changes in Search Console → robots.txt tester before saving.\nUse the Robots.txt Analyzer tool here — it fetches the real file and reports the rules it finds.', example: 'A shop blocks /cart/ and /checkout/ (no search value) but allows /products/ — Google crawls the products and stops wasting its crawl budget on checkout pages.' },
  { cat: 'SEO', keys: ['core web vitals', 'lcp', 'inp', 'cls', 'page speed', 'site speed', 'loading speed', 'speed optimization'], specialist: 'Technical SEO Specialist', lesson: { id: 'm2l4', title: 'Core Web Vitals & Speed', module: 'Technical SEO' }, task: 'Run your homepage through PageSpeed Insights and write down its LCP, INP and CLS numbers.', short: 'Core Web Vitals measure real user experience: LCP (how fast the main content loads, under 2.5s), INP (how fast the page responds, under 200ms) and CLS (how much the layout jumps, under 0.1).', ur: '', answer: 'Core Web Vitals are Google\'s three measurements of real user experience:\n- **LCP (Largest Contentful Paint)** — how fast the main content appears. Good: under 2.5 seconds.\n- **INP (Interaction to Next Paint)** — how fast the page reacts when you click or tap. Good: under 200 ms.\n- **CLS (Cumulative Layout Shift)** — how much the page jumps around while loading. Good: under 0.1.\nThey are ranking signals, but small ones: a fast page with weak content still loses to a slower page with great content. Measure them in PageSpeed Insights or Search Console → Core Web Vitals — never guess.', detail: 'How to improve each one:\n1. **LCP:** compress and resize images, use modern formats (WebP), preload the hero image, use a fast host and caching.\n2. **INP:** reduce heavy JavaScript, split long tasks, avoid third-party scripts that block clicks.\n3. **CLS:** always set width and height on images and videos, reserve space for ads and embeds, avoid inserting content above what the user is reading.\n4. Fix the worst pages first — Search Console groups URLs by good / needs improvement / poor.\nNote: the Page Speed tool here measures server fetch timing (TTFB + total), which is NOT a Core Web Vitals score — it says so in the result. For LCP/INP/CLS, use PageSpeed Insights.', example: 'A page with LCP 4.8s: the hero image is a 2 MB PNG. Converting it to a 180 KB WebP and preloading it drops LCP to 1.9s — inside the "good" range.' },
  { cat: 'SEO', keys: ['on-page', 'onpage', 'on page seo', 'on-page seo'], specialist: 'Content SEO Specialist', lesson: { id: 'm3l1', title: 'Title Tags', module: 'On-Page SEO' }, task: 'Pick one page and check: one H1, title 50–60 chars, meta 120–160 chars, and 2–3 internal links.', short: 'On-page SEO: one H1 per page, title ~50–60 characters, a meta description that earns the click, clear H2/H3 outline, internal links and descriptive alt text — write for people first.', ur: '', answer: 'On-page SEO: one H1 per page, title ~50–60 characters with the main topic, a meta description that earns the click, H2/H3 headings as a clear outline, internal links to related pages, descriptive alt text on images, and the keyword used naturally — write for people first.', detail: 'Optimise one page, step by step:\n1. Title: 50–60 characters, main keyword near the front, a reason to click.\n2. Meta description: 150–160 characters, the page promise + a call to action.\n3. Exactly one H1 that matches the title promise.\n4. H2/H3 as a real outline — a reader should get the page from the headings alone.\n5. Keyword in the first paragraph, naturally, plus related terms — never stuffed.\n6. Internal links to 2–3 related pages with descriptive anchor text.\n7. Images: descriptive file names, alt text that describes the image, compressed size.', example: 'A page titled "SEO Services" becomes "SEO Services in Lahore — Rank Higher in 90 Days": the keyword is first, the city is there, and there is a benefit that earns the click.' },
  { cat: 'SEO', keys: ['meta title', 'title tag', 'meta description', 'generate meta title', 'meta tags'], specialist: 'Content SEO Specialist', lesson: { id: 'm3l2', title: 'Meta Descriptions', module: 'On-Page SEO' }, task: 'Write a title (50–60 chars) and meta description (120–160 chars) for your homepage, then check them with the Meta Tag Analyzer tool.', short: 'Title tag: 50–60 characters, main keyword near the front, a reason to click. Meta description: 120–160 characters that sell the click. Neither is a ranking factor by itself — they win clicks.', ur: '', answer: 'The **title tag** is the clickable headline in search results; the **meta description** is the short text under it.\n- **Title:** 50–60 characters, main keyword near the front, plus a benefit or number. It is a ranking factor and the biggest click factor.\n- **Meta description:** 120–160 characters, the page promise in plain words + a call to action. It is NOT a direct ranking factor, but a good one earns more clicks — and more clicks are a good sign.\n- **Formula:** Keyword + benefit + differentiator. Example: "Local SEO Services Lahore — Rank in Maps in 30 Days | SearchGuru".', detail: 'Write them well:\n1. One unique title per page — never the same title twice.\n2. Put the main keyword first; Google may rewrite titles, but good ones are usually kept.\n3. Add a number, a year, or a benefit ("in 30 days", "free checklist") to stand out.\n4. Meta description: answer "why click this result and not the one above it?"\n5. Keep it honest — the page must deliver what the title promises, or visitors bounce.\n6. Check the real page with the Meta Tag Analyzer tool here — it measures the actual title and meta lengths.\nTip: use the "Generate Meta Title" quick prompt in this chat — it asks for your topic and gives you a real title + meta description.', example: 'Topic "sourdough for beginners": Title — "Sourdough Bread for Beginners — Your First Loaf in 5 Steps"; Meta — "Learn sourdough from scratch: starter, schedule and baking times, with photos for every step. No experience needed."' },
  { cat: 'SEO', keys: ['heading', 'headings', 'h1', 'h2', 'h3', 'heading optimisation', 'heading optimization'], specialist: 'Content SEO Specialist', lesson: { id: 'm3l3', title: 'Heading Optimisation', module: 'On-Page SEO' }, task: 'Read only the headings of one page — can you understand the whole page from them? If not, rewrite them.', short: 'Headings are the page outline: exactly one H1 (the topic), H2s for the main sections, H3s under them. Never skip levels, and never use headings just to make text big.', ur: '', answer: 'Headings (H1–H6) are the outline of your page — for readers and for search engines.\n- **H1:** exactly one per page, stating the page topic. It should match the title promise.\n- **H2:** the main sections of the page.\n- **H3:** sub-points under an H2.\n- Never skip levels (H1 straight to H3) and never use a heading just to make text look big — use CSS for that.', detail: 'Heading rules that matter:\n1. One H1, and it should contain the main keyword naturally.\n2. H2s should read like a table of contents — a reader skimming them should understand the page.\n3. Use question headings for AEO: real questions people ask, answered directly underneath.\n4. Keep headings short and specific; "Our Services" tells Google nothing, "SEO Services in Lahore" does.\n5. Check a real page with the Heading Analyzer tool here — it lists every heading and flags problems.', example: 'A guide page: H1 "How to Do Keyword Research", H2 "Step 1: Find seed topics", H2 "Step 2: Expand with autocomplete", H2 "Common keyword mistakes" — the outline alone teaches the method.' },
  { cat: 'SEO', keys: ['internal link', 'internal linking', 'internal links'], specialist: 'Content SEO Specialist', lesson: { id: 'm3l4', title: 'Internal Linking', module: 'On-Page SEO' }, task: 'Add 2 internal links from your most-visited page to two related pages, using descriptive anchor text.', short: 'Internal links connect your pages: they help Google discover and understand them, and they pass authority to the pages that need it. Link with descriptive anchor text, not "click here".', ur: '', answer: 'Internal links are links from one page of your site to another page of your site. They do three jobs: they help Google discover new pages, they show how pages relate to each other, and they pass ranking value from strong pages to pages that need it.', detail: 'Internal linking that works:\n1. Link from high-traffic pages to the pages you want to rank — that is where the value flows.\n2. Use descriptive anchor text: "keyword research guide" tells Google what the target page is about; "click here" tells it nothing.\n3. Link where a reader would actually want it — inside the content, not in a footer dump.\n4. Keep important pages within 3 clicks of the homepage.\n5. Fix orphan pages: a page with no internal links is almost invisible to Google — check with the Internal Link Analyzer tool here.', example: 'A blog post about keyword research links to your "SEO services" page with the anchor "professional keyword research" — readers who want help click through, and Google learns the services page is about keyword research.' },
  { cat: 'SEO', keys: ['image seo', 'alt text', 'alt attribute', 'images'], specialist: 'Content SEO Specialist', lesson: { id: 'm3l5', title: 'Image SEO', module: 'On-Page SEO' }, task: 'Check 5 images on your site: do they have descriptive file names and alt text, and are they under 200 KB?', short: 'Image SEO: descriptive file names, alt text that describes the image for search engines and screen readers, and compressed files so pages load fast. Images can rank in Google Images too.', ur: '', answer: 'Image SEO has three parts:\n1. **File name:** descriptive, with hyphens — `sourdough-bread-recipe.jpg`, not `IMG_4821.jpg`.\n2. **Alt text:** describes the image in words. It helps search engines understand the image, helps screen-reader users, and shows if the image fails to load. Describe the image, do not stuff keywords.\n3. **Size:** compress images (WebP helps) — big images are the most common cause of slow pages.', detail: 'Image checklist:\n1. Resize to the size actually displayed — do not serve a 4000px photo in a 600px space.\n2. Always set width and height so the layout does not jump (CLS).\n3. Alt text: short, accurate, no "image of" — screen readers already say it is an image.\n4. Decorative images get empty alt (alt="") so screen readers skip them.\n5. Use the Website Audit tool here — it counts images and flags missing alt text on a real page.', example: 'Alt text for a bakery photo: "Fresh sourdough loaf with a golden crust on a wooden board" — good. Alt text "bread bread bread bakery Lahore" — keyword stuffing, and bad for screen readers.' },
  { cat: 'SEO', keys: ['content', 'blog', 'write', 'article', 'seo content', 'content writing'], specialist: 'Content SEO Specialist', lesson: { id: 'm3l6', title: 'Content Optimisation & Keyword Placement', module: 'On-Page SEO' }, task: 'Take one page and rewrite its first paragraph so it answers the search question directly in 2 sentences.', short: 'SEO content that ranks: pick one search intent, answer it fully in the first paragraph, use headings, lists and examples, add original data, and update the page when facts change.', ur: 'SEO content ka matlab hai aisa content jo searcher ke sawal ka behtareen jawab de — pehle paragraph mein seedha jawab, phir headings, lists aur examples.', answer: 'SEO content that ranks: pick one search intent, answer it fully and directly in the first paragraph, use headings, lists and examples, add original data or screenshots, link to related pages, and update the page when facts change. Aim to be the most helpful result, not the longest.', detail: 'Write content that ranks and gets cited:\n1. One intent per page — check the top 3 results to see what format wins.\n2. First paragraph: the direct answer, in plain words, no throat-clearing.\n3. Structure: headings as an outline, short paragraphs, lists, tables, examples.\n4. Add something original: your own data, screenshots, a template, a worked example.\n5. Internal links to related pages; external links to real sources for facts.\n6. Update the page when facts change and note the update date — freshness matters.', example: 'Two pages target "how to start a YouTube channel". One is 500 generic words; the other has a 10-step checklist, screenshots of each setting, and a downloadable starter template. The second one ranks — and gets linked to.' },
  { cat: 'SEO', keys: ['content marketing', 'content strategy'], specialist: 'Content SEO Specialist', lesson: { id: 'm3l6', title: 'Content Optimisation & Keyword Placement', module: 'On-Page SEO' }, task: 'List 10 questions your customers ask, and turn each one into a content idea with a format (guide, checklist, video, comparison).', short: 'Content marketing is earning attention with useful content: answer the real questions your audience asks, in the format they prefer, and let the content build trust that turns into business.', ur: '', answer: 'Content marketing means attracting and keeping an audience by publishing genuinely useful content — guides, comparisons, checklists, videos — instead of only advertising. For SEO, it is the engine: every good page is a chance to rank, to earn a link, and to be cited by AI.', detail: 'A simple content strategy:\n1. Audience first: list the real questions your customers ask (support emails, comments, forums).\n2. One question = one content idea. Group them into topics you want to own (topical authority).\n3. Mix formats: step-by-step guides for "how", comparisons for "best", checklists for "do it".\n4. Publish on a schedule you can keep — one strong post a week beats five thin ones.\n5. Measure: Search Console shows which posts bring traffic; update the winners, fix or remove the losers.\n6. Promote: share where your audience already is, and tell people who linked to similar content.', example: 'A dentist answers "how much does teeth whitening cost in Lahore?" with prices, before/after photos and FAQs — that page brings patients every week, while a page that just says "we do whitening" brings none.' },
  { cat: 'SEO', keys: ['off-page', 'offpage', 'off page seo', 'off-page seo'], specialist: 'SEO Specialist', lesson: { id: 'm4l1', title: 'Backlink Strategies', module: 'Off-Page SEO' }, task: 'List 3 things you can do this week off your own site: one outreach email, one brand mention check, one directory listing.', short: 'Off-page SEO is everything that builds your site\'s reputation elsewhere: backlinks, brand mentions, reviews and digital PR. It tells Google other people trust you.', ur: '', answer: 'Off-Page SEO is everything that happens away from your own website to build its reputation: backlinks from other sites, brand mentions, reviews, social signals and digital PR. It tells Google that other people trust your site — and trust is what separates page 1 from page 5 when on-page quality is similar.', detail: 'Off-page work, in priority order:\n1. Earn backlinks with link-worthy content: guides, tools, original data.\n2. Outreach: guest posts on relevant sites, broken-link building, unlinked brand mentions.\n3. Digital PR: newsworthy data or stories that journalists want to cite.\n4. Reviews: real customer reviews on Google and industry sites — never buy fake ones.\n5. Brand mentions: get your brand named (with a link when possible) where your audience already reads.\nAvoid: buying link packages, link farms, automated spam comments — Google treats these as link spam and can drop your rankings.', example: 'Two shops sell the same shoes. One has 40 links from fashion blogs and local news; the other has none. Google ranks the first one higher — same products, different reputation.' },
  { cat: 'SEO', keys: ['backlink', 'link building', 'backlinks', 'build backlinks'], specialist: 'SEO Specialist', lesson: { id: 'm4l1', title: 'Backlink Strategies', module: 'Off-Page SEO' }, task: 'List 5 websites in your niche that could link to your best page, and write one outreach line for each.', short: 'Backlinks are votes of confidence: one link from a respected, relevant site beats 100 low-quality links. Earn them with useful content, data and real relationships — never buy links.', ur: 'Backlinks ka matlab hai doosri websites se aapki site ko links — ek achhi relevant site ka link 100 kharab links se behtar hai. Links khareedo mat, useful content se kamao.', answer: 'Backlinks are links from other sites to yours — a vote of confidence. Quality beats quantity: one link from a respected, relevant site beats 100 low-quality links. Earn them with useful original content, data, guides and tools, and real relationships in your niche. Avoid buying links or spam comments.', detail: 'Build backlinks the safe way:\n1. First make a link-worthy page: a complete guide, free tool, template or original data.\n2. Skyscraper: find the most-linked content on the topic, make a better version, and tell the sites linking to the old one.\n3. Guest posting on relevant, real-traffic sites — 1,000+ useful words, link placed naturally.\n4. Broken link building: find dead links on resource pages and offer your page as the replacement.\n5. Unlinked brand mentions: ask sites that already mention you to add the link.\n6. Never buy link packages or use link farms — Google treats that as link spam and can drop your rankings.', example: 'A free "SEO audit checklist" PDF on your site gets linked by 12 blogs and 3 course pages — those links keep bringing ranking value for years, with no payment involved.' },
  { cat: 'SEO', keys: ['e-e-a-t', 'eeat', 'expertise', 'authoritativeness', 'trustworthiness', 'trust signals'], specialist: 'SEO Specialist', lesson: { id: 'm5l4', title: 'Entity Optimisation & E-E-A-T', module: 'GEO — Generative Engine Optimization' }, task: 'Add an author box to your best page: name, photo, one line of credentials, and a link to the author page.', short: 'E-E-A-T is Experience, Expertise, Authoritativeness and Trustworthiness — Google\'s way of judging whether content is worth trusting, especially for health, money and safety topics.', ur: '', answer: 'E-E-A-T stands for **Experience, Expertise, Authoritativeness and Trustworthiness**. It is how Google\'s quality guidelines judge whether content deserves to rank — and it matters most for topics that affect health, money or safety (called YMYL topics).\n- **Experience:** has the author actually done this?\n- **Expertise:** does the author know the topic deeply?\n- **Authoritativeness:** do others recognise this site or author as an authority?\n- **Trustworthiness:** is the site honest, secure and accurate?', detail: 'How to show E-E-A-T:\n1. Real author bylines with names, photos and credentials — not "Admin".\n2. First-hand experience: photos, results, case studies, "I tested this".\n3. About page, contact page, and clear ownership of the site.\n4. Reviews and mentions from other respected sites.\n5. Keep facts accurate and sourced; correct mistakes publicly.\n6. HTTPS, clear privacy policy, and no deceptive content.\nE-E-A-T is not a single ranking factor you can measure — it is a pattern Google looks for across many signals.', example: 'Two pages explain a medical topic. One is by "Admin" with no sources; the other is by a named doctor, cites two studies, and is reviewed by a second doctor. Google ranks the second one — same facts, different trust.' },
  { cat: 'SEO', keys: ['duplicate content', 'duplicates', 'duplicate pages'], specialist: 'Technical SEO Specialist', lesson: { id: 'm2l3', title: 'Canonical URLs', module: 'Technical SEO' }, task: 'Search "site:yourdomain.com" and check whether the same page appears twice with different URLs (www, http, parameters).', short: 'Duplicate content is the same content at more than one URL. It splits ranking signals and wastes crawl budget. Fix it with canonical tags, 301 redirects, or by removing the duplicate.', ur: '', answer: 'Duplicate content means the same (or nearly the same) content exists at more than one URL. Common causes: www vs non-www, http vs https, tracking parameters (?utm=...), printer-friendly versions, and products in several categories. It hurts because Google must choose which version to rank, the ranking signals split across the copies, and crawl budget is wasted on pages that add nothing.', detail: 'Fix duplicates in this order:\n1. Pick the one preferred URL (https, one domain version, clean parameters).\n2. Point the copies at it with a canonical tag (rel="canonical").\n3. If a copy should never exist, 301-redirect it to the preferred URL.\n4. Keep internal links pointing at the preferred URL only.\n5. Use Search Console → Pages to find "Duplicate, Google chose different canonical than user" — that means Google disagreed with your choice.\nNote: duplicate content is usually not a penalty — it is a wasted-opportunity problem. Fix the signals, and the value concentrates on one URL.', example: 'A shop product appears at /shoes, /shoes?color=red and /sale/shoes. Canonical tags point all three to /shoes, so the product ranks once, strongly, instead of three times weakly.' },
  { cat: 'SEO', keys: ['schema', 'structured data', 'json-ld', 'json ld'], specialist: 'Technical SEO Specialist', lesson: { id: 'm6l5', title: 'Schema Markup for Answers', module: 'AEO — Answer Engine Optimization' }, task: 'Paste one page URL into Google Rich Results Test and note which rich results it qualifies for.', short: 'Schema markup (JSON-LD) tells search engines what your content means — Article, FAQ, HowTo, Product, LocalBusiness — and can unlock rich results like FAQ dropdowns.', ur: 'Schema markup (JSON-LD) Google ko batata hai ke aapka content kis baare mein hai — Article, FAQ, HowTo — is se rich results mil sakte hain.', answer: 'Schema markup (structured data, JSON-LD) tells search engines what your content means: Article, FAQ, HowTo, Product, LocalBusiness, etc. It can unlock rich results like FAQ dropdowns and star ratings. Test your markup with Google Rich Results Test.', detail: 'Add schema without breaking anything:\n1. Match the schema to the visible content — never mark up content that is not on the page.\n2. Start with the easy wins: Article for blog posts, FAQPage for Q&A, BreadcrumbList for navigation.\n3. Local business? Add LocalBusiness with name, address, phone and hours.\n4. Product pages: Product with price, availability and reviews — only real reviews.\n5. Validate with Google Rich Results Test and fix every error it reports.\n6. Keep it in JSON-LD in the page head; it is the format Google recommends.\nUse the Schema Markup Validator tool here — it lists the real JSON-LD blocks on a live page.', example: 'A recipe page adds Recipe schema with cook time, ingredients and ratings. Google shows it as a rich result with stars and time — and it gets more clicks than the plain result above it.' },
  { cat: 'SEO', keys: ['local seo', 'local', 'google business', 'lahore', 'gmb', 'near me', 'google business profile', 'local search'], specialist: 'SEO Specialist', lesson: { id: 'm4l4', title: 'Brand Mentions', module: 'Off-Page SEO' }, task: 'Search "[your service] in Lahore" on Google and note the top 3 businesses — what do their profiles have that yours does not?', short: 'Local SEO: complete your Google Business Profile, keep name/address/phone identical everywhere, collect reviews and reply to them, and use local keywords like "SEO services in Lahore".', ur: 'Local SEO ka matlab hai Google Maps aur "near me" searches mein upar aana — Google Business Profile complete karo, reviews lo aur unka jawab do.', answer: 'Local SEO: claim and complete your Google Business Profile (name, address, phone, hours, photos, categories), get reviews and reply to them, use local keywords ("SEO services in Lahore"), keep NAP (name/address/phone) consistent everywhere, and add LocalBusiness schema to your site.', detail: 'Rank locally, step by step:\n1. Google Business Profile: 100% complete — correct category, services, hours, photos, weekly posts.\n2. NAP identical everywhere: website, profile, Facebook, directories — one spelling, one phone format.\n3. Reviews: ask happy customers right after service, reply to every review within 24 hours, never buy fake reviews.\n4. Local keywords in title and H1: "service + city", and one location page per city you serve.\n5. Local citations and links: local directories, local blogs and news sites.\n6. Track it: Search Console queries with the city name, and Maps views in your Business Profile.', example: 'Two dentists in Lahore: one has a complete profile with 80 reviews and weekly photos; the other has an empty profile. The first appears in the Maps 3-pack for "dentist Lahore" — the second does not appear at all.' },
  { cat: 'SEO', keys: ['ecommerce', 'e-commerce', 'ecommerce seo', 'online shop', 'online store', 'shopify seo', 'product seo'], specialist: 'SEO Strategy Specialist', lesson: { id: 'm7l4', title: 'Screaming Frog', module: 'Practical AI SEO Tools' }, task: 'Pick your 5 best-selling products and check: unique title, unique description, product schema, and 3 internal links each.', short: 'E-commerce SEO: unique titles and descriptions for every product, clean category structure, product schema with price and availability, fast pages, and reviews — plus fixing the duplicate and thin pages shops create.', ur: '', answer: 'E-commerce SEO is SEO for an online shop. The biggest wins are different from a blog:\n- **Unique product content:** every product needs its own title, description and images — copied supplier descriptions rank nowhere.\n- **Category structure:** clean categories and filters that Google can crawl (faceted navigation is the classic trap).\n- **Product schema:** price, availability, reviews and ratings so Google can show rich results.\n- **Speed and trust:** fast checkout pages, HTTPS, reviews, and clear returns info.', detail: 'A 30-day e-commerce plan:\nWeek 1 — Audit: crawl the shop (Screaming Frog), list duplicate titles, thin product pages and broken links.\nWeek 2 — Fix the top 20 products: unique titles/descriptions, compressed images, product schema.\nWeek 3 — Categories: optimise the 5 main category pages with real content and internal links.\nWeek 4 — Reviews and speed: ask buyers for reviews, fix the slowest pages, measure in Search Console.\nWatch out for: filter URLs creating thousands of near-duplicate pages (use canonicals or noindex), and out-of-stock products returning 404s (keep the page with "notify me" instead).', example: 'A shop with 200 products all using the supplier description: rewriting the top 20 with unique copy and adding review schema lifts those 20 from page 4 to page 1 within two months.' },
  { cat: 'SEO', keys: ['algorithm', 'google update', 'google algorithm', 'core update', 'helpful content', 'ranking factors', 'how does google rank'], specialist: 'SEO Strategy Specialist', lesson: { id: 'm1l2', title: 'How Search Engines Work', module: 'SEO Fundamentals' }, task: 'Read one page of Google Search Central about how ranking works, and write down 3 ranking signals it actually names.', short: 'Google ranks pages with hundreds of signals, but the core is stable: relevance to the query, content quality, and trust. Updates refine how those are measured — they do not rewrite the rules overnight.', ur: '', answer: 'Google\'s ranking systems use hundreds of signals, but the core idea is stable: for each search, Google tries to show the most relevant, highest-quality, most trustworthy pages. Major "core updates" refine how quality and relevance are measured — they do not change the rules overnight, and Google does not publish a list of ranking factors with weights. Anyone selling an exact list of "200 ranking factors" is guessing.', detail: 'What to do about updates:\n1. Do not chase every update announcement. If your content is genuinely the most helpful result, updates usually help you.\n2. When traffic drops after an update, check Search Console: which pages and queries lost traffic? Read those pages honestly — are they thin, outdated, or weaker than the new top results?\n3. Fix content first: update facts, add depth, improve the direct answer, add sources and author signals.\n4. Ignore "tricks" that promise to beat an update — the update exists to catch them.\n5. I never invent update details: if you ask about a specific update, I will tell you what is publicly documented and what is only a recommendation.', example: 'After a core update, a site with 300 thin AI-written pages loses half its traffic, while a competitor with 40 deep, well-sourced guides gains. The update rewarded depth — it did not punish the site for using AI, it punished thin content.' },
  { cat: 'SEO', keys: ['seo automation', 'automate seo', 'automation', 'ai seo tools', 'automate keyword'], specialist: 'SEO Specialist', lesson: { id: 'm7l6', title: 'ChatGPT & AI SEO Tools', module: 'Practical AI SEO Tools' }, task: 'Automate one boring task this week: a weekly Search Console export, a rank check, or a broken-link scan.', short: 'SEO automation saves time on repetitive checks — rank tracking, broken links, reports, alerts — but it cannot replace judgement: AI drafts need a human to check facts and quality.', ur: '', answer: 'SEO automation means letting tools do the repetitive work: scheduled crawls, broken-link scans, rank tracking, weekly Search Console exports, and report generation. It saves hours — but it cannot replace judgement. AI can draft outlines and meta descriptions; a human must still check facts, quality and whether the content actually helps the reader.', detail: 'Safe automation (and what not to automate):\n1. DO automate: weekly audits, broken-link checks, rank tracking, backup and report emails, alerts for traffic drops.\n2. DO use AI for: first drafts, outlines, meta descriptions, summarising Search Console data.\n3. DO NOT automate: publishing unchecked AI content, mass outreach emails, buying links, or auto-generating hundreds of near-identical pages — that is spam, and Google catches it.\n4. Rule of thumb: automate measurement and drafts; keep humans on decisions and publishing.', example: 'A weekly script exports Search Console data, flags any page that lost 30% of clicks, and emails the list — the owner spends 20 minutes fixing real problems instead of 3 hours hunting for them.' },
  { cat: 'Marketing', keys: ['digital marketing', 'marketing', 'social media', 'email marketing', 'ppc', 'advertising', 'marketing strategy'], specialist: 'SEO Strategy Specialist', lesson: { id: 'm4l3', title: 'Digital PR', module: 'Off-Page SEO' }, task: 'Write down your one marketing goal for this month and the single channel (search, social, email) most likely to reach it.', short: 'Digital marketing is reaching customers online: SEO (free, long-term traffic), paid ads (fast, stops when you stop paying), social media (attention and trust), and email (keeping customers). SEO is the foundation — it keeps working after you publish.', ur: '', answer: 'Digital marketing is reaching customers through online channels. The main ones:\n- **SEO** — free organic traffic that keeps working after you publish. Slow to start, durable.\n- **Paid ads (PPC)** — instant traffic that stops the moment you stop paying. Good for testing and launches.\n- **Social media** — attention, trust and distribution for your content.\n- **Email** — keeping in touch with people who already know you; the highest-return channel for most small businesses.\nThey work best together: SEO brings people in, email keeps them, social spreads the word, ads fill the gaps.', detail: 'How to choose:\n1. Start with one goal (sales, signups, calls) and one audience — not "everyone".\n2. SEO first if you want durable traffic; ads first if you need sales this week.\n3. Every channel should point at the same good content — a great guide can rank, be shared, and be emailed.\n4. Measure one number per channel (SEO: organic clicks; ads: cost per sale; email: clicks). Stop what does not work.\n5. Never buy followers, fake reviews or fake traffic — they poison your analytics and your reputation.', example: 'A bakery: SEO brings "birthday cake Lahore" searchers every day; Instagram shows the cakes and builds desire; email reminds past customers about Eid offers. Each channel does a different job.' },
  { cat: 'GEO', keys: ['geo', 'generative', 'ai search', 'chatgpt', 'perplexity', 'ai overview', 'ai overviews', 'generative engine'], specialist: 'GEO Specialist', lesson: { id: 'm5l1', title: 'What is GEO?', module: 'GEO — Generative Engine Optimization' }, task: 'Rewrite one paragraph of your content so an AI could quote it directly: direct answer first, then facts.', short: 'GEO optimises content for AI search (ChatGPT, AI Overviews, Perplexity): clear direct answers, short paragraphs, named entities, facts with sources, and strong E-E-A-T.', ur: 'GEO ka matlab hai content ko AI search (ChatGPT, Google AI Overview) ke liye tayyar karna — seedha jawab pehle, chhote paragraphs, aur facts sources ke saath.', answer: 'GEO (Generative Engine Optimisation) optimises content for AI search engines like ChatGPT, Google AI Overviews and Perplexity. AI systems read and cite sources, so write clear, factual, well-structured content: a direct answer first, short paragraphs, lists, tables, named entities, statistics with sources, and strong E-E-A-T. Cover a topic in depth to build topical authority.', detail: 'Make a page citable by AI:\n1. Start every section with a direct answer (1–2 sentences).\n2. Use short paragraphs, lists and tables — AI extracts these easily.\n3. Name real entities: people, brands, places, products, with correct spelling.\n4. Add statistics with a named source and a date.\n5. Add author info and credentials (E-E-A-T) and keep facts updated.\n6. Cover the whole topic in depth so the page becomes a topical authority.', example: 'Two pages explain "what is sourdough starter". One is a wall of text with no sources; the other opens with a 2-sentence definition, lists the ingredients in a table, and cites a baking textbook for the feeding ratio. ChatGPT quotes the second one — with a link.' },
  { cat: 'GEO', keys: ['entity', 'entities', 'entity optimization', 'entity optimisation', 'topical authority', 'topic authority', 'topical'], specialist: 'GEO Specialist', lesson: { id: 'm5l6', title: 'Topical Authority & Brand Authority', module: 'GEO — Generative Engine Optimization' }, task: 'List 10 subtopics under your main topic and check: do you have a page for each? Fill the biggest gap first.', short: 'Topical authority means covering a whole topic in depth, not just one keyword. Entity optimisation means making your brand, people and products clearly identifiable to search engines and AI.', ur: '', answer: 'Two ideas that matter for AI search:\n- **Topical authority:** covering a whole topic in depth, with many connected pages, so search engines and AI treat you as the source on that subject. One page about "bread" is not authority; thirty connected pages about bread types, recipes, techniques and ingredients is.\n- **Entity optimisation:** making the "things" on your site — your brand, your authors, your products, places — clearly identifiable. Use consistent names, an About page, author pages, and Organization/Person schema so AI systems know exactly who and what you are.', detail: 'Build topical authority:\n1. Pick one topic cluster (e.g. "sourdough baking") and list its subtopics.\n2. Write one strong page per subtopic, all linking to each other and to one pillar page.\n3. Go deep: real detail, original data, expert quotes — thin pages do not build authority.\n4. Keep it updated; authority decays when facts go stale.\nBuild entity clarity:\n1. One exact brand name everywhere, one spelling.\n2. Organization schema with name, logo and sameAs links (social profiles).\n3. Author pages with credentials for every writer.\n4. Get mentioned by name on other sites in your niche.', example: 'A site with 40 connected pages on "home coffee brewing" (beans, grinders, methods, recipes) becomes the site ChatGPT cites for coffee questions — while a site with one coffee page is never cited.' },
  { cat: 'GEO', keys: ['brand mention', 'brand mentions', 'citation', 'citations', 'cite', 'cited'], specialist: 'GEO Specialist', lesson: { id: 'm5l5', title: 'Citation-Worthy Content', module: 'GEO — Generative Engine Optimization' }, task: 'Set up a Google Alert for your brand name and check it weekly — reply to every mention, and ask for a link where there is none.', short: 'Brand mentions and citations are how AI decides you are real and worth quoting: your brand named on other sites, your facts linked to their sources, and your content easy to quote.', ur: '', answer: 'For AI search, **brand mentions** (other sites naming your brand) and **citations** (your content linking to real sources, and other content citing you) are trust signals.\n- A brand that is mentioned across the web — news, blogs, directories, forums — looks like a real entity to AI systems.\n- Content that cites its sources (statistics with a named source and date, quotes with attribution) is easier for AI to trust and quote.\n- Content that other sites cite (with links) gains authority the same way backlinks help classic SEO.', detail: 'How to earn mentions and citations:\n1. Publish citable things: original data, surveys, clear definitions, step-by-step guides.\n2. Cite your own sources: every statistic gets a named source and a date.\n3. Make quoting easy: short direct answers, tables, and quotable one-line definitions.\n4. Monitor mentions with Google Alerts; where a site names you without a link, politely ask for one.\n5. Never buy mentions or fake reviews — AI systems and Google both discount them.\nHonest limit: mentions on other websites cannot be measured from a page fetch — the Brand Mention tool here says so and only counts mentions on the page itself.', example: 'A bakery publishes a survey "Lahore\'s favourite Eid sweets 2026" with real numbers. Three food blogs cite it with links — now AI answers about Eid sweets quote the bakery by name.' },
  { cat: 'AEO', keys: ['aeo', 'answer engine', 'answer engine optimization', 'answer engine optimisation'], specialist: 'AEO Specialist', lesson: { id: 'm6l1', title: 'What is AEO?', module: 'AEO — Answer Engine Optimization' }, task: 'Find 3 questions your audience asks (People Also Ask is a good source) and write a 40–60 word answer for each.', short: 'AEO optimises content to be the direct answer — featured snippets, People Also Ask, voice assistants: one question per section, a 40–60 word answer first, FAQ schema.', ur: 'AEO ka matlab hai content ko seedha jawab banana — featured snippet ya voice answer ke liye: ek sawal, 40–60 words ka seedha jawab, aur FAQ schema.', answer: 'AEO (Answer Engine Optimisation) optimises content to be the direct answer — in featured snippets, People Also Ask, voice assistants and AI answers. Answer one question per section, start with a 40–60 word direct answer, use question headings, add FAQ schema, and keep answers factual and well-formatted.', detail: 'Win the direct answer:\n1. Find real questions: People Also Ask, Search Console queries, forums.\n2. Use the question as an H2 heading, worded exactly how people ask it.\n3. Answer in 40–60 words immediately under the heading — no fluff first.\n4. Follow with a list, steps or a table for detail.\n5. Add FAQPage schema matching the visible Q&A.\n6. Keep the answer factual and updated; wrong or stale answers lose the snippet.', example: 'Question: "How long does sourdough take to rise?" Answer first: "Sourdough usually takes 4–6 hours to rise at room temperature (24°C), or 8–12 hours in the fridge. Warmer kitchens rise faster; colder ones slower." Then the detail follows. That 40-word block is what wins the snippet.' },
  { cat: 'AEO', keys: ['featured snippet', 'snippet', 'position zero', 'people also ask'], specialist: 'AEO Specialist', lesson: { id: 'm6l2', title: 'Featured Snippets', module: 'AEO — Answer Engine Optimization' }, task: 'Google one question in your niche, note the snippet format (paragraph, list or table), and rewrite your answer to match that format.', short: 'A featured snippet is the direct answer box at the top of Google results. Win it with a 40–60 word direct answer under a question heading, in the format Google already shows (paragraph, list or table).', ur: '', answer: 'A **featured snippet** is the box at the very top of Google results (sometimes called "position zero") that shows a direct answer taken from a page — a short paragraph, a list, or a table. It usually comes from a page already ranking in the top 10; Google picks the clearest answer.', detail: 'How to win a featured snippet:\n1. Target a real question (People Also Ask is the best source).\n2. Use the question as an H2 heading, worded exactly as people ask it.\n3. Answer in 40–60 words immediately below — one paragraph, no introduction.\n4. Match the format Google already shows: if the snippet is a list, answer with a list; if it is a table, answer with a table.\n5. Keep the page strong overall — snippets come from pages that already rank well.\n6. Add FAQPage schema for Q&A pages.\nNote: meeting these signals improves your chance — it never guarantees a snippet. Google chooses.', example: 'For "how many cups in a litre", the snippet is one line: "1 litre equals 4.22 US cups." A page that answers in one direct line under the question heading wins it over a page that buries the answer in paragraph four.' },
  { cat: 'AEO', keys: ['faq', 'faq optimization', 'faq optimisation', 'question-based', 'question keywords'], specialist: 'AEO Specialist', lesson: { id: 'm6l4', title: 'FAQ Optimisation', module: 'AEO — Answer Engine Optimization' }, task: 'Add an FAQ section to one page with 3 real customer questions, each answered in 40–60 words, and add matching FAQPage schema.', short: 'FAQ optimisation: collect the real questions your audience asks, answer each in 40–60 words on the page, and add FAQPage schema with the exact same questions and answers.', ur: '', answer: 'FAQ optimisation means building a questions-and-answers section that does three jobs: it answers real customer questions, it can win FAQ rich results, and it feeds voice assistants and AI answers.\n- Collect real questions: support emails, comments, People Also Ask, Search Console queries.\n- Answer each in 40–60 words, directly, in the first sentence.\n- Add FAQPage schema with the exact same questions and answers that appear on the page.', detail: 'FAQ rules that matter:\n1. Real questions only — invented questions nobody asks will not rank.\n2. One question per heading, answered immediately underneath.\n3. Schema must match the visible text exactly — Google ignores mismatched FAQ schema.\n4. Do not use FAQ schema for advertising or content that is not a real Q&A.\n5. Update answers when facts change.\nUse the FAQ Analysis tool here — it counts the real Q&A pairs on a live page and checks for FAQPage schema.', example: 'A hosting company adds "How long does it take to set up hosting?" — answer: "About 10 minutes. After payment, your account is created automatically and the login details arrive by email." That answer appears in search as an FAQ rich result.' },
  { cat: 'AEO', keys: ['voice search', 'voice', 'conversational search', 'siri', 'alexa', 'google assistant'], specialist: 'AEO Specialist', lesson: { id: 'm6l6', title: 'Voice & Conversational Search', module: 'AEO — Answer Engine Optimization' }, task: 'Ask your phone one question about your business out loud — does your site give the answer in a form a voice assistant could read?', short: 'Voice search is spoken questions, usually longer and conversational ("where is the nearest pharmacy open now?"). Optimise with natural question phrases, short direct answers, and complete local info.', ur: '', answer: 'Voice search is people asking questions out loud — to a phone, a smart speaker, or a car. Voice queries are usually longer and more conversational than typed ones: "where is the nearest pharmacy open now?" instead of "pharmacy Lahore". A voice assistant usually reads out ONE answer, so the page that gives the clearest direct answer wins.', detail: 'Optimise for voice:\n1. Target natural question phrases, not short keywords — write the way people speak.\n2. Answer in 30–50 words, in plain language, right under the question heading.\n3. Keep local info complete and current: address, hours, phone — voice searches are often local ("near me").\n4. Fast, mobile-friendly pages — voice search happens on phones.\n5. FAQPage schema helps assistants find and read your answers.\nVoice search and AEO are the same skill: one clear question, one direct answer.', example: 'Someone asks "What time does the bakery in Gulberg open?" The assistant reads the answer from the bakery page that says "Our Gulberg bakery opens at 8 AM daily" — because that page answers the question directly.' },
  { cat: 'SEO', keys: ['search console', 'analytics', 'ga4', 'gsc', 'google analytics'], specialist: 'Website Audit Specialist', lesson: { id: 'm7l1', title: 'Google Search Console', module: 'Practical AI SEO Tools' }, task: 'Open Search Console → Performance and find one keyword you rank 5–20 for — that page is your fastest win.', short: 'Search Console (free) shows which queries bring clicks, which pages are indexed, and errors — check it weekly. GA4 shows what visitors do after they arrive.', ur: '', answer: 'Google Search Console (free) shows which queries bring clicks, which pages are indexed, and errors — check it weekly. GA4 shows what visitors do after they arrive (pages, time, conversions). Connect both, and review the Queries report to find keywords you rank 5–20 for — improving those pages is the fastest win.', detail: 'Use Search Console every week:\n1. Performance → Queries: sort by impressions, find keywords at positions 5–20.\n2. Improve those pages: better title, direct answer first, more depth, internal links.\n3. Pages: fix "not indexed" errors — check whether the page should be indexed at all.\n4. Core Web Vitals: fix the worst URLs first (mobile).\n5. Links: see who links to you and which of your pages get the most internal links.\n6. GA4: check which landing pages actually convert, not just which get traffic.', example: 'A page ranks #9 for "best sourdough recipe" with 2,000 impressions but only 40 clicks. A better title and a direct answer in the first paragraph lift it to #4 and 300 clicks — no new content needed.' },
  { cat: 'SEO', keys: ['30-day', '30 day', 'roadmap', '30-day roadmap', '30 day plan', 'learning roadmap'], specialist: 'SEO Strategy Specialist', lesson: { id: 'm1l1', title: 'What is SEO?', module: 'SEO Fundamentals' }, task: 'Do lesson 1 of SEO Fundamentals today, then take its quiz.', short: '30-day SEO roadmap: Week 1 fundamentals + Search Console setup, Week 2 on-page fixes, Week 3 technical fixes, Week 4 content + backlinks. One real site, one fix at a time.', ur: '', answer: 'Here is a practical 30-day SEO learning roadmap — one real site, one fix at a time:\n- **Days 1–7: Fundamentals.** How search works, search intent, keyword research. Set up Google Search Console and GA4.\n- **Days 8–14: On-page.** Fix titles, meta descriptions, headings and internal links on your 10 most important pages.\n- **Days 15–21: Technical.** Sitemap, robots.txt, canonicals, speed (Core Web Vitals) and mobile checks.\n- **Days 22–30: Content + off-page.** Publish 2 strong pages, start one outreach email a day, and learn GEO/AEO basics so your content can be cited by AI.', detail: 'How to stick to it:\n1. Do one lesson a day in Learning Paths, in order, and take each lesson quiz.\n2. Apply every lesson to the same real site the same day — theory without practice does not stick.\n3. Every Sunday, check Search Console: what moved, what did not, and what to fix next week.\n4. By day 30, do a full audit of your site with the Website Audit tool and write down the 10 fixes for next month.\nThis roadmap is a learning plan, not a ranking guarantee — real ranking takes consistent work over months.', example: 'Day 8: you fix the titles on your 10 top pages. Day 9: meta descriptions. By day 14 your click-through rate in Search Console is already higher — the first visible result of the plan.' },
  { cat: 'SEO', keys: ['strategy', 'seo strategy', 'create seo strategy', 'seo plan', 'how to start seo', 'where to start', 'study plan', 'learn seo'], specialist: 'SEO Strategy Specialist', lesson: { id: 'm1l1', title: 'What is SEO?', module: 'SEO Fundamentals' }, task: 'Write your one-page SEO strategy: one goal, one audience, 10 keywords, 3 competitors to watch.', short: 'An SEO strategy is one page: one goal, one audience, the keywords that matter, the pages that will win them, and how you will measure it. Start with the goal, not with tactics.', ur: '', answer: 'An SEO strategy is a simple plan: one goal, one audience, the keywords that matter, the pages that will win them, and how you will measure success. Start with the goal — "more calls from Lahore", "more course signups" — not with tactics.', detail: 'Build your strategy in 5 steps:\n1. **Goal:** one measurable goal (e.g. "double organic calls in 6 months").\n2. **Audience:** who exactly, and what do they search for?\n3. **Keywords:** 10–20 keywords grouped by intent (learn / compare / buy).\n4. **Pages:** one page per keyword group — what exists, what must be written, what must be fixed.\n5. **Measure:** Search Console clicks and positions, reviewed weekly. If a page stalls at positions 5–20, improve it before writing new pages.\nCommon mistake: writing 50 thin pages before fixing the 10 you already have. Fix first, then expand.', example: 'Goal: more bakery orders from Lahore. Keywords: "birthday cake Lahore", "custom cakes Gulberg", "wedding cake prices Lahore". Pages: one strong page per keyword + a complete Google Business Profile. Measure: calls from Maps and Search Console clicks, every Sunday.' },
];

// ---------- honest local retrieval over the real lessons ----------
// No embeddings, no vector database: retrieval scores lesson passages by
// keyword overlap with the question (title matches weigh 3x). Sources are
// always real lessons from lessons.js — nothing is invented.
const RETRIEVE_STOP = new Set('what,how,why,when,where,who,which,that,this,these,those,with,from,about,into,does,doing,explain,explains,explained,its,please,tell,show,give,more,again,simple,easy,short,long,detail,step,steps,guide,learn,teach,understand,mean,means,the,and,for,are,was,were,been,have,has,your,you,can,could,would,should,there,their,them,then,than,also,just,like,very,only,into,over,under,after,before'.split(','));
function lessonPassages() {
  const out = [];
  for (const l of ALL_LESSONS) {
    const course = COURSE_OF_LESSON.get(l.id);
    const text = (l.intro || '') + ' ' + (l.explanation || '') + ' ' + (l.objectives || []).join(' ') + ' ' + ((l.exercise && l.exercise.task) || '');
    // NITS-2: lowercase once at boot — the old code re-lowercased ~1 MB of
    // passage text (203 lessons) on EVERY tutor request.
    out.push({ lessonId: l.id, title: l.title, module: course ? course.title : l.level, text, low: text.toLowerCase(), titleLow: l.title.toLowerCase() });
  }
  return out;
}
const LESSON_PASSAGES = lessonPassages();
function tokenize(s) {
  return (String(s || '').toLowerCase().match(/[a-z][a-z\-]{2,}/g) || []).filter(w => !RETRIEVE_STOP.has(w));
}
function retrieveLessons(message, n = 3) {
  const toks = [...new Set(tokenize(message))];
  if (!toks.length) return [];
  const scored = LESSON_PASSAGES.map(p => {
    const low = p.low;
    const titleLow = p.titleLow;
    let score = 0, raw = 0, titleHits = 0;
    for (const t of toks) {
      const inTitle = titleLow.includes(t);
      const count = low.split(t).length - 1;
      if (inTitle) { score += 3; titleHits++; }
      if (count) { score += Math.min(count, 3); raw += count; }
    }
    return { lessonId: p.lessonId, title: p.title, module: p.module, text: p.text, score, raw, titleHits };
  }).filter(x => x.score > 0)
    // Tie-break (FINDINGS-6 B1): the capped score saturates (a passage
    // mentioning "seo" 14 times tied one mentioning it 7 times), so ties
    // resolve by raw (uncapped) token count, then by distinct question
    // tokens matched in the title.
    .sort((a, b) => b.score - a.score || b.raw - a.raw || b.titleHits - a.titleHits);
  return scored.slice(0, n);
}
function firstSentences(text, maxWords = 90) {
  const parts = String(text || '').split(/(?<=[.!?])\s+/).filter(Boolean);
  let out = '', words = 0;
  for (const s of parts) { const w = s.split(/\s+/).length; if (words + w > maxWords && out) break; out += (out ? ' ' : '') + s; words += w; }
  return out;
}

const ROMAN_WORDS = /\b(kesy|kaise|kese|kaisay|batao|batayen|samjhao|mujhe|meri|chahiye|karo|karna|liye|hota|hotay|kya hai|kya hota|matlab)\b/i;
const FOLLOW_UP = /\b(again|simpler|aur batao|and what about|is ke baare|uske baare|explain that|dobara|aasaan|tell me more|more about|continue)\b/i;
const DETAIL_RE = /detail|step by step|steps|tafseel|mukammal|complete guide|poora|explain in detail|in detail|teach me|full guide/i;
const SHORT_RE = /^(what is|kya hai|define)\b/i;
const VAGUE_RE = /^(how do i check it|check it|what about it|aur|and|ye kya|what|ok|acha|hmm|how do i do (it|that)|what should i do|how to)\??$/i;
const EXAMPLE_RE = /\b(example|examples|misal|misaal)\b/i;
const TYPES_RE = /\b(types|type|kinds|qisam|qisamain)\b/i;
// A follow-up that only makes sense against the conversation so far:
// "show me one", "why does it matter", "how does it work", ...
const PRONOUN_FOLLOW_UP = /\b(show me (one|another|more|an example)|one more|another (one|example)|why (does|do|is) (it|that|this)|how (does|do|is) (it|that|this)|explain (it|this)|what about (it|that|this))\b/i;

function routeTutor(message) {
  // Hyphen-insensitive substring matching: "e-commerce" and "ecommerce"
  // must match the same keys. On a tie, the entry whose longest matching
  // key is longest wins (a specific key beats a generic one).
  const m = (message || '').toLowerCase().replace(/[-–—]/g, '');
  let best = null, bestScore = 0, bestLen = 0;
  for (const e of KB3) {
    let s = 0, maxLen = 0;
    for (const k of e.keys) {
      const nk = k.toLowerCase().replace(/[-–—]/g, '');
      if (m.includes(nk)) { s += nk.length > 6 ? 2 : 1; maxLen = Math.max(maxLen, nk.length); }
    }
    if (s > bestScore || (s === bestScore && s > 0 && maxLen > bestLen)) { bestScore = s; bestLen = maxLen; best = e; }
  }
  return { entry: best, score: bestScore };
}
// The frontend includes the current message in `history`, so the most
// recent user message there is the question being answered, not the
// previous one. Walk back to the most recent earlier user message that
// carries a topic of its own (it routes to a knowledge entry).
function lastTopicQuestion(hist, current) {
  const cur = String(current || '').trim().toLowerCase();
  for (let i = hist.length - 1; i >= 0; i--) {
    const h = hist[i];
    if (!h || h.role !== 'user' || !h.text || !h.text.trim()) continue;
    if (h.text.trim().toLowerCase() === cur) continue;
    if (routeTutor(h.text).score > 0) return String(h.text);
  }
  return null;
}
function tutorSources(entry, retrieved) {
  const out = [];
  if (entry) {
    // The routed entry's lesson is the source of the answer text, so it
    // is always cited FIRST (FINDINGS-6 B2). Its course title is used so
    // the citation reads like the retrieved ones ("Introduction to SEO —
    // What is SEO?").
    const entryCourse = COURSE_OF_LESSON.get(entry.lesson.id);
    const entryLabel = (entryCourse ? entryCourse.title : entry.lesson.module) + ' — ' + entry.lesson.title;
    out.push({ type: 'lesson', text: entryLabel });
    // At most ONE additional retrieved lesson, and only if it is topically
    // related to the entry: same course as the entry lesson, or its title
    // shares >= 2 distinct topical tokens with the entry's keys + lesson
    // title. A single generic token ("types") never qualifies a citation.
    const entryTokens = new Set(tokenize((entry.keys || []).join(' ') + ' ' + entry.lesson.title));
    for (const r of (retrieved || [])) {
      if (r.lessonId === entry.lesson.id) continue;
      const rCourse = COURSE_OF_LESSON.get(r.lessonId);
      const sameCourse = !!(rCourse && entryCourse && rCourse.id === entryCourse.id);
      let shared = 0;
      for (const t of new Set(tokenize(r.title))) if (entryTokens.has(t)) shared++;
      if (sameCourse || shared >= 2) { out.push({ type: 'lesson', text: r.module + ' — ' + r.title }); break; }
    }
  } else {
    for (const r of (retrieved || []).slice(0, 2)) out.push({ type: 'lesson', text: r.module + ' — ' + r.title });
  }
  out.push({ type: 'verified', text: 'SearchGuru AI knowledge base — SEO / GEO / AEO guidelines taught in the lessons.' });
  out.push({ type: 'suggestion', text: 'Tutor suggestion — test it on your own site and check the result in Search Console before treating it as a rule.' });
  return out;
}
// Minimum-completeness guard for KB replies (FINDINGS-6 Fix 1): the reply
// body must have >= 3 sentences (or a list with >= 3 items) AND the
// entry's concrete example when it has one — never a bare one-liner.
// When the body is short, the already-written entry.answer is appended;
// the example is appended whenever it is missing (except for the Deep
// dive branch, which the caller skips so its output is unchanged).
function ensureTutorCompleteness(reply, entry) {
  if (!entry) return reply;
  let body = String(reply || '');
  const countBody = t => {
    const sentences = t.split(/(?<=[.!?])\s+/).filter(s => s.trim()).length;
    const listItems = (t.match(/^\s*(?:[-•]|\d+\.)\s+/gm) || []).length;
    return { sentences, listItems };
  };
  const c = countBody(body);
  if (c.sentences < 3 && c.listItems < 3) {
    if (entry.answer && !body.includes(entry.answer)) body += '\n\n' + entry.answer;
    const c2 = countBody(body);
    if (c2.sentences < 3 && c2.listItems < 3 && entry.detail && !body.includes(entry.detail)) body += '\n\n' + entry.detail;
  }
  if (entry.example && !body.includes(entry.example)) body += '\n\n**Example:** ' + entry.example;
  return body;
}
function tutorNextStep(entry, retrieved) {
  const e = entry || (retrieved && retrieved[0] ? { lesson: { id: retrieved[0].lessonId, title: retrieved[0].title, module: retrieved[0].module }, task: 'Read this lesson and do its assignment.' } : KB3[0]);
  return { lessonId: e.lesson.id, lessonTitle: e.lesson.title, moduleTitle: e.lesson.module, task: e.task };
}
function followUpsFor(entry) {
  return ['Give me an example', 'Explain it more simply', 'What should I do first?'];
}

// GPT call with a 10s timeout and exactly one retry (NITS-2: a slow
// provider must not stall the tutor — worst case ~20s, then KB fallback).
// Returns
// { text, usage } or null. Usage is recorded only from the API response.
async function gptChat(messages, opts = {}) {
  if (!OPENAI_API_KEY) return null;
  const model = opts.model || OPENAI_MODEL;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + OPENAI_API_KEY },
        body: JSON.stringify({ model, messages, max_tokens: opts.maxTokens || 900 }),
        signal: AbortSignal.timeout(10000),
      });
      const j = await r.json().catch(() => ({}));
      const text = j.choices && j.choices[0] ? j.choices[0].message.content : null;
      if (text) return { text, usage: j.usage || null, model };
      if (j.error) return null;
    } catch { /* retry once, then fall through to the knowledge base */ }
  }
  return null;
}
function recordTokenUsage(userId, usage, model) {
  if (!usage) return;
  if (!Array.isArray(db.tokenUsage)) db.tokenUsage = [];
  db.tokenUsage.push({ userId, at: new Date().toISOString(), model: model || OPENAI_MODEL, prompt: usage.prompt_tokens || 0, completion: usage.completion_tokens || 0, total: usage.total_tokens || 0 });
  if (db.tokenUsage.length > 500) db.tokenUsage.splice(0, db.tokenUsage.length - 500);
  try { saveDb(db); } catch {}
}
// C1: gptReply never existed — this wrapper around the real gptChat is what
// /api/keywords, /api/content and /api/admin/test-gpt call. Returns the
// reply text, or null when no key is set / the model call fails.
async function gptReply(prompt, userId) {
  const g = await gptChat([{ role: 'user', content: prompt }]);
  if (g && userId) recordTokenUsage(userId, g.usage, g.model);
  return g ? g.text : null;
}

// ---------- shared page analysis (used by /api/analyze and the chat) ----------
// Same measured checks as the Website Audit tool. fetchPage enforces the
// SSRF guard, so this never fetches a private or internal address.
async function analyzeUrlPublic(url) {
  const started = Date.now();
  const p = await fetchPage(url, 15000);
  if (!p.ok) return { ok: false, error: 'Could not fetch this site (HTTP ' + (p.status || 'error') + (p.error ? ': ' + p.error : '') + '). No audit was invented — check the URL and try again.' };
  const pg = parsePage(p.html, p.finalUrl);
  const fetchMs = Date.now() - started;
  const checks = [
    { name: 'Title tag', ok: pg.titleLen >= 10 && pg.titleLen <= 70, detail: pg.title ? '"' + pg.title + '" (' + pg.titleLen + ' chars)' : 'Missing title tag' },
    { name: 'Meta description', ok: pg.metaLen >= 50 && pg.metaLen <= 160, detail: pg.meta ? pg.meta.slice(0, 120) + ' (' + pg.metaLen + ' chars)' : 'Missing meta description' },
    { name: 'H1 heading', ok: pg.h1Count === 1, detail: pg.h1Count + ' H1 tag(s) found' + (pg.h1Count > pg.h1.length ? ' (' + (pg.h1Count - pg.h1.length) + ' empty)' : '') },
    { name: 'Headings structure', ok: pg.h2Count >= 1, detail: pg.h2Count + ' H2 headings' },
    { name: 'Image alt text', ok: pg.imgNoAlt === 0, detail: pg.imgCount + ' images, ' + pg.imgNoAlt + ' missing alt text' },
    { name: 'Internal links', ok: pg.internalLinks >= 3, detail: pg.internalLinks + ' internal links, ' + pg.externalLinks + ' external links' },
    { name: 'Mobile viewport', ok: pg.hasViewport, detail: pg.hasViewport ? 'Viewport meta tag present' : 'No viewport meta tag' },
    { name: 'Canonical tag', ok: !!pg.canonical, detail: pg.canonical ? 'Canonical: ' + pg.canonical : 'No canonical tag' },
    { name: 'Structured data', ok: pg.schemaTypes.length > 0, detail: pg.schemaTypes.length ? 'Schema types: ' + pg.schemaTypes.join(', ') : 'No structured data detected' },
    { name: 'Content depth', ok: pg.words >= 300, detail: pg.words + ' words on the page' },
  ];
  const passed = checks.filter(c => c.ok).length;
  const score = Math.round(passed / checks.length * 100);
  const fixes = checks.filter(c => !c.ok).map((c, i) => ({ priority: i < 2 ? 'High' : 'Medium', fix: 'Fix: ' + c.name + ' — ' + c.detail }));
  return { ok: true, url: p.finalUrl, score, fetchMs, checks, fixes, summary: passed + ' of ' + checks.length + ' checks passed. Speed shown is measured fetch time (' + fetchMs + ' ms), not a PageSpeed score.', jsNote: 'Headings are read from the served HTML; headings added by client-side JavaScript are not seen.', measured: { title: pg.title, titleLen: pg.titleLen, meta: pg.meta, metaLen: pg.metaLen, h1: pg.h1, h1Count: pg.h1Count, h2Count: pg.h2Count, h3Count: pg.h3Count, h3Texts: pg.h3Texts, imgCount: pg.imgCount, imgNoAlt: pg.imgNoAlt, internalLinks: pg.internalLinks, externalLinks: pg.externalLinks, canonical: pg.canonical || null, hasViewport: pg.hasViewport, robotsMeta: pg.robotsMeta || null, schemaTypes: pg.schemaTypes, words: pg.words } };
}
function analysisToMarkdown(a) {
  let md = '## Website analysis: ' + a.url + '\n\n**Score: ' + a.score + '/100** — ' + a.summary + '\n';
  for (const c of a.checks) md += '\n- ' + (c.ok ? '✅' : '❌') + ' **' + c.name + ':** ' + c.detail;
  if (a.fixes && a.fixes.length) { md += '\n\n### Fix plan\n'; for (const f of a.fixes) md += '\n- [' + f.priority + '] ' + f.fix; }
  md += '\n\n*Checked on the live page: title, meta description, headings, image alt text, links, viewport, canonical tag, structured data and content depth. Headings are read from the served HTML; headings added by client-side JavaScript are not seen. Not measured here: search rankings, backlink counts, Core Web Vitals (use PageSpeed Insights), and mentions on other sites.*';
  return md;
}

// ---------- document analysis (local, no external service) ----------
function analyzeDocument(name, text) {
  const words = (text.match(/\S+/g) || []).length;
  const sentences = text.split(/[.!?]+/).map(s => s.trim()).filter(s => s.length > 2).length;
  const headings = text.split('\n').filter(l => /^#{1,3}\s/.test(l.trim()) || /^[A-Z][A-Z0-9 ,:;()'-]{4,}$/.test(l.trim())).map(l => l.trim().replace(/^#+\s*/, '')).slice(0, 10);
  const toks = (text.toLowerCase().match(/[a-z][a-z\-]{2,}/g) || []).filter(w => !RETRIEVE_STOP.has(w));
  const freq = {};
  for (const t of toks) freq[t] = (freq[t] || 0) + 1;
  const topKeywords = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([w, c]) => ({ word: w, count: c }));
  const low = text.toLowerCase();
  const topics = [];
  for (const e of KB3) if (e.keys.some(k => low.includes(k))) topics.push(e.lesson.title);
  return { name, words, sentences, headings, topKeywords, topics: [...new Set(topics)].slice(0, 5), excerpt: text.slice(0, 6000) };
}

// ---------- tutor endpoint ----------
app.post('/api/tutor', requireAuth, async (req, res) => {
  const { message, mode, language, history, doc } = req.body || {};
  if (!message || !String(message).trim()) return res.status(400).json({ error: 'Message required' });
  const msg = String(message).trim();
  const roman = ROMAN_WORDS.test(msg);
  const hist = Array.isArray(history) ? history.slice(-10) : [];

  // --- document context (.txt / .md only, max 200 KB, validated here) ---
  let docAnalysis = null;
  if (doc !== undefined && doc !== null) {
    const dName = String((doc && doc.name) || '');
    const dText = String((doc && doc.text) || '');
    if (!/\.(txt|md)$/i.test(dName)) return res.status(400).json({ error: 'Only .txt and .md documents are accepted.' });
    if (Buffer.byteLength(dText, 'utf8') > 200 * 1024) return res.status(400).json({ error: 'Document is too large — maximum 200 KB.' });
    if (!dText.trim()) return res.status(400).json({ error: 'The document is empty.' });
    docAnalysis = analyzeDocument(dName, dText);
  }

  // --- URL in the message: real analysis, SSRF-guarded, in chat ---
  const urlMatch = msg.match(/https?:\/\/[^\s"'<>]+/i);
  if (urlMatch) {
    const u = urlMatch[0].replace(/[),.;]+$/, '');
    const chk = await assertPublicUrl(u);
    if (!chk.ok) return res.json({ reply: 'I cannot analyse that URL: ' + chk.reason, source: 'knowledge-base', specialist: 'Website Audit Specialist', sources: [{ type: 'verified', text: 'Only public http(s) URLs are fetched; private and internal addresses are blocked.' }], nextStep: tutorNextStep(null, null), followUps: ['What is a canonical tag?', 'How do I do keyword research?', 'Teach me technical SEO'] });
    const a = await analyzeUrlPublic(u);
    if (!a.ok) return res.json({ reply: 'I could not analyse that website: ' + a.error, source: 'knowledge-base', specialist: 'Website Audit Specialist', sources: [{ type: 'verified', text: 'The page could not be fetched, so no analysis was invented.' }], nextStep: tutorNextStep(null, null), followUps: ['What is a canonical tag?', 'How do I do keyword research?', 'Teach me technical SEO'] });
    return res.json({ reply: analysisToMarkdown(a), source: 'knowledge-base', specialist: 'Website Audit Specialist', sources: [{ type: 'verified', text: 'Measured live from ' + a.url + ' — title, meta, headings, alt text, links, canonical, robots and schema.' }], nextStep: tutorNextStep(routeTutor('technical').entry, null), followUps: ['What should I fix first?', 'How do I improve the score?', 'Explain the canonical tag'], analysis: a });
  }

  // "Analyse/audit" intent with no URL in the message: ask for a real URL
  // instead of guessing or asking a generic clarifying question.
  if (/^\s*(analyze|analyse|audit|scan)\b/i.test(msg) || /^\s*check\s+(my\s+|this\s+|the\s+|a\s+)?(website|site|page|url)\b/i.test(msg)) {
    return res.json({ reply: 'To analyse a website, paste a full URL starting with http:// or https:// — for example https://example.com. I will fetch the live page and report the real title, meta, headings, links, canonical, robots and schema — and say plainly what was not measured.', source: 'knowledge-base', specialist: 'Website Audit Specialist', sources: [{ type: 'verified', text: 'No URL was given, so no analysis was invented.' }], nextStep: tutorNextStep(null, null), followUps: ['What is a canonical tag?', 'How do I do keyword research?', 'Teach me technical SEO'], docAnalysis });
  }

  // --- follow-up resolution: a follow-up with no topic of its own
  // answers the last question in this conversation that has one.
  // The frontend includes the current message in `history`, so the last
  // user message there is the question being answered — skip it, and
  // skip earlier follow-ups, so the topic survives across ALL turns.
  // A message that carries its own topic is never rewritten, even when
  // it sounds like a follow-up ("tell me more about backlinks").
  let effective = msg;
  let wantsExample = EXAMPLE_RE.test(msg);
  let wantsTypes = TYPES_RE.test(msg);
  const routedMsg = routeTutor(msg);
  const isTopicless = routedMsg.score === 0 && (FOLLOW_UP.test(msg) || EXAMPLE_RE.test(msg) || TYPES_RE.test(msg) || VAGUE_RE.test(msg.trim()) || PRONOUN_FOLLOW_UP.test(msg));
  if (isTopicless && hist.length) {
    const topicQ = lastTopicQuestion(hist, msg);
    if (topicQ) effective = (wantsTypes && /\bseo\b/i.test(topicQ)) ? 'types of seo' : topicQ;
  }

  let { entry, score } = routeTutor(effective);
  const retrieved = retrieveLessons(effective, 3);

  // Genuinely vague question with no topic: ask ONE clarifying question with
  // 3 quick options instead of guessing wrong. Checked BEFORE lesson
  // retrieval — a vague question must never be answered from a guessed
  // passage. Tests the resolved (follow-up) question, so "how do i check it"
  // after "how do I check my rankings?" still answers about rankings.
  if (!entry && (VAGUE_RE.test(effective.trim()) || effective.trim().split(/\s+/).length <= 2)) {
    return res.json({ reply: 'What do you want to check?', source: 'knowledge-base', specialist: 'SEO Specialist', needsClarification: true, options: ['Keyword rankings', 'Google indexing', 'Backlinks'], sources: [{ type: 'verified', text: 'Your question needs one detail before I can answer it correctly.' }], nextStep: null, followUps: [], docAnalysis });
  }
  // A question that names a document: answer from the document itself
  // (analysed locally), not from a lesson passage.
  if (docAnalysis && /\b(document|file|summar|topics?|covers?|about (this|it)|analyse|analyze)\b/i.test(msg)) {
    const reply = 'Here is what I found in your document **' + docAnalysis.name + '**:\n\n- **' + docAnalysis.words + ' words**, ' + docAnalysis.sentences + ' sentences\n- **Headings:** ' + (docAnalysis.headings.join(' | ') || 'none found') + '\n- **Top keywords:** ' + (docAnalysis.topKeywords.map(k => k.word + ' (' + k.count + ')').join(', ') || 'none') + '\n- **Topics it covers:** ' + (docAnalysis.topics.join(', ') || 'none of the course topics') + '\n\n' + (entry ? entry.answer : 'The document does not match a course topic, so I analysed it locally instead of guessing.') + '\n\nWant me to check whether it answers a specific question, or suggest improvements?';
    return res.json({ reply, source: 'knowledge-base', specialist: entry ? entry.specialist : 'SEO Specialist', sources: [{ type: 'verified', text: 'Analysed locally from the uploaded document — no external service was used.' }], nextStep: tutorNextStep(entry, retrieved), followUps: followUpsFor(entry), docAnalysis });
  }
  // "Explain that again" after an answer whose topic lives only in the
  // last reply (e.g. right after an audit report): repeat that answer
  // briefly instead of refusing — the topic is the last answer itself.
  if (!entry && retrieved.length === 0 && isTopicless && hist.length) {
    const lastAsst = [...hist].reverse().find(h => h && h.role === 'assistant' && h.text && h.text.trim() && !/^that topic is not covered/i.test(h.text.trim()) && !/^what do you want to check/i.test(h.text.trim()));
    if (lastAsst) {
      const isAudit = /^## Website analysis:/.test(lastAsst.text.trim());
      return res.json({ reply: 'Here is the short version:\n\n' + firstSentences(lastAsst.text, 110), source: 'knowledge-base', specialist: isAudit ? 'Website Audit Specialist' : 'SEO Specialist', sources: [{ type: 'verified', text: isAudit ? 'Summary of the live analysis already shown in this chat — nothing new was measured.' : 'Short version of the answer already given in this chat.' }], nextStep: isAudit ? tutorNextStep(routeTutor('technical').entry, null) : tutorNextStep(null, null), followUps: ['What should I fix first?', 'Give me an example', 'Explain it more simply'], docAnalysis });
    }
  }
  // No KB match and nothing retrieved from the lessons: say so honestly,
  // point at the closest lessons, and offer a choice — never fabricate.
  if (!entry && retrieved.length === 0) {
    return res.json({ reply: 'That topic is not covered in my lessons yet, so I will not guess an answer. I can teach you SEO, GEO and AEO from the 3 levels and 37 courses — pick one of these, or rephrase your question:\n\n- **SEO Fundamentals** — how search works, keywords, intent\n- **Technical SEO** — sitemaps, canonicals, speed, Core Web Vitals\n- **GEO** — getting cited by AI search\n- **AEO** — featured snippets and direct answers', source: 'knowledge-base', specialist: 'SEO Specialist', sources: [{ type: 'verified', text: 'No matching lesson or knowledge entry was found for this question.' }], nextStep: tutorNextStep(null, null), followUps: ['What is SEO?', 'Explain GEO', 'Explain AEO'], options: ['SEO basics', 'GEO / AI search', 'AEO / featured snippets'], docAnalysis });
  }
  // Retrieval-only match (no KB entry, but a lesson covers it): answer from
  // the real lesson passage and cite it.
  if (!entry && retrieved.length) {
    const top = retrieved[0];
    const reply = 'From the lesson **' + top.title + '** (' + top.module + '):\n\n' + firstSentences(top.text, 110) +
      '\n\nThat is what the course teaches on this topic. Want me to explain it more simply, or give you a practical task for it?';
    return res.json({ reply, source: 'lesson-retrieval', specialist: 'SEO Specialist', sources: tutorSources(null, retrieved), nextStep: tutorNextStep(null, retrieved), followUps: ['Explain it more simply', 'Give me an example', 'What should I do first?'], retrieved: retrieved.map(r => ({ lessonId: r.lessonId, lessonTitle: r.title, moduleTitle: r.module })), docAnalysis });
  }

  const isDetail = mode === 'Deep dive' || DETAIL_RE.test(msg) || msg.length > 140;
  const isShort = mode === 'Explain simply' || (!isDetail && (SHORT_RE.test(msg.trim()) || /short (mein|ma)|mukhtasar|simpler|simply|aasaan/i.test(msg)));
  const lang = language === 'Roman Urdu' || (language !== 'English' && roman) ? 'roman-urdu' : 'en';

  // --- document question: analyse the document locally (KB mode) or pass
  // an excerpt as context (GPT mode). File contents are never sent anywhere
  // except the configured GPT endpoint when a key is set. ---
  if (docAnalysis) {
    const docCtx = 'Document "' + docAnalysis.name + '": ' + docAnalysis.words + ' words, ' + docAnalysis.sentences + ' sentences. Headings: ' + (docAnalysis.headings.join(' | ') || 'none found') + '. Top keywords: ' + docAnalysis.topKeywords.map(k => k.word + ' (' + k.count + ')').join(', ') + '. Topics it covers: ' + (docAnalysis.topics.join(', ') || 'none of the course topics') + '.';
    if (OPENAI_API_KEY) {
      const g = await gptChat([
        { role: 'system', content: TUTOR_SYSTEM_PROMPT + '\n\nYou are answering about a document the learner uploaded. Use only what is in the document and the context below. If the document does not contain the answer, say so.' },
        ...hist.slice(-6).map(h => ({ role: h.role === 'user' ? 'user' : 'assistant', content: String(h.text || '').slice(0, 1000) })),
        { role: 'user', content: msg + '\n\nDocument context: ' + docCtx + '\n\nDocument excerpt:\n' + docAnalysis.excerpt.slice(0, 4000) },
      ]);
      if (g) {
        recordTokenUsage(req.user.id, g.usage, g.model);
        return res.json({ reply: g.text, source: 'gpt', specialist: entry.specialist, sources: [{ type: 'verified', text: 'Analysed from the uploaded document "' + docAnalysis.name + '" (' + docAnalysis.words + ' words).' }, { type: 'lesson', text: entry.lesson.module + ' — ' + entry.lesson.title }], nextStep: tutorNextStep(entry, retrieved), followUps: followUpsFor(entry), docAnalysis, usage: g.usage ? { prompt: g.usage.prompt_tokens, completion: g.usage.completion_tokens, total: g.usage.total_tokens, model: g.model } : null });
      }
    }
    const reply = 'Here is what I found in your document **' + docAnalysis.name + '**:\n\n- **' + docAnalysis.words + ' words**, ' + docAnalysis.sentences + ' sentences\n- **Headings:** ' + (docAnalysis.headings.join(' | ') || 'none found') + '\n- **Top keywords:** ' + (docAnalysis.topKeywords.map(k => k.word + ' (' + k.count + ')').join(', ') || 'none') + '\n- **Topics it covers:** ' + (docAnalysis.topics.join(', ') || 'none of the course topics') + '\n\n' + (entry ? entry.answer : 'The document does not match a course topic, so I analysed it locally instead of guessing.') + '\n\nWant me to check whether it answers a specific question, or suggest improvements?';
    return res.json({ reply, source: 'knowledge-base', specialist: entry.specialist, sources: [{ type: 'verified', text: 'Analysed locally from the uploaded document — no external service was used.' }], nextStep: tutorNextStep(entry, retrieved), followUps: followUpsFor(entry), docAnalysis });
  }

  // --- GPT path: same specialist routing + retrieved lesson context ---
  if (OPENAI_API_KEY) {
    const retrievedCtx = retrieved.map(r => '[' + r.module + ' — ' + r.title + '] ' + firstSentences(r.text, 60)).join('\n');
    const sys = TUTOR_SYSTEM_PROMPT + '\n\nYou are answering as the ' + entry.specialist + '. Answer in ' + (lang === 'roman-urdu' ? 'Roman Urdu (Urdu written in Latin letters)' : 'English') + '. Match the depth to the question: ' + (isDetail ? 'give a full structured answer with steps and an example.' : isShort ? 'give a short direct answer in a few lines with one example.' : 'give a direct answer first, then the essential steps.') + ' Distinguish verified facts from your suggestions. Use this retrieved course content when it is relevant — do not claim it as an external source:\n' + (retrievedCtx || '(no lesson passage retrieved)');
    const g = await gptChat([
      { role: 'system', content: sys },
      ...hist.slice(-10).map(h => ({ role: h.role === 'user' ? 'user' : 'assistant', content: String(h.text || '').slice(0, 1000) })),
      { role: 'user', content: msg },
    ]);
    if (g) {
      recordTokenUsage(req.user.id, g.usage, g.model);
      return res.json({ reply: g.text, source: 'gpt', specialist: entry.specialist, sources: tutorSources(entry, retrieved), nextStep: tutorNextStep(entry, retrieved), followUps: followUpsFor(entry), retrieved: retrieved.map(r => ({ lessonId: r.lessonId, lessonTitle: r.title, moduleTitle: r.module })), docAnalysis, usage: g.usage ? { prompt: g.usage.prompt_tokens, completion: g.usage.completion_tokens, total: g.usage.total_tokens, model: g.model } : null });
    }
    // GPT failed after a retry: fall through to the knowledge base and say so.
  }

  // --- Knowledge-base path (no key set, or GPT failed): right-sized answer ---
  let reply;
  if (wantsExample && entry.example) reply = entry.answer + '\n\n**Example:** ' + entry.example;
  else if (isDetail) reply = entry.answer + (entry.detail ? '\n\n' + entry.detail : '\n\nTry it today: ' + entry.task);
  else if (isShort) reply = (entry.short || entry.answer) + (entry.example ? '\n\n**Example:** ' + entry.example : '');
  else reply = entry.answer;
  if (wantsExample && !entry.example && entry.detail) reply += '\n\n' + entry.detail;
  if (lang === 'roman-urdu' && entry.ur) reply = entry.ur + (isShort ? '' : '\n\n' + reply);
  // Completeness guard (FINDINGS-6 Fix 1): never a bare one-liner — the
  // body must have >= 3 sentences (or a >= 3-item list) plus the example
  // when the entry has one; a still-short body falls back to entry.answer.
  // The Deep dive branch is already complete and is left untouched, and
  // the same guard covers the Roman-Urdu composition above.
  if (!isDetail) reply = ensureTutorCompleteness(reply, entry);
  if (mode === 'Exam coach') reply += '\n\nQuick check for you: can you explain "' + entry.lesson.title + '" in your own words?';
  else reply += '\n\nWant me to go deeper on this, or try a related topic?';
  res.json({ reply, source: 'knowledge-base', specialist: entry.specialist, sources: tutorSources(entry, retrieved), nextStep: tutorNextStep(entry, retrieved), followUps: followUpsFor(entry), retrieved: retrieved.map(r => ({ lessonId: r.lessonId, lessonTitle: r.title, moduleTitle: r.module })), docAnalysis });
});

// ---------- tutor conversation persistence (per user, server-side) ----------
// Conversations are keyed by userId and never mixed between users.
// The client also keeps a local copy; the server copy is the backup that
// survives a browser change.
app.get('/api/tutor/conversations', requireAuth, (req, res) => {
  const list = (db.conversations || []).filter(c => c.userId === req.user.id)
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  // ?summary=1 (FINDINGS-3 R3): the dashboard only uses titles/dates, so
  // the full message history is not sent on every dashboard load. The
  // full-detail shape (with messages) is the default and stays for the
  // tutor sync and Settings views.
  if (req.query.summary === '1') return res.json({ conversations: list.map(c => ({ id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt, messageCount: (c.messages || []).length })) });
  res.json({ conversations: list.map(c => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, messages: c.messages || [] })) });
});
app.post('/api/tutor/conversations', requireAuth, (req, res) => {
  const { id, title, messages } = req.body || {};
  if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: 'messages required' });
  if (!Array.isArray(db.conversations)) db.conversations = [];
  const clean = messages.slice(-100).map(m => ({ role: m.role === 'user' ? 'user' : 'tutor', text: String(m.text || '').slice(0, 4000) })).filter(m => m.text);
  if (!clean.length) return res.status(400).json({ error: 'messages required' });
  const now = new Date().toISOString();
  let c = id ? db.conversations.find(x => x.id === id && x.userId === req.user.id) : null;
  if (c) { c.title = String(title || c.title || 'Chat').slice(0, 80); c.messages = clean; c.updatedAt = now; }
  else {
    c = { id: 'conv' + Date.now() + Math.floor(Math.random() * 1000), userId: req.user.id, title: String(title || clean[0].text || 'Chat').slice(0, 80), messages: clean, createdAt: now, updatedAt: now };
    db.conversations.push(c);
  }
  // Keep at most 20 conversations per user (oldest dropped).
  const mine = db.conversations.filter(x => x.userId === req.user.id).sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  if (mine.length > 20) { const drop = new Set(mine.slice(20).map(x => x.id)); db.conversations = db.conversations.filter(x => !drop.has(x.id)); }
  saveDb(db);
  res.json({ conversation: { id: c.id, title: c.title, updatedAt: c.updatedAt } });
});
app.delete('/api/tutor/conversations/:id', requireAuth, (req, res) => {
  db.conversations = (db.conversations || []).filter(c => !(c.id === req.params.id && c.userId === req.user.id));
  saveDb(db);
  res.json({ ok: true });
});

// ---------- tools ----------
const DAILY = [
  { q: 'What does SEO stand for?', options: ['Search Engine Optimization', 'Social Engine Optimization', 'Site Enhancement Online', 'Search Entry Optimisation'], answer: 0, task: 'Write a one-sentence definition of SEO in your own words.' },
  { q: 'What is a featured snippet?', options: ['A paid ad', 'A direct answer box at the top of search results', 'A video result', 'A site footer'], answer: 1, task: 'Find one featured snippet for a question in your niche and note its format.' },
  { q: 'What does GEO stand for?', options: ['Generative Engine Optimization', 'Google Engine Optimisation', 'General Engine Output', 'Global Engagement Optimisation'], answer: 0, task: 'Rewrite one paragraph of your content so an AI could cite it directly.' },
  { q: 'Which tag should a page have only one of?', options: ['H1', 'H3', 'Title', 'Meta description'], answer: 0, task: 'Check one page on your site: does it have exactly one H1?' },
  { q: 'What is alt text for?', options: ['Describing images for search engines and screen readers', 'Hiding keywords', 'Making images bigger', 'Linking pages'], answer: 0, task: 'Add alt text to 3 images on a page.' },
  { q: 'What is E-E-A-T?', options: ['Experience, Expertise, Authoritativeness, Trustworthiness', 'Entertainment, Emotion, Action, Traffic, Timing', 'Every, Email, Ad, Text, Title', 'None of these'], answer: 0, task: 'Add one author bio or credential to a page to show expertise.' },
  { q: 'Which tool is free and shows your search clicks?', options: ['Google Search Console', 'Ahrefs', 'Semrush', 'Screaming Frog'], answer: 0, task: 'Open Search Console and find your top query this week.' },
];
// Server-side source of truth for today's challenge (answer never leaves the server).
function getDailyChallenge(dateStr) {
  const ov = db.dailyOverrides.find(d => d.date === dateStr);
  if (ov) return { q: ov.q, options: ov.options || [], answer: Number(ov.answer) || 0, task: ov.task || '', points: ov.points || db.settings.dailyPoints || 20 };
  const day = Math.floor(new Date(dateStr + 'T00:00:00Z').getTime() / 864e5);
  const c = DAILY[day % DAILY.length];
  return { q: c.q, options: c.options, answer: c.answer, task: c.task, points: db.settings.dailyPoints || 20 };
}
app.get('/api/daily', requireAuth, (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const c = getDailyChallenge(today);
  const completed = (db.dailyCompletions || []).some(x => x.userId === req.user.id && x.date === today && x.correct);
  // The correct answer is deliberately NOT sent to the client (H1).
  res.json({ date: today, challenge: { q: c.q, options: c.options, task: c.task, points: c.points }, completed });
});
app.post('/api/daily/complete', requireAuth, (req, res) => {
  const { answerIndex } = req.body || {};
  const today = new Date().toISOString().slice(0, 10);
  const c = getDailyChallenge(today);
  if (answerIndex === undefined || answerIndex === null || !Number.isInteger(answerIndex) || answerIndex < 0 || answerIndex >= c.options.length)
    return res.status(400).json({ error: 'answerIndex must be a valid option index.' });
  const alreadyCorrect = (db.dailyCompletions || []).some(x => x.userId === req.user.id && x.date === today && x.correct);
  const correct = answerIndex === c.answer;
  if (!alreadyCorrect) {
    if (!Array.isArray(db.dailyCompletions)) db.dailyCompletions = [];
    db.dailyCompletions.push({ userId: req.user.id, date: today, correct, answerIndex, at: new Date().toISOString() });
    if (correct) notifyUser(req.user.id, 'daily', 'Daily challenge completed correctly (+' + c.points + ' points).');
    saveDb(db);
  }
  res.json({ correct, correctAnswer: c.answer, pointsAwarded: (correct && !alreadyCorrect) ? c.points : 0, alreadyCompleted: alreadyCorrect });
});
const PROJECT_TEMPLATES = [
  { id: 'bakery', title: 'Rank a local bakery in Lahore in 30 days', weeks: ['Week 1: Keyword research + Google Business Profile setup', 'Week 2: On-page SEO for menu and location pages', 'Week 3: Local content + reviews drive', 'Week 4: Measure in Search Console and fix what did not move'] },
  { id: 'blog', title: 'Grow a new blog from 0 to 1,000 visits', weeks: ['Week 1: Pick a niche and 10 keywords', 'Week 2: Publish 4 optimised posts', 'Week 3: Internal linking + technical fixes', 'Week 4: Outreach for 3 backlinks'] },
  { id: 'shop', title: 'SEO audit for a small online shop', weeks: ['Week 1: Full technical audit', 'Week 2: Fix titles, meta and images', 'Week 3: Product schema + speed', 'Week 4: Report with before/after metrics'] },
];
const PROJECT_STATUSES = ['active', 'paused', 'completed', 'planned'];
function validProjectUrl(u) { return !u || /^https?:\/\//i.test(u); }
// Start-from-template list (the old hardcoded response lives here now).
app.post('/api/projects/templates', requireAuth, (req, res) => res.json({ templates: PROJECT_TEMPLATES }));
app.get('/api/projects', requireAuth, (req, res) => {
  let list = (db.projects || []).filter(p => p.userId === req.user.id);
  if (req.query.status) list = list.filter(p => p.status === req.query.status);
  if (req.query.q) { const q = String(req.query.q).toLowerCase(); list = list.filter(p => (p.name + ' ' + (p.url || '') + ' ' + (p.description || '')).toLowerCase().includes(q)); }
  res.json({ projects: list.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt)) });
});
app.post('/api/projects', requireAuth, (req, res) => {
  const { name, url, description, status } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Project name is required.' });
  if (!validProjectUrl(url)) return res.status(400).json({ error: 'URL must start with http:// or https://.' });
  if (status && !PROJECT_STATUSES.includes(status)) return res.status(400).json({ error: 'Status must be one of: ' + PROJECT_STATUSES.join(', ') + '.' });
  const now = new Date().toISOString();
  const p = { id: uid('pj'), userId: req.user.id, name: String(name).trim(), url: url ? String(url).trim() : '', description: description ? String(description).slice(0, 2000) : '', status: status || 'active', createdAt: now, updatedAt: now };
  db.projects.push(p); saveDb(db); res.json({ project: p });
});
app.get('/api/projects/:id', requireAuth, (req, res) => {
  const p = (db.projects || []).find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Project not found.' });
  const reports = (db.reports || []).filter(r => r.userId === req.user.id && r.projectId === p.id);
  res.json({ project: p, reports, keywords: reports.filter(r => r.type === 'keyword') });
});
app.patch('/api/projects/:id', requireAuth, (req, res) => {
  const p = (db.projects || []).find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Project not found.' });
  const { name, url, description, status } = req.body || {};
  if (name !== undefined) { if (!String(name).trim()) return res.status(400).json({ error: 'Project name cannot be empty.' }); p.name = String(name).trim(); }
  if (url !== undefined) { if (!validProjectUrl(url)) return res.status(400).json({ error: 'URL must start with http:// or https://.' }); p.url = String(url).trim(); }
  if (description !== undefined) p.description = String(description).slice(0, 2000);
  if (status !== undefined) { if (!PROJECT_STATUSES.includes(status)) return res.status(400).json({ error: 'Status must be one of: ' + PROJECT_STATUSES.join(', ') + '.' }); p.status = status; }
  p.updatedAt = new Date().toISOString(); saveDb(db); res.json({ project: p });
});
app.delete('/api/projects/:id', requireAuth, (req, res) => {
  const p = (db.projects || []).find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: 'Project not found.' });
  db.projects = db.projects.filter(x => x.id !== p.id);
  (db.reports || []).forEach(r => { if (r.projectId === p.id) r.projectId = null; }); // unlink reports, do not delete them
  saveDb(db); res.json({ ok: true });
});
function stripTags(s) { return s.replace(/<[^>]+>/g, ' '); }
function buildAuditCategories(a) {
  const byName = {}; a.checks.forEach(c => { byName[c.name] = c; });
  const cat = names => { const cs = names.map(n => byName[n]).filter(Boolean); const passed = cs.filter(c => c.ok).length; return { score: cs.length ? Math.round(passed / cs.length * 100) : 0, checks: cs }; };
  const fetchScore = a.fetchMs < 1000 ? 100 : a.fetchMs < 2000 ? 80 : a.fetchMs < 5000 ? 50 : 20;
  return {
    technical: cat(['Mobile viewport', 'Canonical tag', 'Structured data']),
    onPage: cat(['Title tag', 'Meta description', 'H1 heading', 'Headings structure']),
    content: cat(['Content depth', 'Image alt text']),
    performance: { score: fetchScore, checks: [{ name: 'Fetch time', ok: a.fetchMs < 2000, detail: 'Page HTML fetched in ' + a.fetchMs + ' ms (measured fetch time, NOT Core Web Vitals).' }] },
    mobile: cat(['Mobile viewport']),
  };
}
const AUDIT_SEVERITY = { 'Title tag': 'Critical', 'Meta description': 'High', 'H1 heading': 'High', 'Canonical tag': 'High', 'Headings structure': 'Medium', 'Image alt text': 'Medium', 'Internal links': 'Low', 'Mobile viewport': 'Medium', 'Structured data': 'Low', 'Content depth': 'Medium' };
app.post('/api/analyze', requireAuth, async (req, res) => {
  const { url } = req.body || {};
  if (!url || !/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Enter a full URL starting with http:// or https://' });
  const chk = await assertPublicUrl(url);
  if (!chk.ok) return res.json({ ok: false, error: chk.reason + ' No audit was invented.' });
  const a = await analyzeUrlPublic(url);
  if (!a.ok) return res.json(a);
  const categories = buildAuditCategories(a);
  const fixByName = {}; (a.fixes || []).forEach(f => { const m = f.fix.match(/^Fix: (.+?) — /); if (m) fixByName[m[1]] = f.fix.replace(/^Fix: /, ''); });
  const issues = a.checks.filter(c => !c.ok).map(c => ({ severity: AUDIT_SEVERITY[c.name] || 'Medium', title: c.name, explanation: c.detail, url: a.url, whyItMatters: 'A failed check means search engines or visitors see a weaker page; fixing it improves visibility, clicks and trust.', fix: fixByName[c.name] || ('Fix: ' + c.name + ' — ' + c.detail) }));
  const recommendations = (a.fixes || []).map(f => ({ action: f.fix, priority: f.priority, difficulty: f.priority === 'High' ? 'Medium' : 'Easy', benefit: 'Improves the audit score and the page experience for searchers.', steps: [f.fix] }));
  const prev = (db.reports || []).filter(r => r.userId === req.user.id && r.type === 'seo-audit' && r.url === a.url).sort((x, y) => new Date(y.createdAt) - new Date(x.createdAt))[0];
  const rep = createReport(req.user.id, { type: 'seo-audit', tool: 'audit', title: 'Website audit: ' + a.url, url: a.url, score: a.score, summary: a.summary, results: { checks: a.checks, categories, issues, recommendations, fetchMs: a.fetchMs, measured: a.measured }, previousScore: prev ? prev.score : null }, { deferSave: true });
  res.json(Object.assign({}, a, { categories, issues, recommendations, reportId: rep.id }));
  // NITS-3: the report record (with its id) is already in memory; the
  // disk write now happens after the response, so it cannot add its
  // (growing-db) cost to the audit's measured time.
  setImmediate(() => { try { saveDb(db); } catch (e) { console.error('deferred audit report save failed', e && e.message); } });
});
app.post('/api/competitor', requireAuth, async (req, res) => {
  const { urls } = req.body || {};
  if (!Array.isArray(urls) || urls.length < 2) return res.status(400).json({ error: 'Provide at least 2 URLs to compare.' });
  const out = [];
  for (const url of urls.slice(0, 3)) {
    const chk = await assertPublicUrl(url);
    if (!chk.ok) { out.push({ url, ok: false, error: chk.reason }); continue; }
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'SearchGuruAI/1.0' }, signal: AbortSignal.timeout(12000) });
      // NITS-3: re-check after redirects (H8) only when the host changed.
      if (new URL(r.url || url).hostname.toLowerCase() !== new URL(url).hostname.toLowerCase()) {
        const chk2 = await assertPublicUrl(r.url || url);
        if (!chk2.ok) { out.push({ url, ok: false, error: 'Redirected to a blocked address: ' + chk2.reason }); continue; }
      }
      const html = await r.text();
      // H1 counting aligned with parsePage (FINDINGS-5 §1.5.5): same
      // comment/script stripping and tag count, so audit and competitor
      // agree on the same page.
      const pg = parsePage(html, r.url || url);
      out.push({ url, ok: true, title: pg.title, h1: pg.h1Count, words: pg.words, hasSchema: pg.schemaTypes.length > 0 });
    } catch (e) { out.push({ url, ok: false, error: String(e.message || e) }); }
  }
  const rep = createReport(req.user.id, { type: 'competitor', tool: 'competitor', title: 'Competitor check: ' + urls.slice(0, 3).join(', '), url: urls[0], score: null, summary: out.filter(o => o.ok).length + ' of ' + out.length + ' competitor URLs fetched. On-page signals only; no backlink counts.', results: { results: out } });
  res.json({ results: out, reportId: rep.id, note: 'On-page signals only. Backlink counts are not available without a paid backlink API, so none are shown or invented.' });
});
app.post('/api/keywords', requireAuth, async (req, res) => {
  const { topic } = req.body || {};
  if (!topic) return res.status(400).json({ error: 'Topic required' });
  const t = String(topic).trim();
  const ideas = ['what is ' + t, 'how to ' + t, t + ' for beginners', 'best ' + t + ' tools', t + ' examples', t + ' vs alternatives', t + ' checklist', t + ' in Lahore', t + ' pricing', t + ' tutorial'];
  const gpt = await gptReply('Give 10 keyword ideas for the topic "' + t + '" with search intent and estimated difficulty (Low/Medium/High). Return a simple list.', req.user.id);
  const ideasArr = ideas.map((k, i) => ({ keyword: k, intent: i % 3 === 0 ? 'Informational' : i % 3 === 1 ? 'Commercial' : 'Transactional', difficulty: ['Low', 'Medium', 'High'][i % 3] + ' (estimate)', note: 'Difficulty is an estimate, not measured search volume.' }));
  const rep = createReport(req.user.id, { type: 'keyword', tool: 'keywords', title: 'Keyword research: ' + t, topic: t, score: null, summary: ideasArr.length + ' keyword ideas for "' + t + '". Difficulty is an estimate, not measured search volume.', results: { ideas: ideasArr, gptNotes: gpt || null } });
  res.json({ topic: t, ideas: ideasArr, gptNotes: gpt || null, reportId: rep.id });
});
app.post('/api/content', requireAuth, async (req, res) => {
  const { topic, type } = req.body || {};
  if (!topic) return res.status(400).json({ error: 'Topic required' });
  const t = String(topic).trim();
  const gpt = await gptReply('Write SEO content help for "' + t + '" (' + (type || 'outline') + '): title, meta description, and a blog outline with FAQ and schema suggestions. Keep it practical.', req.user.id);
  const payload = { topic: t, title: t + ' — Complete Guide (2026)', meta: 'Learn ' + t + ' step by step: what it is, how it works, and how to do it right. Practical examples included.', outline: ['What is ' + t + '? (direct answer first)', 'Why ' + t + ' matters', 'How to do ' + t + ' — step by step', 'Common mistakes to avoid', 'FAQ: ' + t, 'Next steps'], faq: ['What is ' + t + '?', 'How long does ' + t + ' take?', 'Is ' + t + ' worth it?'], schema: 'Add FAQPage and Article JSON-LD schema.', gptDraft: gpt || null };
  const rep = createReport(req.user.id, { type: 'content', tool: 'content', title: 'Content plan: ' + t, topic: t, score: null, summary: 'Content outline for "' + t + '" (' + (type || 'outline') + ').', results: payload });
  res.json(Object.assign({}, payload, { reportId: rep.id }));
});
app.get('/api/exam', requireAuth, (req, res) => {
  // 20 questions drawn from the 37 course assessments (map §6 Q8: at least
  // 5 per level), options shuffled server-side. The issued set is stored
  // server-side, keyed by a one-time token. The client never supplies
  // questions on submit (C3) and never sees answers.
  const pool = ALL_COURSES.flatMap(c => (c.assessment.questions || []).map(q => ({ ...q, courseId: c.id, course: c.title, level: c.level })));
  const byLevel = { Beginner: [], Intermediate: [], Advanced: [] };
  for (const q of pool) (byLevel[q.level] || (byLevel[q.level] = [])).push(q);
  const shuffled = a => [...a].sort(() => 0.5 - Math.random());
  const picked = [];
  for (const lv of ['Beginner', 'Intermediate', 'Advanced']) picked.push(...shuffled(byLevel[lv]).slice(0, 5));
  picked.push(...shuffled(pool.filter(q => !picked.includes(q))).slice(0, 20 - picked.length));
  const { questions, answers } = shuffleQuestions(shuffled(picked));
  const examToken = token();
  examTokens.set(examToken, { userId: req.user.id, questions: questions.map((q, i) => ({ q: q.q, options: q.options, answer: answers[i], course: q.course, level: q.level })), issuedAt: Date.now(), used: false });
  res.json({ minutes: db.settings.examMinutes || 20, passMark: db.settings.examPassMark || 70, token: examToken, questions: questions.map(q => ({ q: q.q, options: q.options, course: q.course, level: q.level })) });
});
app.post('/api/exam/submit', requireAuth, (req, res) => {
  const { answers, token: examToken } = req.body || {};
  if (!examToken) return res.status(400).json({ error: 'Exam token required. Start the exam again from GET /api/exam.' });
  const issued = examTokens.get(examToken);
  if (!issued || issued.userId !== req.user.id) return res.status(400).json({ error: 'Unknown or invalid exam token. Start the exam again.' });
  if (issued.used) return res.status(400).json({ error: 'This exam token has already been used. Start a new exam.' });
  const limitMs = ((db.settings.examMinutes || 20) + 5) * 60 * 1000; // examMinutes + 5-minute grace, enforced server-side
  if (Date.now() - issued.issuedAt > limitMs) { examTokens.delete(examToken); return res.status(400).json({ error: 'Exam time expired (limit ' + (db.settings.examMinutes || 20) + ' minutes + 5 minute grace). Start a new exam.' }); }
  issued.used = true; examTokens.delete(examToken);
  if (!Array.isArray(answers) || answers.length !== issued.questions.length) return res.status(400).json({ error: 'Answers must match the ' + issued.questions.length + ' issued questions.' });
  let score = 0;
  issued.questions.forEach((qq, i) => { if (answers[i] === qq.answer) score++; });
  const total = issued.questions.length;
  const pct = Math.round(score / total * 100);
  const passed = pct >= (db.settings.examPassMark || 70);
  const attempt = { id: uid('e'), userId: req.user.id, type: 'exam', score, total, pct, passed, at: new Date().toISOString() };
  db.quizAttempts.push(attempt);
  let certificate = null;
  if (passed) {
    certificate = issueCertificate(req.user.id, 'mock-exam', 'SearchGuru AI Mock SEO Exam').cert;
    notifyUser(req.user.id, 'exam', 'You passed the Mock SEO Exam (' + pct + '%).');
  }
  saveDb(db);
  res.json({ score, total, pct, passed, certificate, certificateIssued: !!certificate });
});
app.get('/api/notes', requireAuth, (req, res) => res.json({ notes: db.notes.filter(n => n.userId === req.user.id) }));
app.post('/api/notes', requireAuth, (req, res) => {
  const text = String((req.body || {}).text || '');
  if (!text.trim()) return res.status(400).json({ error: 'Note text cannot be empty.' });
  if (Buffer.byteLength(text, 'utf8') > 5000) return res.status(400).json({ error: 'Note is too long — maximum 5000 characters.' });
  const n = { id: uid('n'), userId: req.user.id, text, at: new Date().toISOString() }; db.notes.push(n); saveDb(db); res.json({ note: n });
});
app.delete('/api/notes/:id', requireAuth, (req, res) => { if (!db.notes.find(n => n.id === req.params.id && n.userId === req.user.id)) return res.status(404).json({ error: 'Note not found.' }); db.notes = db.notes.filter(n => !(n.id === req.params.id && n.userId === req.user.id)); saveDb(db); res.json({ ok: true }); });
app.get('/api/leaderboard', requireAuth, (req, res) => {
  const rows = db.users.map(u => { const points = computePoints(u.id); return { name: u.name, points, tier: tierFor(points) }; })
    .filter(r => r.points > 0).sort((a, b) => b.points - a.points);
  res.json({ leaderboard: rows, note: 'Points come from real quiz and lesson activity in this database. No invented rival learners are shown.' });
});

// ---------- reports (audit / tool-run persistence) ----------
// All endpoints are requireAuth and ownership-enforced: a user can only
// ever see their own reports (other users' reports return 404, never a
// hint that they exist).
app.post('/api/reports', requireAuth, (req, res) => {
  const { type, tool, title, url, topic, score, summary, results, projectId } = req.body || {};
  if (!REPORT_TYPES.includes(type)) return res.status(400).json({ error: 'type must be one of: ' + REPORT_TYPES.join(', ') + '.' });
  if (!title && !url && !topic) return res.status(400).json({ error: 'title, url or topic is required.' });
  if (projectId) {
    const p = (db.projects || []).find(x => x.id === projectId && x.userId === req.user.id);
    if (!p) return res.status(400).json({ error: 'projectId does not belong to this user.' });
  }
  const r = createReport(req.user.id, { type, tool, title: title || (type + ' report'), url, topic, score: (score === undefined ? null : score), summary, results, projectId });
  res.json({ report: r });
});
app.get('/api/reports/compare', requireAuth, (req, res) => {
  const a = (db.reports || []).find(r => r.id === req.query.a && r.userId === req.user.id);
  const b = (db.reports || []).find(r => r.id === req.query.b && r.userId === req.user.id);
  if (!a || !b) return res.status(404).json({ error: 'Report not found.' });
  const issueCount = r => (r.results && Array.isArray(r.results.issues)) ? r.results.issues.length : (r.results && Array.isArray(r.results.checks)) ? r.results.checks.filter(c => !c.ok).length : (r.results && Array.isArray(r.results.results)) ? r.results.results.filter(x => x.severity === 'critical' || x.severity === 'warning').length : 0;
  res.json({ a, b, scoreDelta: (b.score || 0) - (a.score || 0), issueCountDelta: issueCount(b) - issueCount(a) });
});
app.get('/api/reports', requireAuth, (req, res) => {
  let list = (db.reports || []).filter(r => r.userId === req.user.id);
  if (req.query.type) list = list.filter(r => r.type === req.query.type);
  if (req.query.q) { const q = String(req.query.q).toLowerCase(); list = list.filter(r => ((r.title || '') + ' ' + (r.url || '') + ' ' + (r.topic || '')).toLowerCase().includes(q)); }
  list = list.sort((a, b) => req.query.sort === 'oldest' ? new Date(a.createdAt) - new Date(b.createdAt) : new Date(b.createdAt) - new Date(a.createdAt));
  // ?summary=1 (FINDINGS-3 R3): the dashboard only uses id/url/score/date/
  // type/title, so the (up to 200 KB each) full `results` are not sent on
  // every dashboard load. Default stays full for Reports and audit history.
  if (req.query.summary === '1') {
    const limit = Math.max(1, Math.min(200, parseInt(req.query.limit || '50', 10) || 50));
    return res.json({ reports: list.slice(0, limit).map(r => ({ id: r.id, type: r.type, tool: r.tool, title: r.title, url: r.url, topic: r.topic, score: r.score, createdAt: r.createdAt, projectId: r.projectId, previousScore: r.previousScore })) });
  }
  res.json({ reports: list });
});
function reportFindings(r) {
  if (!r.results) return [];
  if (Array.isArray(r.results.issues)) return r.results.issues.map(i => ({ title: i.title, severity: i.severity, detail: i.explanation || '', fix: i.fix || '' }));
  if (Array.isArray(r.results.checks)) return r.results.checks.map(c => ({ title: c.name, severity: c.ok ? 'Passed' : 'Failed', detail: c.detail || '', fix: '' }));
  if (Array.isArray(r.results.results)) return r.results.results.map(x => ({ title: x.title, severity: x.severity, detail: x.detail || '', fix: x.fix || '' }));
  if (Array.isArray(r.results.ideas)) return r.results.ideas.map(x => ({ title: x.keyword, severity: x.difficulty || '', detail: x.intent || '', fix: x.note || '' }));
  return [];
}
app.get('/api/reports/:id', requireAuth, (req, res) => {
  const r = (db.reports || []).find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!r) return res.status(404).json({ error: 'Report not found.' });
  res.json({ report: r });
});
app.delete('/api/reports/:id', requireAuth, (req, res) => {
  const r = (db.reports || []).find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!r) return res.status(404).json({ error: 'Report not found.' });
  db.reports = db.reports.filter(x => x.id !== r.id); saveDb(db); res.json({ ok: true });
});
app.get('/api/reports/:id/csv', requireAuth, (req, res) => {
  const r = (db.reports || []).find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!r) return res.status(404).json({ error: 'Report not found.' });
  const rows = reportFindings(r);
  const lines = [['Title', 'Severity', 'Detail', 'Fix'].map(csvCell).join(',')];
  rows.forEach(x => lines.push([x.title, x.severity, x.detail, x.fix].map(csvCell).join(',')));
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="report-' + r.id + '.csv"');
  res.send(lines.join('\n'));
});
app.post('/api/reports/:id/resolve', requireAuth, (req, res) => {
  const r = (db.reports || []).find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!r) return res.status(404).json({ error: 'Report not found.' });
  const { issueTitle } = req.body || {};
  if (!issueTitle || !String(issueTitle).trim()) return res.status(400).json({ error: 'issueTitle is required.' });
  if (!Array.isArray(r.resolvedIssues)) r.resolvedIssues = [];
  // Records the user's own mark only — this never claims an automatic fix.
  if (!r.resolvedIssues.includes(String(issueTitle))) r.resolvedIssues.push(String(issueTitle));
  saveDb(db); res.json({ report: r });
});
app.get('/api/reports/:id/print', requireAuth, (req, res) => {
  const r = (db.reports || []).find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!r) return res.status(404).json({ error: 'Report not found.' });
  const rows = reportFindings(r);
  const html = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>' + escHtml(r.title) + ' — SearchGuru AI</title><style>body{font-family:system-ui,sans-serif;max-width:800px;margin:32px auto;padding:0 16px;color:#111}h1{color:#047857}h2{color:#b8860b}.note{background:#eef7f2;border:1px solid #047857;padding:10px 14px;border-radius:8px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:6px 8px;text-align:left;font-size:14px}</style></head><body>'
    + '<h1>SearchGuru AI</h1><p class="note">Print this page or Save as PDF from your browser.</p>'
    + '<h2>' + escHtml(r.title) + '</h2>'
    + '<p><strong>Type:</strong> ' + escHtml(r.type) + ' &nbsp; <strong>Tool:</strong> ' + escHtml(r.tool) + ' &nbsp; <strong>Date:</strong> ' + escHtml(r.createdAt) + '</p>'
    + (r.url ? '<p><strong>URL:</strong> ' + escHtml(r.url) + '</p>' : '')
    + (r.score !== null && r.score !== undefined ? '<p><strong>Score:</strong> ' + escHtml(r.score) + '/100</p>' : '')
    + (r.summary ? '<p>' + escHtml(r.summary) + '</p>' : '')
    + (rows.length ? '<table><tr><th>Finding</th><th>Severity</th><th>Detail</th><th>Fix</th></tr>' + rows.map(x => '<tr><td>' + escHtml(x.title) + '</td><td>' + escHtml(x.severity) + '</td><td>' + escHtml(x.detail) + '</td><td>' + escHtml(x.fix) + '</td></tr>').join('') + '</table>' : '<p>No findings recorded for this report.</p>')
    + ((r.resolvedIssues || []).length ? '<h3>Marked resolved by the learner</h3><ul>' + r.resolvedIssues.map(x => '<li>' + escHtml(x) + '</li>').join('') + '</ul>' : '')
    + '</body></html>';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});
// Dashboard usage counts — computed from the user's own reports[], never invented.
app.get('/api/usage', requireAuth, (req, res) => {
  const mine = (db.reports || []).filter(r => r.userId === req.user.id);
  const byType = {}, byMonth = {};
  mine.forEach(r => { byType[r.type] = (byType[r.type] || 0) + 1; const m = (r.createdAt || '').slice(0, 7); if (m) byMonth[m] = (byMonth[m] || 0) + 1; });
  res.json({ total: mine.length, byType, byMonth });
});
// ---------- notifications (real events only — no seeded/fake rows) ----------
app.get('/api/notifications', requireAuth, (req, res) => {
  const list = (db.notifications || []).filter(n => n.userId === req.user.id).sort((a, b) => new Date(b.at) - new Date(a.at));
  res.json({ notifications: list });
});
app.post('/api/notifications/:id/read', requireAuth, (req, res) => {
  const n = (db.notifications || []).find(x => x.id === req.params.id && x.userId === req.user.id);
  if (!n) return res.status(404).json({ error: 'Notification not found.' });
  n.read = true; saveDb(db); res.json({ ok: true });
});
app.post('/api/notifications/read-all', requireAuth, (req, res) => {
  (db.notifications || []).forEach(n => { if (n.userId === req.user.id) n.read = true; });
  saveDb(db); res.json({ ok: true });
});

// ---------- page / GEO / AEO tools (Stage 1) ----------
// Every tool fetches the real page server-side and reports only measured
// values. Anything that cannot be measured is labelled as such —
// nothing is invented. SERP analysis is deliberately NOT included: there
// is no honest free data source for rankings, so it is left out.
const STOPWORDS = new Set('the,a,an,and,or,of,to,in,on,for,with,is,are,was,were,be,been,by,at,from,as,it,its,this,that,these,those,you,your,we,our,they,their,he,she,not,no,do,does,did,can,could,will,would,should,have,has,had,all,more,most,other,into,over,under,about,after,before,when,where,who,what,how,why,which,there,here,if,then,than,so,such,only,also,very,just,like'.split(','));
async function fetchPage(url, timeoutMs = 15000) {
  const started = Date.now();
  const fail = (error) => ({ ok: false, status: 0, html: '', finalUrl: url, ttfbMs: 0, fetchMs: Date.now() - started, sizeKb: 0, error });
  // SSRF guard: never fetch a private or internal address, and re-check
  // the final URL after redirects (a public URL may redirect internally).
  const chk = await assertPublicUrl(url);
  if (!chk.ok) return fail(chk.reason);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'SearchGuruAI/1.0' }, signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
    const ttfbMs = Date.now() - started; // time until response headers arrived (approx. TTFB)
    // NITS-3: re-check only when the redirect actually changed host — the
    // pre-fetch check already validated this hostname (and the memoised
    // answer above makes a repeat lookup cheap anyway).
    const finalUrl = r.url || url;
    if (new URL(finalUrl).hostname.toLowerCase() !== new URL(url).hostname.toLowerCase()) {
      const chk2 = await assertPublicUrl(finalUrl);
      if (!chk2.ok) return fail('Redirected to a blocked address: ' + chk2.reason);
    }
    const html = await r.text();
    return { ok: r.ok, status: r.status, html, finalUrl, ttfbMs, fetchMs: Date.now() - started, sizeKb: Math.round(Buffer.byteLength(html) / 102.4) / 10 };
  } catch (e) { return fail(String((e && e.message) || e)); }
}
function visibleText(html) {
  return stripTags(html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')).replace(/\s+/g, ' ').trim();
}
function parsePage(html, baseUrl) {
  // Attribute values may be double-quoted, single-quoted or unquoted
  // (FINDINGS-5 Flaw E: real pages use <meta name=viewport> and
  // <html lang=en>). pick returns the first defined capture group, so
  // the quoted/unquoted alternations below all work through it.
  const pick = re => { const m = html.match(re); if (!m) return ''; for (let i = 1; i < m.length; i++) if (m[i] !== undefined) return m[i].trim(); return ''; };
  const title = pick(/<title[^>]*>([^<]*)<\/title>/i);
  const meta = pick(/<meta[^>]*name\s*=\s*(?:"description"|'description'|description)[^>]*content\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i) || pick(/<meta[^>]*content\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*name\s*=\s*(?:"description"|'description'|description)/i);
  // Strip HTML comments and <script>/<style> contents before heading
  // matching (Flaw C): a heading inside a comment or script is not a
  // heading on the page. Schema extraction below still uses the raw html.
  const cleaned = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
  // Tag count and non-empty-text count are separate (Flaws A/B/D): an
  // empty <h1></h1> still counts as a tag, an unclosed <h1> is counted by
  // its opening tag, and H3 uses the same count-plus-texts pair as H1/H2.
  // The texts are only for display; the counts are what checks report.
  const h1Count = (cleaned.match(/<h1[^>]*>/gi) || []).length;
  const h1Texts = [...cleaned.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)].map(m => stripTags(m[1]).trim()).filter(Boolean);
  const h2Count = (cleaned.match(/<h2[^>]*>/gi) || []).length;
  const h2Texts = [...cleaned.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/gi)].map(m => stripTags(m[1]).trim()).filter(Boolean);
  const h3Count = (cleaned.match(/<h3[^>]*>/gi) || []).length;
  const h3Texts = [...cleaned.matchAll(/<h3[^>]*>([\s\S]*?)<\/h3>/gi)].map(m => stripTags(m[1]).trim()).filter(Boolean);
  const imgs = [...html.matchAll(/<img[^>]*>/gi)].map(m => m[0]);
  const links = [];
  for (const m of html.matchAll(/<a\s[^>]*href\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = (m[1] || m[2] || m[3] || '').trim();
    if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:')) continue;
    let abs = href, internal = false;
    try { const u = new URL(href, baseUrl); abs = u.href; internal = u.hostname === new URL(baseUrl).hostname; } catch { continue; }
    links.push({ href: abs, text: stripTags(m[4]).trim().slice(0, 60), internal });
  }
  const schemas = [];
  for (const m of html.matchAll(/<script[^>]*type\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json'|application\/ld\+json)[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const j = JSON.parse(m[1]);
      const types = [];
      const collect = o => { if (!o || typeof o !== 'object') return; if (o['@type']) (Array.isArray(o['@type']) ? o['@type'] : [o['@type']]).forEach(t => types.push(t)); if (Array.isArray(o['@graph'])) o['@graph'].forEach(collect); };
      collect(j);
      schemas.push({ valid: true, types: types.length ? types : ['(no @type)'], raw: m[1].trim().slice(0, 300) });
    } catch { schemas.push({ valid: false, types: [], raw: m[1].trim().slice(0, 300) }); }
  }
  const text = visibleText(html);
  const words = text ? text.split(/\s+/).filter(Boolean) : [];
  const sentences = text ? text.split(/[.!?]+/).map(s => s.trim()).filter(s => s.length > 2) : [];
  const paras = [...html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)].map(m => stripTags(m[1]).trim()).filter(Boolean);
  const firstPara = paras[0] || '';
  return {
    title, titleLen: title.length, meta, metaLen: meta.length,
    h1: h1Texts, h1Count, h2: h2Texts, h2Count, h3Count, h3Texts,
    imgCount: imgs.length, imgNoAlt: imgs.filter(i => !/alt\s*=/i.test(i)).length,
    links, internalLinks: links.filter(l => l.internal).length, externalLinks: links.filter(l => !l.internal).length,
    canonical: pick(/<link[^>]*rel\s*=\s*(?:"canonical"|'canonical'|canonical)[^>]*href\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i) || pick(/<link[^>]*href\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*rel\s*=\s*(?:"canonical"|'canonical'|canonical)/i),
    hasViewport: /<meta[^>]*name\s*=\s*(?:"viewport"|'viewport'|viewport)/i.test(html),
    robotsMeta: pick(/<meta[^>]*name\s*=\s*(?:"robots"|'robots'|robots)[^>]*content\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i),
    lang: pick(/<html[^>]*lang\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i),
    schemas, schemaTypes: [...new Set(schemas.flatMap(s => s.types))],
    words: words.length, sentences: sentences.length, paras,
    firstPara, firstParaWords: firstPara ? firstPara.split(/\s+/).filter(Boolean).length : 0,
    lists: (html.match(/<(ul|ol)[^>]*>/gi) || []).length, tables: (html.match(/<table[^>]*>/gi) || []).length,
    questionHeadings: [...h1Texts, ...h2Texts].filter(h => h.includes('?')),
    text,
  };
}
const finding = (severity, title, detail, fix) => ({ severity, title, detail, fix });
function validPageUrl(url) { return url && /^https?:\/\//i.test(url); }
function toolReply(res, tool, url, results, summary, extra) {
  let reportId = null;
  try {
    const u = res.req && res.req.user;
    if (u) {
      const type = PAGE_TOOLS.includes(tool) ? 'technical' : GEO_TOOLS.includes(tool) ? 'geo' : AEO_TOOLS.includes(tool) ? 'aeo' : 'technical';
      const r = createReport(u.id, { type, tool, title: 'Tool run: ' + tool + (url ? ' — ' + url : ''), url: url || null, score: null, summary: summary || '', results: { results, measured: (extra && extra.measured) || null } });
      reportId = r.id;
    }
  } catch (e) { console.error('tool report save failed:', e && e.message); }
  return res.json(Object.assign({ ok: true, tool, url, results, summary, reportId }, extra || {}));
}

const PAGE_TOOLS = ['meta', 'density', 'headings', 'broken-links', 'sitemap', 'robots', 'schema', 'canonical', 'internal-links', 'content', 'speed'];
app.post('/api/tools/page', requireAuth, async (req, res) => {
  const { url, tool, keyword } = req.body || {};
  if (!validPageUrl(url)) return res.status(400).json({ ok: false, error: 'Enter a full URL starting with http:// or https://' });
  if (!PAGE_TOOLS.includes(tool)) return res.status(400).json({ ok: false, error: 'Unknown tool: ' + (tool || '') });
  // Sitemap and robots.txt are fetched from their own standard locations.
  if (tool === 'sitemap') {
    const base = new URL(url);
    for (const path of ['/sitemap.xml', '/sitemap_index.xml']) {
      const target = base.origin + path;
      const p = await fetchPage(target, 12000);
      if (p.ok) {
        const count = (p.html.match(/<url>/g) || []).length + (p.html.match(/<sitemap>/g) || []).length;
        const isXml = /<\?xml|<urlset|<sitemapindex/i.test(p.html);
        return toolReply(res, tool, target, [
          finding('good', 'Sitemap found', 'Found at ' + target + ' (HTTP ' + p.status + ').', 'Keep it updated — only live 200 pages inside, and submit it in Search Console.'),
          finding(isXml ? 'good' : 'warning', isXml ? 'Valid sitemap XML' : 'Sitemap does not look like XML', isXml ? 'The file parses as sitemap XML with about ' + count + ' entries.' : 'The file was fetched but does not look like sitemap XML.', isXml ? 'No action needed.' : 'Replace it with a valid XML sitemap (urlset with loc entries).'),
        ], 'Sitemap found at ' + target + ' with about ' + count + ' entries.', { measured: { entries: count, status: p.status } });
      }
    }
    return toolReply(res, tool, base.origin + '/sitemap.xml', [
      finding('warning', 'No sitemap found', 'Neither /sitemap.xml nor /sitemap_index.xml could be fetched (both returned an error).', 'Create an XML sitemap listing your live pages and submit it in Google Search Console.'),
    ], 'No sitemap found at the standard locations.', { measured: { entries: 0 } });
  }
  if (tool === 'robots') {
    const target = new URL(url).origin + '/robots.txt';
    const p = await fetchPage(target, 12000);
    if (!p.ok) return toolReply(res, tool, target, [finding('warning', 'No robots.txt found', 'Fetching ' + target + ' failed (HTTP ' + (p.status || 'error') + ').', 'A robots.txt is not required, but add one to guide crawlers and point to your sitemap.')], 'No robots.txt found.', { measured: {} });
    const lines = p.html.split('\n').map(l => l.trim()).filter(Boolean);
    const disallow = lines.filter(l => /^disallow:/i.test(l));
    const sitemaps = lines.filter(l => /^sitemap:/i.test(l));
    const blocksAll = disallow.some(l => /disallow:\s*\/\s*$/i.test(l));
    return toolReply(res, tool, target, [
      finding(blocksAll ? 'critical' : 'good', blocksAll ? 'robots.txt blocks the whole site' : 'robots.txt found', 'HTTP ' + p.status + ' · ' + lines.length + ' rules · ' + disallow.length + ' Disallow lines' + (sitemaps.length ? ' · sitemap line present.' : ' · no sitemap line.'), blocksAll ? 'Remove "Disallow: /" unless the site is intentionally hidden — it stops all crawling.' : 'No action needed.'),
      finding(sitemaps.length ? 'good' : 'warning', sitemaps.length ? 'Sitemap referenced' : 'No sitemap line in robots.txt', sitemaps.length ? sitemaps.join(', ') : 'robots.txt does not point crawlers to your sitemap.', sitemaps.length ? 'No action needed.' : 'Add a line: Sitemap: https://yourdomain.com/sitemap.xml'),
    ], 'robots.txt fetched: ' + disallow.length + ' Disallow rules, ' + (sitemaps.length ? 'sitemap referenced.' : 'no sitemap line.'), { measured: { rules: lines.length, disallow: disallow.length, sitemapLines: sitemaps.length, raw: p.html.slice(0, 2000) } });
  }
  const p = await fetchPage(url, 15000);
  if (!p.ok) return res.json({ ok: false, error: 'Could not fetch this site (HTTP ' + (p.status || 'error') + (p.error ? ': ' + p.error : '') + '). No audit was invented — check the URL and try again.' });
  const pg = parsePage(p.html, p.finalUrl);
  const R = [];
  if (tool === 'meta') {
    R.push(finding(pg.title ? (pg.titleLen >= 30 && pg.titleLen <= 60 ? 'good' : 'warning') : 'critical', 'Title tag', pg.title ? '"' + pg.title + '" (' + pg.titleLen + ' characters)' : 'No title tag found.', pg.title ? (pg.titleLen >= 30 && pg.titleLen <= 60 ? 'Title length is in the ideal 50–60 character range.' : 'Aim for 50–60 characters with the main keyword near the front.') : 'Add a unique title tag, 50–60 characters, with the main keyword.'));
    R.push(finding(pg.meta ? (pg.metaLen >= 120 && pg.metaLen <= 160 ? 'good' : 'warning') : 'critical', 'Meta description', pg.meta ? pg.meta.slice(0, 120) + ' (' + pg.metaLen + ' characters)' : 'No meta description found.', pg.meta ? (pg.metaLen >= 120 && pg.metaLen <= 160 ? 'Length is in the ideal 120–160 character range.' : 'Aim for 120–160 characters that sell the click.') : 'Write a 150–160 character description with the page promise.'));
    R.push(finding(pg.hasViewport ? 'good' : 'warning', 'Mobile viewport', pg.hasViewport ? 'Viewport meta tag is present.' : 'No viewport meta tag.', pg.hasViewport ? 'No action needed.' : 'Add <meta name="viewport" content="width=device-width, initial-scale=1">.'));
    R.push(finding(pg.lang ? 'good' : 'warning', 'Page language', pg.lang ? 'html lang="' + pg.lang + '".' : 'No lang attribute on <html>.', pg.lang ? 'No action needed.' : 'Add lang="en" (or the page language) to the <html> tag.'));
    R.push(finding(pg.robotsMeta ? 'good' : 'info', 'Robots meta tag', pg.robotsMeta ? 'robots meta: ' + pg.robotsMeta : 'No robots meta tag — search engines will index and follow by default.', pg.robotsMeta ? 'Check it does not accidentally say noindex on a page you want ranked.' : 'No action needed unless you want to control indexing.'));
    return toolReply(res, tool, p.finalUrl, R, 'Title ' + pg.titleLen + ' chars · meta description ' + pg.metaLen + ' chars · viewport ' + (pg.hasViewport ? 'present' : 'missing') + '.', { measured: { title: pg.title, titleLen: pg.titleLen, meta: pg.meta, metaLen: pg.metaLen, hasViewport: pg.hasViewport, lang: pg.lang } });
  }
  if (tool === 'density') {
    const toks = pg.text.toLowerCase().match(/[a-z0-9][a-z0-9'-]*/g) || [];
    const freq = {};
    for (const t of toks) if (t.length > 2 && !STOPWORDS.has(t)) freq[t] = (freq[t] || 0) + 1;
    const total = toks.length;
    const top = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 10);
    for (const [w, c] of top) R.push(finding('info', '"' + w + '"', c + ' times · ' + (total ? (c / total * 100).toFixed(2) : '0') + '% density.', 'Top words show what the page is really about — check they match the target topic.'));
    if (keyword) {
      const k = String(keyword).toLowerCase().trim();
      const kc = (pg.text.toLowerCase().match(new RegExp('\\b' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'g')) || []).length;
      const dens = total ? (kc / total * 100) : 0;
      R.unshift(finding(kc === 0 ? 'critical' : dens > 2.5 ? 'warning' : 'good', 'Target keyword: "' + k + '"', kc + ' occurrences · ' + dens.toFixed(2) + '% density on a ' + total + '-word page.', kc === 0 ? 'The target keyword does not appear on the page at all — add it naturally to the title, H1 and first paragraph.' : dens > 2.5 ? 'Density above ~2.5% can look stuffed — use synonyms and related terms instead of repeating the exact phrase.' : 'Density is in a healthy range (guideline: 0.5–2.5%).'));
    }
    return toolReply(res, tool, p.finalUrl, R, top.length ? 'Top keyword "' + top[0][0] + '" at ' + (top[0][1] / Math.max(total, 1) * 100).toFixed(2) + '% density · ' + total + ' words analysed.' : 'Not enough text on the page to measure density.', { measured: { totalWords: total, top: top.map(([w, c]) => ({ word: w, count: c, density: +(c / Math.max(total, 1) * 100).toFixed(2) })) } });
  }
  if (tool === 'headings') {
    R.push(finding(pg.h1Count === 1 ? 'good' : 'critical', 'H1 heading', pg.h1Count === 1 ? 'Exactly one H1: "' + pg.h1[0] + '"' : pg.h1Count + ' H1 tags found' + (pg.h1Count ? ': ' + pg.h1.map(h => '"' + h + '"').join(', ') : '.'), pg.h1Count === 1 ? 'No action needed.' : 'Use exactly one H1 per page, stating the page topic.'));
    R.push(finding(pg.h2Count >= 1 ? 'good' : 'warning', 'H2 headings', pg.h2Count + ' H2 headings: ' + (pg.h2.slice(0, 5).join(' | ') || '(none)'), pg.h2Count >= 1 ? 'Headings outline the page well.' : 'Break the content into sections with descriptive H2 headings.'));
    R.push(finding('info', 'H3 headings', pg.h3Count + ' H3 headings.', 'Use H3s only under a matching H2 — do not skip heading levels (H1 → H3).'));
    // Empty headings: tag exists but carries no text (count minus non-empty texts).
    const empty = (pg.h1Count - pg.h1.length) + (pg.h2Count - pg.h2.length) + (pg.h3Count - pg.h3Texts.length);
    if (empty) R.push(finding('warning', 'Empty headings', empty + ' heading tag(s) with no text.', 'Remove empty heading tags or fill them with real text.'));
    return toolReply(res, tool, p.finalUrl, R, pg.h1Count + ' H1 · ' + pg.h2Count + ' H2 · ' + pg.h3Count + ' H3.', { measured: { h1: pg.h1, h1Count: pg.h1Count, h2: pg.h2, h2Count: pg.h2Count, h3Count: pg.h3Count, h3Texts: pg.h3Texts } });
  }
  if (tool === 'broken-links') {
    const unique = [...new Map(pg.links.map(l => [l.href, l])).values()];
    const toCheck = unique.slice(0, 20);
    // SSRF-guarded: fetchPage runs assertPublicUrl before AND after redirects.
    const checked = await Promise.all(toCheck.map(async l => {
      const p2 = await fetchPage(l.href, 6000);
      return { url: l.href, text: l.text, internal: l.internal, status: p2.status || 0, ok: p2.ok, error: p2.error || undefined };
    }));
    const broken = checked.filter(c => !c.ok);
    for (const c of checked.slice(0, 20)) R.push(finding(c.ok ? 'good' : 'critical', (c.internal ? 'Internal' : 'External') + ' link: ' + (c.text || c.url), 'HTTP ' + (c.status || 'unreachable') + ' — ' + c.url + (c.error ? ' (' + c.error + ')' : ''), c.ok ? 'No action needed.' : 'Fix or remove this link — update the URL or point it at a live page.'));
    return toolReply(res, tool, p.finalUrl, R, checked.length + ' links checked · ' + broken.length + ' broken' + (unique.length > 20 ? ' · only the first 20 of ' + unique.length + ' links were checked.' : '.'), { measured: { checked: checked.length, total: unique.length, broken: broken.length, results: checked } });
  }
  if (tool === 'schema') {
    if (!pg.schemas.length) R.push(finding('warning', 'No structured data found', 'No JSON-LD script blocks were found on this page.', 'Add JSON-LD matching the visible content (Article, FAQPage, HowTo, LocalBusiness as applicable) and validate it with Google Rich Results Test.'));
    for (const s of pg.schemas) R.push(finding(s.valid ? 'good' : 'critical', s.valid ? 'JSON-LD: ' + s.types.join(', ') : 'Invalid JSON-LD block', s.valid ? 'Valid JSON, types: ' + s.types.join(', ') + '.' : 'This JSON-LD block does not parse as JSON — search engines will ignore it.', s.valid ? 'Check it matches the visible content and validate with Rich Results Test.' : 'Fix the JSON syntax (missing comma or quote is the usual cause).'));
    if (!pg.schemaTypes.includes('FAQPage') && pg.questionHeadings.length) R.push(finding('info', 'Suggestion: FAQPage schema', 'The page asks ' + pg.questionHeadings.length + ' question(s) in headings but has no FAQPage schema.', 'Add FAQPage JSON-LD matching the visible Q&A to qualify for FAQ rich results.'));
    return toolReply(res, tool, p.finalUrl, R, pg.schemas.length ? pg.schemas.length + ' JSON-LD block(s) · types: ' + (pg.schemaTypes.join(', ') || 'none') + '.' : 'No structured data on this page.', { measured: { blocks: pg.schemas.length, types: pg.schemaTypes } });
  }
  if (tool === 'canonical') {
    if (!pg.canonical) R.push(finding('warning', 'No canonical tag', 'No rel="canonical" link was found.', 'Add a self-referencing canonical tag pointing at the canonical URL version of this page.'));
    else {
      let self = false;
      try { const c = new URL(pg.canonical, p.finalUrl); const f = new URL(p.finalUrl); self = c.href.replace(/\/$/, '') === f.href.replace(/\/$/, ''); } catch {}
      R.push(finding(self ? 'good' : 'warning', 'Canonical tag: ' + pg.canonical, self ? 'The canonical points to this page itself.' : 'The canonical points to a different URL — check that is intentional (e.g. a duplicate page).', self ? 'No action needed.' : 'Confirm the canonical URL is the version you want indexed.'));
    }
    return toolReply(res, tool, p.finalUrl, R, pg.canonical ? 'Canonical: ' + pg.canonical : 'No canonical tag found.', { measured: { canonical: pg.canonical || null } });
  }
  if (tool === 'internal-links') {
    R.push(finding(pg.internalLinks >= 3 ? 'good' : 'warning', 'Internal links', pg.internalLinks + ' internal links and ' + pg.externalLinks + ' external links on this page.', pg.internalLinks >= 3 ? 'Good internal linking.' : 'Add contextual internal links to 2–3 related pages with descriptive anchor text.'));
    const noText = pg.links.filter(l => !l.text).length;
    if (noText) R.push(finding('warning', 'Links with no anchor text', noText + ' link(s) have empty anchor text (often image links).', 'Give image links descriptive alt text so the link means something.'));
    const dupAnchors = {};
    pg.links.forEach(l => { if (l.text) dupAnchors[l.text] = (dupAnchors[l.text] || 0) + 1; });
    const dup = Object.entries(dupAnchors).filter(([, c]) => c > 3);
    if (dup.length) R.push(finding('info', 'Repeated anchor text', dup.map(([t, c]) => '"' + t + '" × ' + c).join(', '), 'Vary anchor text so each link describes its destination.'));
    R.push(finding('info', 'One-page check only', 'This checks links on this one page — it does not crawl the whole site.', 'For a full crawl, use Screaming Frog (see Practical AI SEO Tools).'));
    return toolReply(res, tool, p.finalUrl, R, pg.internalLinks + ' internal · ' + pg.externalLinks + ' external links on this page.', { measured: { internal: pg.internalLinks, external: pg.externalLinks, links: pg.links.slice(0, 50) } });
  }
  if (tool === 'content') {
    const avgSent = pg.sentences ? (pg.words / pg.sentences) : 0;
    R.push(finding(pg.words >= 300 ? 'good' : 'warning', 'Content depth', pg.words + ' words on the page.', pg.words >= 300 ? 'Good depth for most topics.' : 'Short pages rarely satisfy search intent — expand with genuinely useful coverage.'));
    R.push(finding(avgSent > 0 && avgSent <= 20 ? 'good' : 'warning', 'Readability signal', 'Average sentence length: ' + avgSent.toFixed(1) + ' words.', avgSent > 20 ? 'Shorten long sentences — aim for an average under 20 words.' : 'Sentences are a readable length.'));
    R.push(finding(pg.firstParaWords >= 40 && pg.firstParaWords <= 60 ? 'good' : 'info', 'Direct answer first', pg.firstPara ? 'First paragraph is ' + pg.firstParaWords + ' words: "' + pg.firstPara.slice(0, 120) + '…"' : 'No paragraph text found.', pg.firstParaWords >= 40 && pg.firstParaWords <= 60 ? 'A 40–60 word opening is ideal for featured snippets and AI answers.' : 'Open with a 40–60 word direct answer to the page question.'));
    R.push(finding(pg.lists > 0 || pg.tables > 0 ? 'good' : 'info', 'Lists and tables', pg.lists + ' list(s), ' + pg.tables + ' table(s).', pg.lists > 0 || pg.tables > 0 ? 'Lists and tables help both readers and AI answer engines.' : 'Add a list or table where it fits — steps, comparisons and data work well.'));
    return toolReply(res, tool, p.finalUrl, R, pg.words + ' words · ' + pg.sentences + ' sentences · avg ' + avgSent.toFixed(1) + ' words per sentence.', { measured: { words: pg.words, sentences: pg.sentences, avgSentenceWords: +avgSent.toFixed(1), firstParaWords: pg.firstParaWords, lists: pg.lists, tables: pg.tables } });
  }
  if (tool === 'speed') {
    R.push(finding(p.ttfbMs < 600 ? 'good' : p.ttfbMs < 1500 ? 'warning' : 'critical', 'Time to first byte (TTFB)', p.ttfbMs + ' ms until response headers arrived.', p.ttfbMs < 600 ? 'Server responds quickly.' : 'Slow server response — check hosting, caching and server location.'));
    R.push(finding(p.fetchMs < 2000 ? 'good' : p.fetchMs < 5000 ? 'warning' : 'critical', 'Total fetch time', p.fetchMs + ' ms to download the page HTML (' + p.sizeKb + ' KB).', p.fetchMs < 2000 ? 'Page HTML downloads quickly.' : 'Reduce page size and server work, or add caching.'));
    R.push(finding('info', 'Not Core Web Vitals', 'These are server fetch timings, NOT a PageSpeed / Lighthouse score.', 'For LCP, INP and CLS, run the URL through PageSpeed Insights — Core Web Vitals cannot be measured from a server fetch.'));
    return toolReply(res, tool, p.finalUrl, R, 'TTFB ' + p.ttfbMs + ' ms · total fetch ' + p.fetchMs + ' ms · ' + p.sizeKb + ' KB. Measured from this server — not Core Web Vitals.', { measured: { ttfbMs: p.ttfbMs, fetchMs: p.fetchMs, sizeKb: p.sizeKb } });
  }
  return res.status(400).json({ ok: false, error: 'Tool not implemented: ' + tool });
});

const GEO_TOOLS = ['brand-mentions', 'entity', 'citations', 'ai-recommendations'];
app.post('/api/tools/geo', requireAuth, async (req, res) => {
  const { url, brand, tool } = req.body || {};
  if (!validPageUrl(url)) return res.status(400).json({ ok: false, error: 'Enter a full URL starting with http:// or https://' });
  if (!GEO_TOOLS.includes(tool)) return res.status(400).json({ ok: false, error: 'Unknown GEO tool: ' + (tool || '') });
  const p = await fetchPage(url, 15000);
  if (!p.ok) return res.json({ ok: false, error: 'Could not fetch this site (HTTP ' + (p.status || 'error') + '). No analysis was invented — check the URL and try again.' });
  const pg = parsePage(p.html, p.finalUrl);
  let brandName = String(brand || '').trim();
  let brandDerived = false;
  if (!brandName) { try { brandName = new URL(p.finalUrl).hostname.replace(/^www\./, '').split('.')[0]; brandDerived = true; } catch { brandName = ''; } }
  const R = [];
  if (tool === 'brand-mentions') {
    const re = new RegExp('\\b' + brandName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'gi');
    const mentions = (pg.text.match(re) || []).length;
    const titleMentions = (pg.title.match(re) || []).length;
    R.push(finding(mentions > 0 ? 'good' : 'warning', 'Brand mentions on the page', '"' + brandName + '" appears ' + mentions + ' time(s) in the page text' + (titleMentions ? ' and ' + titleMentions + ' time(s) in the title.' : '.'), mentions > 0 ? 'The brand is named on the page — AI systems can associate the content with it.' : 'Name the brand in the title and first paragraph so AI search can attribute the content.'));
    R.push(finding(pg.schemaTypes.includes('Organization') ? 'good' : 'warning', 'Organization entity', pg.schemaTypes.includes('Organization') ? 'Organization schema is present — the brand exists as a known entity.' : 'No Organization schema found.', pg.schemaTypes.includes('Organization') ? 'No action needed.' : 'Add Organization JSON-LD with name, logo and sameAs links to your social profiles.'));
    R.push(finding('info', 'Off-page mentions not measured', 'Mentions on OTHER websites cannot be measured from a page fetch.', 'Track brand mentions across the web with Google Alerts or a brand-monitoring tool.'));
    return toolReply(res, tool, p.finalUrl, R, '"' + brandName + '" mentioned ' + mentions + ' time(s) on this page' + (brandDerived ? ' (brand taken from the domain — pass a brand name for exact matching).' : '.'), { measured: { brand: brandName, brandDerived, mentions, titleMentions } });
  }
  if (tool === 'entity') {
    R.push(finding(pg.schemaTypes.includes('Organization') || pg.schemaTypes.includes('Person') ? 'good' : 'warning', 'Entity schema', pg.schemaTypes.length ? 'Schema types found: ' + pg.schemaTypes.join(', ') + '.' : 'No schema types found.', pg.schemaTypes.includes('Organization') ? 'The brand is declared as an entity.' : 'Add Organization (or Person for an author) JSON-LD so AI systems know who is behind the content.'));
    const aboutLink = pg.links.find(l => /about/i.test(l.href) || /about/i.test(l.text));
    R.push(finding(aboutLink ? 'good' : 'warning', 'About page linked', aboutLink ? 'About page found: ' + aboutLink.href : 'No About page link found on this page.', aboutLink ? 'No action needed.' : 'Link to an About page that explains who you are and what you do.'));
    const author = /author|written by|by [A-Z][a-z]+ [A-Z][a-z]+/i.test(pg.text);
    R.push(finding(author ? 'good' : 'warning', 'Author visible', author ? 'An author is named on the page.' : 'No author name found on the page.', author ? 'No action needed.' : 'Show the author name and a short bio — E-E-A-T matters for AI citations.'));
    return toolReply(res, tool, p.finalUrl, R, 'Entity signals: schema ' + (pg.schemaTypes.join(', ') || 'none') + ' · about page ' + (aboutLink ? 'linked' : 'missing') + ' · author ' + (author ? 'named' : 'missing') + '.', { measured: { schemaTypes: pg.schemaTypes, aboutLinked: !!aboutLink, authorNamed: author } });
  }
  if (tool === 'citations') {
    const stats = (pg.text.match(/\d+(\.\d+)?\s*%/g) || []).length + (pg.text.match(/\b\d{4}\b/g) || []).length;
    const quotes = (pg.text.match(/["“][^"”]{10,}["”]/g) || []).length;
    R.push(finding(pg.externalLinks > 0 ? 'good' : 'warning', 'External links (citations out)', pg.externalLinks + ' external link(s) on the page.', pg.externalLinks > 0 ? 'Linking out to real sources supports your claims.' : 'Link to the sources behind your facts — AI systems check whether claims are sourced.'));
    R.push(finding(stats > 0 ? 'good' : 'warning', 'Statistics with numbers', stats + ' statistic-like numbers found (percentages, years).', stats > 0 ? 'Numbers make content citable.' : 'Add real statistics with a named source and date.'));
    R.push(finding(quotes > 0 ? 'good' : 'info', 'Quotes', quotes + ' quoted passage(s) found.', quotes > 0 ? 'Quotes add authority.' : 'A quote from an expert or a study can strengthen the page.'));
    R.push(finding('info', 'Citations in (not measured)', 'Whether OTHER sites cite this page cannot be measured from a page fetch.', 'Check backlinks and brand mentions with a backlink tool or Google Alerts.'));
    return toolReply(res, tool, p.finalUrl, R, pg.externalLinks + ' external links · ' + stats + ' statistics · ' + quotes + ' quotes.', { measured: { externalLinks: pg.externalLinks, statistics: stats, quotes } });
  }
  // ai-recommendations
  R.push(finding(pg.firstParaWords >= 30 && pg.firstParaWords <= 80 ? 'good' : 'warning', 'Direct answer first', 'First paragraph is ' + pg.firstParaWords + ' words.', pg.firstParaWords >= 30 && pg.firstParaWords <= 80 ? 'A short direct opening is what AI answers quote.' : 'Open with a 30–80 word direct answer to the page question.'));
  R.push(finding(pg.lists > 0 || pg.tables > 0 ? 'good' : 'warning', 'Extractable structure', pg.lists + ' list(s), ' + pg.tables + ' table(s).', pg.lists > 0 || pg.tables > 0 ? 'AI systems extract lists and tables easily.' : 'Add a list or table for steps, comparisons or data.'));
  R.push(finding(pg.questionHeadings.length > 0 ? 'good' : 'warning', 'Question headings', pg.questionHeadings.length + ' question heading(s).', pg.questionHeadings.length > 0 ? 'Question headings match how people ask AI.' : 'Use real questions as H2 headings, worded the way people ask them.'));
  R.push(finding(pg.schemaTypes.includes('FAQPage') ? 'good' : 'info', 'FAQ schema', pg.schemaTypes.includes('FAQPage') ? 'FAQPage schema is present.' : 'No FAQPage schema found.', pg.schemaTypes.includes('FAQPage') ? 'No action needed.' : 'Add FAQPage JSON-LD matching visible Q&A.'));
  R.push(finding(pg.words >= 300 ? 'good' : 'warning', 'Content depth for AI', pg.words + ' words on the page.', pg.words >= 300 ? 'Enough substance for AI to cite.' : 'AI cites pages that cover a topic in depth — expand with genuinely useful detail.'));
  return toolReply(res, tool, p.finalUrl, R, 'AI-search readiness: ' + R.filter(r => r.severity === 'good').length + ' of ' + R.length + ' checks good.', { measured: { firstParaWords: pg.firstParaWords, lists: pg.lists, tables: pg.tables, questionHeadings: pg.questionHeadings.length, words: pg.words } });
});

const AEO_TOOLS = ['question-keywords', 'answer-check', 'faq-analysis', 'schema-recommendations', 'snippet-analysis'];
app.post('/api/tools/aeo', requireAuth, async (req, res) => {
  const { url, topic, tool } = req.body || {};
  if (!AEO_TOOLS.includes(tool)) return res.status(400).json({ ok: false, error: 'Unknown AEO tool: ' + (tool || '') });
  if (tool === 'question-keywords') {
    const t = String(topic || '').trim();
    if (!t) return res.status(400).json({ ok: false, error: 'Topic required' });
    const qs = ['What is ' + t + '?', 'How does ' + t + ' work?', 'Why is ' + t + ' important?', 'How to ' + t + ' step by step?', 'What are the benefits of ' + t + '?', 'When should I use ' + t + '?', 'Where can I learn ' + t + '?', 'Who needs ' + t + '?', 'Can ' + t + ' help my business?', 'Is ' + t + ' worth it?', 'What is the best ' + t + ' tool?', 'How much does ' + t + ' cost?'];
    const R = qs.map(q => finding('info', q, 'Question-style keyword — use it as an H2 heading and answer it directly underneath.', 'Write a 40–60 word direct answer, then the detail.'));
    return toolReply(res, tool, '', R, qs.length + ' question keywords generated for "' + t + '". No search volumes are shown — these are question patterns, not measured demand.', { measured: { topic: t, questions: qs }, note: 'No search volumes: question keywords are patterns, not measured demand.' });
  }
  if (!validPageUrl(url)) return res.status(400).json({ ok: false, error: 'Enter a full URL starting with http:// or https://' });
  const p = await fetchPage(url, 15000);
  if (!p.ok) return res.json({ ok: false, error: 'Could not fetch this site (HTTP ' + (p.status || 'error') + '). No analysis was invented — check the URL and try again.' });
  const pg = parsePage(p.html, p.finalUrl);
  const R = [];
  if (tool === 'answer-check') {
    const direct = pg.paras.filter(x => { const w = x.split(/\s+/).filter(Boolean).length; return w >= 40 && w <= 60; }).length;
    R.push(finding(pg.schemaTypes.includes('FAQPage') ? 'good' : 'warning', 'FAQ schema', pg.schemaTypes.includes('FAQPage') ? 'FAQPage schema is present.' : 'No FAQPage schema found.', pg.schemaTypes.includes('FAQPage') ? 'No action needed.' : 'Add FAQPage JSON-LD matching the visible Q&A.'));
    R.push(finding(pg.questionHeadings.length > 0 ? 'good' : 'warning', 'Question headings', pg.questionHeadings.length + ' question heading(s): ' + (pg.questionHeadings.slice(0, 3).join(' | ') || 'none'), pg.questionHeadings.length > 0 ? 'Questions match how people ask.' : 'Use real questions as H2 headings.'));
    R.push(finding(direct > 0 ? 'good' : 'warning', 'Direct-answer paragraphs', direct + ' paragraph(s) of 40–60 words found — the ideal length for a direct answer.', direct > 0 ? 'Good direct-answer coverage.' : 'Write 40–60 word answers directly under each question heading.'));
    return toolReply(res, tool, p.finalUrl, R, 'Answer readiness: ' + R.filter(r => r.severity === 'good').length + ' of ' + R.length + ' checks good.', { measured: { faqSchema: pg.schemaTypes.includes('FAQPage'), questionHeadings: pg.questionHeadings.length, directAnswers: direct } });
  }
  if (tool === 'faq-analysis') {
    const pairs = pg.questionHeadings.length;
    R.push(finding(pairs > 0 ? 'good' : 'warning', 'Q&A pairs on the page', pairs + ' question heading(s) found.', pairs > 0 ? 'Questions are present.' : 'Add an FAQ section with the real questions your audience asks.'));
    R.push(finding(pg.schemaTypes.includes('FAQPage') ? 'good' : 'warning', 'FAQPage schema', pg.schemaTypes.includes('FAQPage') ? 'FAQPage schema is present and matches the Q&A.' : 'No FAQPage schema — the Q&A cannot appear as a rich result.', pg.schemaTypes.includes('FAQPage') ? 'No action needed.' : 'Add FAQPage JSON-LD with the exact visible questions and answers.'));
    R.push(finding('info', 'Answers match the questions', 'This check counts questions and schema; it does not judge answer quality.', 'Read each answer aloud — it should answer the question in the first sentence.'));
    return toolReply(res, tool, p.finalUrl, R, pairs + ' question(s) on the page · FAQ schema ' + (pg.schemaTypes.includes('FAQPage') ? 'present' : 'missing') + '.', { measured: { questions: pairs, faqSchema: pg.schemaTypes.includes('FAQPage'), questionHeadings: pg.questionHeadings } });
  }
  if (tool === 'schema-recommendations') {
    const present = pg.schemaTypes;
    const recs = [];
    if (!present.includes('FAQPage') && pg.questionHeadings.length) recs.push(['FAQPage', 'The page asks questions — FAQPage schema can unlock FAQ rich results.']);
    if (!present.includes('Article') && pg.words >= 300) recs.push(['Article', 'Long content page — Article schema helps search engines understand it.']);
    if (!present.includes('HowTo') && /step|how to/i.test(pg.text)) recs.push(['HowTo', 'The page explains steps — HowTo schema fits step-by-step content.']);
    if (!present.includes('LocalBusiness') && /lahore|karachi|islamabad|address|phone/i.test(pg.text)) recs.push(['LocalBusiness', 'Local signals found — LocalBusiness schema with name, address and phone helps local and AI search.']);
    if (!present.includes('BreadcrumbList')) recs.push(['BreadcrumbList', 'BreadcrumbList schema helps search engines show your site structure.']);
    R.push(finding(present.length ? 'good' : 'warning', 'Schema currently present', present.length ? present.join(', ') : 'No structured data found.', present.length ? 'These types are already declared.' : 'Add JSON-LD matching the visible content.'));
    for (const [t, why] of recs) R.push(finding('info', 'Recommendation: ' + t + ' schema', why, 'Add ' + t + ' JSON-LD only if it matches visible content on the page — never mark up content that is not there.'));
    if (!recs.length) R.push(finding('good', 'No missing schema found', 'The common schema types fit this page.', 'Re-check after adding new content types.'));
    return toolReply(res, tool, p.finalUrl, R, 'Present: ' + (present.join(', ') || 'none') + ' · ' + recs.length + ' recommendation(s).', { measured: { present, recommended: recs.map(r => r[0]) } });
  }
  // snippet-analysis
  const direct = pg.paras.filter(x => { const w = x.split(/\s+/).filter(Boolean).length; return w >= 40 && w <= 60; }).length;
  const signals = [
    { ok: pg.titleLen >= 40 && pg.titleLen <= 60, name: 'Title 40–60 characters', detail: 'Title is ' + pg.titleLen + ' characters.' },
    { ok: pg.h1.length === 1 && /\?/.test(pg.h1[0] || ''), name: 'H1 is a question', detail: pg.h1.length ? 'H1: "' + pg.h1[0] + '"' : 'No H1 found.' },
    { ok: direct > 0, name: 'Direct answer of 40–60 words', detail: direct + ' direct-answer paragraph(s) found.' },
    { ok: pg.lists > 0 || pg.tables > 0, name: 'List or table present', detail: pg.lists + ' list(s), ' + pg.tables + ' table(s).' },
    { ok: pg.metaLen >= 120, name: 'Meta description present', detail: pg.metaLen ? pg.metaLen + ' characters.' : 'No meta description.' },
    { ok: pg.questionHeadings.length > 0, name: 'Question headings used', detail: pg.questionHeadings.length + ' question heading(s).' },
  ];
  for (const s of signals) R.push(finding(s.ok ? 'good' : 'warning', s.name, s.detail, s.ok ? 'No action needed.' : 'Fix this to improve the chance of winning a featured snippet.'));
  const good = signals.filter(s => s.ok).length;
  R.push(finding('info', 'No ranking promise', 'Meeting these signals improves the chance of a featured snippet — it does not guarantee one. Google chooses the snippet.', 'Keep improving the page and check Search Console for the queries it already ranks for.'));
  return toolReply(res, tool, p.finalUrl, R, 'Meets ' + good + ' of ' + signals.length + ' snippet-friendly signals. This is a checklist, not a ranking prediction.', { measured: { signalsMet: good, signalsTotal: signals.length } });
});

// ---------- admin (username + password only; the old PIN no longer works) ----------
// Hidden login: the app links NOWHERE to /admin-login — the owner opens it
// directly in the browser. Unlock lasts 12 hours on that device.
app.post('/api/admin/unlock', (req, res) => {
  const { key, a } = adminLockInfo(req);
  if (a.lockedUntil && Date.now() < a.lockedUntil) return res.status(429).json({ error: 'Too many wrong attempts. Admin login is paused for 5 minutes — please try again later.' });
  const { username, password } = req.body || {};
  const creds = currentAdminCreds();
  // A PIN is not a credential here: 'pin' is ignored entirely, so no PIN can ever unlock Admin.
  if (String(username || '').trim() !== creds.username || !verifyAdminPassword(password || '', creds)) {
    a.count += 1;
    if (a.count >= 5) { a.lockedUntil = Date.now() + 5 * 60 * 1000; a.count = 0; }
    adminAttempts.set(key, a);
    return res.status(401).json({ error: 'Wrong Admin ID or password.' });
  }
  adminAttempts.delete(key);
  const t = token(); db.adminTokens.push({ token: t, expires: new Date(Date.now() + 12 * 3600e3).toISOString() }); saveDb(db);
  res.json({ token: t, username: creds.username });
});
app.post('/api/admin/lock', requireAdmin, (req, res) => { const t = req.headers['x-admin-token']; db.adminTokens = db.adminTokens.filter(x => x.token !== t); saveDb(db); res.json({ ok: true }); });
// Change the Admin ID and/or password (owner only, current password required).
// Stored server-side in data/db.json settings as a fresh scrypt salted hash.
// If the credentials come from env vars, they must be changed in the hosting
// env vars instead — a db change would be silently overridden on restart.
app.post('/api/admin/change-credentials', requireAdmin, (req, res) => {
  const creds = currentAdminCreds();
  if (creds.fromEnv) return res.status(400).json({ error: 'Admin credentials are set by environment variables (ADMIN_USERNAME / ADMIN_PASSWORD_HASH). Change them in Hostinger → Environment variables instead.' });
  const { currentPassword, newUsername, newPassword } = req.body || {};
  if (!verifyAdminPassword(currentPassword || '', creds)) return res.status(401).json({ error: 'Current admin password is wrong.' });
  const nu = String(newUsername || '').trim() || creds.username;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{2,31}$/.test(nu)) return res.status(400).json({ error: 'Admin ID must be 3–32 characters: letters, numbers, - or _.' });
  let ns = creds.salt, nh = creds.hash;
  if (newPassword) {
    if (String(newPassword).length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });
    ns = newSalt(); nh = hashPw(newPassword, ns);
  }
  db.settings.adminUsername = nu; db.settings.adminSalt = ns; db.settings.adminHash = nh; saveDb(db);
  res.json({ ok: true, username: nu });
});
app.get('/api/admin/overview', requireAdmin, (req, res) => {
  const thirtyDaysAgo = Date.now() - 30 * 864e5;
  res.json({
    counts: { users: db.users.length, quizAttempts: db.quizAttempts.length, certificates: db.certificates.length, notes: db.notes.length,
      audits: (db.reports || []).filter(r => r.type === 'seo-audit').length, toolRuns: (db.reports || []).length,
      tokenUsage: (db.tokenUsage || []).reduce((s, x) => s + (x.total || 0), 0),
      activeUsers: db.users.filter(u => u.lastLogin && new Date(u.lastLogin).getTime() > thirtyDaysAgo).length },
    users: db.users.map(u => Object.assign({}, publicUser(u), { lastLogin: u.lastLogin || null })), certificates: db.certificates,
    settings: publicSettings(), customLessons: db.customLessons, dailyOverrides: db.dailyOverrides,
    adminUsername: currentAdminCreds().username,
  });
});
app.post('/api/admin/settings', requireAdmin, (req, res) => {
  const incoming = (req.body && req.body.settings) || {};
  const next = {};
  for (const k of ADMIN_SETTINGS_KEYS) {
    if (incoming[k] === undefined) continue;
    if (k === 'quizPassMark' || k === 'examPassMark') { const v = Number(incoming[k]); if (!Number.isFinite(v) || v < 0 || v > 100) return res.status(400).json({ error: k + ' must be 0–100.' }); next[k] = v; }
    else if (k === 'examMinutes') { const v = Number(incoming[k]); if (!Number.isFinite(v) || v < 1 || v > 120) return res.status(400).json({ error: 'examMinutes must be 1–120.' }); next[k] = v; }
    else if (k === 'dailyPoints') { const v = Number(incoming[k]); if (!Number.isFinite(v) || v < 0 || v > 100) return res.status(400).json({ error: 'dailyPoints must be 0–100.' }); next[k] = v; }
    else next[k] = String(incoming[k]).slice(0, 500);
  }
  // All other keys are ignored — adminSalt/adminHash/adminUsername can never
  // be written through this endpoint (M18).
  db.settings = Object.assign(db.settings, next); saveDb(db); res.json({ settings: publicSettings() });
});
app.post('/api/admin/daily', requireAdmin, (req, res) => {
  const { date, q, options, answer, task } = req.body || {};
  if (!date || !q) return res.status(400).json({ error: 'Date and question required' });
  db.dailyOverrides = db.dailyOverrides.filter(d => d.date !== date);
  db.dailyOverrides.push({ date, q, options: options || [], answer: Number(answer) || 0, task: task || '', points: db.settings.dailyPoints || 20 }); saveDb(db);
  res.json({ ok: true });
});
app.post('/api/admin/lesson', requireAdmin, (req, res) => {
  // Map §6 Q6: the admin picks a course at approval time. During the
  // transition a legacy moduleId is accepted and maps to the first course
  // of that module's new home (m1 -> B02, m2 -> I05, m3 -> B07, m4 -> B08,
  // m5 -> B11, m6 -> B10, m7 -> I10).
  const courseId = (req.body.courseId && findCourse(req.body.courseId)) ? req.body.courseId : null;
  const moduleId = req.body.moduleId || (courseId ? '' : 'm1');
  const resolvedCourse = courseId || (moduleId ? (LEGACY_FIRST_COURSE[moduleId] || null) : null);
  const l = { id: 'cl' + Date.now(), title: req.body.title, content: req.body.content || '', moduleId, courseId: resolvedCourse, status: req.body.status || 'pending', at: new Date().toISOString() };
  db.customLessons.push(l); saveDb(db); invalidateCurriculumCache(); res.json({ lesson: l });
});
app.post('/api/admin/lesson/:id/:action', requireAdmin, (req, res) => {
  const l = db.customLessons.find(x => x.id === req.params.id); if (!l) return res.status(404).json({ error: 'Not found' });
  l.status = req.params.action === 'approve' ? 'approved' : req.params.action === 'reject' ? 'rejected' : 'pending'; saveDb(db); invalidateCurriculumCache(); res.json({ lesson: l });
});
app.get('/api/admin/backup', requireAdmin, (req, res) => {
  const copy = JSON.parse(JSON.stringify(db)); delete copy.adminTokens; copy.users.forEach(u => { delete u.hash; delete u.salt; });
  // Never include the admin password hash/salt in a backup download.
  if (copy.settings) { delete copy.settings.adminHash; delete copy.settings.adminSalt; }
  res.json(copy);
});
app.post('/api/admin/test-gpt', requireAdmin, async (req, res) => {
  const started = Date.now();
  if (!OPENAI_API_KEY) return res.json({ ok: false, message: 'No OPENAI_API_KEY set. Tutor runs in knowledge-base fallback mode.' });
  const reply = await gptReply('Say "I am ready to teach SEO." in one sentence.');
  res.json({ ok: !!reply, latencyMs: Date.now() - started, reply: reply || 'No reply from the model.' });
});

// ---------- admin additions (Phase 2-6) ----------
app.get('/api/admin/token-usage', requireAdmin, (req, res) => {
  const all = db.tokenUsage || [];
  const totals = { calls: all.length, prompt: all.reduce((s, x) => s + (x.prompt || 0), 0), completion: all.reduce((s, x) => s + (x.completion || 0), 0), total: all.reduce((s, x) => s + (x.total || 0), 0) };
  const recent = all.slice(-100).reverse().map(r => ({ at: r.at, model: r.model, prompt: r.prompt, completion: r.completion, total: r.total }));
  res.json({ totals, recent });
});
app.post('/api/admin/users/:id/reset-password', requireAdmin, (req, res) => {
  const u = db.users.find(x => x.id === req.params.id);
  if (!u) return res.status(404).json({ error: 'User not found.' });
  const np = String((req.body || {}).newPassword || '');
  if (np.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  const salt = newSalt(); u.salt = salt; u.hash = hashPw(np, salt); saveDb(db); res.json({ ok: true });
});
app.delete('/api/admin/users/:id', requireAdmin, (req, res) => {
  if (!db.users.find(x => x.id === req.params.id)) return res.status(404).json({ error: 'User not found.' });
  deleteUserRows(req.params.id); saveDb(db); res.json({ ok: true });
});
const ADMIN_RECORD_COLLECTIONS = ['notes', 'quizAttempts', 'certificates', 'reports', 'conversations', 'dailyOverrides', 'customLessons', 'lessonQuizAttempts', 'assessmentAttempts', 'bookmarks', 'assignmentSubmissions'];
app.delete('/api/admin/records/:collection/:id', requireAdmin, (req, res) => {
  const col = req.params.collection;
  if (!ADMIN_RECORD_COLLECTIONS.includes(col)) return res.status(400).json({ error: 'Unknown collection. Allowed: ' + ADMIN_RECORD_COLLECTIONS.join(', ') + '.' });
  const before = (db[col] || []).length;
  if (col === 'dailyOverrides') db[col] = db[col].filter(d => d.date !== req.params.id);
  else db[col] = (db[col] || []).filter(x => x.id !== req.params.id);
  if ((db[col] || []).length === before) return res.status(404).json({ error: 'Record not found.' });
  saveDb(db); if (col === 'customLessons') invalidateCurriculumCache(); res.json({ ok: true });
});
app.post('/api/admin/reset-progress/:id', requireAdmin, (req, res) => {
  const u = db.users.find(x => x.id === req.params.id);
  if (!u) return res.status(404).json({ error: 'User not found.' });
  db.progress = db.progress.filter(x => x.userId !== u.id);
  db.quizAttempts = db.quizAttempts.filter(x => x.userId !== u.id);
  db.lessonQuizAttempts = (db.lessonQuizAttempts || []).filter(x => x.userId !== u.id);
  db.assessmentAttempts = (db.assessmentAttempts || []).filter(x => x.userId !== u.id);
  db.bookmarks = (db.bookmarks || []).filter(x => x.userId !== u.id);
  db.assignmentSubmissions = (db.assignmentSubmissions || []).filter(x => x.userId !== u.id);
  db.certificates = db.certificates.filter(x => x.userId !== u.id);
  saveDb(db); res.json({ ok: true });
});

app.get('/api/health', (req, res) => res.json({ ok: true, app: db.settings.appTitle, gptEnabled: !!OPENAI_API_KEY }));

// Express async error handler (C1): a thrown error in any route returns a
// 500 JSON instead of killing the process.
app.use((err, req, res, next) => {
  console.error('API error:', (err && err.stack) || err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Server error — please try again.' });
});
// L2: unknown /api/* paths return JSON 404, not the SPA HTML.
app.all('/api/*', (req, res) => res.status(404).json({ error: 'API endpoint not found: ' + req.method + ' ' + req.path }));

// Hidden admin login page — not linked anywhere in the app. The owner opens
// /admin-login directly in the browser.
app.get('/admin-login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => console.log('SearchGuru AI running on port ' + PORT));
