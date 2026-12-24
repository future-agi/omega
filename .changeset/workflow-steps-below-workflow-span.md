---
"@omega/core": patch
---

Fixed: when a workflow joins a caller's trace (`traceParent`, or a `traceparent` header on `omega serve`), the runs of its agent, `workflow` and `map` steps hang below the workflow in the exported trace. Before, each of them was a top span of its own beside the workflow's steps. A remote A2A agent in a caller's trace hangs below its caller too.

Upgrade: nothing to do. In such a trace, the `traceParent.spanId` that a step's `run.started` or `workflow.started` event records is now the span of the workflow run around it, not the caller's. The trace id does not change.
