---
"@omega/memory": minor
"@omega/core": minor
"@omega/cli": patch
---

Changed: a chat with an Anthropic or OpenAI API key sends one system prompt for the whole conversation, so the vendor's prompt cache keeps the earlier messages from turn to turn. Before, recalled memory, the date, the approval mode and counts of recorded work changed the system prompt on every turn, and the vendor read and stored the whole conversation again. What changes from turn to turn is now sent behind your message. A subscription sign-in, `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, a gateway, every other vendor and `omega chat` with one prompt are as before.

`@omega/core` runs take `turnContext`, text for one run that is shown behind the input on a route that keeps turn hints, and at the end of the system prompt on any other. `MemoryPolicy.recallPlacement` takes `"hint"`, which does the same with recalled memory. The default stays `"system"`.

Upgrade: nothing to change. Code that lists every value of `recallPlacement` needs a case for `"hint"`.

<!-- api-compatible: @omega/core/framework#OmegaRuntimeRunOptions - one more merged declaration that only adds the optional turnContext; every value it held before is still valid -->
<!-- api-compatible: @omega/memory#MemoryPolicy.recallPlacement - a union that gains one value; every value it held before is still valid and the default stays "system" -->
