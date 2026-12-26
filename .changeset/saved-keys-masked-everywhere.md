---
"@omega/cli": patch
---

Fixed: the keys saved on this machine are hidden in text that Omega did not write: provider errors, answers and thinking text, tool output, approval cards, what lifecycle hooks receive, and saved sessions. This covers keys saved with `omega connect`, `omega providers add` or `omega login`, key files, the environment, and the key variable of a provider you defined yourself. It holds in the full-screen chat, in line mode, and in `-p` with and without `--json` and `--events`. A key that you replace while a chat is open stays hidden until that chat ends.

Fixed: a key with an invisible character inside is hidden whole. Emoji, Persian and Hindi text keep the invisible characters they need, and the ids, roles and tool names in a saved session stay readable.

A key is hidden as it was saved, and as JSON text or a web address writes it. One written in base64 or in hex, or with its letters in another case, is not hidden.
