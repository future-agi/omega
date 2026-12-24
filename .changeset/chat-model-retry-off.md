---
"@omega/cli": minor
---

Changed: with `OMEGA_MODEL_RETRY=off`, `omega chat` never sends a model request a second time, in the full screen, in line mode, with `-p` and with piped input. That holds on every provider and for every reason: a refused request, a dropped connection, a cut answer and a request that brought nothing. Before, some of these were still sent again, most often through the Future AGI gateway.

Upgrade: leave `OMEGA_MODEL_RETRY` out to get the retries back.
