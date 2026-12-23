---
"@omega/cli": patch
---

Fixed: in `omega chat`, a Ctrl-C that arrives together with other keys clears the draft for good. The cleared text came back with the next typed letter, and an Enter behind the Ctrl-C sent it. An Enter in the same read now sends nothing, and Esc together with Ctrl-C counts as both keys. A control character inside a pasted text is never a key press, also when the paste arrives in pieces.
