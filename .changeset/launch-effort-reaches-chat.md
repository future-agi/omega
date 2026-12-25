---
"@omega/cli": patch
---

Fixed: `omega chat --effort high` started the full-screen chat on medium. The chat now starts on the level you give with `--effort`, `--reasoning-effort` or `OMEGA_REASONING_EFFORT`. In a one-shot and in a chat without the full-screen interface, the level is no longer sent to a Claude model that takes none; that request failed with a 400. After `/model` it goes along to another provider whose model takes it and is left out for one that takes none, and a level you set with `/effort` replaces it.
