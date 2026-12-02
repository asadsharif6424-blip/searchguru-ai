# SearchGuru AI — SEO, GEO & AEO Learning Chatbot (Standalone)

A standalone, deployable version of SearchGuru AI for Hostinger.
Light theme: white background, emerald green + gold. Left sidebar tabs:
Home, Learn, Tutor, Practice, Tools, Notes (plus Admin, owner only, after
an Admin login — see "Admin login" below).

## Stage 1 — SaaS dashboard, specialist tutor, new tools (2026-12-01)

- **New sidebar:** Dashboard, AI Tutor, Learning Paths, Practice Lab, SEO Tools, GEO Tools, AEO Tools, My Projects, Notes, Achievements, Settings — plus a **light/dark theme toggle** (light white + emerald + gold stays the default).
- **AI Tutor:** one tutor with **8 specialists** (SEO, Technical SEO, Keyword Research, Content SEO, GEO, AEO, Website Audit, SEO Strategy) — the reply names the specialist and lists sources (verified / lesson / suggestion). Answers are right-sized (short for simple questions, full only for hard ones), handle typos and Roman Urdu, and end with a next step: a real lesson + one task under 15 minutes. Vague questions get one clarifying question with 3 quick options. Chat history, new/delete chat, copy and regenerate are in the browser (localStorage). Works from the knowledge base by default; live GPT only if `OPENAI_API_KEY` is set.
- **New tools (all real measured analysis, nothing invented):** Meta Tag Analyzer, Keyword Density Checker, Heading Analyzer, Broken Link Checker, Sitemap Analyzer, Robots.txt Analyzer, Schema Markup Validator, Canonical URL Checker, Internal Link Analyzer, Content Optimizer, Page Speed Analysis (server fetch timing — explicitly NOT Core Web Vitals); GEO tools: Brand Mention Analysis, Entity Optimization, Citation Analysis, AI Search Content Recommendations; AEO tools: Question-Based Keyword Research (no invented volumes), Answer Optimization Checker, FAQ Analysis, Structured Data Recommendations, Featured Snippet Analysis. Every tool result shows severity, explanation and a fix, and can be downloaded as JSON or printed.
- **Security:** 60 requests/minute per IP on `/api/*` (429 when exceeded), `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy` headers.
- **Not included (honest limits):** SERP analysis — no honest free data source, so it is left out rather than faked. True token streaming for tutor replies. Email verification / password reset (needs an email service).

## What is inside

- **3 levels / 37 courses / 203 lessons** — Beginner, Intermediate and Advanced
  paths covering SEO, GEO, AEO and AI SEO tools — every lesson has learning
  objectives, explanation, examples, a step-by-step tutorial, tools, common
  mistakes, an exercise, a 3-question quiz, a summary and further learning.
- **Quizzes** — 3 questions per lesson (pass 3/3 to complete the lesson) and an
  8-question assessment per course (70% pass). Certificates when a course's
  lessons are done and its assessment is passed.
- **AI Tutor** — answers SEO/GEO/AEO questions in English, Urdu or Roman Urdu.
  Works from a built-in knowledge base by default (fallback mode).
  If `OPENAI_API_KEY` is set, the tutor uses live GPT (`gpt-4o-mini` by default).
  No key is ever hard-coded; add it only as an environment variable.
- **Practice** — Mock SEO exam (20 questions, 20-minute timer, certificate at 70%+),
  flashcards, certificates list.
- **Tools (10, each opens in a full page)** — Daily SEO Challenge, Website Audit
  (real server-side fetch: title, meta, headings, alt text, links, viewport,
  canonical, structured data, content depth — and it says so, with no invented
  numbers, if a site cannot be fetched), Keyword Research, Content Writer,
  Mock Exam, Real Projects (incl. "Rank a local bakery in Lahore in 30 days"),
  Competitor Checker (on-page signals only — backlink counts are NOT invented),
  Local SEO Pack, Leaderboard (real points only), Weekly Learning Plan.
- **Notes** — save and delete personal notes/bookmarks.
- **Login / Signup — OPTIONAL, no menu on the auth page** — the first screen is
  only the SearchGuru AI login/signup form (plus "Continue as guest"). The main
  menu (Home, Learn, Tutor, Practice, Tools, Notes sidebar) is REMOVED from
  the login/signup page and appears only AFTER the user logs in, signs up, or
  taps "Continue as guest". Guest progress is saved in the browser
  (localStorage). Login/signup is only for saving progress to an account
  across devices. Auth forms show exact errors (duplicate email, wrong
  password, weak password, network error) and never block the page if the
  auth API is slow/down — the app falls back to guest mode. Accounts are
  stored in the database, passwords only as salted scrypt hashes, 30-day
  sessions. Logging out returns to the clean login/signup page with no menu.
- **Admin (owner only, username + password)** — Users / registered accounts,
  Certificates, Daily challenge override, Content approvals (custom lessons
  saved as pending), Control center (rename app, tagline, pass marks),
  Security & data (change the Admin ID and password), Data manager (JSON
  backup, GPT connection test), Lock. There is NO Admin button anywhere in
  the app — the owner opens the hidden login page directly at
  `/admin-login` (see "Admin login" below). The old Admin PIN no longer
  works anywhere.

## Stack

