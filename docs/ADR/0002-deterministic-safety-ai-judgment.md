# ADR 0002 — Safety filters stay deterministic; judgment moves to the model

**Status:** Accepted · **Date:** 2026-09

## Context

Once the agent could reason over candidates (ADR 0001), the obvious next move
was to let it do more of the ranking. Amazon results are noisy, hardware naming
changes constantly, and a hand-written scoring function is a maintenance burden
that goes stale.

But ranking is not one job. It is two, and they have opposite failure modes:

- Deciding that a $2,900 laptop does not belong in a $1,500 search is a **rule**.
  Getting it wrong is a broken product.
- Deciding whether an RTX 4060 machine with a 16-inch matte screen better serves
  someone who said "quiet, and it shouldn't look like a gaming laptop" is
  **judgment**. Getting it wrong is a mediocre ordering.

A model is bad at the first and good at the second. Code is the reverse.

## Decision

Split ranking along that line and enforce the boundary.

**Deterministic, in Python, before any model sees a product:** budget hard cap at
110% of the stated budget, ASIN and product-family dedupe, must-have constraint
filters (OLED, RTX), accessory rejection.

**AI-judged, in TypeScript, after the filters:** spec interpretation and
relevance ordering.

The boundary is enforced, not just documented. The reranker can only reorder:
ASINs absent from its input are discarded from its output, so a hallucinated or
malformed response cannot resurface a filtered-out product.

## Consequences

**Good**

- A budget violation is structurally impossible, not merely unlikely. No prompt
  wording, model swap, or jailbreak changes that.
- The ordering understands requirements that have no spec column, which is where
  most of the perceived quality lives.
- New hardware generations do not need a code change to be ranked sensibly.
- The two halves fail independently: a dead model degrades ordering while the
  budget cap keeps working.

**Bad**

- **Two ranking systems to reason about.** "Why is this product first?" now has
  two possible answers, in two languages, in two services.
- **Ordering is nondeterministic.** Identical input can produce different orders
  across runs. Acceptable for ordering; it would not be acceptable for filtering,
  which is the point of the split.
- **Cost and latency per search.** The rerank call is an extra model round-trip,
  which is why it self-limits at 25s and runs outside the scrape timeout.
- **A tempting boundary to erode.** Every future "just let the model handle it"
  idea has to be checked against which half it belongs to.
