---
"@omega/cli": patch
---

Fixed: a chat started with `--session-messaging` takes no message where its own commands could send it one: on a Linux host without user namespaces in a chat started in the folder that holds the Omega home, such as `~` (start the chat in a project folder), and on a Linux host that gives the shell no isolation (`omega doctor sandbox` says what is missing). `omega sessions message` then says why. It is the same where a link leads to the Omega home and a command could replace it. Elsewhere, and with `OMEGA_SHELL_CONFINEMENT=off`, messages work as before.
