# `/api/rerank` — deterministic filters, AI ordering

Ranking is split into two layers that are deliberately different kinds of code.

## Layer 1 — deterministic (upstream, `services/scraper/main.py`)

Runs before anything here, and stays code:

- budget hard cap — reject anything above 110% of the shopper's budget
- ASIN dedupe, then product-family dedupe
- explicit must-have constraint filters (OLED, RTX)
- accessory / non-laptop rejection

These are **safety**. They are cheap, auditable, and testable without a model.
Showing a $2,400 machine to a $900 shopper, or a laptop sleeve as a laptop, is a
bug that no amount of model quality excuses. Deleting this layer would be a real
regression, not a simplification.

## Layer 2 — AI-judged (this directory)

Relevance **ordering** of whatever survived layer 1, plus a per-product `reason`
and honest `tradeoff`.

This replaces hand-tuned numeric scoring — GPU tier weights, budget-zone
bonuses, spec-value points, gaming-signal boosts. Nobody could justify those
constants, and each one encoded a snapshot of today's hardware: a new GPU or CPU
generation ranked wrong until someone edited a tier table. The prompt instead
asks the model to infer relative capability **from the model names themselves**
(vendor, generation digits, tier suffix, wattage/memory figures) and to judge
each part against the other candidates and the shopper's actual words. New
hardware ranks sensibly with no code change.

## The contract

**Filters can reject. The model can only reorder.**

The model never sees a product the filters excluded, and `mergeModelRanking`
ignores any ASIN in the model output that was not in the input — so a bad or
adversarial model response can degrade the *ordering*, but can never surface an
out-of-budget or out-of-constraint product.

## Failure behaviour

`rerankProducts` never throws and never rejects. Model error, timeout (25s),
missing API key, or malformed output all return the input order unchanged with
`score`/`reason`/`tradeoff` set to `null` and `rank` still assigned. It runs
inside an agent tool where an exception would kill the whole user turn; a
degraded ordering beats a dead request.

Model output is validated with hand-written `isX` guards (repo convention — no
zod, no new dependencies) even though a JSON schema is sent, because schema
adherence is provider best-effort rather than a guarantee.

## Cost shape

**One batched `generateObject` call for the entire candidate list** (capped at
`MAX_RERANK_CANDIDATES`, 30). Never one call per product.
