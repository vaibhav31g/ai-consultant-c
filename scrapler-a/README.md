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
- `GET /scrape?keywords=gaming+laptop&limit=48&debug=true` (include ranking/filter diagnostics)
- `GET /api/verify-sentiment?model_name=Lenovo+Legion+5`
- `GET /api/verify-youtube?model_name=Lenovo+Legion+5`

## Scraping Behavior

- Builds 3-4 query variants from the user's constraints and scrapes up to 2
  Amazon search pages per variant.
- Tries browser-like HTTP fetches first, then falls back to Scrapling
  `StealthyFetcher` when Amazon serves sparse markup or blocks the direct path.
- Parses search cards with selector parsing first and regex fallback second.
- Dedupes by ASIN across all query variants/pages before ranking.
- Enriches top candidates with Amazon product-detail scraping to pull structured
  specs such as display type, GPU model, RAM, storage, size, and refresh rate.
- Applies deterministic filters before the LLM sees results:
  - Budget target plus a hard cap at `110%` of budget.
  - Hard rejects items above the hard cap.
  - Treats `<= budget` as preferred and `budget < price <= 110%` as stretch.
  - Honors explicit `OLED` and `RTX` must-have constraints, preferring strict
    matches before unknown-spec fallbacks.
- Uses GPU tier scoring instead of blanket penalties for RTX 40-series parts.
- Caches only ranked results that pass a minimum quality threshold.

Response shape:

```json
{
  "data": [
    {
      "asin": "B0XXXXXXXX",
      "title": "Product title",
      "price": "$1299.99",
      "url": "https://amazon.ca/dp/B0XXXXXXXX",
      "specs": {
        "display_type": "OLED",
        "gpu_model": "RTX 4070"
      },
      "match_flags": {
        "budget_zone": "in_budget",
        "strict_match": true
      },
      "score_breakdown": {
        "score": 141.2
      },
      "fallback_level": "strict"
    }
  ],
  "debug": {
    "query_profile": {
      "target_budget": 3000.0,
      "hard_cap": 3300.0
    }
  }
}
```

## Web App Integration

Set this in `web-app/.env.local`:

```bash
NEXT_PUBLIC_SCRAPER_API_BASE_URL=http://localhost:8000
```
