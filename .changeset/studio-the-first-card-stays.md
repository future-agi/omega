---
"@omega/studio-ui": patch
"@omega/cli": patch
---

Fixed: In Omega Studio, a run that waits for several approvals at once opens with the first step's question and stays on it. The page had shown one of them and put another one in its place a moment later, where a click could approve the wrong one.
