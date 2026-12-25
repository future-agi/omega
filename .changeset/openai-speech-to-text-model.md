---
"@omega/core": patch
---

Changed: speech to text on OpenAI's own API (`api.openai.com` and its regional hosts, such as `eu.api.openai.com`) now asks for `gpt-transcribe` when you name no model. OpenAI stops serving `whisper-1`, the earlier default, on 26 February 2027. When OpenAI refuses a request with the new model, Omega sends it once more with `whisper-1`, as before.

Upgrade: nothing to do when you name no model, or use another server than OpenAI's own: other servers keep `whisper-1`. If you name `whisper-1` yourself for OpenAI's own API, remove the name before 26 February 2027. To keep `whisper-1` until then, set `transcribeModel: "whisper-1"`.
