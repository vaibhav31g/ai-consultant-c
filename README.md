# AI Shopping Consultant

An opinionated laptop-buying assistant for Amazon.ca. You describe what you
need — in your own words, not a spec form — and an LLM agent decides for itself
when to search, when to refine, when to pull real-world review signal, and when
it has enough to give you a straight answer.

Two deployable pieces, one monorepo:

| Piece | Stack | Job |
|---|---|---|
| `apps/web` | Next.js 16 (App Router), React 19, Tailwind v4, Vercel AI SDK | Chat UI and the agent loop. Every LLM call in the system happens here. |
| `services/scraper` | FastAPI, httpx, Scrapling, BeautifulSoup | Scrapes Amazon.ca search and detail pages, Reddit threads, and YouTube transcripts. **No LLM calls at all.** |

> **Status / honesty note.** This is a personal project. It needs your own Google
> AI API key to do anything: with no key the agent route returns 500 and the two
> AI judgment layers fall back to their deterministic paths. The performance and
> quality claims you would normally expect in a README are absent from this one
> on purpose — nothing here has been benchmarked, and I am not going to invent
> numbers.

---

## Why this is not an LLM wrapper

Two parts of this project are the actual work.

### 1. The data substrate is self-built

There is no product API behind this. Amazon has no public search API, so the
service scrapes it, and everything about that is adversarial:

- **Two-stage fetching.** A browser-header `httpx` request first, because it is
  fast and cheap. When the returned markup is suspiciously sparse or contains
  Amazon's bot-block marker, the request is retried through Scrapling's
  `StealthyFetcher` (a real headless browser). Most requests never pay for the
  second stage.
- **Layered parsing.** Selector-based parsing first; regex extraction as a
  fallback when Amazon's card markup shifts. A layout change degrades the result
  quality instead of returning zero products.
- **Two-pass dedupe.** By ASIN across every query variant and page, then again
  by a derived "product family" key built from title tokens — otherwise five RAM
  configurations of the same laptop fill the entire recommendation list.
- **Detail enrichment.** The top candidates get their product pages scraped for
  structured specs, and the service reports what it *failed* to extract
  (`missing_spec_fields`, `specs_confidence`) instead of silently emitting nulls.
  That honesty is what makes the AI fill-in layer possible.

### 2. Ranking is split between deterministic code and model judgment

This is the design decision I would defend hardest.

| | Where | What it decides | Why there |
|---|---|---|---|
| **Deterministic** | Python, `services/scraper` | Budget hard cap at 110% of stated budget, ASIN and product-family dedupe, must-have constraint filters (OLED, RTX), accessory rejection | This is **safety**. A shopper who says "$1500 max" must never be shown a $3000 laptop because a model felt generous. Code cannot be talked out of a rule. |
| **AI-judged** | TypeScript, `apps/web/app/api` | Interpreting spec text the regexes could not resolve, and ordering the survivors by how well they serve *this* shopper | This is **judgment**. A hardcoded GPU tier table goes stale the moment NVIDIA ships a new generation, and no rule engine understands "shouldn't look like a gaming laptop". |

The boundary is enforced, not just documented: the reranker can **only reorder**
the candidate list. ASINs that were not in its input are discarded from its
output, so a hallucinating model cannot resurface a product the budget filter
already rejected.

Both AI layers degrade instead of throwing. Missing API key, model error,
timeout, or malformed output all return the scraper's own output unchanged — and
a null score means "judgment unavailable", never "scored zero".

### And the loop itself has guardrails

The agent is a real tool-calling loop, not a fixed pipeline, which means it can
do the sensible thing when a search comes back empty — but it also means it can
loop, overspend, or hang. So:

- hard ceiling of **8 steps**, with tools stripped on the last step to force a
  written answer;
- a **per-request token budget**; once spent, every tool returns
  `budget_exceeded` and the model must answer with what it has;
- **per-tool timeouts** (30s search, 20s reviews) that never reject — a failed
  tool returns a structured error the model can read and route around;
- **duplicate-call suppression** within a request;
- a **deterministic one-probe rule**: at most one clarifying question before
  searching, enforced by pinning the first step to `search_products` rather than
  by asking the prompt nicely.

---

## Request flow

