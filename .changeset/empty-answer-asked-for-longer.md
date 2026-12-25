---
"@omega/cli": patch
---

Fixed: when a server answers a chat with something that is not a model's answer, such as a proxy's page or nothing at all, `omega chat -p`, `--json` and line mode ask again for up to 44 seconds, as version 1.9.0 did, and not only for 4. A number given with `--max-retries` still counts as it is.
