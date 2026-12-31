---
"@omega/studio-ui": patch
---

Fixed: the map counts the passes of a loop that ran: "Pass 1 of 7" where the loop went round seven times. It said "Pass 1 of 900", with the most passes that the loop may take. While a step runs, its card says both, "pass 2 · max 900".
