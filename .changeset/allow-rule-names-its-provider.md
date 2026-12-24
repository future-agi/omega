---
"@omega/cli": patch
---

Changed: in the admin's model policy, an allowlist rule with a colon permits models only at the provider it names. `openai:*` in `models.allowlist` permits the models of OpenAI's own service, not `openai/gpt-5` on OpenRouter, on Groq or through a gateway. A rule with a slash (`openai/*`) is about the model's id and permits what it permitted in 1.9.0, wherever the model runs; `together/*` also covers every model at Together. Denylist rules block what they blocked.

Upgrade: to permit a vendor's models at another provider, name that provider in the rule: `openrouter:openai/*`.
