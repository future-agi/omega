---
"@omega/cli": patch
---

Fixed: the commands that add, edit and remove a provider no longer change the address of one that is already set up, or remove it, when a model runs them. Adding a new one that takes its key from a variable is refused then, too.

Upgrade: a line that you type behind `!` in a chat also counts as run by Omega. To change a provider's address, to remove a provider, or to add one that takes its key from a variable, use `/provider` in the full-screen chat or run the command in a terminal.
