---
"@omega/cli": patch
---

Fixed: `/keymap set palette ctrl+o` in the full-screen chat answered with a check mark, but Ctrl+O went on switching the details view and the palette did not open. `/keymap set` now refuses a key that does something else already, also with Shift or Alt held as well, says what it does and names two free keys, such as `ctrl+n`. It also refuses keys that most terminals do not send. If you saved such a key before, that action has its default key again and your other keys stay as they are.
