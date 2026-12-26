---
"@omega/cli": patch
---

Added: with the message box at the bottom (`/message-box on`), Ctrl+F finds words in the chat, further than the window shows. The nearest place further up is marked, Up and Down go to the next one, and Esc goes on reading there; a message that you had begun is kept. It also stands in the list that Down opens from the message box. A key that you gave to something else with `/keymap` keeps doing that. In the ordinary chat nothing changes: there your terminal finds words.

Fixed: marking with the mouse took one letter too few and one too many in a row that begins where the window broke a full line.
