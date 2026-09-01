# Scraper API (FastAPI + Scrapling)

Backend service for Amazon product search, Reddit sentiment, and YouTube review verification.

## Development

From the repository root:

```bash
npm run dev
```

This starts the scraper and web app together. The API runs at [http://localhost:8000](http://localhost:8000).

To run only the scraper:

```bash
npm run dev:scraper
```

## Manual setup

`npm run dev` handles setup automatically. To bootstrap manually:

```bash
npm run setup
```

Or step by step:

```bash
cd services/scraper
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
uvicorn main:app --host 0.0.0.0 --port 8000 --reload
```

## Endpoints

- `GET /health`
- `GET /scrape?keywords=gaming+laptop&limit=48`
- `GET /scrape?keywords=gaming+laptop&limit=48&refresh=true` (bypass cache)
- `GET /scrape?keywords=gaming+laptop&limit=48&debug=true` (include ranking/filter diagnostics)
- `GET /api/verify-sentiment?model_name=Lenovo+Legion+5`
- `GET /api/verify-youtube?model_name=Lenovo+Legion+5`

## Scraping behavior

- Builds 3-4 query variants from the user's constraints and scrapes up to 2 Amazon search pages per variant.
- Tries browser-like HTTP fetches first, then falls back to Scrapling `StealthyFetcher` when Amazon serves sparse markup or blocks the direct path.
- Parses search cards with selector parsing first and regex fallback second.
- Dedupes by ASIN across all query variants/pages before ranking.
- Enriches top candidates with Amazon product-detail scraping to pull structured specs such as display type, GPU model, RAM, storage, size, and refresh rate.
- Applies deterministic filters before the LLM sees results:
  - Budget target plus a hard cap at `110%` of budget.
  - Hard rejects items above the hard cap.
  - Treats `<= budget` as preferred and `budget < price <= 110%` as stretch.
  - Honors explicit `OLED` and `RTX` must-have constraints, preferring strict matches before unknown-spec fallbacks.
- Uses GPU tier scoring instead of blanket penalties for RTX 40-series parts.
- Caches only ranked results that pass a minimum quality threshold.

## Web app integration

The web app connects via `NEXT_PUBLIC_SCRAPER_API_BASE_URL` in `apps/web/.env.local` (default `http://localhost:8000`).

## Tests

```bash
npm run test
```
