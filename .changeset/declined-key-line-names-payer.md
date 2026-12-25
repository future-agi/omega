---
"@omega/cli": patch
---

Fixed: with a saved Future AGI sign-in, `omega chat --model openai/<model>` no longer says that a key you declined answers. Future AGI answers there, and the declined key is not sent. Before, the first line named the key in `OPENAI_API_KEY` as the one in use. `--backend openai` still uses that key, and the line says so.
