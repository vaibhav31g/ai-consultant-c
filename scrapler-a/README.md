# Scrapler API (FastAPI + Scrapling)

## Setup

```bash
cd /Users/vaibhavgrover/Project/ai-consultant-c/scrapler-a
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

## Run

```bash
uvicorn main:app --host 0.0.0.0 --port 8000 --reload
```

## Endpoints

- `GET /health`
- `GET /scrape?keywords=gaming+laptop&limit=48`
- `GET /scrape?keywords=gaming+laptop&limit=48&refresh=true` (bypass cache)

## Scraping Behavior (mirrors extension parser + backend relevance layer)

- First tries a browser-like HTTP fetch with the same "human" headers used by
  the extension background worker.
- Parses raw HTML using a DOM-style path (`BeautifulSoup`) similar to the
  extension's `DOMParser` strategy.
- Parses search cards using selectors first: `[data-component-type="s-search-result"][data-asin]`.
- Normalizes price from `.a-offscreen` first, then whole/fraction fallback.
- Canonicalizes product URL to `https://www.amazon.ca/dp/{ASIN}`.
- Dedupes by ASIN and caps to one full Amazon page (`PAGE_SIZE = 48`).
- Uses regex fallback parsing if selector parsing is incomplete/empty.
- Falls back to Scrapling `StealthyFetcher` only if direct HTTP parsing does not
  return usable results.
- Detects Amazon bot-block page text and returns HTTP `429`.
- Applies deterministic relevance ranking per query (keyword/spec coverage, budget
  sensitivity, accessory de-prioritization for non-accessory searches).
- Applies budget-aware ranking banding around detected cap (targets roughly
  `~85%` to `~115%` of budget first, then relaxes only if inventory is too thin).
- De-prioritizes older GPU generations (including RTX 40-series and older) unless
  explicitly requested in the query.
- Uses a short-lived on-disk cache (`6h` TTL) keyed by normalized query for more
  consistent results across app sessions.

Response shape:

```json
{
  "data": [
    {
      "asin": "B0XXXXXXXX",
      "title": "Product title",
      "price": "$1299.99",
      "url": "https://amazon.ca/dp/B0XXXXXXXX"
    }
  ]
}
```

## Web App Integration

Set this in `web-app/.env.local`:

```bash
NEXT_PUBLIC_SCRAPER_API_BASE_URL=http://localhost:8000
```
