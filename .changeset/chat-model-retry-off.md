---
"@omega/cli": minor
---

Changed: with `OMEGA_MODEL_RETRY=off`, `omega chat` does not send a failed model request again, in the full screen, in line mode, with `-p` and with piped input. That holds for a refused request, a dropped connection, a cut answer and a request that brought nothing. Before, some of these were still sent again, most often through the Future AGI gateway. Omega may still change to another address or model: a server without the Responses API, for example, gets the request at Chat Completions.

Upgrade: leave `OMEGA_MODEL_RETRY` out to get the retries back.
