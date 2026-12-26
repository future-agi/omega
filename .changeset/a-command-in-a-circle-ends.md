---
"@omega/cli": patch
---

Fixed: in the full-screen chat, `/delegate`, `/btw` and the agent step of a saved workflow came back empty when the model took the same step again and again. They now end with an answer: what is done, what came back and what is missing.
