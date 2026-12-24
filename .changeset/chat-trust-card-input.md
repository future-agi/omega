---
"@omega/cli": patch
---

Fixed: in chat, the trust card treats a paste as typing, so nothing in a paste (a line break, an arrow, a Tab) answers it or moves its highlight. Backspace edits the text kept for your message (a collapsed paste goes as one piece), Alt chords are no longer typed as text, Shift-Tab moves its highlight back, and spaces alone are not kept. Text typed while the chat starts is no longer lost.
