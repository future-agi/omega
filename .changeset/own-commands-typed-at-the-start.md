---
"@omega/cli": patch
---

Fixed: right after the full-screen chat opens, Enter runs your own skill or saved workflow when you typed its name in full. Until the chat had finished starting, a skill called `/mod` was read as half of `/model`, and Enter ran that.
