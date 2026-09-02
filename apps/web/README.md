# Web App

Next.js 16 (App Router) frontend **and** the entire LLM layer of the project.
Every model call in the system lives here; the Python service never talks to a
model.

## Development

From the repository root:

```bash
npm install
npm run dev          # web (:3000) + scraper (:8000)
npm run dev:web      # web only — product search will fail without the scraper
```

First run copies `.env.example` → `.env.local`. Add your key:

```bash
GOOGLE_GENERATIVE_AI_API_KEY=your-key-here
SCRAPER_API_BASE_URL=http://localhost:8000
```

`SCRAPER_API_BASE_URL` is **not** `NEXT_PUBLIC_`: the browser never calls the
scraper directly, only server-side route handlers do, so the URL and the
optional shared secret must not be inlined into the client bundle. The old
`NEXT_PUBLIC_SCRAPER_API_BASE_URL` is still read as a fallback so an existing
`.env.local` keeps working.

See the root [README](../../README.md#environment-variables) for the full
variable table, including the optional `SCRAPER_API_TOKEN` shared secret and
`ENABLE_AGENT_TRACE`.

## Production build

```bash
npm run build
npm run start
```

The build does **not** require `GOOGLE_GENERATIVE_AI_API_KEY` — the routes read
it per request, not at module scope — which is why CI builds without a secret.

## Routes

| Route | Method | Purpose |
|---|---|---|
| `/api/agent` | POST | The whole conversation. A streaming tool-calling loop; this is the only route the UI calls. |
| `/api/youtube-review` | GET | Thin wrapper over `youtube-review/service.ts`. The agent imports that service in-process rather than making an internal HTTP hop; the route exists for direct testing. |
| `/api/extract-specs` | POST | AI spec interpretation, exposed for testing. Called in-process by the agent. |
| `/api/rerank` | POST | AI relevance ordering, exposed for testing. Called in-process by the agent. |
| `/api/debug/trace` | GET | Read-only agent execution trace. Dev-only unless `ENABLE_AGENT_TRACE` is set. |

`POST /api/agent` takes `{ messages, knownProducts? }` and returns a UI message
stream. There is no `systemState` on the wire any more — requirements are
derived server-side from the transcript.

## Layout

```
app/
├── page.tsx                    chat UI, product cards, stream parsing
└── api/
    ├── agent/
    │   ├── route.ts            streaming endpoint + step control
    │   ├── tools.ts            tool definitions, session state, pipeline calls
    │   ├── guardrails.ts       step cap, token budget, timeouts, dedupe cache
    │   ├── prompt.ts           system prompt and context blocks
    │   ├── requirements.ts     open-ended constraints, hard/soft routing
    │   ├── trace.ts            bounded in-memory request traces
    │   └── types.ts            agent request types + AI-enriched product fields
    ├── extract-specs/service.ts
    ├── rerank/service.ts
    ├── youtube-review/service.ts
    └── debug/trace/route.ts
lib/
├── http.ts                     JSON / error helpers (UI-safe)
└── pipeline/                   the only FastAPI integration surface
    ├── types.ts                pipeline wire types + isX guards (UI-safe)
    ├── config.ts               base URL + token (server-only)
    └── client.ts               scrape / reddit / youtube fetch (server-only)
```

`lib/pipeline/client.ts` is marked `server-only`. The chat UI must not import it;
import types from `lib/pipeline/types.ts` if the browser needs the product shape.
New FastAPI call sites go through this client — do not `fetch` the pipeline from
a route.

## Conventions

- **No schema library.** Request bodies and model output are validated with
  hand-written `isX` type guards. Do not introduce zod.
- **No new dependencies** without a good reason; the guardrails, the rate
  limiter and the trace buffer are all deliberately hand-rolled.
- Tool results are **returned, never thrown**: a failing tool produces
  `{ ok: false, error: { code, message, hint } }` that the model can read.

There are no automated tests in this workspace. CI runs `npm run lint`,
`tsc --noEmit`, and `npm run build`.

## How a turn works

See [`docs/ARCHITECTURE.md`](../../docs/ARCHITECTURE.md) for the full lifecycle,
the tool surface, and each guardrail.
