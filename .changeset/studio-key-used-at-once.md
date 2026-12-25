---
"@omega/core": patch
"@omega/studio": patch
---

Fixed: an API key pasted in Studio is used from the next message on. A project whose code makes its provider while it loads, as the examples do, kept answering "No API key for openai" until a file was saved. In the same way a key that takes the place of an expired one now counts at once, and a run under way goes on with it. A key you forget is no longer sent: a run under way that has no other key fails at its next model call.

This works for OpenAI, Anthropic, Google Gemini, Groq, OpenRouter, xAI, DeepSeek and Mistral. A `vertex:` or `futureagi:` model needs its credential while the project loads, so save a file of the project after you give one, as before.

Upgrade: a project that has its own copy of `@omega/core` gets this once that copy is of this version too; with an older one, a pasted key still counts after the next file save, as before. Nothing else changes: `@omega/core` reads the key once, when a provider is made. Only under `omega dev` and `omega serve` does a key given in the page reach a provider, and only one that was made with no key, with the key the project was started with, or with an earlier key from the page. A key that your code puts into the variable itself or passes as `apiKey` never changes, so a provider made for one customer keeps that customer's key.
