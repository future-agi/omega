---
"@omega/cli": minor
---

Changed: with `OMEGA_MODEL_RETRY=off`, `omega chat` does not send a failed model request again, in the full screen, in line mode, with `-p` and with piped input. That holds for a refused request, a dropped connection, a cut answer and a request that brought nothing. Before, some of these were still sent again, most often through the Future AGI gateway. Omega may still change to another address or model: a server without the Responses API, for example, gets the request at Chat Completions.

Upgrade: from this version on, `OMEGA_MODEL_RETRY=off` in `omega chat` really means one try for each request, also for one that brought nothing back. When the model ends its answer without any text, Omega still asks it once to write one. Before, a request that failed was sent up to 4 times with it. To get more tries, unset `OMEGA_MODEL_RETRY`; `--max-retries <n>` then sets their number.
