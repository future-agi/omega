---
"@omega/cli": minor
"@omega/core": patch
---

Added: `omega chat --trajectory-out <file>` (or `OMEGA_TRAJECTORY_OUT`) writes the run as one ATIF-v1.7 JSON document: the system prompt, every message, reasoning, tool call, tool result, token count and cost, and how the run ended. The file is replaced whole at each write, and its last state is written when the chat ends, on an error, and on SIGINT or SIGTERM. Secrets are masked, the value of an `x-api-key` header included. `--atif-path` still writes v1.8, and both can be used in one run.

Added: `OMEGA_INPUT_MODALITIES=text` says that the model of a route reads no images: a message with an image is refused before it is sent, and an image that a tool returned is replaced by a line of text. `text,image` says that it reads them. Any other list, one with an empty item included, stops the start.

Fixed: `OMEGA_CONTEXT_WINDOW` and `OMEGA_MAX_OUTPUT_TOKENS` count on every route of `omega chat`, `omega run`, `omega eval` and `omega worker`, not only on the gateway. A value of `OMEGA_CONTEXT_WINDOW` or `OMEGA_REASONING_EFFORT` that cannot be read now gets a line on stderr.
