---
"@omega/cli": patch
---

Fixed: `omega run --backend <vendor>`, `omega society run` (every route, with `--model vendor:model` or the saved backend and model) and the other `--backend` commands now send a rate-limited (429) model request again, as `omega chat` does, instead of failing the agent or the society member on the first 429. This matters most for a model reached through `OPENAI_BASE_URL` (a proxy, LiteLLM, vLLM or a company gateway). The retry waits a jittered backoff and at least what `Retry-After` asks, up to the core cap, and is sent up to 6 times, or as many as `--max-retries` or the saved `maxRetries` says (0 turns it off). A provider that already retries, such as the Future AGI gateway or a core `vendor:model` route, is not wrapped a second time. `OMEGA_MODEL_RETRY=off` turns it off.
