# LinkedIn Job Digest

Fetch cybersecurity jobs posted on LinkedIn in the last 24 hours, filter for early-career roles (0-2 years of experience), run an LLM-based Job Description (JD) experience check via Groq, and email the matching roles through the Gmail API. Sent messages are automatically marked as **Important**. Designed to run locally, via `cron`, or via GitHub Actions without an interactive session.

## How it works

For each configured location, the pipeline runs in 7 stages:

1. **Scrape (`src/apify.js`)**: Queries the Apify LinkedIn jobs scraper (`curious_coder~linkedin-jobs-scraper`, past 24 hours, up to 250 results per location) using a multi-token fallback chain (`APIFY_TOKEN`, `APIFY_TOKEN_2`, ..., `APIFY_TOKEN_N`) with `/v2/users/me` quota checks and per-run token caching.
2. **Title & Description Filter (`src/filter.js`)**:
   - Title must match a cybersecurity keyword (`SECURITY_KEYWORDS`) at word boundaries and must not contain seniority/GRC exclusions (`SENIORITY_EXCLUDE`).
   - Description years check (`CHECK_DESCRIPTION_YEARS`, `MAX_YEARS = 2`) rejects explicit `> 2 years` requirements while ignoring company history and college degree durations (e.g., `4-year degree`).
3. **Cross-Location Deduplication (`src/index.js`)**: Deduplicates candidate listings across all configured search locations by `link`, `id`, or normalized `title|company`.
4. **Company Exclusion (`src/filter.js`)**: Filters out excluded companies configured via `COMPANY_EXCLUDE` (or `DEFAULT_COMPANY_EXCLUDE`).
5. **Cross-Run State Deduplication (`src/state.js`)**: Persists seen jobs in `.state.json` (7-day primary TTL + 3-day repost fingerprint TTL on `title|company|city|jdHash`) so previously emailed or reposted roles are not re-screened or re-sent.
6. **LLM Experience Screening (`src/llm.js`)**: Evaluates unseen candidates in batches (`LLM_BATCH_SIZE = 5`) via Groq's OpenAI-compatible API in strict JSON mode (`response_format: { type: "json_object" }`). Roles requiring `0-2` years or unspecified/ambiguous experience are kept (`verdict: 1`); roles explicitly requiring `> 2` years or senior titles are rejected (`verdict: 0`).
7. **HTML Email Dispatch (`src/email.js`)**: Sends the digest via the Gmail API, threads multi-batch emails via `threadId`, and marks each sent message as `IMPORTANT`. Seen jobs are recorded in `.state.json` only after at least one email is sent.

## Email format

The email subject always displays the **total actual number of matched jobs** for the day:

- Single email (`MAIL_BATCH_SIZE=0`, default):
  ```text
  You have X jobs today
  ```
  *(Uses singular `1 job` when `X = 1`.)*
- Batched emails (`MAIL_BATCH_SIZE > 1`):
  ```text
  You have X jobs today [1/N]
  You have X jobs today [N/N - Summary]
  ```
- Zero-result heartbeat (`SEND_EMPTY_DIGEST=true`):
  ```text
  You have 0 jobs today [Heartbeat]
  ```

All batch emails are threaded into a single Gmail inbox conversation via the Gmail API's native `threadId` field-the `threadId` returned by the first send is passed to every subsequent batch so all `N` emails collapse into one thread.

