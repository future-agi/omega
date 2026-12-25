---
"@omega/cli": patch
---

Fixed: in the full-screen chat, Esc now also ends a program that the running command had put in the background as a daemon. This is new on macOS, and on Linux where the sandbox gives a command no process numbers of its own (Ubuntu 24.04 as delivered). One line names what was ended. On macOS a few programs cannot be found this way; they go on running. Esc still leaves alone what an earlier command had left running when it ended by itself, such as `pg_ctl start`.
