---
"@omega/cli": patch
---

Fixed: `omega chat -p` without words takes everything that comes through a pipe as one message, as in `npm test | omega chat -p` or `omega chat -p < question.txt`. `--print` and `--prompt` are the same as `-p`. An option that chat does not know is now named on stderr as well, and a chat that got no message says so there.
