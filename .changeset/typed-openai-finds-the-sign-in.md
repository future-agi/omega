---
"@omega/cli": patch
---

Fixed: `omega chat --model openai/gpt-6.2-sol` works with a ChatGPT sign-in. It ended with "No openai credential is configured here" when there was no API key, although `--backend openai` used the sign-in. It is now the same chat as with `--backend openai`, also for `/logout` and for the rules in managed settings. With an API key the slash form goes on with the key, as before. When a ChatGPT sign-in is saved as well, the chat says at each start that the key is billed, and how to use the sign-in.