```mermaid
flowchart TD
    UI["Browser chat UI<br/>app/page.tsx"]
    AR["POST /api/agent<br/>route.ts"]
    REQ["requirements.ts<br/>open-ended constraint extraction<br/>runs in parallel, never blocks step 0"]
    LOOP{"Agent loop<br/>streamText + gemini-2.5-flash<br/>max 8 steps, token budget, timeouts"}

    T1["search_products"]
    T2["refine_search"]
    T3["get_review_signals"]
    T4["compare_products"]

    SC["FastAPI scraper<br/>GET /scrape"]
    AMZ["Amazon.ca<br/>httpx then Scrapling fallback"]
    RD["GET /api/verify-sentiment<br/>Reddit"]
    YT["youtube-review/service.ts<br/>then GET /api/verify-youtube"]

    AI1["extract-specs<br/>AI fills only the fields regex missed"]
    AI2["rerank<br/>AI orders the survivors"]
    SESS["Session store<br/>products seen this request"]

    UI -->|"messages + knownProducts"| AR
    AR --> REQ
    AR --> LOOP
    REQ -.->|"hard constraints"| T1
    REQ -.->|"soft constraints"| AI2

    LOOP --> T1
    LOOP --> T2
    LOOP --> T3
    LOOP --> T4

    T1 --> SC
    T2 --> SC
    SC --> AMZ
    SC -->|"deterministic filter, cap, dedupe"| AI1
    AI1 --> AI2
    AI2 --> SESS

    T3 --> RD
    T3 --> YT
    T4 --> SESS

    SESS -->|"compact records, token-controlled"| LOOP
    LOOP -->|"streamed markdown"| UI
    SESS -.->|"transient data-agent parts<br/>full payloads, zero model tokens"| UI
```

The dotted line at the bottom matters: full scrape records and review payloads
reach the browser as **transient data-stream parts written from inside the
tools**, so the UI can render complete product cards while the model only ever
sees a compacted, token-budgeted summary.

A turn in words:

1. The browser posts the transcript and whatever products are already on screen.
2. The route starts open-ended requirement extraction **without awaiting it** —
   it runs alongside the model's first step instead of in front of it.
3. The model plans. It may ask one clarifying question, or go straight to
   `search_products`.
4. A search hits the scraper, which returns deterministically filtered
   candidates. AI spec interpretation and AI reranking are applied on the web
   side, outside the scrape timeout.
5. The model may pull review signal for its top picks — Reddit owner sentiment
   and a summarized YouTube reviewer verdict, blended **75% YouTube / 25%
   Reddit**.
6. It writes the recommendation, streamed to the browser as it goes.

---

## Observability

The agent keeps a bounded in-memory trace of the last 50 requests: tool calls
with durations and outcomes, step count, token usage with an estimated cost, and
whether either AI judgment layer degraded to its deterministic fallback.

```bash
curl "http://localhost:3000/api/debug/trace?format=text"
```

```
AGENT TRACE — last 2 request(s), newest first
tool calls: 4 (2 failed)  tokens: 156110  est. cost: $0.050815  median latency: 1ms
cost is an estimate from published Gemini 2.5 Flash list prices, not billing data

── tmtj6p61q-1  2026-09-01T21:33:27.134Z  [ok]  1ms  steps=3
   tokens in/out 24300/910 (est. $0.009565)  forced-first-search  degraded: rerank
    1. ok  search_products (keywords=gaming laptop rtx 4060 under $1800, limit=48) 8421ms → 18 products
    2. ok  get_review_signals (model_name=Lenovo Legion Pro 5) 5310ms → blended score 8/10
    3. ERR get_review_signals (model_name=ASUS TUF A16) 20012ms → timeout: Reddit sentiment lookup timed out after 20s.
```

No database, no vendor. It is available automatically in development and hidden
in production unless `ENABLE_AGENT_TRACE` is set, because it exposes search
keywords and token spend.

---

## Quick start

```bash
npm install
npm run dev
```

`npm run dev` bootstraps everything on first run: it creates the Python
virtualenv at `services/scraper/.venv`, installs `requirements.txt`, copies
`apps/web/.env.example` → `apps/web/.env.local`, and then starts both services.

- Web app → <http://localhost:3000>
- Scraper API → <http://localhost:8000>

Then put your key in `apps/web/.env.local`:

```bash
GOOGLE_GENERATIVE_AI_API_KEY=...   # https://aistudio.google.com/apikey
```

