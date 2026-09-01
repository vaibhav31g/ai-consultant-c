# AI Consultant

Monorepo for the AI laptop shopping consultant: a Next.js web app backed by a FastAPI scraper service.

## Project structure

```
ai-consultant/
├── apps/
│   └── web/                 # Next.js frontend + API routes
├── services/
│   └── scraper/             # FastAPI scraper (Amazon, Reddit, YouTube)
├── scripts/                 # Setup and dev helpers
├── docker-compose.yml       # Containerized full-stack run
└── package.json             # Root scripts (single-command dev)
```

## Prerequisites

- Node.js 20+
- Python 3.11+ (3.9+ may work for local dev)
- Google AI API key (for chat/analysis features)

## Quick start (one command)

From the repository root:

```bash
npm install
npm run dev
```

That single command will:

1. Create the Python virtualenv in `services/scraper/.venv` (first run only)
2. Install Python dependencies (first run or when requirements change)
3. Copy `apps/web/.env.example` → `apps/web/.env.local` if missing
4. Start **both** services together:
   - Web app → [http://localhost:3000](http://localhost:3000)
   - Scraper API → [http://localhost:8000](http://localhost:8000)

Edit `apps/web/.env.local` and set your `GOOGLE_GENERATIVE_AI_API_KEY` before using chat features.

Press `Ctrl+C` to stop both services.

## Environment variables

| Variable | Location | Description |
|----------|----------|-------------|
| `GOOGLE_GENERATIVE_AI_API_KEY` | `apps/web/.env.local` | Google AI SDK key |
| `NEXT_PUBLIC_SCRAPER_API_BASE_URL` | `apps/web/.env.local` | Scraper base URL (default `http://localhost:8000`) |

See `apps/web/.env.example` for the template.

## Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | **Start everything** (web + scraper) |
| `npm run setup` | Bootstrap Python venv, deps, and env file |
| `npm run dev:web` | Start Next.js only |
| `npm run dev:scraper` | Start FastAPI only |
| `npm run build` | Production build for web app |
| `npm run start` | Run production web server |
| `npm run lint` | Lint web app |
| `npm run test` | Run scraper unit tests |

## Docker (production-like)

Run the full stack in containers:

```bash
docker compose up --build
```

- Web: [http://localhost:3000](http://localhost:3000)
- Scraper: [http://localhost:8000/health](http://localhost:8000/health)

Ensure `apps/web/.env.local` exists with your API key before starting.

## Services

- **Web** — Chat UI, keyword extraction, product analysis, and proxy routes to the scraper. See [apps/web/README.md](apps/web/README.md).
- **Scraper** — Amazon product search/ranking, Reddit sentiment, and YouTube review verification. See [services/scraper/README.md](services/scraper/README.md).
