---
"@omega/cli": patch
---

Changed: in the chat, Esc takes effect before the key that follows it.

On terminals that support the Kitty keyboard protocol, Esc followed quickly by Enter is Esc and then Enter: Esc closes the menu, clears the draft or stops the turn, and Enter then acts on what is left. Alt+Enter still breaks the line everywhere.
