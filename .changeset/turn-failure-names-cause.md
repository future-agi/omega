---
"@omega/cli": patch
---

Fixed: a failed message says what is wrong with the chosen model instead of "Message failed. Use /model to choose another model." when the model can't use tools (also in the words of Perplexity) and when it doesn't take the reasoning effort. A chat without the full-screen interface now names these causes, a rate limit, an empty balance, an overloaded provider and one next step; before, it said only "Turn failed. Details withheld." A one-shot `omega chat "<prompt>"` says to leave out `--effort` when the model refuses it. An address whose TLS certificate is not trusted here says that, and names `NODE_EXTRA_CA_CERTS`. In a script the new words are on stderr; stdout and the `--json` record stay as they were.
