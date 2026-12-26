---
"@omega/studio": patch
"@omega/studio-ui": patch
---

Fixed: in **Timing**, a step of a LangGraph graph in Python shows what it was given, what it returned and the error it failed with. Its row had the time only, although the run's events hold the values. Where a value was not stored, because it was too long or content capture is off, the page says "Nothing was recorded." and no longer "It returned nothing." A public share of such a run holds what went into the graph and what came out, as before, not these values.
