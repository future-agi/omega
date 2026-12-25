---
"@omega/cli": patch
---

Fixed: a chat that runs on a provider you added stays on it after `/cd` and `/restart`, also when its ID is another name of a provider that Omega has, such as `claude`. Before, the chat in the new folder went to Anthropic, and an `ANTHROPIC_API_KEY` that was set was billed. If that provider is no longer set up, the chat asks nobody and says so, and `/cd` does not move it to another provider. A model that you chose with `/model` also goes along with `/cd`; before, the chat in the new folder went back to the model it was started with. `/model auto` stays on after `/cd` and `/restart`; before, it was off in the new chat. When the `models.json` with your provider has a mistake, the chat names the file and the mistake, and no longer says that the provider is not set up. `--backend claude` and a saved `claude` still mean Anthropic.
