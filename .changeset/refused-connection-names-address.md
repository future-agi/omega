---
"@omega/cli": patch
---

Fixed: when a model server on this computer is not running, `omega chat` says so. The full-screen chat names the address where nothing is listening and how to start the server. `omega chat "..."` at a terminal adds the address to its message: `fetch failed: nothing is listening at 127.0.0.1:9100 (connection refused)`. When its output goes to a file or a pipe, that text still says `fetch failed` and the address is on stderr. The `--json` record and the events are unchanged. `OMEGA_MODEL_RETRY=off` now also holds for the full-screen chat's model calls.
