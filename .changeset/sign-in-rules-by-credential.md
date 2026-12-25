---
"@omega/cli": patch
---

Fixed: the sign-in rules of the managed settings (allowed providers, login methods, organization) go by the credential Omega really uses. They hold where Omega chooses or changes the model that answers: at the start of a chat, at each change of model or provider in it, and in `omega run`, `omega agents run`, `omega eval` and `omega web`. A Future AGI login that you did not name with `--backend` is not held against the list of providers. `future-agi` on the list of providers means the Future AGI gateway, not another server given by its address. What the rules allow now works: a saved key under `api-key`, a saved sign-in under `oauth-browser`, a gateway login under `gateway`. When they forbid the saved ChatGPT sign-in and allow an API key that is set, Omega uses the key and says so in one line, also when the rule comes while a chat runs on that sign-in.
