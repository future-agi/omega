---
"@omega/cli": patch
---

Added: `omega chat --backend google` works with a key in `GOOGLE_API_KEY`, the name Google's own Gemini guides use. Chat read `GEMINI_API_KEY` only and said that no key was found.

Upgrade: nothing to change. `GEMINI_API_KEY`, a key file and a Google key or sign-in saved for chat are used first. Other Google services use the name `GOOGLE_API_KEY` too, so when you have chosen no provider, a key for any other provider still comes first, and at a terminal the chat asks before it uses this one. A chat on another provider is never moved to Google with it. A script with `--model auto` uses it only when no other key is set. `omega doctor` never sends it. Where a `google.key` file is there too, `omega doctor --online` checks that file, and a refused one is a warning with exit code 0. `omega models refresh` sends `GOOGLE_API_KEY` only when nothing else is connected.
