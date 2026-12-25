---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: Omega masks secrets by the same rules wherever it shows or saves text: in `omega chat -p` and `--json`, in the full-screen chat, and in traces, shares and logs. A line that only names a secret, such as `password: string;`, `TOKEN=$MY_TOKEN` or `API_KEY=your-key-here`, now stays as it is in all of them. So does a value that is only such a word, as in `PASSWORD=password`. What asks for your approval always shows every command, even when a password with `;` or `|` in it, or a private key, can be read there then.

Upgrade: nothing to change. If a program of yours compares the text that `redactSecretsInText` returns, look at lines with a variable or a placeholder behind a secret's name: they are no longer masked.
