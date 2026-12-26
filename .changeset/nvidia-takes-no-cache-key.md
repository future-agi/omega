---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: with some models of NVIDIA, such as `qwen/qwen4-35b-a3b`, every message failed with "input rejected by content safety screening". Some of them refuse a request field that Omega sends for prompt caching, `prompt_cache_key`, and do not say so. Omega no longer sends the field to NVIDIA. When another service that is not OpenAI refuses a request with 400 or 422 and names no reason, the request is sent once more without the field, one time for each provider that a program or chat builds, and later messages go without it when that helped.
