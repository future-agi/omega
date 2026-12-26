---
"@omega/cli": patch
---

Fixed: `omega society run --token-budget` and the `Usage` line of its report now count an answer from the Future AGI gateway that began and never ended, also the second one in a row. The gateway may charge for it and reports no tokens, so they are an estimate: the prompt and the part that came.
