---
"@omega/core": patch
"@omega/cli": patch
"@omega/agent-server": patch
"@omega/studio": patch
---

Changed: where Omega starts on OpenAI's small model and you named none, that model is now `gpt-6-luna` (was `gpt-4o-mini`, which OpenAI shuts down on 14 January 2027). `omega chat` on the Future AGI gateway asks for `openai/gpt-6-luna` when you named and saved no model (was `openai/gpt-5-mini`, which OpenAI stopped serving on 11 December 2026). The small model is that of `omega code-worker`, the ACP editor server, Studio's "switch to a real model" list and its support desk sample, the hub's app template and the deploy starters. `gpt-6-luna` costs $0.10/$0.50 per million tokens, input/output, against $0.15/$0.60, and thinks before it answers, which is billed as output. With OpenAI's own key, `omega code-worker` and the editor server ask it on the Responses API, where it reasons and calls tools at once. On Chat Completions (the gateway from the editor server, and `omega chat` on the gateway with `OMEGA_OPENAI_API_MODE=chat`) its reasoning is turned off when a request has tools, because OpenAI takes them there only so.

When OpenAI or the gateway answers that the account cannot use `gpt-6-luna`, Omega goes on once with `gpt-4o-mini` as long as OpenAI serves it, and says so in one line on stderr or in the chat. `omega chat` and `omega code-worker` remember it. The same happens at the start of a chat, the code worker or the editor server when the managed settings of your machine allow `gpt-4o-mini` and not `gpt-6-luna`. A company list that names only a model its provider has ended needs a newer one: `openai/gpt-5-mini`, which the gateway chat used in 1.9.0 and OpenAI shut down on 11 December 2026, or `gpt-5.6-terra` for a ChatGPT sign-in, which OpenAI retires there from 23 December 2026. Omega names the refused model and the list. A model you named, in a command, a variable, a saved config or a gateway sign-in, stays as it is. With a base URL of your own (`OPENAI_BASE_URL`, `OMEGA_MODEL_BASE_URL`, `--base-url`), the default stays `gpt-4o-mini`, and `omega chat` stays on `openai/gpt-5-mini` at a gateway with an address of your own. Azure and Helicone keep `gpt-4o-mini` in the editor server: an Azure deployment has the name you gave it, and Helicone does not offer the newer model.

A provider made by `createProviderFromModel` that goes through the Future AGI gateway with one key now sends the `reasoningEffort` it is given.

Upgrade: to keep the model you had, name it: `omega code-worker --model gpt-4o-mini` or `OMEGA_CODE_WORKER_MODEL=gpt-4o-mini`, `OMEGA_MODEL=openai:gpt-4o-mini` for the editor server, `omega chat --backend gateway --model openai/gpt-4o-mini` or `/model openai/gpt-4o-mini` in the chat. OpenAI stops serving it on 14 January 2027.
