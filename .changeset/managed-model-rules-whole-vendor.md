---
"@omega/cli": patch
---

Changed: in the company's model rules (the managed settings file), a deny rule for a whole vendor written with a colon, such as `openai:*`, no longer blocks an open model that another provider runs itself, such as `openai/gpt-oss-120b` on Groq. It covers that vendor's models on its own service, on OpenRouter, through a gateway and on any other provider that can pass a request on, as before. Where it blocks a model at another provider, the refusal now names the rule and says how to permit the model.

A rule now also counts for the name you typed. A deny rule for `sonnet` blocks `omega run --backend anthropic --model sonnet`, and one of Omega's own short names on the allowlist permits the model it stands for. A name that is a model of its own, such as `gpt-5`, does not: Omega sends `gpt-5.5` for it, so the list has to name `gpt-5.5`. A short name that a project or a person defines does not count on the allowlist. A model of a provider whose own name starts the ID, such as `openrouter/free`, is found by a rule with and without that name.

The deny rule `google:*` blocks a model written `google/gemini-3.5-flash` on Vertex AI too, as in 1.10.0. In 1.9.0 it did not, only `google/*` did. To permit Google's models on Vertex AI and nowhere else, leave that rule out and put `vertex:*` on the allowlist.

Upgrade: to keep an open model blocked at every provider, name the model or the provider: `*gpt-oss*`, `openai/*` or `groq:*` in `models.denylist`.
