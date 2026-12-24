---
"@omega/cli": patch
---

Fixed: the line of a tool call and the tool cards of line mode hide credentials by the rule of the approval card. A hidden value or path ends where the shell ends the word, so every command stays readable. The full-screen line marks each new line of a command with ⏎. What a tool printed stays as it is in line mode and with `-p` when it only names a credential, as source code does; a credential value that is written out is hidden.
