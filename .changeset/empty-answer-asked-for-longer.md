---
"@omega/cli": patch
---

Fixed: when a server answers a chat with something that is not a model's answer, such as a proxy's page or nothing at all, `omega chat -p`, `--json` and line mode ask up to 15 times again over about half a minute, as version 1.9.0 did, and not only 3 times over 4 seconds. A number given with `--max-retries` still counts as it is.
