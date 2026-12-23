---
"@omega/cli": patch
---

Fixed: The chat ends when its terminal goes away without a hang-up signal, as when the program that hosts the terminal closes it. A chat that waited for a message ran on in the background. When its terminal is gone, the chat also finishes its own shutdown first, such as stopping a command that still runs, and exits with code 129.
