# ADR 0006 — Typed pipeline client as the only FastAPI seam

**Status:** Accepted · **Date:** 2026-09

## Context

The Next.js app and the FastAPI scraper are independently deployable, but the
boundary was informal: URL helpers in `app/api/scraper-client.ts`, raw `fetch`
in the agent tools and the YouTube summarizer, pipeline wire types mixed into
the agent request types, and a duplicate product/review schema in `page.tsx`.
Docker Compose also required the scraper to be healthy before the web container
could start, so the interface could not boot alone.

A leaky seam means a FastAPI URL change, a token-header tweak, or a response
shape change has to be hunted through the UI and the agent rather than through
one module.

## Decision

1. **`apps/web/lib/pipeline/` is the only integration surface.** Typed methods
   (`scrapeProducts`, `getRedditSentiment`, `getYouTubeTranscript`) own fetch,
   auth headers, and response guards. New call sites must use this client.
2. **Wire types live with the pipeline, not the agent.** FastAPI JSON is
   `lib/pipeline/types.ts`. Agent `AmazonScrapeResult` extends that with
   AI-only fields the pipeline never returns.
3. **HTTP is server-only.** `client.ts` and `config.ts` import `server-only`.
   The chat UI may import types and guards; it must not import the client. The
   browser continues to call only `POST /api/agent`.
4. **Compose does not couple process lifetime.** `depends_on` stays for the
   happy path (wait until `/health`) but `required: false` so the web service
   can start without the pipeline.

## Consequences

- A pipeline contract change has one TypeScript home. The cost is a small
  amount of duplication with the Python Pydantic models — there is no generated
  client, on purpose, because this repo validates JSON with hand-written `isX`
  guards and does not want a schema library.
- Importing the pipeline barrel from a client component now fails the build.
  That is the point; import `lib/pipeline/types.ts` instead.
- Running web without the pipeline is a valid deploy. Search and reviews then
  fail at request time with structured tool errors rather than a container that
  never starts.