**Nothing that talks to a model works without it.** The chat returns a 500, the
spec extractor returns regex values only, and the reranker returns the scraper's
own ordering.

### Prerequisites

- Node.js 20+
- Python 3.11+ (3.9 works for local development)

### Scripts

All run from the repository root.

| Command | Description |
|---|---|
| `npm run dev` | Setup, then web (:3000) and scraper (:8000) together |
| `npm run setup` | Bootstrap the venv, dependencies, and env file. Idempotent |
| `npm run dev:web` / `npm run dev:scraper` | Start one service only |
| `npm run build` / `npm run start` | Production build / server for the web app |
| `npm run lint` | ESLint over the web workspace |
| `npm run test` | Scraper unit tests (stdlib `unittest`) |

Docker: `docker compose up --build`. The web container waits on the scraper's
`/health` check, and `apps/web/.env.local` must exist first.

---

## Environment variables

All web variables live in `apps/web/.env.local` (gitignored; see
`apps/web/.env.example`).

| Variable | Service | Default | Purpose |
|---|---|---|---|
| `GOOGLE_GENERATIVE_AI_API_KEY` | web | — | **Required.** Every model call. |
| `SCRAPER_API_BASE_URL` | web | `http://localhost:8000` | Where the scraper lives. Server-side only — the browser never calls the scraper, so this is deliberately not `NEXT_PUBLIC_`. The old `NEXT_PUBLIC_SCRAPER_API_BASE_URL` is still read as a fallback. |
| `SCRAPER_API_TOKEN` | web + scraper | unset | Optional shared secret. Set the **same value on both sides** to require an `X-Scraper-Token` header. Unset means the scraper stays open. |
| `ENABLE_AGENT_TRACE` | web | unset | Exposes `/api/debug/trace` in production. Always on in development. |
| `SCRAPER_ALLOWED_ORIGINS` | scraper | `http://localhost:3000,http://127.0.0.1:3000` | Comma-separated CORS allowlist. |
| `SCRAPER_RATE_LIMIT_REQUESTS` | scraper | `120` | Per-IP requests per window. |
| `SCRAPER_RATE_LIMIT_WINDOW_SECONDS` | scraper | `60` | Rate-limit window. |
| `SCRAPER_TRUST_FORWARDED_FOR` | scraper | unset | Honour `X-Forwarded-For` for rate-limit keying. Only enable behind a trusted proxy. |

### A note on the scraper's security posture

The scraper makes outbound requests to Amazon, Reddit and YouTube on every cache
miss, so leaving it open on the public internet means running an open proxy that
burns someone else's rate limits. It ships with a shared-secret check and per-IP
rate limiting, both **opt-in**: with no configuration a fresh clone runs exactly
as before, so nobody has to generate a secret to try the project. Set
`SCRAPER_API_TOKEN` on both sides before exposing it anywhere real.

The rate limiter is deliberately process-local (no Redis). That means limits are
per worker, which is a real limitation and is stated here rather than hidden.

---

## Documentation

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — request lifecycle, tool
  surface, every guardrail, the scraper pipeline and its caching model.
- [`docs/ADR/`](docs/ADR) — architecture decision records for the choices that
  shaped this, with their downsides written down.
- [`apps/web/README.md`](apps/web/README.md) — web app routes and setup.
- [`services/scraper/README.md`](services/scraper/README.md) — scraper
  endpoints, response shape, and behaviour.

## Project structure

```
ai-consultant/
├── apps/web/                  Next.js app + all LLM reasoning
│   └── app/api/
│       ├── agent/             the tool loop: route, tools, guardrails,
│       │                      prompt, requirements, trace
│       ├── extract-specs/     AI spec interpretation (fills regex misses)
│       ├── rerank/            AI relevance ordering (reorder-only)
│       ├── youtube-review/    transcript → consensus + flaw + score
│       └── debug/trace/       read-only trace endpoint
├── services/scraper/          FastAPI: Amazon, Reddit, YouTube. No LLM calls
│   ├── main.py                scrape pipeline, ranking, cache
│   ├── security.py            shared-secret check + per-IP rate limiter
│   └── scrapers/              self-contained reddit + youtube routers
├── docs/                      architecture + ADRs
├── scripts/                   setup and dev helpers
└── .github/workflows/ci.yml   lint, typecheck, build, scraper tests
```
