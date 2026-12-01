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

// ---------- security headers + rate limiting (Stage 1) ----------
app.set('trust proxy', true);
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
// Login is REQUIRED. All learning/tool endpoints below require a signed-in
// user; unauthenticated requests get 401 and never receive content or grading.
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
app.get('/api/modules', requireAuth, (req, res) => res.json({ modules: modules.map(m => ({ id: m.id, title: m.title, level: m.level, description: m.description, lessons: m.lessons, quizCount: m.quiz.length })) }));
app.get('/api/progress', requireAuth, (req, res) => {
  const p = db.progress.filter(x => x.userId === req.user.id);
  const q = db.quizAttempts.filter(x => x.userId === req.user.id);
  res.json({ completed: p.map(x => x.lessonId), quizAttempts: q, points: q.reduce((s, x) => s + (x.score || 0), 0) + p.length * 5 });
});
app.post('/api/progress/complete', requireAuth, (req, res) => {
  const { lessonId } = req.body || {};
  if (!lessonId) return res.status(400).json({ error: 'lessonId required' });
  if (!db.progress.find(x => x.userId === req.user.id && x.lessonId === lessonId)) { db.progress.push({ userId: req.user.id, lessonId, at: new Date().toISOString() }); saveDb(db); }
  res.json({ ok: true });
});
app.post('/api/quiz/submit', requireAuth, (req, res) => {
  const { moduleId, answers } = req.body || {};
  const m = modules.find(x => x.id === moduleId); if (!m) return res.status(404).json({ error: 'Module not found' });
  let score = 0; const results = m.quiz.map((q, i) => { const ok = answers && answers[i] === q.answer; if (ok) score++; return { question: q.q, correct: q.answer, chosen: answers ? answers[i] : null, ok, explanation: q.explanation }; });
  const pct = Math.round(score / m.quiz.length * 100);
  const passed = pct >= (db.settings.quizPassMark || 70);
  const attempt = { id: 'q' + Date.now(), userId: req.user.id, moduleId, score, total: m.quiz.length, pct, passed, at: new Date().toISOString() };
  db.quizAttempts.push(attempt);
  if (passed && db.progress.filter(x => x.userId === req.user.id).length >= 5) {
    const done = m.lessons.every(l => db.progress.find(x => x.userId === req.user.id && x.lessonId === l.id));
    if (done && !db.certificates.find(c => c.userId === req.user.id && c.moduleId === moduleId)) db.certificates.push({ id: 'c' + Date.now(), userId: req.user.id, moduleId, title: m.title, at: new Date().toISOString() });
  }
  saveDb(db);
  res.json({ score, total: m.quiz.length, pct, passed, results, certificate: db.certificates.find(c => c.userId === req.user.id && c.moduleId === moduleId) || null });
});
app.get('/api/certificates', requireAuth, (req, res) => res.json({ certificates: db.certificates.filter(c => c.userId === req.user.id) }));

