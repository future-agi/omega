---
"@omega/core": patch
---

Fixed: the traces of a chat with `--backend openai` and your own server behind `OPENAI_BASE_URL` name that server (`server.address`, `server.port`) and the defaults Omega added to a request now, as those of a chat with `--model openai/<name>` do.
