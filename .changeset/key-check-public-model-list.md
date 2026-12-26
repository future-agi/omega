---
"@omega/cli": patch
---

Fixed: `omega login`, `omega setup` and `omega doctor --online` no longer report a key as verified for providers that show their model list without a key (AI21, AI/ML API, Deep Infra, Featherless, Hugging Face, NVIDIA, OpenCode, Poe, SambaNova and Sarvam). Before, any text was reported as "API key verified" there. The key is saved as before, and the first message shows whether it is right. A key that such a provider refuses in the check is still not saved.
