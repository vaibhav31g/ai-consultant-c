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

- `GOOGLE_GENERATIVE_AI_API_KEY` — required for every API route; routes fail without it.
- `NEXT_PUBLIC_SCRAPER_API_BASE_URL` — defaults to `http://localhost:8000`. It is `NEXT_PUBLIC_` because the browser calls `/scrape` and `/api/verify-sentiment` directly.

## Request flow

A user turn is handled by **one agentic tool-calling loop**, not a fixed pipeline.

`POST /api/agent` (`apps/web/app/api/agent/`) runs `streamText` against `gemini-2.5-flash` with a tool surface and lets the model plan. Files:

- `route.ts` — the streaming endpoint (`createUIMessageStream` + `createUIMessageStreamResponse`).
- `tools.ts` — tool definitions, per-request session state, scraper calls, the 75/25 review blend.
- `guardrails.ts` — step cap, token budget, per-tool timeouts, dedupe cache, input guards.
- `prompt.ts` — agent system prompt and context blocks.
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

> Historical note: this replaced a hardcoded 5-step pipeline (`/api/assistant-turn` → `/api/keywords` → `/scrape` → `/api/chat`|`/api/analyze` → review signals) and a fixed `SystemState` slot object. Those routes are deleted; slot memory now lives in replayed conversation history driven by the prompt.

## AI interpretation layer

Ranking is split deliberately, and the split is the design point:

- **Deterministic (Python, `services/scraper`)** — budget hard cap, ASIN + product-family dedupe, must-have constraint filters, accessory rejection. This is safety; it must not move into the model.
- **AI-judged (web, `apps/web/app/api/`)** — spec interpretation and relevance ordering. This is judgment; hardcoding it goes stale as hardware evolves.

### `api/extract-specs/service.ts` — `enrichSpecsWithAI(products)`

The scraper's regexes stay as the **fast path** and are never deleted. Each scraped product now also carries `detail_text` (≤1200 chars of page evidence), `missing_spec_fields` (which of the 7 expected fields regex failed on), and `specs_confidence`. One batched `generateObject` call (≤24 products, `temperature: 0`) interprets only the missed fields, deriving `gpu_tier`/`cpu_tier` by extrapolating from naming conventions rather than a memorized table — so unseen hardware still places sensibly. **Merge is regex-authoritative:** AI values only fill nulls.

### `api/rerank/service.ts` — `rerankProducts({ intent, candidates })`

One batched `generateObject` call (≤30 candidates) returning `{ asin, score, reason, tradeoff, rank }`. `intent` is the user's own recent words, not a slot summary. The model can only **reorder, never inject** — ASINs absent from the input are discarded, so a bad response cannot resurface a deterministically filtered product.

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
