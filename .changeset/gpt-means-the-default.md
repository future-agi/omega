---
"@omega/cli": patch
---

Changed: the short name `gpt` now means OpenAI's current default model in Omega: `gpt-6.2-sol` with an API key and `gpt-6-luna` with a ChatGPT sign-in. It was `gpt-5.5`, and it moves with the default from now on. `--model openai/gpt` means the same, and `--model openai/gpt5` is `gpt-5`; both used to end with an error. `gpt-5` and `gpt5` after `openai:` or `--backend openai` stay `gpt-5.5`, and `--model openai/gpt-5` sends exactly `gpt-5`. With `OPENAI_BASE_URL` set to a server of your own, `gpt` stays `gpt-5.5`. The chat shows the model in use with the name you typed, such as `gpt-6.2-sol (from gpt)`.

The short name `kimi-k2` means `kimi-k3.1-pro`: Moonshot has ended the model it stood for in 1.9 and is ending the other K2 models too. The price per token of `kimi-k3.1-pro` is different, see Moonshot's price page. A full name such as `moonshot:kimi-k2.6` still sends exactly that model while Moonshot serves it.

Upgrade: to stay on one model, give its full name: `--model openai:gpt-5.5`. Where the account or your company's rules do not allow the new default, `gpt` goes on with `gpt-5.5` and says so. A `models.denylist` that names only `gpt-5.5` does not stop the new default, so add its name too. In a `models.allowlist`, the full name of a model now also permits the short name that sends it, such as `gpt-6.2-sol` for `gpt` and `claude-opus-5-6` for `opus`.