// ---------- tutor (Stage 1) ----------
// One tutor, 8 specialists, routed from the question. Works from the
// built-in knowledge base by default; live GPT only when OPENAI_API_KEY
// is set. Answers are right-sized: short for simple questions, full and
// structured only for hard / "explain in detail" questions. Every reply
// names its specialist, separates verified guidelines from suggestions,
// and ends with a next step (real lesson + one task under 15 minutes).
const SPECIALISTS = ['SEO Specialist', 'Technical SEO Specialist', 'Keyword Research Specialist', 'Content SEO Specialist', 'GEO Specialist', 'AEO Specialist', 'Website Audit Specialist', 'SEO Strategy Specialist'];
const KB2 = [
  { keys: ['seo', 'what is seo', 'seo kya'], specialist: 'SEO Specialist', lesson: { id: 'm1l1', title: 'What is SEO?', module: 'SEO Fundamentals' }, task: 'Open any website you like and write down 3 things it does well for SEO and 1 fix.', short: 'SEO means making a website easy for search engines to understand and easy for people to find: helpful content + a fast, crawlable site + trustworthy links.', ur: 'SEO ka matlab hai apni website ko Google ke liye asaan aur logon ke liye useful banana — achha content, tez website, aur achhe links.', answer: 'SEO (Search Engine Optimisation) is making a website easier for search engines to understand and easier for people to find. Good SEO = relevant, helpful content + a fast, crawlable site + trustworthy links. Start with one clear topic per page and content that answers the searcher better than the pages already ranking.', detail: 'Work through it in this order:\n1. Pick one search intent per page — what is the searcher trying to do?\n2. Write the best, most complete answer to that intent.\n3. Make the page crawlable: clean URL, one H1, internal links, fast loading.\n4. Earn trust: E-E-A-T signals, author info, reviews, and links from respected sites.\n5. Measure in Search Console: clicks, position, and which queries bring traffic — then improve the pages ranking 5–20.' },
  { keys: ['geo', 'generative', 'ai search', 'chatgpt', 'perplexity', 'ai overview'], specialist: 'GEO Specialist', lesson: { id: 'm5l1', title: 'What is GEO?', module: 'GEO — Generative Engine Optimization' }, task: 'Rewrite one paragraph of your content so an AI could quote it directly: direct answer first, then facts.', short: 'GEO optimises content for AI search (ChatGPT, AI Overviews, Perplexity): clear direct answers, short paragraphs, named entities, facts with sources, and strong E-E-A-T.', ur: 'GEO ka matlab hai content ko AI search (ChatGPT, Google AI Overview) ke liye tayyar karna — seedha jawab pehle, chhote paragraphs, aur facts sources ke saath.', answer: 'GEO (Generative Engine Optimisation) optimises content for AI search engines like ChatGPT, Google AI Overviews and Perplexity. AI systems read and cite sources, so write clear, factual, well-structured content: a direct answer first, short paragraphs, lists, tables, named entities, statistics with sources, and strong E-E-A-T. Cover a topic in depth to build topical authority.', detail: 'Make a page citable by AI:\n1. Start every section with a direct answer (1–2 sentences).\n2. Use short paragraphs, lists and tables — AI extracts these easily.\n3. Name real entities: people, brands, places, products, with correct spelling.\n4. Add statistics with a named source and a date.\n5. Add author info and credentials (E-E-A-T) and keep facts updated.\n6. Cover the whole topic in depth so the page becomes a topical authority.' },
  { keys: ['aeo', 'answer engine', 'featured snippet', 'snippet', 'people also ask'], specialist: 'AEO Specialist', lesson: { id: 'm6l2', title: 'Featured Snippets', module: 'AEO — Answer Engine Optimization' }, task: 'Pick one question your audience asks and write a 40–60 word direct answer for it.', short: 'AEO optimises content to be the direct answer — featured snippets, People Also Ask, voice assistants: one question per section, a 40–60 word answer first, FAQ schema.', ur: 'AEO ka matlab hai content ko seedha jawab banana — featured snippet ya voice answer ke liye: ek sawal, 40–60 words ka seedha jawab, aur FAQ schema.', answer: 'AEO (Answer Engine Optimisation) optimises content to be the direct answer — in featured snippets, People Also Ask, voice assistants and AI answers. Answer one question per section, start with a 40–60 word direct answer, use question headings, add FAQ schema, and keep answers factual and well-formatted.', detail: 'Win the direct answer:\n1. Find real questions: People Also Ask, Search Console queries, forums.\n2. Use the question as an H2 heading, worded exactly how people ask it.\n3. Answer in 40–60 words immediately under the heading — no fluff first.\n4. Follow with a list, steps or a table for detail.\n5. Add FAQPage schema matching the visible Q&A.\n6. Keep the answer factual and updated; wrong or stale answers lose the snippet.' },
  { keys: ['keyword', 'keywords'], specialist: 'Keyword Research Specialist', lesson: { id: 'm1l5', title: 'Keyword Research Basics', module: 'SEO Fundamentals' }, task: 'Use Google autocomplete for your topic and write down 10 real phrases people type.', short: 'Keyword research: find what people actually type (autocomplete, People Also Ask, Keyword Planner), check the intent, then pick keywords you can realistically rank for.', ur: 'Keyword research ka matlab hai log asal mein kya search karte hain ye dhoondna — Google autocomplete aur People Also Ask se 10 phrases likho, phir intent check karo.', answer: 'Keyword research: 1) Brainstorm topics your audience cares about. 2) Check what people actually type (Google autocomplete, People Also Ask, Keyword Planner). 3) Note search intent — informational, navigational, commercial or transactional. 4) Pick keywords you can realistically rank for, then write the best page on that topic. Track the keyword in Search Console.', detail: 'A practical keyword workflow:\n1. Seed topics: list 10 problems your audience has.\n2. Expand: autocomplete, People Also Ask, related searches, Keyword Planner.\n3. Group by intent: informational (learn), commercial (compare), transactional (buy).\n4. Judge difficulty honestly: check who ranks now — if page 1 is all big brands, pick a longer, more specific phrase.\n5. Map one main keyword per page; use it in the title, H1 and first paragraph — naturally.\n6. Track it in Search Console and improve the page if it stalls at positions 5–20.' },
  { keys: ['backlink', 'link building', 'backlinks'], specialist: 'SEO Specialist', lesson: { id: 'm4l1', title: 'Backlink Strategies', module: 'Off-Page SEO' }, task: 'List 5 websites in your niche that could link to your best page, and write one outreach line for each.', short: 'Backlinks are votes of confidence: one link from a respected, relevant site beats 100 low-quality links. Earn them with useful content, data and real relationships — never buy links.', ur: 'Backlinks ka matlab hai doosri websites se aapki site ko links — ek achhi relevant site ka link 100 kharab links se behtar hai. Links khareedo mat, useful content se kamao.', answer: 'Backlinks are links from other sites to yours — a vote of confidence. Quality beats quantity: one link from a respected, relevant site beats 100 low-quality links. Earn them with useful original content, data, guides and tools, and real relationships in your niche. Avoid buying links or spam comments.', detail: 'Build backlinks the safe way:\n1. First make a link-worthy page: a complete guide, free tool, template or original data.\n2. Skyscraper: find the most-linked content on the topic, make a better version, and tell the sites linking to the old one.\n3. Guest posting on relevant, real-traffic sites — 1,000+ useful words, link placed naturally.\n4. Broken link building: find dead links on resource pages and offer your page as the replacement.\n5. Unlinked brand mentions: ask sites that already mention you to add the link.\n6. Never buy link packages or use link farms — Google treats that as link spam and can drop your rankings.' },
  { keys: ['technical', 'core web vitals', 'speed', 'sitemap', 'robots', 'canonical', 'crawl', 'index', 'mobile', 'https', 'redirect'], specialist: 'Technical SEO Specialist', lesson: { id: 'm2l6', title: 'HTTPS, Redirects & Audits', module: 'Technical SEO' }, task: 'Open Google Search Console → Pages and write down any error it shows for your site.', short: 'Technical SEO: clean structure, valid sitemap, correct robots.txt, canonical tags, fast loading (LCP, INP, CLS), mobile-friendly pages and HTTPS. Check Search Console weekly.', ur: '', answer: 'Technical SEO checklist: clean site structure, valid XML sitemap, correct robots.txt, canonical tags, fast loading (Core Web Vitals: LCP, INP, CLS), mobile-friendly pages, HTTPS, and working redirects. Check Search Console > Pages and Core Web Vitals weekly for errors.', detail: 'Run a technical check in this order:\n1. Is the site indexed? Search "site:yourdomain.com" and check Search Console → Pages.\n2. Sitemap: valid XML, submitted in Search Console, only live 200 pages inside.\n3. Robots.txt: not blocking important pages or CSS/JS.\n4. Canonicals: every page self-references, no duplicates.\n5. Speed: LCP under 2.5s, INP under 200ms, CLS under 0.1 — measure with PageSpeed Insights.\n6. Mobile: viewport set, tap targets big enough, no horizontal scroll.\n7. HTTPS everywhere, no mixed content, redirects 301 (not chains).' },
  { keys: ['title', 'meta description', 'on-page', 'onpage', 'heading', 'h1', 'alt text', 'image seo'], specialist: 'Content SEO Specialist', lesson: { id: 'm3l1', title: 'Title Tags', module: 'On-Page SEO' }, task: 'Check one page: is its title 50–60 characters, does it have exactly one H1, and does every image have alt text?', short: 'On-page SEO: one H1 per page, title ~50–60 characters, a meta description that earns the click, clear H2/H3 outline, internal links and descriptive alt text — write for people first.', ur: '', answer: 'On-page SEO: one H1 per page, title ~50–60 characters with the main topic, a meta description that earns the click, H2/H3 headings as a clear outline, internal links to related pages, descriptive alt text on images, and the keyword used naturally — write for people first.', detail: 'Optimise one page, step by step:\n1. Title: 50–60 characters, main keyword near the front, a reason to click.\n2. Meta description: 150–160 characters, the page promise + a call to action.\n3. Exactly one H1 that matches the title promise.\n4. H2/H3 as a real outline — a reader should get the page from the headings alone.\n5. Keyword in the first paragraph, naturally, plus related terms — never stuffed.\n6. Internal links to 2–3 related pages with descriptive anchor text.\n7. Images: descriptive file names, alt text that describes the image, compressed size.' },
  { keys: ['schema', 'structured data', 'json-ld', 'json ld'], specialist: 'Technical SEO Specialist', lesson: { id: 'm6l5', title: 'Schema Markup for Answers', module: 'AEO — Answer Engine Optimization' }, task: 'Paste one page URL into Google Rich Results Test and note which rich results it qualifies for.', short: 'Schema markup (JSON-LD) tells search engines what your content means — Article, FAQ, HowTo, Product, LocalBusiness — and can unlock rich results like FAQ dropdowns.', ur: 'Schema markup (JSON-LD) Google ko batata hai ke aapka content kis baare mein hai — Article, FAQ, HowTo — is se rich results mil sakte hain.', answer: 'Schema markup (structured data, JSON-LD) tells search engines what your content means: Article, FAQ, HowTo, Product, LocalBusiness, etc. It can unlock rich results like FAQ dropdowns and star ratings. Test your markup with Google Rich Results Test.', detail: 'Add schema without breaking anything:\n1. Match the schema to the visible content — never mark up content that is not on the page.\n2. Start with the easy wins: Article for blog posts, FAQPage for Q&A, BreadcrumbList for navigation.\n3. Local business? Add LocalBusiness with name, address, phone and hours.\n4. Product pages: Product with price, availability and reviews — only real reviews.\n5. Validate with Google Rich Results Test and fix every error it reports.\n6. Keep it in JSON-LD in the page head; it is the format Google recommends.' },
  { keys: ['local seo', 'google business', 'lahore', 'gmb', 'near me'], specialist: 'SEO Specialist', lesson: { id: 'm4l4', title: 'Brand Mentions', module: 'Off-Page SEO' }, task: 'Search "[your service] in Lahore" on Google and note the top 3 businesses — what do their profiles have that yours does not?', short: 'Local SEO: complete your Google Business Profile, keep name/address/phone identical everywhere, collect reviews and reply to them, and use local keywords like "SEO services in Lahore".', ur: 'Local SEO ka matlab hai Google Maps aur "near me" searches mein upar aana — Google Business Profile complete karo, reviews lo aur unka jawab do.', answer: 'Local SEO: claim and complete your Google Business Profile (name, address, phone, hours, photos, categories), get reviews and reply to them, use local keywords ("SEO services in Lahore"), keep NAP (name/address/phone) consistent everywhere, and add LocalBusiness schema to your site.', detail: 'Rank locally, step by step:\n1. Google Business Profile: 100% complete — correct category, services, hours, photos, weekly posts.\n2. NAP identical everywhere: website, profile, Facebook, directories — one spelling, one phone format.\n3. Reviews: ask happy customers right after service, reply to every review within 24 hours, never buy fake reviews.\n4. Local keywords in title and H1: "service + city", and one location page per city you serve.\n5. Local citations and links: local directories, local blogs and news sites.\n6. Track it: Search Console queries with the city name, and Maps views in your Business Profile.' },
  { keys: ['search console', 'analytics', 'ga4', 'gsc'], specialist: 'Website Audit Specialist', lesson: { id: 'm7l1', title: 'Google Search Console', module: 'Practical AI SEO Tools' }, task: 'Open Search Console → Performance and find one keyword you rank 5–20 for — that page is your fastest win.', short: 'Search Console (free) shows which queries bring clicks, which pages are indexed, and errors — check it weekly. GA4 shows what visitors do after they arrive.', ur: '', answer: 'Google Search Console (free) shows which queries bring clicks, which pages are indexed, and errors — check it weekly. GA4 shows what visitors do after they arrive (pages, time, conversions). Connect both, and review the Queries report to find keywords you rank 5–20 for — improving those pages is the fastest win.', detail: 'Use Search Console every week:\n1. Performance → Queries: sort by impressions, find keywords at positions 5–20.\n2. Improve those pages: better title, direct answer first, more depth, internal links.\n3. Pages: fix "not indexed" errors — check whether the page should be indexed at all.\n4. Core Web Vitals: fix the worst URLs first (mobile).\n5. Links: see who links to you and which of your pages get the most internal links.\n6. GA4: check which landing pages actually convert, not just which get traffic.' },
  { keys: ['content', 'blog', 'write', 'article'], specialist: 'Content SEO Specialist', lesson: { id: 'm3l6', title: 'Content Optimisation & Keyword Placement', module: 'On-Page SEO' }, task: 'Take one page and rewrite its first paragraph so it answers the search question directly in 2 sentences.', short: 'SEO content that ranks: pick one search intent, answer it fully in the first paragraph, use headings, lists and examples, add original data, and update the page when facts change.', ur: '', answer: 'SEO content that ranks: pick one search intent, answer it fully and directly in the first paragraph, use headings, lists and examples, add original data or screenshots, link to related pages, and update the page when facts change. Aim to be the most helpful result, not the longest.', detail: 'Write content that ranks and gets cited:\n1. One intent per page — check the top 3 results to see what format wins.\n2. First paragraph: the direct answer, in plain words, no throat-clearing.\n3. Structure: headings as an outline, short paragraphs, lists, tables, examples.\n4. Add something original: your own data, screenshots, a template, a worked example.\n5. Internal links to related pages; external links to real sources for facts.\n6. Update the page when facts change and note the update date — freshness matters.' },
  { keys: ['roadmap', 'learn', 'beginner', 'plan', 'strategy', 'how to start', 'study plan', 'where to start'], specialist: 'SEO Strategy Specialist', lesson: { id: 'm1l1', title: 'What is SEO?', module: 'SEO Fundamentals' }, task: 'Do lesson 1 of SEO Fundamentals today, then take its quiz.', short: 'Beginner roadmap: Week 1 SEO Fundamentals, Week 2 On-Page, Week 3 Technical + Search Console, Week 4 Off-Page, Week 5 GEO, Week 6 AEO, Week 7 a real audit project.', ur: 'Seekhne ka plan: pehla hafta SEO Fundamentals, doosra On-Page, teesra Technical SEO + Search Console, chautha Off-Page, phir GEO aur AEO.', answer: 'A beginner roadmap: Week 1 — SEO Fundamentals (how search works, intent, keywords). Week 2 — On-Page SEO. Week 3 — Technical SEO + Search Console. Week 4 — Off-Page SEO. Week 5 — GEO. Week 6 — AEO. Week 7 — Tools + a real project (audit a real site and fix 10 issues). Use the Learn tab in order and take each module quiz.', detail: 'Your 7-week plan, with a weekly goal:\nWeek 1 — SEO Fundamentals: how search works, intent, keyword basics. Quiz 1.\nWeek 2 — On-Page SEO: titles, meta, headings, internal links. Optimise one real page.\nWeek 3 — Technical SEO + Search Console: sitemap, robots, speed, Core Web Vitals.\nWeek 4 — Off-Page SEO: backlinks, outreach, brand mentions.\nWeek 5 — GEO: make content AI-citable.\nWeek 6 — AEO: featured snippets, FAQ, voice search.\nWeek 7 — Real project: audit a real site end-to-end and fix 10 issues, then take the mock exam.' },
];
const ROMAN_WORDS = /\b(kesy|kaise|kese|kaisay|batao|batayen|samjhao|mujhe|meri|chahiye|karo|karna|liye|hota|hotay|kya hai)\b/i;
const FOLLOW_UP = /\b(again|simpler|aur batao|and what about|is ke baare|uske baare|explain that|dobara|aasaan)\b/i;
const DETAIL_RE = /detail|step by step|steps|tafseel|mukammal|complete guide|poora|explain in detail|in detail/i;
const SHORT_RE = /^(what is|kya hai|define)\b/i;
const VAGUE_RE = /^(how do i check it|check it|what about it|aur|and|ye kya|what\??|ok|acha|hmm)$/i;
function routeTutor(message) {
  const m = (message || '').toLowerCase();
  let best = null, bestScore = 0;
  for (const e of KB2) {
    let s = 0;
    for (const k of e.keys) if (m.includes(k)) s += k.length > 6 ? 2 : 1;
    if (s > bestScore) { bestScore = s; best = e; }
  }
  return { entry: best, score: bestScore };
}
function tutorSources(entry) {
  const out = [{ type: 'verified', text: 'SearchGuru AI knowledge base — SEO / GEO / AEO guidelines taught in the lessons.' }];
  if (entry) out.unshift({ type: 'lesson', text: entry.lesson.module + ' — ' + entry.lesson.title });
  out.push({ type: 'suggestion', text: 'Tutor suggestion — test it on your own site and check the result in Search Console before treating it as a rule.' });
  return out;
}
function tutorNextStep(entry) {
  const e = entry || KB2[0];
  return { lessonId: e.lesson.id, lessonTitle: e.lesson.title, moduleTitle: e.lesson.module, task: e.task };
}
async function gptReply(message) {
  if (!OPENAI_API_KEY) return null;
  try {
    const r = await fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + OPENAI_API_KEY }, body: JSON.stringify({ model: OPENAI_MODEL, messages: [{ role: 'system', content: 'You are SearchGuru AI, an expert SEO, GEO and AEO teacher. Explain simply, give practical examples and steps. Keep answers focused and accurate.' }, { role: 'user', content: message }], max_tokens: 800 }) });
    const j = await r.json(); return j.choices && j.choices[0] ? j.choices[0].message.content : null;
  } catch { return null; }
}
app.post('/api/tutor', requireAuth, async (req, res) => {
  const { message, mode, language, history } = req.body || {};
  if (!message || !String(message).trim()) return res.status(400).json({ error: 'Message required' });
  const msg = String(message).trim();
  const roman = ROMAN_WORDS.test(msg);
  // Follow-up with no topic of its own ("explain that again", "aur batao"):
  // answer the last question the learner asked, using the sent history.
  let effective = msg;
  if (FOLLOW_UP.test(msg) && Array.isArray(history)) {
    const lastUser = [...history].reverse().find(h => h && h.role === 'user' && h.text && !FOLLOW_UP.test(h.text));
    if (lastUser) effective = String(lastUser.text);
  }
  let { entry } = routeTutor(effective);
  // Genuinely vague question with no topic at all: ask ONE clarifying
  // question with 3 quick options instead of guessing wrong.
  if (!entry && (VAGUE_RE.test(msg.trim()) || msg.trim().split(/\s+/).length <= 2)) {
    return res.json({ reply: 'What do you want to check?', source: 'knowledge-base', specialist: 'SEO Specialist', needsClarification: true, options: ['Keyword rankings', 'Google indexing', 'Backlinks'], sources: [{ type: 'verified', text: 'Your question needs one detail before I can answer it correctly.' }], nextStep: null });
  }
  if (!entry) entry = KB2[0];
  const isDetail = mode === 'Deep dive' || DETAIL_RE.test(msg) || msg.length > 140;
  const isShort = mode === 'Explain simply' || (!isDetail && (SHORT_RE.test(msg.trim()) || /short (mein|ma)|mukhtasar/i.test(msg)));
  const lang = language === 'Roman Urdu' || (language !== 'English' && roman) ? 'roman-urdu' : 'en';
  // GPT path: same specialist routing + next step, smarter generative answer.
  if (OPENAI_API_KEY) {
    const sys = 'You are SearchGuru AI, an expert SEO, GEO and AEO teacher, answering as the ' + entry.specialist + '. Explain simply, give practical examples and steps. Keep answers focused and accurate. Answer in ' + (lang === 'roman-urdu' ? 'Roman Urdu (Urdu written in Latin letters)' : 'English') + '. Match the depth to the question: ' + (isDetail ? 'give a full structured answer with steps and an example.' : isShort ? 'give a short direct answer in a few lines with one example.' : 'give a direct answer first, then the essential steps.') + ' End with one follow-up question. Distinguish verified facts from your suggestions.';
    try {
      const hist = Array.isArray(history) ? history.slice(-6).map(h => ({ role: h.role === 'user' ? 'user' : 'assistant', content: String(h.text || '').slice(0, 1000) })) : [];
      const r = await fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + OPENAI_API_KEY }, body: JSON.stringify({ model: OPENAI_MODEL, messages: [{ role: 'system', content: sys }, ...hist, { role: 'user', content: msg }], max_tokens: 900 }) });
      const j = await r.json();
      const reply = j.choices && j.choices[0] ? j.choices[0].message.content : null;
      if (reply) return res.json({ reply, source: 'gpt', specialist: entry.specialist, sources: [{ type: 'lesson', text: entry.lesson.module + ' — ' + entry.lesson.title }, { type: 'suggestion', text: 'Generated by ' + OPENAI_MODEL + ' — cross-check it against the lesson before applying.' }], nextStep: tutorNextStep(entry) });
    } catch { /* fall through to the knowledge base */ }
  }
  // Knowledge-base path (no key set, or GPT failed): right-sized answer.
  let reply;
  if (isDetail) reply = entry.answer + (entry.detail ? '\n\n' + entry.detail : '\n\nTry it today: ' + entry.task);
  else if (isShort) reply = entry.short || entry.answer;
  else reply = entry.answer;
  if (lang === 'roman-urdu' && entry.ur) reply = entry.ur + (isShort ? '' : '\n\n' + reply);
  if (mode === 'Exam coach') reply += '\n\nQuick check for you: can you explain "' + entry.lesson.title + '" in your own words?';
  else reply += '\n\nWant me to go deeper on this, or try a related topic?';
  res.json({ reply, source: 'knowledge-base', specialist: entry.specialist, sources: tutorSources(entry), nextStep: tutorNextStep(entry) });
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
app.get('/api/daily', requireAuth, (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const ov = db.dailyOverrides.find(d => d.date === today);
  if (ov) return res.json({ date: today, challenge: ov });
  const day = Math.floor(new Date(today + 'T00:00:00Z').getTime() / 864e5);
  const c = DAILY[day % DAILY.length];
  res.json({ date: today, challenge: { q: c.q, options: c.options, answer: c.answer, task: c.task, points: db.settings.dailyPoints || 20 } });
});
app.get('/api/projects', requireAuth, (req, res) => res.json({ projects: [
  { id: 'bakery', title: 'Rank a local bakery in Lahore in 30 days', weeks: ['Week 1: Keyword research + Google Business Profile setup', 'Week 2: On-page SEO for menu and location pages', 'Week 3: Local content + reviews drive', 'Week 4: Measure in Search Console and fix what did not move'] },
  { id: 'blog', title: 'Grow a new blog from 0 to 1,000 visits', weeks: ['Week 1: Pick a niche and 10 keywords', 'Week 2: Publish 4 optimised posts', 'Week 3: Internal linking + technical fixes', 'Week 4: Outreach for 3 backlinks'] },
  { id: 'shop', title: 'SEO audit for a small online shop', weeks: ['Week 1: Full technical audit', 'Week 2: Fix titles, meta and images', 'Week 3: Product schema + speed', 'Week 4: Report with before/after metrics'] },
] }));
function stripTags(s) { return s.replace(/<[^>]+>/g, ' '); }
app.post('/api/analyze', requireAuth, async (req, res) => {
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
app.post('/api/competitor', requireAuth, async (req, res) => {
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
app.post('/api/keywords', requireAuth, async (req, res) => {
  const { topic } = req.body || {};
  if (!topic) return res.status(400).json({ error: 'Topic required' });
  const t = String(topic).trim();
  const ideas = ['what is ' + t, 'how to ' + t, t + ' for beginners', 'best ' + t + ' tools', t + ' examples', t + ' vs alternatives', t + ' checklist', t + ' in Lahore', t + ' pricing', t + ' tutorial'];
  const gpt = await gptReply('Give 10 keyword ideas for the topic "' + t + '" with search intent and estimated difficulty (Low/Medium/High). Return a simple list.');
  res.json({ topic: t, ideas: ideas.map((k, i) => ({ keyword: k, intent: i % 3 === 0 ? 'Informational' : i % 3 === 1 ? 'Commercial' : 'Transactional', difficulty: ['Low', 'Medium', 'High'][i % 3] + ' (estimate)', note: 'Difficulty is an estimate, not measured search volume.' })), gptNotes: gpt || null });
});
app.post('/api/content', requireAuth, async (req, res) => {
  const { topic, type } = req.body || {};
  if (!topic) return res.status(400).json({ error: 'Topic required' });
  const t = String(topic).trim();
  const gpt = await gptReply('Write SEO content help for "' + t + '" (' + (type || 'outline') + '): title, meta description, and a blog outline with FAQ and schema suggestions. Keep it practical.');
  res.json({ topic: t, title: t + ' — Complete Guide (2026)', meta: 'Learn ' + t + ' step by step: what it is, how it works, and how to do it right. Practical examples included.', outline: ['What is ' + t + '? (direct answer first)', 'Why ' + t + ' matters', 'How to do ' + t + ' — step by step', 'Common mistakes to avoid', 'FAQ: ' + t, 'Next steps'], faq: ['What is ' + t + '?', 'How long does ' + t + ' take?', 'Is ' + t + ' worth it?'], schema: 'Add FAQPage and Article JSON-LD schema.', gptDraft: gpt || null });
});
app.get('/api/exam', requireAuth, (req, res) => {
  const all = modules.flatMap(m => m.quiz.map(q => ({ ...q, module: m.title })));
  const picked = [...all].sort(() => 0.5 - Math.random()).slice(0, 15);
  res.json({ minutes: db.settings.examMinutes || 20, passMark: db.settings.examPassMark || 70, questions: picked.map(q => ({ q: q.q, options: q.options, module: q.module })) });
  // answers are checked server-side on submit using the stored bank order — see /api/exam/submit
});
app.post('/api/exam/submit', requireAuth, (req, res) => {
  const { answers, questions } = req.body || {};
  // questions sent back by the client contain only q/options; match by question text
  const all = modules.flatMap(m => m.quiz);
  let score = 0; const total = (questions || []).length;
  (questions || []).forEach((qq, i) => { const bank = all.find(b => b.q === qq.q); if (bank && answers && answers[i] === bank.answer) score++; });
  const pct = total ? Math.round(score / total * 100) : 0;
  const passed = pct >= (db.settings.examPassMark || 70);
  const attempt = { id: 'e' + Date.now(), userId: req.user.id, type: 'exam', score, total, pct, passed, at: new Date().toISOString() };
  db.quizAttempts.push(attempt);
  if (passed) db.certificates.push({ id: 'c' + Date.now(), userId: req.user.id, moduleId: 'mock-exam', title: 'SearchGuru AI Mock SEO Exam', at: new Date().toISOString() });
  saveDb(db);
  res.json({ score, total, pct, passed, certificate: passed });
});
app.get('/api/notes', requireAuth, (req, res) => res.json({ notes: db.notes.filter(n => n.userId === req.user.id) }));
app.post('/api/notes', requireAuth, (req, res) => { const n = { id: 'n' + Date.now(), userId: req.user.id, text: String(req.body.text || '').slice(0, 5000), at: new Date().toISOString() }; db.notes.push(n); saveDb(db); res.json({ note: n }); });
app.delete('/api/notes/:id', requireAuth, (req, res) => { db.notes = db.notes.filter(n => !(n.id === req.params.id && n.userId === req.user.id)); saveDb(db); res.json({ ok: true }); });
app.get('/api/leaderboard', requireAuth, (req, res) => {
  const pts = {};
  db.quizAttempts.forEach(a => { pts[a.userId] = (pts[a.userId] || 0) + (a.score || 0); });
  db.progress.forEach(p => { pts[p.userId] = (pts[p.userId] || 0) + 5; });
  const rows = Object.entries(pts).map(([uid, points]) => { const u = db.users.find(x => x.id === uid); return { name: u ? u.name : 'Learner', points }; }).sort((a, b) => b.points - a.points);
  res.json({ leaderboard: rows, note: 'Points come from real quiz and lesson activity in this database. No invented rival learners are shown.' });
});

// ---------- page / GEO / AEO tools (Stage 1) ----------
// Every tool fetches the real page server-side and reports only measured
// values. Anything that cannot be measured is labelled as such —
// nothing is invented. SERP analysis is deliberately NOT included: there
// is no honest free data source for rankings, so it is left out.
const STOPWORDS = new Set('the,a,an,and,or,of,to,in,on,for,with,is,are,was,were,be,been,by,at,from,as,it,its,this,that,these,those,you,your,we,our,they,their,he,she,not,no,do,does,did,can,could,will,would,should,have,has,had,all,more,most,other,into,over,under,about,after,before,when,where,who,what,how,why,which,there,here,if,then,than,so,such,only,also,very,just,like'.split(','));
async function fetchPage(url, timeoutMs = 15000) {
  const started = Date.now();
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'SearchGuruAI/1.0' }, signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
    const ttfbMs = Date.now() - started; // time until response headers arrived (approx. TTFB)
    const html = await r.text();
    return { ok: r.ok, status: r.status, html, finalUrl: r.url || url, ttfbMs, fetchMs: Date.now() - started, sizeKb: Math.round(Buffer.byteLength(html) / 102.4) / 10 };
  } catch (e) { return { ok: false, status: 0, html: '', finalUrl: url, ttfbMs: 0, fetchMs: Date.now() - started, sizeKb: 0, error: String((e && e.message) || e) }; }
}
function visibleText(html) {
  return stripTags(html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')).replace(/\s+/g, ' ').trim();
}
function parsePage(html, baseUrl) {
  const pick = re => { const m = html.match(re); return m ? m[1].trim() : ''; };
  const title = pick(/<title[^>]*>([^<]*)<\/title>/i);
  const meta = pick(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']*)["']/i) || pick(/<meta[^>]*content=["']([^"']*)["'][^>]*name=["']description["']/i);
  const h1Texts = [...html.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)].map(m => stripTags(m[1]).trim()).filter(Boolean);
  const h2Texts = [...html.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/gi)].map(m => stripTags(m[1]).trim()).filter(Boolean);
  const h3Count = (html.match(/<h3[^>]*>/gi) || []).length;
  const imgs = [...html.matchAll(/<img[^>]*>/gi)].map(m => m[0]);
  const links = [];
  for (const m of html.matchAll(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = m[1].trim();
    if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:')) continue;
    let abs = href, internal = false;
    try { const u = new URL(href, baseUrl); abs = u.href; internal = u.hostname === new URL(baseUrl).hostname; } catch { continue; }
    links.push({ href: abs, text: stripTags(m[2]).trim().slice(0, 60), internal });
  }
  const schemas = [];
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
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
    h1: h1Texts, h2: h2Texts, h3Count,
    imgCount: imgs.length, imgNoAlt: imgs.filter(i => !/alt\s*=/i.test(i)).length,
    links, internalLinks: links.filter(l => l.internal).length, externalLinks: links.filter(l => !l.internal).length,
    canonical: pick(/<link[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["']/i) || pick(/<link[^>]*href=["']([^"']+)["'][^>]*rel=["']canonical["']/i),
    hasViewport: /name=["']viewport["']/i.test(html),
    robotsMeta: pick(/<meta[^>]*name=["']robots["'][^>]*content=["']([^"']*)["']/i),
    lang: pick(/<html[^>]*lang=["']([^"']+)["']/i),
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
  return res.json(Object.assign({ ok: true, tool, url, results, summary }, extra || {}));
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
    R.push(finding(pg.h1.length === 1 ? 'good' : 'critical', 'H1 heading', pg.h1.length === 1 ? 'Exactly one H1: "' + pg.h1[0] + '"' : pg.h1.length + ' H1 tags found' + (pg.h1.length ? ': ' + pg.h1.map(h => '"' + h + '"').join(', ') : '.'), pg.h1.length === 1 ? 'No action needed.' : 'Use exactly one H1 per page, stating the page topic.'));
    R.push(finding(pg.h2.length >= 1 ? 'good' : 'warning', 'H2 headings', pg.h2.length + ' H2 headings: ' + (pg.h2.slice(0, 5).join(' | ') || '(none)'), pg.h2.length >= 1 ? 'Headings outline the page well.' : 'Break the content into sections with descriptive H2 headings.'));
    R.push(finding(pg.h3Count >= 0 ? 'info' : 'info', 'H3 headings', pg.h3Count + ' H3 headings.', 'Use H3s only under a matching H2 — do not skip heading levels (H1 → H3).'));
    const empty = [...pg.h1, ...pg.h2].filter(h => !h.trim()).length;
    if (empty) R.push(finding('warning', 'Empty headings', empty + ' heading tag(s) with no text.', 'Remove empty heading tags or fill them with real text.'));
    return toolReply(res, tool, p.finalUrl, R, pg.h1.length + ' H1 · ' + pg.h2.length + ' H2 · ' + pg.h3Count + ' H3.', { measured: { h1: pg.h1, h2: pg.h2, h3Count: pg.h3Count } });
  }
  if (tool === 'broken-links') {
    const unique = [...new Map(pg.links.map(l => [l.href, l])).values()];
    const toCheck = unique.slice(0, 20);
    const checked = await Promise.all(toCheck.map(async l => {
      try {
        let r = await fetch(l.href, { method: 'HEAD', headers: { 'User-Agent': 'SearchGuruAI/1.0' }, signal: AbortSignal.timeout(6000), redirect: 'follow' });
        if (r.status === 405 || r.status === 403) r = await fetch(l.href, { headers: { 'User-Agent': 'SearchGuruAI/1.0' }, signal: AbortSignal.timeout(6000), redirect: 'follow' });
        return { url: l.href, text: l.text, internal: l.internal, status: r.status, ok: r.ok };
      } catch (e) { return { url: l.href, text: l.text, internal: l.internal, status: 0, ok: false, error: String((e && e.message) || e) }; }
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
