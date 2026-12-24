---
"@omega/cli": patch
---

Fixed: `--max-retries` is now the most one model request is sent again in `omega chat`. Two retry layers counted on their own, so an answer that ended before its first word was sent 4 times with `--max-retries 0`, and up to 16 times by default, in line mode and with `--json` on OpenRouter, Anthropic and the other API-key routes; with 0 the full-screen chat and `omega run --backend` sent it 4 times too. With 0 it is now sent once, and by default at most 4 times. `--json --events` still writes one `run.retry` record for each request that is sent again.

Fixed: the chat help and docs say that `--max-retries` defaults to 6 through the gateway, and to 3 elsewhere.

Fixed: when the request after a tool fails, the full-screen chat on Bedrock and the API-key routes sends it again up to `--max-retries` times, like any other request, and then ends the turn with the error. Before, after an HTTP 500 or an early cut, it sent one more request that went on from the tool results. With `--max-retries 0` no provider gets that extra request any more.

Upgrade: changed behaviour with your own provider key, in line mode, with `-p` and with `--json`: a model server that answers 200 with nothing usable (an empty answer, plain text or a web page) is now given up by default after about 4 seconds, and `--retry-window 60` or `--max-retries 8` waits longer.