Every job card contains:
- **Job title**, company name, and location badge
- **Job Description box**: Inline plain-text JD (`descriptionText` preferred, truncated to `800` characters to stay well under Gmail's 102 KB clipping limit; `<details>`/`<summary>` is avoided because Gmail strips it)
- **View Role →**: Direct link to the original LinkedIn listing

Jobs are sorted by location before batching and each email renders a city sub-header whenever the location changes.

The ⚠️ **Last API Key in Use** warning banner appears in **every** batch email when running on the final configured Apify token so a mid-run failure never hides the quota alert.

The summary (last) email additionally includes a metrics card at the top:

| Scraped | Title Match | Company Match | LLM Approved |
|---------|-------------|---------------|--------------|
| total raw results | after title & JD years filter | after company filter | after LLM screen |

By default, all jobs are delivered in a single daily digest email (`MAIL_BATCH_SIZE=0`). Set `MAIL_BATCH_SIZE` to an integer `> 1` (e.g., `3`) in `.env` or GitHub Actions variables to split jobs across multiple batched emails. Set `SEND_EMPTY_DIGEST=true` to receive a daily heartbeat email when 0 jobs match.

## LLM Experience Screening & Fallback Chain

The second-layer filter evaluates JD text in batches using Groq's OpenAI-compatible API in strict JSON mode. Long descriptions are middle-truncated to preserve both the role intro and the qualifications section at the end.

If a model encounters a rate limit (`HTTP 429` with retry/backoff), API error, or invalid JSON output, it automatically falls back to the next model in sequence. If `GROQ_API_KEY` is not set or all models in the fallback chain fail, the script defaults to keeping the job (`verdict: 1`) so no valid listings are silently lost.

## Configuration Defaults

<!-- AUTO-SYNC:START defaults -->
- **Default search locations (`DEFAULT_SEARCH_LOCATIONS`):** `Bengaluru, Karnataka, India`, `Pune, Maharashtra, India`
- **Default excluded companies (`DEFAULT_COMPANY_EXCLUDE`):** `Infosys`, `Wipro`, `Capgemini`, `TCS`, `Tata Consultancy Services`, `IBM`, `Flexiple`
- **Max experience years (`MAX_YEARS`):** `2`
- **LLM fallback chain (`GROQ_MODELS`):** `openai/gpt-oss-120b` -> `qwen/qwen3.8-27b` -> `openai/gpt-oss-20b`
- **LLM batch size (`LLM_BATCH_SIZE`):** `5`
- **Mail batch size (`MAIL_BATCH_SIZE`):** `0` (all jobs in 1 email; set `> 1` to split into batches)
- **State TTLs (`SEEN_TTL_MS` / `REPOST_TTL_MS`):** `7` days primary / `3` days repost fingerprint
<!-- AUTO-SYNC:END defaults -->

## Requirements

- **Node.js 18 or newer** (tested on Node.js 22; uses native `fetch`, `AbortSignal.timeout`, and `node:test`)
- An [Apify](https://apify.com/) account and API token (supports multiple fallback tokens: `APIFY_TOKEN`, `APIFY_TOKEN_2`, ..., `APIFY_TOKEN_N`)
- A [Groq](https://console.groq.com/) API key (optional; skips LLM screening if omitted)
- A Google Cloud project with the Gmail API enabled and OAuth credentials for a **Desktop app**

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Create API tokens

- **Apify**: Copy your API token(s) from the [Apify integrations page](https://console.apify.com/settings/integrations).
- **Groq**: Create an API key on the [Groq Console](https://console.groq.com/keys).

### 3. Configure Gmail API access

1. Open [Google Cloud Credentials](https://console.cloud.google.com/apis/credentials).
2. Create a project or select an existing one.
3. Enable the **Gmail API** for the project.
4. Create OAuth client credentials with application type **Desktop app**.
5. Add `http://localhost:3000/callback` under **Authorized redirect URIs** for the OAuth 2.0 Client.
6. Copy the client ID and client secret.

### 4. Create the environment file

```bash
cp env.example .env
```

Fill in `.env` (never commit `.env` or share its values):

```dotenv
APIFY_TOKEN=your_apify_token
# Optional fallback tokens:
# APIFY_TOKEN_2=your_second_apify_token

GROQ_API_KEY=your_groq_api_key
GOOGLE_CLIENT_ID=your_google_client_id
GOOGLE_CLIENT_SECRET=your_google_client_secret
GOOGLE_REFRESH_TOKEN=
TO_EMAIL=recipient@example.com

# Optional overrides
# SEARCH_LOCATIONS=Bengaluru, Karnataka, India; Pune, Maharashtra, India
# SEARCH_KEYWORDS=cybersecurity; SOC analyst; application security
# COMPANY_EXCLUDE=Infosys,Wipro,Capgemini,TCS,Tata Consultancy Services,IBM,Flexiple
# MAIL_BATCH_SIZE=0
# SEND_EMPTY_DIGEST=false
# APIFY_AI_SEARCH=false
# STATE_FILE_PATH=.state.json
```

### 5. Generate a Gmail refresh token

Run this once locally where you can complete the Google consent flow:

```bash
npm run auth
```

Open the URL printed by the script, approve access, and add the printed `GOOGLE_REFRESH_TOKEN=...` line to `.env` (and to GitHub Actions secrets if using Actions).

> **Note:** For Google Cloud projects in **Testing** publishing status, refresh tokens expire every 7 days. Move your OAuth consent screen status to **In Production** to avoid periodic re-authorization.

### 6. Run tests and pre-push checks

Run the unit test suite:

```bash
npm test
```

Run the full pre-push verification (syntax check on all JS files, full test suite, secret/state git tracking check, and `README.md` / `GEMINI.md` auto-sync):

```bash
npm run prepush
```

This repository also includes a git `pre-push` hook (`.git/hooks/pre-push`) that runs `npm run prepush` automatically before every `git push`.

### 7. Run the digest

```bash
npm start
```

The script prints per-location raw counts, evaluation verdicts, deduplication summaries, LLM screening verdicts, and email delivery IDs.

## Scheduling & Automation

### Cron (local / server)

Open the crontab editor:

```bash
crontab -e
```

Run the digest every day at 6:00 PM using absolute paths:

```cron
0 18 * * * cd /absolute/path/to/cron-job-search && /usr/bin/node job-digest.js >> digest.log 2>&1
```

### GitHub Actions

`.github/workflows/digest.yml` provides a manual `workflow_dispatch` workflow on `ubuntu-latest` (Node 22) that runs `npm ci`, `npm test`, and `node job-digest.js` using repository secrets and variables.

## Project Structure

<!-- AUTO-SYNC:START structure -->
- `job-digest.js` - Main entry runner delegating to `src/index.js`
- `src/index.js` - Pipeline orchestrator (scrape -> title filter -> dedup -> company filter -> state dedup -> LLM screen -> Gmail dispatch)
- `src/apify.js` - Apify LinkedIn scraper client with multi-token quota fallback & per-run caching
- `src/config.js` - Environment variable parsing and centralized defaults
- `src/email.js` - HTML digest builder, subject formatter, and Gmail API sender
- `src/filter.js` - Title keyword/seniority filter, description years check, company exclusion, and deduplication
- `src/llm.js` - Groq LLM batch JD screener with 429 retry/backoff and model fallback chain
- `src/state.js` - Cross-run `.state.json` persistence with 7-day primary & 3-day repost TTL pruning
- `scripts/get-refresh-token.js` - One-time Gmail OAuth2 loopback token generator (`npm run auth`)
- `scripts/pre-push-check.js` - Full pre-push verification & `README.md` / `GEMINI.md` sync (`npm run prepush`)
- `test/filter.test.js` - Automated unit & integration tests (`npm test`)
- `.github/workflows/digest.yml` - GitHub Actions manual workflow (`workflow_dispatch`)
- `GEMINI.md` - Project context and master prompt for AI assistants
- `env.example` - Environment variable template
<!-- AUTO-SYNC:END structure -->

## Troubleshooting

- **Missing environment variable:** Confirm `.env` exists and contains `APIFY_TOKEN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, and `TO_EMAIL`.
- **Gmail authorization failure / `invalid_grant`:** Generate a new refresh token with `npm run auth`. If the app is in Google Cloud "Testing" mode, publish it to "Production".
- **LLM Rate Limits (`HTTP 429`):** The script automatically waits using Groq's retry-after hint (or exponential backoff) and falls back across `GROQ_MODELS`.
- **No email received:** Check terminal output or `digest.log`. By default no email is sent when 0 jobs match unless `SEND_EMPTY_DIGEST=true`.
