---
"@omega/cli": patch
---

Fixed: `omega chat --no-tui` with no model and a `~/.omega/connect.json` that cannot be read answers the first message with the offline echo again. It said "Your message is kept and sent once one is", then ended with exit code 1, and the message was lost. One line on stderr now names the file, the reason and what to do; piped input gets that line too, with the same answers on stdout as before. Upgrade: nothing to do.
