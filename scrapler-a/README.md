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

## Scraping Behavior (mirrors extension parser)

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
