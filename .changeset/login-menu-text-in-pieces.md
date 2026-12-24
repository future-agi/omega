---
"@omega/cli": patch
---

Fixed: text that reaches the sign-in menu in several pieces is judged as a whole. A long word that may be an API key is left out of the message box also when the terminal delivers it in parts, and a sentence in parts is still kept for your message.
