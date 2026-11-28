// SearchGuru AI — standalone Express server (Hostinger Web App / Node hosting)
// Data is stored in data/db.json (file-based). No native modules required.
// Tutor: built-in knowledge base by default; live GPT if OPENAI_API_KEY is set.
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const modules = require('./lessons');

const PORT = process.env.PORT || 3000;
// Admin login (owner only) — username + password, NO PIN. The old Admin PIN
// is dead: nothing in this file accepts a PIN any more.
// The password itself is NEVER stored here — only its scrypt salted hash
// (salt + hash below, generated from the owner's password). To override the
// built-in credentials, set env vars ADMIN_USERNAME and/or
// ADMIN_PASSWORD_HASH (format "salt:hexhash"). The owner can also change
// both from Admin > Security & data; that stores the new hash in
// data/db.json settings (never in a repo file).
const ADMIN_DEFAULT_USERNAME = 'asadsg-admin';
const ADMIN_DEFAULT_SALT = 'a939ec847505184c427c2bab9d1b2f98';
const ADMIN_DEFAULT_HASH = '61f34f8d9e178e65d23c690fa1d0816bda9b4a1b1bf1c97f4a08922fd16548cacd42883c2632a124f49853a619e6f5821cc93e810761e64b43118f38876a80e2';
const ADMIN_ENV_USERNAME = process.env.ADMIN_USERNAME || '';
const ADMIN_ENV_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH || '';
const SESSION_SECRET = process.env.SESSION_SECRET || 'searchguru-dev-secret-change-me';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- tiny JSON database ----------
const DB_FILE = path.join(__dirname, 'data', 'db.json');
function defaultDb() {
  return { users: [], sessions: [], progress: [], quizAttempts: [], notes: [],
    certificates: [], customLessons: [], dailyOverrides: [], settings: { appTitle: 'SearchGuru AI', tagline: 'Learn SEO, GEO & AEO — from zero to professional.', announcement: '', quizPassMark: 70, examPassMark: 70, examMinutes: 20, dailyPoints: 20 },
    adminTokens: [] };
}
function loadDb() {
  try { return Object.assign(defaultDb(), JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); }
  catch { const d = defaultDb(); saveDb(d); return d; }
}
function saveDb(db) { fs.mkdirSync(path.dirname(DB_FILE), { recursive: true }); fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2)); }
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
function requireAuth(req, res, next) { const u = authUser(req); if (!u) return res.status(401).json({ error: 'Please log in first.' }); req.user = u; next(); }
// Guest mode: login is OPTIONAL. Endpoints that used to require auth now
// accept an optional user; guests are graded / served without saving to the
// shared database (their progress lives in their own browser, localStorage).
function optionalAuth(req, res, next) { req.user = authUser(req) || null; next(); }
function requireAdmin(req, res, next) {
  const t = req.headers['x-admin-token'];
  if (!t || !db.adminTokens.find(x => x.token === t && new Date(x.expires) > new Date())) return res.status(403).json({ error: 'Admin is locked. Log in at /admin-login with the Admin ID and password.' });
  next();
}
// --- admin credentials: env override > owner-changed values in db.settings > built-in default ---
function parseEnvHash(v) {
  if (!v) return null;
  const i = v.indexOf(':');
  if (i > 0) return { salt: v.slice(0, i), hash: v.slice(i + 1) };
  return { salt: ADMIN_DEFAULT_SALT, hash: v };
}
function currentAdminCreds() {
  if (ADMIN_ENV_USERNAME || ADMIN_ENV_PASSWORD_HASH) {
    const envHash = parseEnvHash(ADMIN_ENV_PASSWORD_HASH);
    return { username: ADMIN_ENV_USERNAME || db.settings.adminUsername || ADMIN_DEFAULT_USERNAME,
      salt: envHash ? envHash.salt : (db.settings.adminSalt || ADMIN_DEFAULT_SALT),
      hash: envHash ? envHash.hash : (db.settings.adminHash || ADMIN_DEFAULT_HASH),
      fromEnv: true };
  }
  return { username: db.settings.adminUsername || ADMIN_DEFAULT_USERNAME,
    salt: db.settings.adminSalt || ADMIN_DEFAULT_SALT,
    hash: db.settings.adminHash || ADMIN_DEFAULT_HASH,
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

// ---------- auth ----------
app.post('/api/auth/signup', (req, res) => {
  const { name, email, password, level, language } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Please enter your full name.' });
  const em = String(email || '').toLowerCase().trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) return res.status(400).json({ error: 'Please enter a valid email address, e.g. name@example.com.' });
  if (!password || password.length < 6) return res.status(400).json({ error: 'Password is too weak: use at least 6 characters.' });
  if (db.users.find(u => u.email === em)) return res.status(400).json({ error: 'An account with this email already exists. Please log in instead — or use "Continue as guest" to browse without an account.' });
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
  if (!u) return res.status(401).json({ error: 'No account found for this email. Please sign up first — or use "Continue as guest" to browse without an account.' });
  if (hashPw(password || '', u.salt) !== u.hash) return res.status(401).json({ error: 'Wrong password for this email. Please try again, or sign up with a different email.' });
  u.lastLogin = new Date().toISOString();
  const sess = { token: token(), userId: u.id, expires: new Date(Date.now() + 30 * 864e5).toISOString() };
  db.sessions.push(sess); saveDb(db);
  res.json({ user: publicUser(u), token: sess.token });
});
app.post('/api/auth/logout', (req, res) => { const t = (req.headers.authorization || '').replace('Bearer ', ''); db.sessions = db.sessions.filter(s => s.token !== t); saveDb(db); res.json({ ok: true }); });
app.get('/api/auth/me', (req, res) => { const u = authUser(req); res.json({ user: u ? publicUser(u) : null }); });

// ---------- learning ----------
app.get('/api/settings', (req, res) => res.json({ settings: db.settings, gptEnabled: !!OPENAI_API_KEY }));
app.get('/api/modules', (req, res) => res.json({ modules: modules.map(m => ({ id: m.id, title: m.title, level: m.level, description: m.description, lessons: m.lessons, quizCount: m.quiz.length })) }));
app.get('/api/progress', optionalAuth, (req, res) => {
  if (!req.user) return res.json({ completed: [], quizAttempts: [], points: 0, guest: true });
  const p = db.progress.filter(x => x.userId === req.user.id);
  const q = db.quizAttempts.filter(x => x.userId === req.user.id);
  res.json({ completed: p.map(x => x.lessonId), quizAttempts: q, points: q.reduce((s, x) => s + (x.score || 0), 0) + p.length * 5 });
});
app.post('/api/progress/complete', optionalAuth, (req, res) => {
  const { lessonId } = req.body || {};
  if (!lessonId) return res.status(400).json({ error: 'lessonId required' });
  if (!req.user) return res.json({ ok: true, guest: true });
  if (!db.progress.find(x => x.userId === req.user.id && x.lessonId === lessonId)) { db.progress.push({ userId: req.user.id, lessonId, at: new Date().toISOString() }); saveDb(db); }
  res.json({ ok: true });
});
app.post('/api/quiz/submit', optionalAuth, (req, res) => {
  const { moduleId, answers } = req.body || {};
  const m = modules.find(x => x.id === moduleId); if (!m) return res.status(404).json({ error: 'Module not found' });
  let score = 0; const results = m.quiz.map((q, i) => { const ok = answers && answers[i] === q.answer; if (ok) score++; return { question: q.q, correct: q.answer, chosen: answers ? answers[i] : null, ok, explanation: q.explanation }; });
  const pct = Math.round(score / m.quiz.length * 100);
  const passed = pct >= (db.settings.quizPassMark || 70);
  if (!req.user) return res.json({ score, total: m.quiz.length, pct, passed, results, guest: true, certificate: null });
  const attempt = { id: 'q' + Date.now(), userId: req.user.id, moduleId, score, total: m.quiz.length, pct, passed, at: new Date().toISOString() };
  db.quizAttempts.push(attempt);
  if (passed && db.progress.filter(x => x.userId === req.user.id).length >= 5) {
    const done = m.lessons.every(l => db.progress.find(x => x.userId === req.user.id && x.lessonId === l.id));
    if (done && !db.certificates.find(c => c.userId === req.user.id && c.moduleId === moduleId)) db.certificates.push({ id: 'c' + Date.now(), userId: req.user.id, moduleId, title: m.title, at: new Date().toISOString() });
  }
  saveDb(db);
  res.json({ score, total: m.quiz.length, pct, passed, results, certificate: db.certificates.find(c => c.userId === req.user.id && c.moduleId === moduleId) || null });
});
app.get('/api/certificates', optionalAuth, (req, res) => res.json({ certificates: req.user ? db.certificates.filter(c => c.userId === req.user.id) : [], guest: !req.user }));

// ---------- tutor ----------
const KB = [
  { k: ['seo', 'what is seo'], a: 'SEO (Search Engine Optimisation) is making a website easier for search engines to understand and easier for people to find. Good SEO = relevant, helpful content + a fast, crawlable site + trustworthy links. Start with one clear topic per page and content that answers the searcher better than the pages already ranking.' },
  { k: ['geo', 'generative', 'ai search', 'chatgpt'], a: 'GEO (Generative Engine Optimisation) optimises content for AI search engines like ChatGPT, Google AI Overviews and Perplexity. AI systems read and cite sources, so write clear, factual, well-structured content: a direct answer first, short paragraphs, lists, tables, named entities, statistics with sources, and strong E-E-A-T. Cover a topic in depth to build topical authority.' },
  { k: ['aeo', 'answer engine', 'featured snippet'], a: 'AEO (Answer Engine Optimisation) optimises content to be the direct answer — in featured snippets, People Also Ask, voice assistants and AI answers. Answer one question per section, start with a 40–60 word direct answer, use question headings, add FAQ schema, and keep answers factual and well-formatted.' },
  { k: ['keyword'], a: 'Keyword research: 1) Brainstorm topics your audience cares about. 2) Check what people actually type (Google autocomplete, People Also Ask, Keyword Planner). 3) Note search intent — informational, navigational, commercial or transactional. 4) Pick keywords you can realistically rank for, then write the best page on that topic. Track the keyword in Search Console.' },
  { k: ['backlink', 'link building'], a: 'Backlinks are links from other sites to yours — a vote of confidence. Quality beats quantity: one link from a respected, relevant site beats 100 low-quality links. Earn them with useful original content, data, guides and tools, and real relationships in your niche. Avoid buying links or spam comments.' },
  { k: ['technical', 'core web vitals', 'speed', 'sitemap', 'robots'], a: 'Technical SEO checklist: clean site structure, valid XML sitemap, correct robots.txt, canonical tags, fast loading (Core Web Vitals: LCP, INP, CLS), mobile-friendly pages, HTTPS, and working redirects. Check Search Console > Pages and Core Web Vitals weekly for errors.' },
  { k: ['title', 'meta description', 'on-page', 'heading'], a: 'On-page SEO: one H1 per page, title ~50–60 characters with the main topic, a meta description that earns the click, H2/H3 headings as a clear outline, internal links to related pages, descriptive alt text on images, and the keyword used naturally — write for people first.' },
  { k: ['schema', 'structured data'], a: 'Schema markup (structured data, JSON-LD) tells search engines what your content means: Article, FAQ, HowTo, Product, LocalBusiness, etc. It can unlock rich results like FAQ dropdowns and star ratings. Test your markup with Google Rich Results Test.' },
  { k: ['local seo', 'google business', 'lahore'], a: 'Local SEO: claim and complete your Google Business Profile (name, address, phone, hours, photos, categories), get reviews and reply to them, use local keywords ("SEO services in Lahore"), keep NAP (name/address/phone) consistent everywhere, and add LocalBusiness schema to your site.' },
  { k: ['search console', 'analytics', 'ga4'], a: 'Google Search Console (free) shows which queries bring clicks, which pages are indexed, and errors — check it weekly. GA4 shows what visitors do after they arrive (pages, time, conversions). Connect both, and review the Queries report to find keywords you rank 5–20 for — improving those pages is the fastest win.' },
  { k: ['content'], a: 'SEO content that ranks: pick one search intent, answer it fully and directly in the first paragraph, use headings, lists and examples, add original data or screenshots, link to related pages, and update the page when facts change. Aim to be the most helpful result, not the longest.' },
  { k: ['roadmap', 'learn', 'beginner', 'plan'], a: 'A beginner roadmap: Week 1 — SEO Fundamentals (how search works, intent, keywords). Week 2 — On-Page SEO. Week 3 — Technical SEO + Search Console. Week 4 — Off-Page SEO. Week 5 — GEO. Week 6 — AEO. Week 7 — Tools + a real project (audit a real site and fix 10 issues). Use the Learn tab in order and take each module quiz.' },
];
async function gptReply(message) {
  if (!OPENAI_API_KEY) return null;
  try {
    const r = await fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + OPENAI_API_KEY }, body: JSON.stringify({ model: OPENAI_MODEL, messages: [{ role: 'system', content: 'You are SearchGuru AI, an expert SEO, GEO and AEO teacher. Explain simply, give practical examples and steps. Keep answers focused and accurate.' }, { role: 'user', content: message }], max_tokens: 800 }) });
    const j = await r.json(); return j.choices && j.choices[0] ? j.choices[0].message.content : null;
  } catch { return null; }
}
app.post('/api/tutor', async (req, res) => {
  const { message } = req.body || {};
  if (!message) return res.status(400).json({ error: 'Message required' });
  const gpt = await gptReply(message);
  if (gpt) return res.json({ reply: gpt, source: 'gpt' });
  const m = message.toLowerCase();
  const hit = KB.find(e => e.k.some(k => m.includes(k)));
  res.json({ reply: hit ? hit.a : 'Good question. In SearchGuru AI, start with the Learn tab: SEO Fundamentals explains how search works, Technical SEO covers speed and crawling, GEO covers AI search, and AEO covers direct answers. Tell me a topic — for example "keyword research", "backlinks", "schema" or "local SEO" — and I will explain it step by step. (Live GPT is off: add OPENAI_API_KEY in .env to enable it.)', source: 'knowledge-base' });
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
app.get('/api/daily', (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const ov = db.dailyOverrides.find(d => d.date === today);
  if (ov) return res.json({ date: today, challenge: ov });
  const day = Math.floor(new Date(today + 'T00:00:00Z').getTime() / 864e5);
  const c = DAILY[day % DAILY.length];
  res.json({ date: today, challenge: { q: c.q, options: c.options, answer: c.answer, task: c.task, points: db.settings.dailyPoints || 20 } });
});
app.get('/api/projects', (req, res) => res.json({ projects: [
  { id: 'bakery', title: 'Rank a local bakery in Lahore in 30 days', weeks: ['Week 1: Keyword research + Google Business Profile setup', 'Week 2: On-page SEO for menu and location pages', 'Week 3: Local content + reviews drive', 'Week 4: Measure in Search Console and fix what did not move'] },
  { id: 'blog', title: 'Grow a new blog from 0 to 1,000 visits', weeks: ['Week 1: Pick a niche and 10 keywords', 'Week 2: Publish 4 optimised posts', 'Week 3: Internal linking + technical fixes', 'Week 4: Outreach for 3 backlinks'] },
  { id: 'shop', title: 'SEO audit for a small online shop', weeks: ['Week 1: Full technical audit', 'Week 2: Fix titles, meta and images', 'Week 3: Product schema + speed', 'Week 4: Report with before/after metrics'] },
] }));
function stripTags(s) { return s.replace(/<[^>]+>/g, ' '); }
app.post('/api/analyze', async (req, res) => {
  const { url } = req.body || {};
  if (!url || !/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Enter a full URL starting with http:// or https://' });
  const started = Date.now();
  let html;
  try { const r = await fetch(url, { headers: { 'User-Agent': 'SearchGuruAI/1.0' }, signal: AbortSignal.timeout(15000) }); if (!r.ok) return res.json({ ok: false, error: 'Site returned HTTP ' + r.status + ' — no audit was invented.' }); html = await r.text(); }
  catch (e) { return res.json({ ok: false, error: 'Could not fetch this site (' + (e.message || 'network error') + '). No audit was invented — check the URL and try again.' }); }
  const fetchMs = Date.now() - started;
  const pick = re => { const m = html.match(re); return m ? m[1].trim() : ''; };
  const title = pick(/<title[^>]*>([^<]*)<\/title>/i);
  const meta = pick(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']*)["']/i) || pick(/<meta[^>]*content=["']([^"']*)["'][^>]*name=["']description["']/i);
  const h1 = (html.match(/<h1[^>]*>/gi) || []).length, h2 = (html.match(/<h2[^>]*>/gi) || []).length;
  const imgs = (html.match(/<img[^>]*>/gi) || []); const imgsNoAlt = imgs.filter(i => !/alt\s*=/i.test(i)).length;
  const links = (html.match(/<a[^>]*href=/gi) || []).length;
  const hasViewport = /name=["']viewport["']/i.test(html), hasCanonical = /rel=["']canonical["']/i.test(html), hasSchema = /application\/ld\+json/i.test(html) || /schema\.org/i.test(html);
  const words = stripTags(html).split(/\s+/).filter(Boolean).length;
  const checks = [
    { name: 'Title tag', ok: title.length >= 10 && title.length <= 70, detail: title ? '"' + title + '" (' + title.length + ' chars)' : 'Missing title tag' },
    { name: 'Meta description', ok: meta.length >= 50 && meta.length <= 160, detail: meta ? meta.slice(0, 120) + ' (' + meta.length + ' chars)' : 'Missing meta description' },
    { name: 'H1 heading', ok: h1 === 1, detail: h1 + ' H1 tag(s) found' },
    { name: 'Headings structure', ok: h2 >= 1, detail: h2 + ' H2 headings' },
    { name: 'Image alt text', ok: imgsNoAlt === 0, detail: imgs.length + ' images, ' + imgsNoAlt + ' missing alt text' },
    { name: 'Internal links', ok: links >= 3, detail: links + ' links on the page' },
    { name: 'Mobile viewport', ok: hasViewport, detail: hasViewport ? 'Viewport meta tag present' : 'No viewport meta tag' },
    { name: 'Canonical tag', ok: hasCanonical, detail: hasCanonical ? 'Canonical tag present' : 'No canonical tag' },
    { name: 'Structured data', ok: hasSchema, detail: hasSchema ? 'Schema / JSON-LD detected' : 'No structured data detected' },
    { name: 'Content depth', ok: words >= 300, detail: words + ' words on the page' },
  ];
  const passed = checks.filter(c => c.ok).length;
  const score = Math.round(passed / checks.length * 100);
  const fixes = checks.filter(c => !c.ok).map((c, i) => ({ priority: i < 2 ? 'High' : 'Medium', fix: 'Fix: ' + c.name + ' — ' + c.detail }));
  res.json({ ok: true, url, score, fetchMs, checks, fixes, summary: passed + ' of ' + checks.length + ' checks passed. Speed shown is measured fetch time (' + fetchMs + ' ms), not a PageSpeed score.' });
});
app.post('/api/competitor', async (req, res) => {
  const { urls } = req.body || {};
  if (!Array.isArray(urls) || urls.length < 2) return res.status(400).json({ error: 'Provide at least 2 URLs to compare.' });
  const out = [];
  for (const url of urls.slice(0, 3)) {
    try { const r = await fetch(url, { headers: { 'User-Agent': 'SearchGuruAI/1.0' }, signal: AbortSignal.timeout(12000) }); const html = await r.text();
      out.push({ url, ok: true, title: (html.match(/<title[^>]*>([^<]*)<\/title>/i) || ['', ''])[1], h1: (html.match(/<h1[^>]*>/gi) || []).length, words: stripTags(html).split(/\s+/).filter(Boolean).length, hasSchema: /application\/ld\+json/i.test(html) });
    } catch (e) { out.push({ url, ok: false, error: String(e.message || e) }); }
  }
  res.json({ results: out, note: 'On-page signals only. Backlink counts are not available without a paid backlink API, so none are shown or invented.' });
});
app.post('/api/keywords', async (req, res) => {
  const { topic } = req.body || {};
  if (!topic) return res.status(400).json({ error: 'Topic required' });
  const t = String(topic).trim();
  const ideas = ['what is ' + t, 'how to ' + t, t + ' for beginners', 'best ' + t + ' tools', t + ' examples', t + ' vs alternatives', t + ' checklist', t + ' in Lahore', t + ' pricing', t + ' tutorial'];
  const gpt = await gptReply('Give 10 keyword ideas for the topic "' + t + '" with search intent and estimated difficulty (Low/Medium/High). Return a simple list.');
  res.json({ topic: t, ideas: ideas.map((k, i) => ({ keyword: k, intent: i % 3 === 0 ? 'Informational' : i % 3 === 1 ? 'Commercial' : 'Transactional', difficulty: ['Low', 'Medium', 'High'][i % 3] + ' (estimate)', note: 'Difficulty is an estimate, not measured search volume.' })), gptNotes: gpt || null });
});
app.post('/api/content', async (req, res) => {
  const { topic, type } = req.body || {};
  if (!topic) return res.status(400).json({ error: 'Topic required' });
  const t = String(topic).trim();
  const gpt = await gptReply('Write SEO content help for "' + t + '" (' + (type || 'outline') + '): title, meta description, and a blog outline with FAQ and schema suggestions. Keep it practical.');
  res.json({ topic: t, title: t + ' — Complete Guide (2026)', meta: 'Learn ' + t + ' step by step: what it is, how it works, and how to do it right. Practical examples included.', outline: ['What is ' + t + '? (direct answer first)', 'Why ' + t + ' matters', 'How to do ' + t + ' — step by step', 'Common mistakes to avoid', 'FAQ: ' + t, 'Next steps'], faq: ['What is ' + t + '?', 'How long does ' + t + ' take?', 'Is ' + t + ' worth it?'], schema: 'Add FAQPage and Article JSON-LD schema.', gptDraft: gpt || null });
});
app.get('/api/exam', (req, res) => {
  const all = modules.flatMap(m => m.quiz.map(q => ({ ...q, module: m.title })));
  const picked = [...all].sort(() => 0.5 - Math.random()).slice(0, 15);
  res.json({ minutes: db.settings.examMinutes || 20, passMark: db.settings.examPassMark || 70, questions: picked.map(q => ({ q: q.q, options: q.options, module: q.module })) });
  // answers are checked server-side on submit using the stored bank order — see /api/exam/submit
});
app.post('/api/exam/submit', optionalAuth, (req, res) => {
  const { answers, questions } = req.body || {};
  // questions sent back by the client contain only q/options; match by question text
  const all = modules.flatMap(m => m.quiz);
  let score = 0; const total = (questions || []).length;
  (questions || []).forEach((qq, i) => { const bank = all.find(b => b.q === qq.q); if (bank && answers && answers[i] === bank.answer) score++; });
  const pct = total ? Math.round(score / total * 100) : 0;
  const passed = pct >= (db.settings.examPassMark || 70);
  if (!req.user) return res.json({ score, total, pct, passed, certificate: passed, guest: true });
  const attempt = { id: 'e' + Date.now(), userId: req.user.id, type: 'exam', score, total, pct, passed, at: new Date().toISOString() };
  db.quizAttempts.push(attempt);
  if (passed) db.certificates.push({ id: 'c' + Date.now(), userId: req.user.id, moduleId: 'mock-exam', title: 'SearchGuru AI Mock SEO Exam', at: new Date().toISOString() });
  saveDb(db);
  res.json({ score, total, pct, passed, certificate: passed });
});
app.get('/api/notes', optionalAuth, (req, res) => res.json({ notes: req.user ? db.notes.filter(n => n.userId === req.user.id) : [], guest: !req.user }));
app.post('/api/notes', optionalAuth, (req, res) => { if (!req.user) return res.json({ note: { id: 'n' + Date.now(), text: String(req.body.text || '').slice(0, 5000), at: new Date().toISOString() }, guest: true }); const n = { id: 'n' + Date.now(), userId: req.user.id, text: String(req.body.text || '').slice(0, 5000), at: new Date().toISOString() }; db.notes.push(n); saveDb(db); res.json({ note: n }); });
app.delete('/api/notes/:id', optionalAuth, (req, res) => { if (!req.user) return res.json({ ok: true, guest: true }); db.notes = db.notes.filter(n => !(n.id === req.params.id && n.userId === req.user.id)); saveDb(db); res.json({ ok: true }); });
app.get('/api/leaderboard', (req, res) => {
  const pts = {};
  db.quizAttempts.forEach(a => { pts[a.userId] = (pts[a.userId] || 0) + (a.score || 0); });
  db.progress.forEach(p => { pts[p.userId] = (pts[p.userId] || 0) + 5; });
  const rows = Object.entries(pts).map(([uid, points]) => { const u = db.users.find(x => x.id === uid); return { name: u ? u.name : 'Learner', points }; }).sort((a, b) => b.points - a.points);
  res.json({ leaderboard: rows, note: 'Points come from real quiz and lesson activity in this database. No invented rival learners are shown.' });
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
app.get('/api/admin/overview', requireAdmin, (req, res) => res.json({
  counts: { users: db.users.length, quizAttempts: db.quizAttempts.length, certificates: db.certificates.length, notes: db.notes.length, audits: 0 },
  users: db.users.map(publicUser), certificates: db.certificates,
  settings: db.settings, customLessons: db.customLessons, dailyOverrides: db.dailyOverrides,
  adminUsername: currentAdminCreds().username,
}));
app.post('/api/admin/settings', requireAdmin, (req, res) => { db.settings = Object.assign(db.settings, req.body.settings || {}); saveDb(db); res.json({ settings: db.settings }); });
app.post('/api/admin/daily', requireAdmin, (req, res) => {
  const { date, q, options, answer, task } = req.body || {};
  if (!date || !q) return res.status(400).json({ error: 'Date and question required' });
  db.dailyOverrides = db.dailyOverrides.filter(d => d.date !== date);
  db.dailyOverrides.push({ date, q, options: options || [], answer: Number(answer) || 0, task: task || '', points: db.settings.dailyPoints || 20 }); saveDb(db);
  res.json({ ok: true });
});
app.post('/api/admin/lesson', requireAdmin, (req, res) => {
  const l = { id: 'cl' + Date.now(), title: req.body.title, content: req.body.content || '', moduleId: req.body.moduleId || 'm1', status: req.body.status || 'pending', at: new Date().toISOString() };
  db.customLessons.push(l); saveDb(db); res.json({ lesson: l });
});
app.post('/api/admin/lesson/:id/:action', requireAdmin, (req, res) => {
  const l = db.customLessons.find(x => x.id === req.params.id); if (!l) return res.status(404).json({ error: 'Not found' });
  l.status = req.params.action === 'approve' ? 'approved' : req.params.action === 'reject' ? 'rejected' : 'pending'; saveDb(db); res.json({ lesson: l });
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

app.get('/api/health', (req, res) => res.json({ ok: true, app: db.settings.appTitle, gptEnabled: !!OPENAI_API_KEY }));
// Hidden admin login page — not linked anywhere in the app. The owner opens
// /admin-login directly in the browser.
app.get('/admin-login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => console.log('SearchGuru AI running on port ' + PORT));
