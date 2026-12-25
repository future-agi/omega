---
"@omega/core": patch
---

Changed: when an agent's `vendor:model` id has no provider in the app, the error shows the line that registers it, for example `providers: [createProviderFromModel("openai:gpt-4o-mini")]`. The rest of the text is the same.

Upgrade: programs of `@omega/core` run as before. Only a program that compares the whole text of this error for such an id needs the new text.
