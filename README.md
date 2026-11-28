# SearchGuru AI — SEO, GEO & AEO Learning Chatbot (Standalone)

A standalone, deployable version of SearchGuru AI for Hostinger.
Light theme: white background, emerald green + gold. Left sidebar tabs:
Home, Learn, Tutor, Practice, Tools, Notes, Admin (PIN-gated, owner only).

## What is inside

- **7 modules / 42 lessons** — SEO Fundamentals, Technical SEO, On-Page SEO,
  Off-Page SEO, GEO, AEO, Practical AI SEO Tools — with real lesson content,
  key points and assignments.
- **Quizzes** — 5 questions per module with explanations, pass mark configurable
  (default 70%). Certificates when a module's lessons are done and its quiz is passed.
- **AI Tutor** — answers SEO/GEO/AEO questions in English, Urdu or Roman Urdu.
  Works from a built-in knowledge base by default (fallback mode).
  If `OPENAI_API_KEY` is set, the tutor uses live GPT (`gpt-4o-mini` by default).
  No key is ever hard-coded; add it only as an environment variable.
- **Practice** — Mock SEO exam (15 questions, 20-minute timer, certificate at 70%+),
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
- **Admin (PIN-gated)** — Users / registered accounts, Certificates, Daily
  challenge override, Content approvals (custom lessons saved as pending),
  Control center (rename app, tagline, pass marks), Data manager (JSON backup,
  GPT connection test), Lock.

## Stack

Node.js + Express only (one dependency). Data in `data/db.json` (file-based,
no database server needed). No build step.

## Run locally

```bash
cd searchguru-hostinger
npm install
cp .env.example .env   # edit ADMIN_PIN, SESSION_SECRET, optionally OPENAI_API_KEY
npm start
# open http://localhost:3000
```

Default admin PIN: `1234` (change `ADMIN_PIN` in `.env` before going live).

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
   - `ADMIN_PIN` — your admin PIN (e.g. `1234`, change it)
   - `SESSION_SECRET` — a long random string
   - `OPENAI_API_KEY` — optional, only if you want live GPT tutor replies
   - `OPENAI_MODEL` — optional, default `gpt-4o-mini`
5. Deploy. Open https://searchguru.digitalpirmahal.com — the login/signup page
   opens first, with NO menu. Log in, sign up, or tap "Continue as guest"
   (guest mode, no login needed) and the menu then appears. Log in / sign up
   only if you want progress saved to an account. Unlock Admin with your PIN.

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
