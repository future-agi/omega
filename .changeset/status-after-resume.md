---
"@omega/cli": patch
---

Fixed: `/status` in the full-screen chat counts all turns of a resumed chat. It used to say only `Turns: 0 submitted` after `4 turns restored`. When the chat holds another number of turns than this window sent, as after a resume or `/rewind`, `/status` now also shows `turns this session: 4 · all turns of this chat; the next line counts only what this window sent`. The other lines and `/status --json` stay as they are.
