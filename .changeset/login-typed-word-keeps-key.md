---
"@omega/cli": patch
---

Fixed: a word typed after the provider can not take the place of a stored key by mistake. `omega login openai <word>` and `omega provider add openai <word>` use a typed key, but when the provider already has a key or an account, only one that starts like a key (`sk-`, `gsk_`, `AIza` and others). Any other word, such as the name of a key file, is refused with exit 1 as in 1.9.0, and what is stored stays. A key without such a start goes in with `--key`.
