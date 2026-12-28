---
"@omega/core": patch
"@omega/studio": patch
"@omega/studio-ui": patch
---

Fixed: a model key that you give in Studio counts from the next run on. When you replaced a wrong or used-up key, the runs went on with the first one, also after **Forget this key**, until a file of the project was saved. In a project that `omega init` wrote, even the first key was not used until then. A key that your own code chose stays as it is.

A key that the `env` of `omega.studio.json` gives counts when Studio asks whether a model has one. When the key is only in the project's `.env`, which `omega dev` does not read by itself, the sheet **Add a model** names the way to start with it: `omega --env-file .env dev`.

When a provider cannot be asked about a key, for example behind a company's firewall, the sheet says that the key is kept and offers **Send anyway**. Before, every press of **Continue** ended at the same message.

A chat message to an agent whose model has no key is refused with the variable to set. Before, it could read "Unknown model".
