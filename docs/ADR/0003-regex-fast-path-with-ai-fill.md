# ADR 0003 — Keep the regex fast path; AI fills only its misses

**Status:** Accepted · **Date:** 2026-09

## Context

Specs are pulled out of Amazon titles and detail pages with a pile of compiled
regexes (`RAM_PATTERN`, `STORAGE_PATTERN`, `CPU_PATTERN`, `RTX_PATTERN`, and so
on). They work well on conventional listings and cost nothing. They fail on
unusual phrasing, on marketing-heavy titles, and — structurally — on hardware
naming conventions that did not exist when the regexes were written.

The tempting move was to delete them and let the model read the page text. That
would mean paying model tokens to re-derive `16GB` from the string `16GB`, on
every product, forever, and losing a deterministic answer for a probabilistic
one on the easy 80%.

## Decision

Keep the regexes as the **fast path**. Have the scraper report what it *failed*
to extract, and have the model interpret only that.

Each scraped product now carries `detail_text` (≤1200 chars of page evidence),
`missing_spec_fields` (which of the 7 expected fields regex missed), and
`specs_confidence`. One batched `generateObject` call per search — never one per
product — fills the gaps at `temperature: 0`.

**The merge is regex-authoritative: AI values may only fill nulls.** A model
never overwrites a value the deterministic parser already produced.

Derived fields like `gpu_tier` and `cpu_tier` are extrapolated from naming
conventions rather than a memorized lookup table, so unseen hardware still places
sensibly.

## Consequences

**Good**

- The common case stays free, instant, and deterministic.
- Coverage improves exactly where the deterministic parser is weak.
- Regex output can never be corrupted by a model, because it is never
  overwritten.
- Reporting misses honestly is what makes the whole thing possible: the service
  says what it does not know instead of emitting silent nulls.

**Bad**

- **Two sources of truth per field**, with a merge rule that has to be respected
  everywhere. `source: "regex" | "mixed" | "ai"` exists to keep that visible.
- **Extra latency and cost per search**, bounded by batching and a 24-product cap.
- **A confidence number that is only a coverage ratio.** `specs_confidence`
  measures how many fields were resolved, not whether they are correct.
- **Silent degradation.** When the model is unavailable the products simply keep
  their nulls, which looks identical to "regex covered everything". That gap is
  why trace-level degradation detection for this layer is inferred and labelled
  as inferred, rather than claimed as exact.
