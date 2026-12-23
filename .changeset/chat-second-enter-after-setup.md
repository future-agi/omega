---
"@omega/cli": patch
---

Changed: in the full-screen chat, text typed right after `/setup`, `/tools` or `/login` waits for a second Enter. This holds for 0.6 seconds after the command has answered without opening a form, and the chat says so. What is typed in the same moment as another command that can open a form, such as `/cd` or `/theme`, stays in the message box in the same way, also when the form opens. After a command that can ask for a key, and at the first-run cards, a word typed or pasted early that looks like a key is left out of the message box, and so is a single word pasted together with the command; the chat says so. In a terminal that does not mark pastes, text that comes at once behind such a command now stays in the message box below it. A key typed right after `/mcp key`, `/secret`, `/login` or `/provider add` goes to its field there, from the first letter. A draft that was already in the message box is sent as before.
