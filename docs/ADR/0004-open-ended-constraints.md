# ADR 0004 — Open-ended constraints instead of fixed preference slots

**Status:** Accepted · **Date:** 2026-09

## Context

User preferences were held in a fixed slot object:

```
budget, screen, ram, gpu, cpu, size, storage, os, brand, productType, useCase, extras
```

Anything a shopper said that did not fit one of those keys was silently dropped.
In practice the dropped things were the decisive ones:

- "it has to stay quiet under load"
- "it needs to run Solidworks"
- "it has to last a full lecture day"
- "it shouldn't look like a gaming laptop"
- "decent Linux support would be good"

None of those are a slot. All of them change which laptop is the right answer.
Worse, the failure was invisible: the pipeline reported a confidently filled
state object while having discarded the shopper's actual requirement.

## Decision

Delete `SystemState`. Derive constraints the model names itself:

```ts
type UserConstraint = {
  label: string;                 // "fan noise", "Solidworks support"
  value: string;                 // in the shopper's own words
  importance: "hard" | "soft";   // deal-breaker vs preference
  confidence?: number;           // 0-1
};
```

New kinds of requirement need no code change. Constraints below a 0.5 confidence
threshold are treated as guesses and route nowhere.

Routing is deliberate and asymmetric:

- **Hard → the search**, but only for the four things the scraper genuinely
  parses (budget window, OLED, RTX, laptop product type). The model's own
  keywords always win; this only fills gaps, so a stated budget cannot be lost
  between the conversation and the code that enforces it.
- **Soft → the reranker**, as a prioritized free-form brief. Soft preferences
  reach nothing else in the pipeline — they are not searchable Amazon terms and
  the scraper has no field for them — so ordering is the only place they can
  honestly be honoured.

Extraction is one batched `generateObject` call started at request entry and
**never awaited before `streamText`**, so it runs beside the model's first step
instead of in front of it.

## Consequences

**Good**

- Requirements with no spec equivalent survive the trip and reach the ordering.
- The system stops pretending: it no longer reports a filled state object while
  having thrown away what the shopper actually said.
- No serial latency cost, because extraction overlaps step 0.
- Every failure path returns `fallbackRequirements` (no constraints, raw recent
  user text as the summary), so a dead model degrades routing, never the turn.

**Bad**

- **Labels are unstable.** "fan noise" and "quiet operation" are the same
  constraint with different names, and nothing normalizes them. Acceptable
  because the only consumer is another model reading free-form text; it would not
  be acceptable if anything aggregated or indexed on the label.
- **One more model call per turn.**
- **No compile-time shape.** The old slots were typed keys. These are validated
  with hand-written guards at the boundary and are otherwise free text.
- **Confidence is self-reported** by the model, and the 0.5 threshold is a
  judgment call, not a measured one.
