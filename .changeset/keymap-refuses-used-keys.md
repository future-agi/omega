---
"@omega/cli": patch
---

Fixed: `/keymap set palette ctrl+d` in the full-screen chat answered with a check mark, but Ctrl+D went on leaving the chat and the palette did not open. `/keymap set` now refuses a key that does something else already, also with Shift or Alt held as well, says what it does and names two free keys, such as `ctrl+n`. It also refuses keys that most terminals do not send. A saved key that the chat always takes for itself, such as Ctrl+T, is left out: that action has its default key again and your other keys stay as they are. If you saved Ctrl+D, `/keymap reset <action>` gives the action its key back.
