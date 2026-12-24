---
"@omega/cli": patch
"@omega/core": patch
"@omega/studio": patch
"@omega/studio-ui": patch
---

Changed: the short names `sonnet` and `fable` now mean the newest Claude models, `claude-sonnet-5-6` (was `claude-sonnet-5-5`) and `claude-fable-5-2` (was `claude-fable-5-1`). `OMEGA_DEFAULT_BUILDER_MODEL`, the model that agent builder templates, plans and kits use with an Anthropic key, and Studio's "switch to a real model" use `claude-sonnet-5-6` too. A model given by its full id stays, also in a saved chat, a profile or a project file. Omega knows the 1M-token window of `claude-fable-5-2`, and `/effort` marks `high` as the default of Claude Fable 5.2 and Claude Sonnet 5.5, as Anthropic's models page does.

Upgrade: to stay on the earlier models, give the full id: `--model claude-sonnet-5-5`, `--model claude-fable-5-1`, or `model: "anthropic:claude-sonnet-5-5"` for the builder. If your company's `models.allowlist` names only `claude-sonnet-5-5`, a typed `sonnet` is refused, and the message names the id that is allowed; type that id or add `claude-sonnet-5-6` to the list. A `models.denylist` that names only `claude-sonnet-5-5` or `claude-fable-5-1` does not stop the newer model, so add its id too. Prices in US dollars per million tokens, input/output: Sonnet $2/$10 for both, Fable $8/$40 (was $10/$50). Claude Sonnet 5.6 always thinks before it answers: a request of your own code that turns thinking off for it gets an error from Anthropic.
