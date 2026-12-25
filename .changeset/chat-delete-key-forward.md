---
"@omega/cli": patch
---

Fixed: the Delete key in the chat's message box now erases the character after the cursor. It erased the one before the cursor, like Backspace, and Ctrl+Delete erased everything before the cursor on the line. Ctrl+Delete and Alt+Delete now erase the word after the cursor, and Ctrl+Y puts it back. A collapsed paste goes as one piece. Backspace, also on terminals that send it as the DEL character, works as before.
