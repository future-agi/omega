---
"@omega/cli": patch
---

Fixed: `omega logout <provider>` and `/logout` say when a key file such as `~/.omega/openai.key` is still there and name it, because Omega goes on using the key in it. Omega does not delete the file, since it did not write it; delete it to stop the use of that key. In a shell the line goes to stderr.
