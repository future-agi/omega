---
"@omega/cli": patch
---

Fixed: The chat ends when its terminal goes away without a hang-up signal, as when the program that hosts the terminal closes it. A chat that waited for a message ran on in the background. When its terminal is gone, the chat also finishes its own shutdown first, such as stopping a command that still runs, and exits with code 129. In 1.9.0 it exited with 1. A chat whose terminal goes away while it still starts now exits with 0, where 1.9.0 also exited with 1. A script should read 129 as a closed terminal, and should not take 0 as proof that a message was answered.
