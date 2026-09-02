# Architecture

How a message becomes a recommendation, and why each piece sits where it does.

- [Request lifecycle](#request-lifecycle)
- [Service boundary](#service-boundary)
- [The tool surface](#the-tool-surface)
- [Guardrails](#guardrails)
- [The requirements layer](#the-requirements-layer)
- [The ranking split](#the-ranking-split)
- [The scraper pipeline](#the-scraper-pipeline)
- [Caching](#caching)
- [Observability](#observability)
- [Security](#security)

---

## Request lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant R as POST /api/agent
    participant Q as requirements.ts
    participant M as Gemini 2.5 Flash
    participant T as Tool layer
    participant S as FastAPI scraper
    participant A as AI judgment layers

    B->>R: messages + knownProducts
    R->>Q: deriveUserRequirements — started, NOT awaited
    R->>M: streamText, step 0
    Note over R,M: Requirement extraction runs beside step 0,<br/>not in front of it. The user never waits<br/>on a serial round trip.

    alt Probe already spent and there is signal to search on
        R->>M: toolChoice pinned to search_products
    end

    M->>T: search_products, keywords
    T->>Q: await resolved requirements
    T->>S: GET /scrape
    S-->>T: deterministically filtered candidates
    T->>A: enrichSpecsWithAI — fill only regex misses
    T->>A: rerankProducts — reorder only
    T-->>B: transient data-agent part, full records
    T-->>M: compacted product list, max 20

    opt Top picks only
        M->>T: get_review_signals
        par
            T->>S: GET /api/verify-sentiment — Reddit
        and
            T->>S: GET /api/verify-youtube — YouTube
        end
        T-->>M: blended score, 75% YouTube / 25% Reddit
    end

    M-->>B: streamed markdown recommendation
```

In prose:

1. **Entry.** `route.ts` validates `{ messages, knownProducts? }` with
   hand-written guards, replays at most the last 12 messages, and computes the
   probe state deterministically from history — the route is stateless, so
   "has a clarifying question already been asked?" is recomputed every request
   rather than remembered.
2. **Parallel extraction.** `deriveUserRequirements(messages)` is fired and
   *not* awaited. `createRequirementsHandle` exposes `peek()` (non-blocking,
   used for prompt assembly) and `get()` (awaited inside tools, which cannot run
   before step 0 finishes anyway). Every failure path returns
   `fallbackRequirements`, so a dead model degrades routing, never the turn.
3. **The loop.** `streamText` with a tool surface, `stopWhen: stepCountIs(8)`,
   and a `prepareStep` hook that controls what the model is allowed to do on
   each step.
4. **Search.** Hard constraints are folded into the keyword string, the scraper
   returns filtered candidates, and the two AI judgment layers run on the web
   side.
5. **Reviews.** Reddit and YouTube in parallel, per product, for top picks only.
6. **The answer.** Streamed markdown.

### Why progress reaches the browser without entering the model's context

Tools write **transient `data-agent` stream parts** directly to the UI message
stream. The client gets complete scrape records and review payloads — everything
it needs to render product cards — while the model receives only a compacted,
truncated summary of at most 20 products.

That split is the reason full-fidelity UI data costs zero model tokens.
`page.tsx` parses those SSE frames and maps activity phases onto its existing
loading flags plus an `agentActivity` label.

---

## Service boundary

The browser never talks to FastAPI. The chat UI posts only to `POST /api/agent`.
Every Amazon / Reddit / YouTube call goes through `apps/web/lib/pipeline/`, a
server-only client with the pipeline's wire types and `isX` guards.

```
Browser  →  Next.js UI
              ↓  POST /api/agent
           Agent + LLM judgment
              ↓  lib/pipeline (typed HTTP)
           FastAPI data pipeline
```

`lib/pipeline/types.ts` is the contract: it matches the Pydantic models and is
safe to import from client components. `lib/pipeline/client.ts` is marked
`server-only` so a UI import fails the build. AI-enriched fields (`ai_specs`,
`ai_score`, …) are attached in `tools.ts` after judgment; they are not part of
the pipeline response.

The two services deploy independently. Compose waits on `/health` when both are
started, but `required: false` lets the web container boot without the pipeline.

---

## The tool surface

| Tool | Input | Does | Failure mode |
|---|---|---|---|
| `search_products` | `keywords`, optional `limit` | Calls the scraper, applies AI spec fill and AI reranking, stores results in session state, returns ≤20 compacted products | Structured `timeout` / `upstream_error`; an empty result set returns `ok` with a note suggesting `refine_search` |
| `refine_search` | `previous_keywords`, `reason`, optional `new_keywords` | Re-runs the search. If the model supplies no new keywords, the server relaxes the old ones deterministically — drops the budget phrase, then trims the tail token | Same as `search_products` |
| `get_review_signals` | `model_name` | Reddit sentiment and a summarized YouTube verdict in parallel, blended 75/25 | Never errors: returns a structured "no signal" result, plus `reddit_error` / `youtube_error` when one side failed |
| `compare_products` | `asins`, optional `criteria` | Returns full stored records for ASINs already seen this request | `no_data` when none of the ASINs are in the session |

Every tool input is validated with a hand-written `isX` guard before use, and
every tool **returns** its errors as `{ ok: false, error: { code, message, hint } }`
rather than throwing. The model reads the hint and routes around the failure;
one dead upstream degrades a turn instead of killing it.

---

## Guardrails

All of these live in `agent/guardrails.ts` and are wired in `agent/route.ts`.
They exist because an agent that plans its own work can also loop forever,
overspend, or hang.

| Guardrail | Mechanism | What it prevents |
|---|---|---|
| **Step ceiling** | `stopWhen: stepCountIs(8)`; `prepareStep` returns `activeTools: []` and `toolChoice: "none"` on the final step | An endless tool loop. The model is *forced* to produce text rather than asked to |
| **Token budget** | Usage accumulated in `onStepFinish`; once over, tools are stripped and every `execute` returns `budget_exceeded` | A runaway turn costing unbounded money |
| **Per-tool timeouts** | `runWithTimeout`, 30s search / 20s reviews. The returned promise **never rejects** | A hung scrape hanging the whole request |
| **Duplicate suppression** | Stable-stringified `toolName + args` cache, per request | The model re-running the identical search and paying twice |
| **Limit clamping** | `clampSearchLimit` bounds a model-supplied `limit` to 8-60 | A model asking for 5000 listings |
| **Reorder-only reranking** | ASINs absent from the reranker's input are discarded from its output | A model resurfacing a product the budget filter rejected |
| **One-probe rule** | `assessProbeState` recomputed from history; when the probe is spent, `prepareStep` pins step 0 to `toolChoice: search_products` | Interrogation. The model cannot ask a second clarifying question because it is not allowed to produce text on that step |

The one-probe rule deserves emphasis: the pre-agent pipeline guaranteed exactly
one clarifying question with a state flag. Moving to an agent briefly turned that
guarantee into a prompt instruction — which is a request, not a guarantee. Pinning
`toolChoice` makes it deterministic again while leaving everything else to the
model. `prompt.ts:buildProbeDirectiveBlock` tells the model where it stands so
the forced call is not a surprise.

---

## The requirements layer

There is **no fixed slot list**. The original `SystemState`
(budget / screen / ram / gpu / cpu / size / storage / os / brand / productType /
useCase / extras) silently dropped anything that did not fit a key — and the
dropped things were often the decisive ones: "quiet under load", "runs
Solidworks", "lasts a full lecture day", "doesn't look like a gaming laptop".

```ts
type UserConstraint = {
  label: string;                    // named by the model, e.g. "fan noise"
  value: string;                    // in the shopper's own terms
  importance: "hard" | "soft";      // deal-breaker vs preference
  confidence?: number;              // 0-1
};
```

Constraints below `MIN_ROUTING_CONFIDENCE` (0.5) are treated as guesses and route
nowhere.

Routing is the point of the split:

- **Hard → the search.** `applyHardConstraintsToKeywords` folds them into the
  scraper query, but **only for what `_build_query_profile` actually parses**:
  the budget window, OLED, RTX, and laptop product-type detection. The model's
  own keywords always win; this only fills gaps. The reason it exists at all is
  that the scraper is the only place a budget cap is enforced, so a stated budget
  must not be lost between the conversation and the code that caps it.
  Injecting anything else would be noise in an Amazon query.
- **Soft → the reranker.** `buildRerankIntent` builds a prioritized brief. Soft
  preferences reach *nothing else* in the pipeline — they are not searchable
  Amazon terms and the scraper has no field for them — so ordering is the only
  place they can honestly be honoured.

---

## The ranking split

```mermaid
flowchart LR
    RAW["Raw Amazon listings"]

    subgraph DET["Deterministic — Python, services/scraper"]
        F1["Budget hard cap at 110%"]
        F2["Accessory rejection"]
        F3["Must-have filters: OLED, RTX"]
        F4["ASIN and product-family dedupe"]
    end

    subgraph JUD["AI judgment — TypeScript, apps/web"]
        J1["extract-specs<br/>fills ONLY fields regex missed"]
        J2["rerank<br/>orders survivors, reorder only"]
    end

    OUT["Ranked candidates"]

    RAW --> F1 --> F2 --> F3 --> F4 --> J1 --> J2 --> OUT
    J2 -.->|"failure, timeout, no key"| OUT
```

**Deterministic first, always.** The model never sees a product that violated a
hard rule, so it cannot recommend one. Safety is code; judgment is the model.

### `extract-specs/service.ts` — `enrichSpecsWithAI(products)`

The scraper's regexes stay as the **fast path** and are never deleted. Each
scraped product carries `detail_text` (≤1200 chars of page evidence),
`missing_spec_fields`, and `specs_confidence`. One batched `generateObject` call
(≤24 products, `temperature: 0`) interprets **only the missed fields**, deriving
`gpu_tier` and `cpu_tier` by extrapolating from naming conventions rather than a
memorized table — so hardware released after this code was written still places
sensibly.

**The merge is regex-authoritative: AI values only ever fill nulls.**

### `rerank/service.ts` — `rerankProducts({ intent, candidates })`

One batched `generateObject` call (≤30 candidates) returning
`{ asin, score, reason, tradeoff, rank }`. `intent` is the prioritized
requirements brief — free-form text, never a slot object, because interpreting
language is the whole job.

The model can **only reorder, never inject**: ASINs absent from the input are
discarded.

### Both degrade instead of throwing

They run inside an agent tool, so failure must not kill the request. Missing or
invalid API key, model error, 25s timeout, or malformed output all return the
scraper's own output unchanged. **`score: null` means "judgment unavailable", not
"scored zero"** — a distinction the UI has to respect.

`tools.ts:applyAiJudgment` chains the two and runs them **outside** the 30s
search timeout on purpose: both self-limit, and stacking them inside the scrape
budget would make a slow model look like a scraper failure.

---

## The scraper pipeline

```mermaid
flowchart TD
    Q["Raw query string"] --> P["Build QueryProfile<br/>budget window, OLED, RTX, product type"]
    P --> V["Up to 4 query variants"]
    V --> F["Fetch: 2 search pages per variant, concurrent"]
    F --> H{"Markup sparse<br/>or block marker?"}
    H -->|"no"| PARSE["Parse: selectors first, regex fallback"]
    H -->|"yes"| ST["Retry via Scrapling StealthyFetcher"]
    ST --> PARSE
    PARSE --> D1["Dedupe by ASIN"]
    D1 --> E["Enrich top candidates<br/>scrape product detail pages"]
    E --> FILT["Deterministic filter and rank"]
    FILT --> D2["Dedupe by product family"]
    D2 --> C{"Passes quality<br/>threshold?"}
    C -->|"yes"| CACHE["Write cache entry, version 7"]
    C -->|"no"| SKIP["Return without caching"]
```

### Two-stage fetching

The `httpx` path with browser headers is fast and cheap and handles most
requests. Scrapling's `StealthyFetcher` — a real headless browser — is the
fallback, triggered by sparse markup or Amazon's `CAPTCHA_BLOCK_MARKER`. Paying
browser cost on every request would make the service unusably slow; never paying
it would make the service fail whenever Amazon gets suspicious.

### Layered parsing

Selector parsing first, regex extraction second. When Amazon reshuffles its card
markup, results get worse rather than disappearing.

### Deterministic filtering

- Budget target plus a **hard cap at 110%**; above the cap is a hard reject,
  `<= budget` is preferred, in between is a labelled stretch pick.
- Explicit OLED and RTX must-haves prefer strict matches over unknown-spec
  fallbacks.
- GPU scoring is **tiered**, not a blanket penalty.
- Accessories are rejected outright.

### Two-pass dedupe

By ASIN across every variant and page, then by a derived product-family key built
from title tokens (`PRODUCT_FAMILY_STOPWORDS`, `_BOUNDARY_TOKENS`). Without the
second pass, five RAM configurations of the same laptop fill the whole list.

---

## Caching

| Cache | File in system temp dir | TTL | Versioned |
|---|---|---|---|
| Amazon results | `scrapler_amazon_ca_cache.json` | 6h | `CACHE_ENTRY_VERSION = 7` |
| Reddit sentiment | `scrapler_reddit_sentiment_cache.json` | 1h | no |
| YouTube reviews | `scrapler_youtube_review_cache.json` | 6h | no |

Flat JSON files in the system temp directory — no database, no cache server.

**`CACHE_ENTRY_VERSION` must be bumped whenever the cached shape or the ranking
logic changes**, otherwise entries written by the old logic are served against
the new logic and the change appears not to work. Only results passing
`_should_cache_results` are stored, so a bad scrape does not poison the cache for
six hours.

Within a single agent request there is a second, much shorter-lived cache: the
duplicate-tool-call suppressor in `guardrails.ts`.

---

## Observability

`agent/trace.ts` keeps a bounded ring buffer of the last 50 requests, held on
`globalThis` — Next.js bundles route handlers separately, so a module-level
buffer would give `/api/agent` and `/api/debug/trace` different instances and the
endpoint would report empty forever.

Each trace records: status and total latency, step count, every tool call with
compacted arguments plus duration and ok/error outcome, accumulated token usage
with an estimated cost, whether the first step was force-pinned to search,
whether the token budget was exceeded, and whether either AI judgment layer
degraded.

Reader:

```bash
curl "http://localhost:3000/api/debug/trace?format=text"   # human view
curl "http://localhost:3000/api/debug/trace?limit=5"       # JSON
```

Two honesty notes about it:

- **Cost is an estimate**, computed from hardcoded published Gemini 2.5 Flash
  list prices and the SDK's reported token counts. It is not billing data and it
  goes stale when Google changes prices.
- **Reranker degradation is detected exactly** (the fallback path is the only one
  that returns a null score for every product). **Spec-extractor degradation is
  inferred** from the merged `source` markers, so it can read as false when the
  regexes happened to cover everything.

The endpoint is available in development and hidden behind `ENABLE_AGENT_TRACE`
in production, because it exposes user search keywords and token spend.

---

## Security

The scraper makes outbound requests to Amazon, Reddit and YouTube on every cache
miss. Left open on the internet it is an open proxy that burns someone else's
rate limits, so `services/scraper/security.py` adds two controls — both
**opt-in**, so a fresh clone still runs with zero configuration:

- **Shared secret.** With `SCRAPER_API_TOKEN` set, every request except `/health`
  and CORS preflight must carry a matching `X-Scraper-Token`
  (`hmac.compare_digest`). Unset or blank means open — a blank value is never
  read as "the empty string is the password". The web app sends the header only
  when its own `SCRAPER_API_TOKEN` is set.
- **Per-IP rate limiting.** An in-process sliding window, 120 requests / 60s by
  default, `/health` exempt. Checked **before** the token so a wrong token still
  consumes the bucket and the secret cannot be brute-forced for free. Responses
  carry `X-RateLimit-Limit` / `X-RateLimit-Remaining`; rejections carry
  `Retry-After`.

Middleware ordering matters: the guard is registered before `CORSMiddleware` is
added, which makes CORS the outermost layer — otherwise a 401 or 429 would come
back without CORS headers and a browser would report it as a network error.

CORS origins are env-configurable (`SCRAPER_ALLOWED_ORIGINS`), defaulting to
localhost:3000. `X-Forwarded-For` is honoured for rate-limit keying only when
`SCRAPER_TRUST_FORWARDED_FOR` is set, because otherwise any client could mint
unlimited buckets by inventing the header.

Known limitations, stated rather than hidden: the limiter is process-local, so
limits are per worker; and traces live in memory, so they vanish on restart and
are not shared across instances.
