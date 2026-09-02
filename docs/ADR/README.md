# Architecture Decision Records

Short records of the decisions that shaped this project, each with the downside
written down. They are historical: a superseded ADR gets a new record rather
than an edit.

| # | Decision | Status |
|---|---|---|
| [0001](0001-agentic-tool-loop.md) | Agentic tool loop instead of a fixed 5-step pipeline | Accepted |
| [0002](0002-deterministic-safety-ai-judgment.md) | Safety filters stay deterministic in Python; judgment moves to the model | Accepted |
| [0003](0003-regex-fast-path-with-ai-fill.md) | Keep the regex fast path and have AI fill only its misses | Accepted |
| [0004](0004-open-ended-constraints.md) | Open-ended constraints instead of fixed preference slots | Accepted |
| [0005](0005-transient-data-stream-parts.md) | Transient data-stream parts so full payloads bypass model context | Accepted |
| [0006](0006-pipeline-client.md) | Typed pipeline client as the only FastAPI seam | Accepted |

Format: context, decision, consequences. Consequences include the costs, because
an ADR that only lists benefits is marketing.
