---
"@omega/cli": minor
---

Added: when an endpoint of your own refuses `max_tokens`, `max_completion_tokens`, `reasoning` or `reasoning_effort` by name, `omega provider check <id> --live` prints the `capabilities` line that keeps Omega from sending it, and the file and entry it belongs in. Lines you have there are kept in it. For any other parameter it was refused it says that chat sends it too, and for `tools` it names `omega chat --text-tool-calling`.
