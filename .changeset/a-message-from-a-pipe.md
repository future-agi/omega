---
"@omega/cli": patch
---

Fixed: `omega chat -p` without words takes everything that comes through a pipe as one message, as in `npm test | omega chat -p` or `omega chat -p < question.txt`. `--print` and `--prompt` are the same as `-p`. When the output goes into a file, a person at a terminal now also reads which option chat does not know, and that no message came.
