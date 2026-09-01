# ADR 0001 — Agentic tool loop instead of a fixed pipeline

**Status:** Accepted · **Date:** 2026-09

## Context

Every user turn ran the same hardcoded five-step pipeline:

```
/api/assistant-turn  →  /api/keywords  →  scraper /scrape  →  /api/chat | /api/analyze  →  review signals
```

That is four sequential model round-trips on every message, including "thanks".
It could not adapt. If a search returned two off-target results, the pipeline had
no step for "try different keywords" — it handed the model whatever came back and
asked it to write a recommendation over bad data. Adding any new capability meant
adding a route and an orchestration branch in `page.tsx`, which had grown into a
single large client component holding the entire state machine.

The routing decision — search now, or ask a question first — was itself a model
call (`INTENT_SEARCH` | `INTENT_INTERVIEW` | `INTENT_ANALYZE`) whose result was
then acted on by hand-written branching.

## Decision

Replace all of it with **one streaming tool-calling loop** at `POST /api/agent`.
The model gets four tools — `search_products`, `refine_search`,
`get_review_signals`, `compare_products` — and decides what to call, in what
order, and when it has enough to answer.

The pipeline routes are deleted, not deprecated.

## Consequences

**Good**

- A casual "thanks" costs one model call, not four.
- The model can recover: weak results lead to `refine_search` with better
  keywords, which the old pipeline structurally could not express.
- New capabilities are new tools, not new routes plus new client branching.
- Behaviour lives in one prompt and one tool surface instead of being smeared
  across four routes and a client orchestrator.

**Bad — and these are real**

- **Nondeterminism.** The same message can produce a different number of tool
  calls on different runs. The old pipeline was reproducible; this is not. Every
  guardrail in `guardrails.ts` exists because of this trade.
- **Unbounded cost, in principle.** A loop that plans its own work can spend
  arbitrarily. Mitigated with a hard 8-step ceiling and a per-request token
  budget, both of which *cut the model off* rather than asking it to stop.
- **Latency is less predictable.** A turn is now one to eight model calls plus
  whatever tools it triggers.
- **Guarantees have to be re-established in code.** The old pipeline guaranteed
  exactly one clarifying question with a flag. The prompt could only *request*
  that, so the guarantee was rebuilt by pinning `toolChoice` on step 0 (see the
  one-probe rule in `docs/ARCHITECTURE.md`).
- **Harder to debug.** You cannot read the code and know what happened. That is
  the direct reason `/api/debug/trace` exists.
