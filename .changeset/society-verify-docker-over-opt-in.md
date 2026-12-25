---
"@omega/cli": patch
---

Fixed: `omega society run --route tree` with `OMEGA_SOCIETY_VERIFY_UNCONFINED=1` set now says on stderr that an answer's code is checked on this machine and not in Docker. The variable still wins over a running Docker with `--sandbox auto`, the default; pass `--sandbox docker` to use Docker with it set. The help, the hint, chat's startup notice and the docs now say that the variable runs `python` answers on macOS and on Linux 5.13 or later, which they do, not on macOS only.
