---
"@omega/cli": patch
---

Added: a trusted project can name the profile its chats run in, with that profile's keys and model. Put `"profile": "work"` in `.omega/chat.config.json` or `.omega/config.json`. The profile must exist (`omega profiles create work`), and `OMEGA_PROFILE` goes before it. The folder must be trusted, with a saved answer, before the chat starts: the chat in which you answer the trust question, and a script with `--trust-directory trusted` in a new folder, stay in the profile they started with and say so. `/cd` into another folder uses the profile that folder names, or your own one when it names none, and one line says so when the profile changed; `OMEGA_PROFILE` goes along. The chat keeps its provider and model when they start in that profile, and otherwise uses the profile's own.
