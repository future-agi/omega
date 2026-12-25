---
"@omega/cli": patch
---

Fixed: with `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` set to an address of your own, a chat without a chosen model runs on the default model of 1.9.0, since such a server may not know the new one. The first question about a key in the environment, the start screen, the `/model` list, `/getstarted`, `omega setup`, `omega login` and `omega doctor` now name that model too, instead of the new default. The same holds when the provider refused the new default for your account, or your organisation's settings do not allow it. Setup does not save that model as your choice, so the chat goes to the new default once the address is gone.
