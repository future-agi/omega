---
"@omega/cli": patch
---

Fixed: in the line chat (`omega chat --no-tui`) and in `omega web`, answers in a chat with a history come sooner and cost less. Before an answer Omega asked the model, up to four times, which of its notes to use, which could take half a minute without a word. `/compact` in the line chat did the same before it wrote its summary. The notes now come from the ranking on your computer, as they already did in the full-screen chat. To let a model choose them again, set `OMEGA_CHAT_MEMORY_PROFILE=conversational-model100`.
