---
"@omega/cli": patch
"@omega/studio-ui": patch
---

Fixed: in Studio, a click on a model call in the story now opens that call in the step's view, whichever answer comes first. The page asked twice for the step's calls, and when the two answers came in the other order, the step opened, but not at the call. It now asks once, and when that fails, the heading of the list no longer says that there were 0 calls. In Timing, the cost of a model with no price says so once, not twice.
