---
"@omega/cli": patch
---

Fixed: `omega plugins add` no longer calls a plugin "available", and `omega plugins verify` no longer calls it "ok", when a file or folder of it could not be read. Before, such a file was left out of the fingerprint without a word, and a server with an unreadable program was installed and then failed in the chat.

- When Omega can tell that a server's own program cannot be read, the plugin is not installed, and the message names the file. A plugin that an earlier version installed like that still starts, without that server: the chat names the plugin and the file, and `omega plugins verify` says so and ends with exit status 1.
- Any other file or folder that cannot be read is named before the question, and by `omega plugins list`, `inspect`, `validate`, `verify` and `/plugins`. The plugin still installs and starts as before. `verify` shows it as `partial` and still ends with exit status 0; with `--json` the new `unread` field lists each path and the reason.
