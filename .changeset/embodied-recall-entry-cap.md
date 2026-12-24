---
"@omega/core": patch
---

Fixed: an embodied recall block (`EmbodiedMemoryLoop.recall` and the layered memory's recall) repeats at most 2,000 characters of each recalled memory, so a long earlier answer is no longer sent again in full with every later request.
