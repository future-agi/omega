---
"@omega/cli": patch
---

Fixed: with an Anthropic or OpenAI API key or a ChatGPT sign-in, a long chat in the full screen keeps its beginning, up to 120,000 tokens or half of the model's window, whichever is smaller. Only the newest 64 rows of a chat were sent to the model, about 33 messages, and nothing said so. With other services it is up to 30,000 tokens, and never fewer messages than before. Omega now says when it no longer sees the oldest messages: `/compact` sums them up. A chat of more than 33 messages can therefore send more than before. `omega chat --no-tui` has always sent the whole chat.
