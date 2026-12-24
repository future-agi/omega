---
"@omega/core": minor
"@omega/cli": patch
---

Added: `RunInput.memoryText` names the user's own words inside a turn whose `input` also carries context for that turn only, such as recalled facts or attached file bodies. The automatic memory write of the user turn stores it instead of the whole `input` when it is a non-blank string found verbatim in the turn the model received. `app.run` takes it in its options too. In chat, a turn's memory record now holds what the user typed, not the recalled-fact prefix or an `@file` body, and `/compact` no longer stores its summary prompt or the summary as conversation memory.
