---
"@omega/cli": patch
---

Fixed: in the message box of the full-screen chat, keys that reach the terminal in one read now each count. A held Backspace, fast typing over SSH or tmux, or two quick Ctrl-C presses arrive together, and Omega dropped the whole group: deleted text stayed in the draft and could be sent, letters after a Backspace were lost, and the second Ctrl-C did not exit. An approval card still takes no answer from an Enter that arrives in one read with typed text, a Backspace or a Ctrl key. An arrow key and Enter in one read do answer it, unless the card has only just opened.
