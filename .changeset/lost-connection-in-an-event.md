---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when the connection to a model ends in the middle of an event, Omega now treats it as the lost connection it is. A relay, or a server that sends `Connection: close`, can end it in good order there, and the turn then failed with a JSON parse error, such as "Unterminated string in JSON", and was not sent again, also after the computer had slept. `omega chat` now asks again where it does so for other lost connections, with the same limits (`--max-retries` counts it). An answer that had already arrived whole is shown as it is, and is not asked for twice.

Upgrade: nothing to do. In an app, such a call now fails with `ModelStreamInterruptedError` (code `MODEL_STREAM_INTERRUPTED`) instead of a `SyntaxError`, for the Responses, Chat Completions, Anthropic, Gemini and Ollama providers. It is still sent once: an app sends it again only with `retry: { isAdditionalReplaySafe: isModelStreamInterruptedError }` on the model, as after every other interrupted stream.
