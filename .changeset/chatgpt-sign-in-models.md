---
"@omega/cli": patch
"@omega/core": patch
---

Changed: a ChatGPT sign-in now offers the models OpenAI has for it: `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6.2-astra` and `gpt-6.1-sol` are new in `/model`. `gpt-5.5`, `gpt-5.6-sol` and `gpt-5.6-terra`, which OpenAI has ended there, are no longer offered and Omega no longer starts on them. In Enterprise and Edu workspaces an administrator has to enable the default, `gpt-6-luna`, first. Where it is not enabled and you named no model, Omega now goes on with `gpt-6.2-sol`, then `gpt-6.1-terra`, then `gpt-5.6-terra`, and says so in one line; when the workspace has none of them, it names them and says whom to ask.

Upgrade: a model you name is sent as it is, an ended one included. If `omega login openai` of an earlier version saved `gpt-5.6-terra` for you, the next chat takes it out of the settings and says which model it uses. A workspace with UAE inference residency, which still has it, can keep it with `--model gpt-5.6-terra`. `resolveOsServeProvider` for the backend `codex` starts on the default too when it is given no model, not on `gpt-5.5`.
