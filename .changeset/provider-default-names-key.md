---
"@omega/cli": patch
---

Changed: `omega provider default <provider> <account>` says when a chat takes another key first, and how to change that. The order of the keys stays as it was:

- With a key file such as `~/.omega/openai.key`, no chat uses an added account. The command names the file, changes nothing and exits 1. Before, it exited 0.
- With a key from `omega login`, `omega chat --model openai/<model>` uses the default account and every other chat uses the key from `omega login`. The default is changed, and a line on stderr says this.
- With only `OPENAI_API_KEY` set, chats use the variable. The default is changed, and a line on stderr says this.

`omega provider list` says the same below the accounts, and no longer marks a default that no chat uses because of a key file. `omega provider add` says it on stderr when a key file or a key from `omega login` comes before the new default account. `omega provider list --json` is unchanged.

Upgrade: a script that runs `omega provider default` with a key file in place now gets exit status 1. Delete the key file first.
