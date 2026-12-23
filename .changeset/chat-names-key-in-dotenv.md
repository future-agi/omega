---
"@omega/cli": patch
---

Fixed: when no model is connected and the `.env` of a folder you trust holds a provider key, the first screen of `omega chat` now names the variable and the command that uses it, `omega --env-file .env chat`. Before, it only said that no AI model is connected. The file is still not loaded by itself, and the value is never shown.
