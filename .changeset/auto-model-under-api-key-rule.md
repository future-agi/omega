---
"@omega/cli": patch
---

Changed: when the managed settings permit only API keys and a Future AGI sign-in is saved, `omega chat` and `omega chat --model auto` stop with exit code 2 and name the provider of a key variable that the settings permit. Before, `omega chat` used that sign-in although the settings forbid it, and `--model auto` used the key.

Upgrade: a script that relied on `--model auto` in this set-up names the provider, for example `omega chat --model auto --backend anthropic`.
