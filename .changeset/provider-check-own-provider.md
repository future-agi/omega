---
"@omega/cli": minor
---

Added: `omega provider check <id>` and `omega provider check <id>/<model>` work for a provider of your own (`~/.omega/providers.json`, `~/.omega/models.json`). Without `--live` they say which key it uses and send nothing. With `--live` they send a small request with the same fields a chat turn sends, and send it again where chat does (for example to an endpoint without `/responses`, or one that refuses `prompt_cache_key`): at most 256 output tokens each, 60 seconds for all of them and 1 MB of reply. An empty reply counts as a failure, as in chat; a reply that the model or a filter declined does not. A failure says the status, the cause and the next step; a key, a header value and the credential inside one (what follows `Basic`, `Token` and the like, the parts of an `id:secret` pair, and the form a URL has them in) are hidden when the endpoint sends them back. Before, such a provider was "not a qualified model reference".
