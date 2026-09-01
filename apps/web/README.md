# Web App

Next.js frontend for the AI laptop shopping consultant.

## Development

From the repository root:

```bash
npm install
npm run dev
```

This starts the web app and scraper together. The app runs at [http://localhost:3000](http://localhost:3000).

To run only the web app:

```bash
npm run dev:web
```

## Setup

On first run, `npm run dev` automatically:

- Creates `apps/web/.env.local` from `.env.example` if missing
- Sets up the Python scraper environment

Add your Google AI API key to `apps/web/.env.local`:

```bash
GOOGLE_GENERATIVE_AI_API_KEY=your-key-here
NEXT_PUBLIC_SCRAPER_API_BASE_URL=http://localhost:8000
```

## Production build

```bash
npm run build
npm run start
```

## API routes

| Route | Purpose |
|-------|---------|
| `/api/chat` | General chat |
| `/api/assistant-turn` | Multi-turn assistant |
| `/api/keywords` | Extract search keywords |
| `/api/analyze` | Product analysis |
| `/api/youtube-review` | YouTube review verification |

Product search and review features require the scraper service. It starts automatically with `npm run dev`. See [services/scraper/README.md](../../services/scraper/README.md).
