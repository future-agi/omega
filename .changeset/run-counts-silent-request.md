---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: `omega run --max-retries` now also counts a request that brings nothing at all. Before, such a request was sent once more on top of the number, so `--max-retries 0` could send two. The other commands that take `--backend` do the same. Without `--max-retries` a silent request is still sent once more.

Upgrade: nothing to change. In a program, `maxRetries` works as before.
