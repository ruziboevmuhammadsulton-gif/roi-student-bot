# ROI Student Chemistry Bot (`@Roi_chem_bot`)

A verified-student Chemistry exam practice Telegram bot built with **Node.js (Telegraf)**, hosted on **Railway**, with all private datasets (exam questions, authorized student roster, user accounts, and quiz progress logs) stored securely in **Supabase PostgreSQL** behind Row-Level Security (RLS).

> **Note on Privacy & Data Separation:** This public repository contains **only the application logic, verification engine, PDF extractor, and automated tests**. No real student data, exam questions, or credentials are stored in GitHub — all private data lives in locked Supabase tables accessible solely via server-side secret keys on Railway.

---

## Architecture

```
Telegram Users
      │
      ▼
Railway (Node.js / Telegraf Bot)  ◄── Auto-deploys logic from GitHub
      │  (authenticated via SUPABASE_SECRET_KEY)
      ▼
Supabase PostgreSQL (RLS Enabled, Public Access Revoked)
  ├── public.roi_chem_questions   (Locked chemistry question bank)
  ├── public.ttpu_roster          (Locked authorized student roster)
  ├── public.roi_bot_users        (Verified Telegram accounts & daily quota)
  └── public.roi_bot_progress     (Per-question answer history)
```

---

## Key Features

- **3-Step Student Verification:**
  1. Own real Uzbekistan phone number (`+998` only, 9 local digits) confirmed via Telegram's native contact-share button (rejects forwarded contacts, manual text entry, and foreign country codes).
  2. Strict exact **Student ID** check against the authorized roster.
  3. Transliteration- and typo-tolerant **Full Name** verification (`src/verifier.js`):
     - Supports Latin and Uzbek/Russian Cyrillic input.
     - Normalizes common Uzbek/Russian transliteration variants (`KH`/`X`/`H`, `Q`/`K`, `DJ`/`ZH`/`J`, `-ayev`/`-aev`, apostrophe variants, Unicode accents, and patronymics).
     - Uses Damerau-Levenshtein edit distance to accept small spelling typos while rejecting single-word guesses, mismatched names, and cross-student spoofing.
  4. **1 Student ID per Telegram Account** lock (enforced at both application and PostgreSQL unique-index level).
- **Channel Membership Gate:** Verifies membership in the required Telegram channel (`@study_with_Roi`) before starting quizzes.
- **App-Only 45-Minute Proctored Telegram Mini App Exam (`/quiz`):**
  - **Shared Daily Question Set (resets daily at `13:00 Asia/Tashkent`):** Everyone gets the exact same randomly drawn 10 questions for the day. The deck cycles randomly through **100% of all questions in the pool** before reshuffling a fresh full cycle so every question gets reused.
  - **Submit all questions at once** inside a clean mobile-first Telegram Mini App hosted directly on Railway with a strict **45-minute server-enforced timer** (no watermark).
  - **Auto-finish on leaving the app:** Switching apps, minimizing Telegram, or closing the Mini App automatically locks and submits the student's current answers (`left_app`).
  - **Content protection:** Server-side answer keys (never sent to the client before submission), disabled text selection/copy/print/right-click, and `protect_content: true` on Telegram chat exam messages.
  - **Full Answer Review:** Displays the exact correct answer text for **every question** — even when the student answered correctly (both in the Mini App review screen and the Telegram summary).
- **Confidential Admin Analytics (Private DM Only):**
  - `/admin` — Admin console menu
  - `/stats` — Cohort overview, total answered/correct/wrong, overall accuracy, average solved & correct per active student, mean & median student accuracy, and top 5 performers
  - `/students [page]` (alias `/leaderboard`) — Paginated ranked list of all users, Student IDs, scores, accuracy %, and today's usage
  - `/today` — Active students today & daily average
  - `/info <student_id | @username | phone | tg_id | name>` (aliases: `/find`, `/whois`, `/student`) — Confidential lookup across both bot users and the official student roster, including phone/username/ID, scores, accuracy, and recent streak (admins can also forward a user's message directly in DM)
  - `/group <group_code>` — Group-level adoption, average accuracy, and member scores
  - `/export_stats` — Download a UTF-8 CSV spreadsheet of all students and summary averages
  - `/users`, `/get_progress <user_id>` (strict numeric ID validation), and `/unlink <student_id>`

---

## Project Structure

```
.
├── bot.js                      # Main Telegraf bot & async Supabase/local bootstrap
├── public/
│   └── exam.html               # Proctored 45-min Telegram Mini App UI (auto-finish, no watermark)
├── src/
│   ├── analytics.js            # Confidential admin cohort averages, rankings & CSV export
│   ├── dailyDeck.js            # Deterministic shared daily question deck & full-pool cycling
│   ├── examManager.js          # Server-side 45-min timed exam state & grading engine
│   ├── webapp.js               # Telegram initData HMAC auth & HTTP Mini App API server
│   ├── verifier.js             # Strict ID, +998 phone & fuzzy Cyrillic/Latin name matcher
│   ├── supabaseStore.js        # Locked Supabase loaders & async user/progress storage
│   ├── storage.js              # Local atomic JSON storage (offline dev & unit tests)
│   └── quiz.js                 # Fisher-Yates sampler & scoped callback session manager
├── scripts/
│   └── extract_students.py     # Repeatable multi-format PDF roster extractor
├── data/
│   ├── students.example.json   # Placeholder schema sample (real data in Supabase)
│   └── questions.example.js    # Placeholder question sample (real data in Supabase)
├── tests/
│   └── bot.test.js             # Unit & mocked end-to-end tests (node --test)
├── .env.example                # Required environment variables template
└── LICENSE                     # All Rights Reserved
```

---

## Running Locally & Testing

```bash
npm install
npm test
```

For production deployment on Railway, configure the variables listed in `.env.example` (`BOT_TOKEN`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `REQUIRED_CHANNEL`, etc.) in Railway Service Variables.

---

## License

Copyright (c) 2026 Muhammad Sulton Ruziboev. **All Rights Reserved.** See [LICENSE](./LICENSE).
