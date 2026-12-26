---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when Omega is killed, for example because the computer has no memory left, a confined command on Linux that has its own process space ends with it. Nothing of it stays behind. Stopping many commands at once holds Omega up for less time.

Upgrade: with `@omega/core`, a confined command on Linux that has its own process space now ends when your program ends before it, or the worker thread that started it, also by `process.exit`. It used to run on alone. Await `run()` when you need it to finish.
