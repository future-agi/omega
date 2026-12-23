---
"@omega/cli": patch
---

Fixed: `omega migrate` treats the values of names such as `PGPASS`, `SMTP_PASS` and `DB_PASS` as keys, and a password that begins with `$` too. They were written in clear into `.omega/mcp.json` of the project and printed by `--json`. The server gets them as before.
