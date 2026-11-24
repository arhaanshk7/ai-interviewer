# AI Resume Analyzer & Live AI Interviewer

Full-stack app that analyzes resumes for ATS fit and runs a real-time, voice-based mock interview. The interview is driven by Gemini Live with function calling; resume analysis uses Groq.

## Features

- **Resume analysis** — PDF text extraction with `pypdf`, scored by Groq `gpt-oss-20b` for ATS, grammar and formatting, plus missing skills and suggestions.
- **Live AI interview** — role- and resume-aware voice interview over Gemini Live with streaming PCM audio, barge-in interruption, and the `Charon` voice.
- **Strict 10-question rubric** — 6 resume questions + 4 role/technical questions, enforced with `record_question` / `end_interview` tools and dedup guards (follow-ups count too).
- **Resilient sessions** — 15-second silence recovery, Gemini session-resumption handles, and short-lived 5-use auth tokens so API keys never reach the browser.
- **Measured performance** — p95 time-to-first-audio reduced from **3.97 s → 3.20 s (-19%)** by overlapping model startup with microphone setup.

## Project structure

| Folder | Stack | Role | Port |
| --- | --- | --- | --- |
| `ai-interview-frontend/` | React, Vite, Tailwind, `@google/genai` | UI, live voice session, latency instrumentation | 5173 |
| `ai-interview-backend/` | Express, MongoDB, Groq, `pdf-parse` | Auth, resume upload and analysis | 5000 |
| `backend2/` | FastAPI, `pypdf`, `google-genai` | Interview session prep, PDF extraction, ephemeral Gemini tokens | 8000 |

## How the interview works

1. `Interview.jsx` uploads the PDF + selected role to `POST /interview/prepare`.
2. FastAPI extracts resume text, stores a session in memory, and returns a short-lived Gemini token.
3. `InterviewRoom.jsx` fetches the resume text from `GET /interview/{session_id}`, connects to Gemini Live, and asks questions by voice.
4. Each question is gated by the `record_question` tool; after question 10 the model closes with "This concludes our interview." and calls `end_interview`.

## Run locally

Requirements: Node.js 18+, Python 3.10+, MongoDB running on `127.0.0.1:27017`.

Create `.env` in the project root (it is gitignored — never commit it):

```env
GEMINI_API_KEY=your_gemini_key
GROQ_API_KEY=your_groq_key
```

Start the three services in separate terminals:

```bash
# 1. React frontend
cd ai-interview-frontend
npm install
npm run dev
```

```bash
# 2. Express API
cd ai-interview-backend
npm install
npm run dev
```

```bash
# 3. FastAPI interview service
cd backend2
python -m venv .venv
.venv\Scripts\activate          # Windows
# source .venv/bin/activate     # macOS/Linux
pip install -r requirements.txt
uvicorn main:app --reload --port 8000
```

Open `http://localhost:5173`.

## Main endpoints

- `POST /signup`, `POST /login`, `GET /profile` — Express auth.
- `POST /resume/upload` — PDF resume → JSON analysis (auth required).
- `POST /interview/prepare` — multipart `resume` + `role` → `sessionId`, `sessionToken`, `role`.
- `GET /interview/{session_id}` — stored role and extracted resume text.

## Latency measurement

`InterviewRoom.jsx` marks the time from the Start click to the first played audio chunk and appends each run to `localStorage.ttfaRuns`. After N runs, open DevTools Console and run:

```js
const r = JSON.parse(localStorage.ttfaRuns).sort((a, b) => a - b);
const p = q => r[Math.ceil(q * r.length) - 1];
({ n: r.length, p50: p(.5), p90: p(.9), p95: p(.95) })
```

Use the same PDF, role, browser and machine for baseline and comparison runs; label the first (cold) run separately.

## Notes

- Session data in `backend2` is in-memory and is lost on restart.
- Backend URLs and the MongoDB URI are hardcoded for local development; change them before deploying.
- JWT signing currently uses a hardcoded development secret — replace it with an environment variable in production.
- `.env`, uploads, virtual environments and build caches are gitignored.
