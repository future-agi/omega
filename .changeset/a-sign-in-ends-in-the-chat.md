---
"@omega/cli": patch
---

Changed: `omega setup` and `omega login <company>` end in the chat. After a sign-in at a terminal they say "Signed in. Enter starts the chat, Esc is for later.", and Esc names the command for later, `omega`. Only a command that you typed at the prompt of a shell, also with `npx`, and that asked you for a key or opened the browser asks this. Everything is as before with `--key`, `--key-stdin`, `--yes`, `--accept-subscription-terms` or `--json`, in a pipe, in CI, in a script, for a program that runs `omega`, and on Windows, which does not tell who started a command. The exit codes are as before too.