Node.js + Express only (one dependency). Data in `data/db.json` (file-based,
no database server needed). No build step.

## Run locally

```bash
cd searchguru-hostinger
npm install
cp .env.example .env   # edit SESSION_SECRET, optionally OPENAI_API_KEY
npm start
# open http://localhost:3000
```

## Admin login (owner only)

- There is **no Admin button anywhere** in the app — not in the header, not
  on the login/signup page, not in the sidebar. Visitors cannot see or reach
  Admin from the app at all.
- The owner logs in by opening the hidden page directly:
  **https://searchguru.digitalpirmahal.com/admin-login**
  (locally: http://localhost:3000/admin-login) and entering the **Admin ID
  name + password**. The password is never written in this repo.
- There is **no built-in Admin login in the code any more** (the old
  hardcoded default was removed 2026-12-02). Admin unlocks ONLY from the
  Hostinger env vars below, or from a password the owner changed in
  Admin → Security & data (stored in `data/db.json` settings — wiped on
  every redeploy, so the env vars are the durable login).
- Admin ID: `asadsg-admin`. The owner was given the password
  separately (it is NOT in this file, in `.env.example`, or in the code).
- After 5 wrong tries, Admin login pauses for 5 minutes. A successful
  login lasts up to 12 hours on that device.
- **Change it:** once logged in, go to Admin → Security & data → enter the
  current password, then set a new Admin ID and/or password. It is stored
  server-side in `data/db.json` settings as a fresh scrypt salted hash.
  To make a new password survive redeploys, generate its hash with
  `node scripts/generate-admin-hash.js "NewPassword"` and set the two
  env vars below in Hostinger instead.
- **Required env vars (Hostinger → Environment variables):**
  `ADMIN_USERNAME` and `ADMIN_PASSWORD_HASH` (format `salt:hexhash`).
  If they are set, they are the Admin login; changing credentials in the
  Admin panel will be refused with a message to change the env vars
  instead. If they are NOT set and no changed password exists in
  `data/db.json`, Admin login fails.
- The old Admin PIN is dead — no endpoint accepts a PIN, and the
  `ADMIN_PIN` env var was removed from Hostinger on 2026-12-02.

## Hostinger deployment (searchguru.digitalpirmahal.com)

The subdomain **searchguru.digitalpirmahal.com** is already created in Hostinger.

1. **Push this folder to GitHub** (public repo, e.g. `searchguru-ai`):
   ```bash
   git init && git add . && git commit -m "SearchGuru AI — standalone"
   git remote add origin https://github.com/asadsharif6424-blip/searchguru-ai.git
   git push -u origin main
   ```
   Do NOT commit `.env` or `data/db.json` (both are in `.gitignore`).
2. In Hostinger hPanel → Websites → the `searchguru.digitalpirmahal.com` site
   → **Web App** → **Public repository URL** → paste the GitHub repo URL.
3. Hostinger will ask for the app settings (they appear after the repo URL):
   - **Node.js version: 18 or higher** (20 recommended; tested on Node 24)
   - **Start command: `npm start`** (runs `node server.js`)
   - **Install command: `npm install`** (if asked)
   - **Port:** leave Hostinger's default — the app reads `process.env.PORT`
   - **Root / entry file:** `server.js` (project root)
4. **Environment variables** (Hostinger → Advanced → Environment variables):
   - `SESSION_SECRET` — a long random string
   - `OPENAI_API_KEY` — optional, only if you want live GPT tutor replies
   - `OPENAI_MODEL` — optional, default `gpt-4o-mini`
   - `ADMIN_USERNAME` / `ADMIN_PASSWORD_HASH` — optional overrides for the
     Admin login (see "Admin login" above). If not set, the built-in Admin
     credentials are used. **Do NOT set `ADMIN_PIN`** — it is ignored now;
     remove it if it is still there from the old deployment.
5. Deploy. Open https://searchguru.digitalpirmahal.com — the login/signup page
   opens first, with NO menu. Log in, sign up, or tap "Continue as guest"
   (guest mode, no login needed) and the menu then appears. Log in / sign up
   only if you want progress saved to an account. Admin login is only via
   the hidden `/admin-login` page (see "Admin login" above).

## MySQL option (optional)

This build uses `data/db.json` by design, so it works on any Hostinger Node
plan without a database. If you later want MySQL (available on the Unlimited
plan): create a database in hPanel → Databases, set `DATABASE_URL` in the
environment, and migrate the tables (`users`, `sessions`, `progress`,
`quiz_attempts`, `notes`, `certificates`, `custom_lessons`, `daily_overrides`,
`settings`) to match the JSON shapes in `server.js` — the API layer is the
only place that would need changing.

## Honest limits vs the Muse version

- Tutor GPT runs only with your own OpenAI key; without it, the knowledge
  base answers (accurate, but not generative).
- The Website Audit reports measured fetch time, not a PageSpeed/Lighthouse score.
- Keyword difficulty is an estimate, not measured search volume.
- The Leaderboard shows only real learners in this database — no invented rivals.
- The Weekly Plan is emailed via the learner's own mail app (mailto link);
  there is no mail server in this build.
- User data lives in `data/db.json` on the server — back it up from Admin
  (Data manager → Download full JSON backup) before redeploys.
