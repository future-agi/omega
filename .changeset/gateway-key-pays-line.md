---
"@omega/cli": patch
---

Changed: when `--model` or `/model` takes a chat from a provider with your own key or sign-in to one that only the gateway's `AGENTCC_API_KEY` pays for, one line says so and how to go back. Before, the other account paid without a word. In a script the line goes to stderr.
