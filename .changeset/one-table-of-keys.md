---
"@omega/core": patch
"@omega/memory": patch
"@omega/cli": patch
---

Security: Omega knows more of the keys that providers give out today, and knows the same ones everywhere: in the message box, in the chat, in what is saved, in what a command prints and in what is written to TrajectDB.

Security: `omega deploy` and the Python client refuse a project when one of its files holds a whole key that Omega knows by its form. What only stands for a key, such as `sk-or-v1-your-key-here`, is no reason to refuse, nor is a form that other text can have too. Give the key with `--secret NAME`, or name a file that has to hold it with `--allow-secret-file`.

Fixed: `omega login` with a key in place of the provider's name names the right provider for more kinds of keys, and takes a Google key that begins with `AQ.` behind the name.
