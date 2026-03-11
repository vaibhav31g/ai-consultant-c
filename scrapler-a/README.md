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

- Uses Scrapling `StealthyFetcher` to fetch Amazon search HTML.
- Parses search cards using selectors first: `[data-component-type="s-search-result"][data-asin]`.
- Normalizes price from `.a-offscreen` first, then whole/fraction fallback.
- Canonicalizes product URL to `https://www.amazon.ca/dp/{ASIN}`.
- Dedupes by ASIN and caps to one full Amazon page (`PAGE_SIZE = 48`).
- Uses regex fallback parsing if selector parsing is incomplete/empty.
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
