---
"@omega/cli": patch
---
Fixed: the managed model policy (`models.allowlist` and `models.denylist` in the managed settings file) applied to chat, and the commands that call a model themselves ignored it. `omega run`, `omega society run`, `omega contract`, `omega mcp serve`, `omega web`, `omega runs search --ai`, `omega eval`, `omega worker`, `omega model smoke`, `omega code-worker`, `omega gaia run`, `omega agents run`, `omega hub run --live` and media ingest into memory now refuse a model the policy does not permit, in the words chat uses, exit with code 2 and send nothing. A settings file that cannot be read refuses every model, and the refusal names the file and the place of the error, without repeating text from the file; `omega chat` says it the same way. Defaults, fallback models, society members and graders are checked as well.

A denylist rule can name a provider by any of its names: `gemini:*` and `google:*` deny the same models. An allowlist rule names it by its own id. When the policy refuses a `/model` switch in the full-screen chat, the message now says to choose a permitted model or ask your administrator, not to check the connection.
