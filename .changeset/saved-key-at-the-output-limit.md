---
"@omega/cli": patch
---

Fixed: When the model's output limit cuts a chat reply in the middle of a saved key, `omega chat` now replaces both parts of the key with `[redacted]`: on the screen, with `-p`, `--json`, `--json --events` and `--output-schema`, in the saved chat and in the next request to the model. One or two characters directly before the cut stay, as in every other text that is cut.
