---
"@omega/cli": patch
---

Fixed: the sign-in rules of the managed settings (allowed providers, login methods, organization) go by the credential Omega really uses, and they hold in every command that takes a provider, such as `omega run`, `omega agents run`, `omega eval` and `omega web`, and at each change of model or provider in a running chat. `--model auto` chooses only among the providers they allow. `future-agi` on the list of providers means the Future AGI gateway, not another server given by its address. What the rules allow now works: a saved key under `api-key`, a saved sign-in under `oauth-browser`, a gateway login under `gateway`. When they forbid the saved ChatGPT sign-in and allow an API key that is set, Omega uses the key and says so in one line, also when the rule comes while a chat runs on that sign-in.
