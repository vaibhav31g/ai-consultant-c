# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

AI laptop shopping consultant. npm-workspaces monorepo with two independently deployable pieces:

- `apps/web` — Next.js 16 (App Router, React 19, Tailwind v4). Chat UI plus API routes that call Google Gemini via the Vercel AI SDK.
- `services/scraper` — FastAPI service that scrapes Amazon.ca search/detail pages, Reddit sentiment, and YouTube review transcripts. No LLM calls happen here.

Rule of thumb: **all LLM reasoning lives in the web app's API routes; all scraping/ranking heuristics live in the Python service.**

## Commands

Run everything from the repo root.

```bash
npm run dev          # setup + web (:3000) and scraper (:8000) together via concurrently
```

- `npm run setup` — creates `services/scraper/.venv`, installs `requirements.txt`, copies `apps/web/.env.example` → `.env.local`. Idempotent; `npm run dev` and `npm run test` invoke it first.
- `npm run dev:web` / `npm run dev:scraper` — start one service only (both go through `scripts/run-*.mjs`, which use the venv Python directly — do not activate the venv yourself).
- `npm run build` / `npm run start` / `npm run lint` — web workspace only.
- `npm run test` — scraper unit tests (`unittest discover` in `services/scraper/tests`). There are no web tests.
- CI (`.github/workflows/ci.yml`) does **not** call `npm run test` — that would rebuild the venv. It pip-installs and runs `unittest discover` directly, mirroring `scripts/test-scraper.mjs`.

Single test file / case (venv Python, cwd must be `services/scraper`):

```bash
services/scraper/.venv/bin/python -m unittest tests.test_main -v
```

```bash
services/scraper/.venv/bin/python -m unittest tests.test_main.TestName.test_case
```

