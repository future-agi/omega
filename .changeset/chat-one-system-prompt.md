---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a chat with an Anthropic or OpenAI API key, or with a ChatGPT sign-in, had its whole conversation counted at the full rate again with every message. Recalled memory, the date, the approval mode and counts of recorded work stood in the system prompt and changed on every turn, so the vendor's prompt cache could not be used for what came behind it. The chat now sends one system prompt for the whole conversation, and what changes from turn to turn goes along behind your message. Your message, or the beginning and the end of a long one, stands once more behind that. Of earlier messages that Omega brings back out of memory, the best long one goes along whole, up to 12,000 letters; of the others up to 1,200 letters each and 4,000 together. A saved fact goes along whole. A Claude subscription sign-in, `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, a gateway, every other vendor and `omega chat` with one prompt are as before.

Fixed: "what do you know about me?", "who am I?" and the like, in several languages, get what was saved for the project, up to forty facts: first those that share words with the question, then the newest. Before, only the ones that a search with the words of the question found went along.

Upgrade: nothing to change.
