---
"@omega/cli": patch
---

Fixed: `omega chat --backend <name>` in a project that saves another backend now uses the model your own `~/.omega/config.json` saves for `<name>`. Before, the project's saved backend hid your saved model, and chat ran the first model the provider lists. To run another model, name it with `--model`, for example the provider's default.

A project file that names only Anthropic, OpenAI, Google or xAI no longer gets your saved model when that is another vendor's, for example `gpt-5.1` at Anthropic: the provider could only refuse it. Chat now uses that provider's default model and names both in one line, on stderr in a script. Your saved model is still used with a gateway, OpenRouter, your own server address, a Claude model at Google, and wherever Omega's model catalog does not say whose model it is. A model that a flag, an environment variable or the project file names is never replaced.