Docker: `docker compose up --build` (web depends on the scraper's `/health` check; requires `apps/web/.env.local` to exist).

## Environment

`apps/web/.env.local` (gitignored, generated from `.env.example`):

- `GOOGLE_GENERATIVE_AI_API_KEY` — required for every API route at request time. The production build does **not** need it (routes read it per request, not at module scope), which is why CI builds without a secret.
- `SCRAPER_API_BASE_URL` — defaults to `http://localhost:8000`. Deliberately **not** `NEXT_PUBLIC_`: the browser never calls the pipeline, only server-side routes do. `NEXT_PUBLIC_SCRAPER_API_BASE_URL` is still read as a fallback. Both the base URL and the optional token are read through `apps/web/lib/pipeline/` — use that client rather than reading `process.env` or calling FastAPI URLs from a new call site.
- `SCRAPER_API_TOKEN` — optional shared secret; when set, the pipeline client sends `X-Scraper-Token` and the scraper requires it. Unset on either side = open.
- `ENABLE_AGENT_TRACE` — exposes `GET /api/debug/trace` in production. Always available in development.

Scraper-side (all opt-in, see `services/scraper/security.py`): `SCRAPER_API_TOKEN`, `SCRAPER_RATE_LIMIT_REQUESTS` (120), `SCRAPER_RATE_LIMIT_WINDOW_SECONDS` (60), `SCRAPER_ALLOWED_ORIGINS`, `SCRAPER_TRUST_FORWARDED_FOR`. The rate limit is checked before the token so the secret cannot be brute-forced for free; `/health` is exempt from both. The guard middleware is registered **before** `CORSMiddleware` is added so CORS stays outermost.

## Observability

`app/api/agent/trace.ts` — bounded ring buffer (50 requests) of tool calls with durations/outcomes, step count, token usage + estimated cost, and AI-layer degradation. Read at `GET /api/debug/trace` (`?format=text` for the human view). The buffer lives on `globalThis` **on purpose**: Next bundles route handlers separately, so a module-level buffer gives `/api/agent` and `/api/debug/trace` different instances. Cost is an estimate from hardcoded published prices, not billing data.

## Request flow

A user turn is handled by **one agentic tool-calling loop**, not a fixed pipeline.

`POST /api/agent` (`apps/web/app/api/agent/`) runs `streamText` against `gemini-2.5-flash` with a tool surface and lets the model plan. Files:

- `route.ts` — the streaming endpoint (`createUIMessageStream` + `createUIMessageStreamResponse`).
- `tools.ts` — tool definitions, per-request session state, pipeline client calls, the 75/25 review blend.
- `guardrails.ts` — step cap, token budget, per-tool timeouts, dedupe cache, input guards.
- `prompt.ts` — agent system prompt and context blocks.
- `requirements.ts` — open-ended constraint model, extraction, hard/soft routing, one-probe state.
- `types.ts` — wire types and `isX` guards.

Tool surface:

| Tool | Does |
|---|---|
| `search_products` | calls scraper `/scrape`, returns ≤20 compacted products |
| `refine_search` | re-runs search with relaxed/better keywords when results are weak |
| `get_review_signals` | scraper `/api/verify-sentiment` + YouTube service in parallel, returns the blended score |
| `compare_products` | returns full stored records for session ASINs |

Guardrails (these are load-bearing — do not remove):

- `stopWhen: stepCountIs(8)`; `prepareStep` strips tools on the last step to force a text answer.
- Token budget accumulated in `onStepFinish`; exceeding it disables tools and makes every `execute` return `budget_exceeded`.
- `runWithTimeout` (30s search / 20s reviews) never rejects — tools return `{ ok: false, error }` so a failing tool degrades instead of killing the request.
- Duplicate tool calls with identical args return the cached result from that request.

Progress reaches the browser as **transient `data-agent` stream parts** written from inside the tools, so full scrape records and review payloads reach the client without entering the model's context. `page.tsx` parses those SSE frames and maps activity phases onto the existing `isThinking` / `isExtractingKeywords` / `isScraping` / `isConsulting` flags plus an `agentActivity` label.

`/api/youtube-review` remains as a thin route over `service.ts` (`getYouTubeReviewSummary`), which the agent imports in-process rather than making an internal HTTP hop.

The **75% YouTube / 25% Reddit** blend exists in two places that must move together: `tools.ts:computeBlendedSentimentScore` (what the model sees) and `page.tsx:computeFusionSentimentScore` (the displayed paragraph).

> Historical note: this replaced a hardcoded 5-step pipeline (`/api/assistant-turn` → `/api/keywords` → `/scrape` → `/api/chat`|`/api/analyze` → review signals) and a fixed `SystemState` slot object. Those routes are deleted, and `SystemState` is fully gone — see the requirements layer below for what took its place. The agent request body is now just `{ messages, knownProducts? }`.

## Requirements layer (`api/agent/requirements.ts`)

**There is no fixed slot list.** The old `SystemState` (budget / screen / ram / gpu / cpu / size / storage / os / brand / productType / useCase / extras) silently dropped anything that did not fit a key — "quiet under load", "runs Solidworks", "lasts a full lecture day", "doesn't look like a gaming laptop". Constraints are now model-named:

```ts
type UserConstraint = { label: string; value: string; importance: "hard" | "soft"; confidence?: number };
type UserRequirements = { constraints: UserConstraint[]; summary: string };
```

`deriveUserRequirements(messages)` is **one batched `generateObject` call started at request entry and never awaited before `streamText`** — it runs beside the agent's first model step, not in front of it. `createRequirementsHandle` exposes `peek()` (non-blocking, for prompt assembly) and `get()` (awaited in the tool layer, which cannot run before step 0 finishes anyway). Every failure returns `fallbackRequirements` — no constraints, raw recent user text as the summary — so a dead model degrades routing, never the turn.

Constraints below `MIN_ROUTING_CONFIDENCE` (0.5) are treated as guesses and route nowhere.

Routing is the whole point of the split:

- **Hard → the search.** `applyHardConstraintsToKeywords` folds them into the scraper query, but **only for what `_build_query_profile` actually parses**: the budget window (`_extract_budget_window` → 110% hard cap), OLED, RTX, and laptop product-type detection. The model's keywords always win; this only fills gaps, so a stated budget cannot be lost between the conversation and the cap that enforces it. Injecting anything else would just be noise in an Amazon query.
- **Soft → the reranker.** `buildRerankIntent` builds a prioritized brief for `rerankProducts`, which used to get the last 4 raw user turns. `intent` stays free-form text — the reranker's job is interpreting language, not reading a schema, so its signature is unchanged. Soft preferences reach *nothing else* in the pipeline; ordering is the only place they can be honoured.

### The one-probe guarantee

The pre-agent pipeline used a `preferenceProbePending` flag to guarantee exactly one clarifying question before searching. Phase 1 left that to the prompt, which is a request, not a guarantee. It is now deterministic again:

`assessProbeState(messages, knownProducts)` recomputes it from history on every request (the route is stateless) — counting assistant questions asked before any Amazon link appeared, and whether products have already been delivered. When the probe is spent and there is real signal to search on, `route.ts` **pins `toolChoice` to `search_products` on step 0**. The model cannot answer with a second question because it is not allowed to produce text on that step. `prompt.ts:buildProbeDirectiveBlock` tells it where it stands so the forced call is not a surprise; `session.hasSearched()` is the tool-layer half of the bookkeeping.

## AI interpretation layer

Ranking is split deliberately, and the split is the design point:

- **Deterministic (Python, `services/scraper`)** — budget hard cap, ASIN + product-family dedupe, must-have constraint filters, accessory rejection. This is safety; it must not move into the model.
- **AI-judged (web, `apps/web/app/api/`)** — spec interpretation and relevance ordering. This is judgment; hardcoding it goes stale as hardware evolves.

### `api/extract-specs/service.ts` — `enrichSpecsWithAI(products)`

The scraper's regexes stay as the **fast path** and are never deleted. Each scraped product now also carries `detail_text` (≤1200 chars of page evidence), `missing_spec_fields` (which of the 7 expected fields regex failed on), and `specs_confidence`. One batched `generateObject` call (≤24 products, `temperature: 0`) interprets only the missed fields, deriving `gpu_tier`/`cpu_tier` by extrapolating from naming conventions rather than a memorized table — so unseen hardware still places sensibly. **Merge is regex-authoritative:** AI values only fill nulls.

### `api/rerank/service.ts` — `rerankProducts({ intent, candidates })`

One batched `generateObject` call (≤30 candidates) returning `{ asin, score, reason, tradeoff, rank }`. `intent` is the prioritized requirements brief from `agent/requirements.ts:buildRerankIntent` (summary + must-haves + preferences + the user's own recent words) — still free-form text, never a slot object. The model can only **reorder, never inject** — ASINs absent from the input are discarded, so a bad response cannot resurface a deterministically filtered product.

### Both degrade instead of throwing

They run inside an agent tool, so failure must not kill the request. Missing/invalid API key, model error, 25s timeout, or malformed output all return the scraper's own output unchanged (`score: null` means "judgment unavailable", **not** "scored zero"). Verified live against an invalid key.

`tools.ts:applyAiJudgment` chains the two and runs them **outside** the 30s search timeout on purpose — both self-limit, and stacking them inside the scrape budget would make a slow model look like a scraper failure.

## Scraper internals (`services/scraper/main.py`, ~1.6k lines)

The pipeline in `/scrape` is: build a `QueryProfile` from the raw query (budget window, OLED/RTX must-haves, product type) → generate up to 4 query variants → scrape ≤2 Amazon search pages per variant concurrently → dedupe by ASIN → enrich the top candidates with product-detail pages for structured specs → deterministically filter and rank → dedupe by product family → cache.

Things that are easy to break:

- **Two-stage fetching.** Browser-header `httpx` fetch first, Scrapling `StealthyFetcher` fallback when markup is sparse or blocked (`CAPTCHA_BLOCK_MARKER`). Parsing is likewise layered: selector parsing first, regex fallback second.
- **Deterministic filtering happens before the LLM ever sees results.** Hard cap at 110% of budget; `<= budget` is preferred, above is "stretch". OLED/RTX constraints prefer strict matches over unknown-spec fallbacks. GPU scoring is tiered, not a blanket penalty.
- **Caching** is a JSON file in the system temp dir with a `CACHE_ENTRY_VERSION` constant (now 7). Bump that version whenever the cached shape or the ranking logic changes, or stale entries will be served. Only results passing `_should_cache_results` are stored. Reddit and YouTube have their own separate temp-file caches in `scrapers/`.
- **Dedupe is two-pass**: by ASIN, then by a derived "product family" key built from title tokens (`PRODUCT_FAMILY_STOPWORDS` / `_BOUNDARY_TOKENS`) so variants of one laptop don't fill the list.

`scrapers/reddit.py` and `scrapers/youtube.py` are self-contained FastAPI routers, each with its own model-name sanitization, candidate ranking, HTML+JSON parsing paths, and cache. Both return a structured "no signal" response rather than erroring when nothing matches — preserve that contract.

## Conventions

- Python: stdlib `unittest` (not pytest, despite the `pyproject.toml` section), `dataclass`/Pydantic models, module-private helpers prefixed `_`, module-level compiled regex constants in SCREAMING_CASE near the top of the file.
- TypeScript: no schema library — request bodies and model output are validated with hand-written `isX` type guards in each route. Follow that pattern rather than introducing zod.
