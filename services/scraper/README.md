# Scraper API (FastAPI + Scrapling)

The data substrate: Amazon.ca product search and detail scraping, Reddit
sentiment, and YouTube review transcripts.

**No LLM calls happen in this service.** Everything here is deterministic —
parsing, filtering, dedupe and ranking. Model judgment lives entirely in the web
app, which is what makes the budget cap and the must-have filters something a
model cannot argue with. See
[`docs/ARCHITECTURE.md`](../../docs/ARCHITECTURE.md#the-ranking-split).

## Development

From the repository root:

```bash
npm run dev            # scraper + web together
npm run dev:scraper    # scraper only, http://localhost:8000
npm run test           # unit tests (stdlib unittest, not pytest)
```

`npm run setup` bootstraps `.venv` and installs `requirements.txt`. Manually:

```bash
cd services/scraper
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python -m uvicorn main:app --host 0.0.0.0 --port 8000 --reload
```

Single test file or case (cwd must be `services/scraper`):

```bash
.venv/bin/python -m unittest tests.test_main -v
.venv/bin/python -m unittest tests.test_security.RateLimiterTests.test_window_slides_so_old_hits_stop_counting
```

## Endpoints

| Endpoint | Purpose |
|---|---|
| `GET /health` | Liveness. Exempt from auth and rate limiting. |
| `GET /scrape?keywords=…&limit=48` | Ranked, deduped, filtered Amazon.ca candidates. |
| `GET /scrape?…&refresh=true` | Bypass the cache. |
| `GET /scrape?…&debug=true` | Include ranking and filter diagnostics. |
| `GET /api/verify-sentiment?model_name=…` | Reddit owner sentiment. |
| `GET /api/verify-youtube?model_name=…` | YouTube review transcript for one model. |

### `/scrape` response shape

```jsonc
{
  "data": [
    {
      "asin": "B0XXXXXXXX",
      "title": "…",
      "price": "$1,699.99",
      "url": "https://www.amazon.ca/dp/…",

      // Regex/selector-derived structured specs (gpu_model, cpu, ram,
      // storage, size, refresh_rate, display_type, …).
      "specs": { "gpu_model": "RTX 4060", "ram": "16GB" },

      // Up to 1200 chars of raw detail-page evidence. This is what the web
      // app's AI spec extractor reads to fill in what regex could not.
      "detail_text": "…",

      // Which of the 7 expected spec fields the deterministic parse missed.
      // Reported honestly instead of emitting silent nulls.
      "missing_spec_fields": ["cpu", "refresh_rate"],

      // 0-1 coverage score derived from missing_spec_fields.
      "specs_confidence": 0.714,

      // Why this item survived the filters, and how far it was relaxed.
      "match_flags": { "…": "…" },
      "score_breakdown": { "…": "…" },
      "fallback_level": "strict"
    }
  ],
  "debug": null   // populated only with &debug=true
}
```

`detail_text`, `missing_spec_fields` and `specs_confidence` exist specifically to
feed the AI fill-in layer. The service says what it does not know so the model
only has to interpret the gaps, never re-derive what regex already got right.

## Pipeline

`/scrape` runs, in order:

1. Build a `QueryProfile` from the raw query — budget window, OLED/RTX
   must-haves, product type.
2. Generate up to 4 query variants.
3. Scrape up to 2 Amazon search pages per variant, concurrently.
4. Dedupe by ASIN.
5. Enrich the top candidates by scraping their product-detail pages.
6. Deterministic filter and rank.
7. Dedupe again by derived product family.
8. Cache, if the results pass a quality threshold.

### Anti-bot strategy

- **Two-stage fetching.** A browser-header `httpx` request first. When the
  markup comes back sparse or carries Amazon's block marker, retry through
  Scrapling's `StealthyFetcher` (a real headless browser). The expensive path is
  the exception, not the default.
- **Layered parsing.** Selector parsing first, regex extraction as a fallback,
  so a markup change degrades quality instead of returning nothing.

### Deterministic filtering — this runs before any model sees a product

- Budget target with a **hard cap at 110% of budget**. Above the cap is a hard
  reject. `<= budget` is preferred; `budget < price <= 110%` is labelled a
  stretch pick.
- Explicit `OLED` and `RTX` must-haves are honoured, preferring strict matches
  over unknown-spec fallbacks.
- GPU scoring is **tiered**, not a blanket penalty.
- Accessories (cases, docks, chargers) are rejected.
- **Two-pass dedupe**: by ASIN, then by a product-family key built from title
  tokens (`PRODUCT_FAMILY_STOPWORDS`, `_BOUNDARY_TOKENS`) so five RAM variants of
  one laptop cannot fill the list.

## Caching

| Cache | File (system temp dir) | TTL |
|---|---|---|
| Amazon results | `scrapler_amazon_ca_cache.json` | 6 hours |
| Reddit sentiment | `scrapler_reddit_sentiment_cache.json` | 1 hour |
| YouTube reviews | `scrapler_youtube_review_cache.json` | 6 hours |

The Amazon cache entries carry `CACHE_ENTRY_VERSION`, currently **7**. **Bump it
whenever the cached shape or the ranking logic changes**, or stale entries will
be served against new logic. Only results that pass `_should_cache_results` are
stored.

## Security

Both controls are **opt-in**. With no environment variables set the service
behaves exactly as it always has, so a fresh clone and `npm run dev` need zero
configuration.

| Variable | Default | Effect |
|---|---|---|
| `SCRAPER_API_TOKEN` | unset (open) | When set, every request except `/health` and CORS preflight must carry `X-Scraper-Token` with the same value, or it gets a 401. Compared with `hmac.compare_digest`. |
| `SCRAPER_RATE_LIMIT_REQUESTS` | `120` | Per-IP requests allowed per window. |
| `SCRAPER_RATE_LIMIT_WINDOW_SECONDS` | `60` | Sliding-window length. Over the limit returns 429 with `Retry-After`. |
| `SCRAPER_ALLOWED_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | Comma-separated CORS allowlist. |
| `SCRAPER_TRUST_FORWARDED_FOR` | unset | Key the rate limiter off the first `X-Forwarded-For` hop. Only enable behind a trusted proxy — otherwise any client can mint unlimited buckets. |

Implementation notes:

- The rate limit is checked **before** the token, so a wrong token still
  consumes the bucket and the secret cannot be brute-forced for free.
- `/health` is exempt from both, because Docker's healthcheck polls it and
  carries no secret.
- The limiter is a plain in-process sliding window — no Redis, no new
  dependency. Limits are therefore **per worker**, which is a real limitation of
  running more than one.
- Successful and rejected responses carry `X-RateLimit-Limit` and
  `X-RateLimit-Remaining`.

Turn it on:

```bash
# services/scraper
SCRAPER_API_TOKEN=some-long-random-string npm run dev:scraper
# and set the SAME value as SCRAPER_API_TOKEN in apps/web/.env.local
```

## Web app integration

This service is a private data plane. The browser never calls it. The Next.js
app talks to it only through `apps/web/lib/pipeline/` (typed HTTP client,
server-side), using `SCRAPER_API_BASE_URL` in `apps/web/.env.local` (default
`http://localhost:8000`).

`scrapers/reddit.py` and `scrapers/youtube.py` are self-contained routers, each
with its own model-name sanitization, candidate ranking, parsing paths and
cache. Both return a structured "no signal" response rather than an error when
nothing matches — that contract is load-bearing for the agent's review tool.

## Conventions

- stdlib `unittest`, not pytest (despite the `pyproject.toml` section).
- `dataclass` / Pydantic models, module-private helpers prefixed `_`,
  module-level compiled regexes in SCREAMING_CASE near the top of the file.
