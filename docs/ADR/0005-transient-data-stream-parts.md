# ADR 0005 — Transient data-stream parts so full payloads bypass model context

**Status:** Accepted · **Date:** 2026-09

## Context

The UI needs full product records: title, price, URL, every scraped spec, match
flags, fallback level, and complete Reddit and YouTube review payloads. A scrape
returns dozens of those, and the review payloads include summarized transcript
output.

The model needs almost none of it. It needs enough to pick three laptops and
explain why.

Under the old pipeline this was not a problem: the browser called the scraper
itself, so it already had the full records and the model was handed a separate
summary. Moving the scraper call server-side into a tool broke that. The naive
replacement is to return everything from the tool — but a tool result *is* model
context, and it is re-sent on every subsequent step. Dozens of full records,
multiplied by up to eight steps, is an enormous token bill for data the model
will never read.

## Decision

Split the two audiences explicitly.

- **To the model:** a compacted result — at most 20 products, titles truncated
  to 120 characters, specs flattened and clipped, nulls dropped.
- **To the browser:** the complete records, written from inside the tool as
  **transient `data-agent` stream parts** on the UI message stream
  (`writer.write({ type: "data-agent", data: event, transient: true })`).

`transient` is the load-bearing flag: those parts reach the client but are never
added to the message history, so they never enter model context on any later
step. The same channel carries live activity labels, which is how the UI shows
what the agent is doing right now.

## Consequences

**Good**

- Full-fidelity UI data costs **zero model tokens**, and costs nothing again on
  each subsequent step.
- Live progress ("Searching Amazon for…", "Found 18 products") comes from the
  place that actually knows, rather than being guessed at by the client.
- The compaction limit is a real cost control: `MAX_PRODUCTS_TO_MODEL` bounds the
  largest thing that can enter context from a tool.
- The browser never has to call the scraper directly, which is what allowed the
  base URL and shared secret to stop being `NEXT_PUBLIC_`.

**Bad**

- **Two representations of the same product** — one for the model, one for the
  client — that can drift apart. Both are built in `tools.ts` to keep the drift
  local.
- **The model cannot see what the user sees.** If someone asks about a product
  further down the list than the compaction cut, the model has to call
  `compare_products` to retrieve it from session state. That tool exists partly
  because of this decision.
- **Transient parts do not survive a reload.** They are not in message history by
  design, so client state has to be re-sent as `knownProducts` on the next
  request.
- **Non-obvious.** A reader who misses the `transient` flag will conclude the
  payloads are in context. It is commented at the write site for that reason.
