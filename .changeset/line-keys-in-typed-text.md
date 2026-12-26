---
"@omega/cli": patch
---

Fixed: in the full-screen chat, Ctrl-A, Ctrl-E, Ctrl-K, Ctrl-U, Ctrl-W and Ctrl-Y work also when they arrive together with the letters around them, as while the chat starts or on a slow connection. Backspace did already. Before, a piece of text with one of these keys in it was not typed at all.

Upgrade: nothing to do.
