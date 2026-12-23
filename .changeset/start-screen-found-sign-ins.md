---
"@omega/cli": patch
---

Added: the first screen of a new `omega chat` lists the sign-ins of other tools that are on this machine: a ChatGPT sign-in from Codex, a Claude sign-in from Claude Code and a GitHub Copilot sign-in from an editor. They stand below the two known rows. An arrow key or the row's digit picks one, and Enter starts the chat with it, without the login menu in between. Enter alone does the same as before, and no sign-in is read before it is chosen. A key pressed before the row was on screen long enough to read chooses nothing. Text with a word of 16 or more characters, which may be an API key, is no longer put into the message box from this screen, and a line says so.
