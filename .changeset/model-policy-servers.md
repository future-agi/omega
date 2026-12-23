---
"@omega/cli": patch
"@omega/agent-server": minor
"@omega/studio": minor
"@omega/studio-adapter-omega-agents": minor
---
Fixed: the managed model policy (`models.allowlist` and `models.denylist` in the managed settings file) now also applies to `omega serve`, `omega dev`, `omega studio` and `omega acp`. A run on a model the policy does not permit fails with the words `omega run` uses, and nothing is sent to the provider. The file is read again for each run, so a rule also applies to a server that is already running. A router, a fallback list or a failover that the project's app registers is refused when any model in it is. A settings file that cannot be read refuses every model. Without a model policy no model is looked at and nothing changes. The settings guide lists the models of a project's own code that the servers do not check.

More names mean the same provider in a rule: `moonshot` and `moonshotai`. A denylist rule for a vendor also blocks its other endpoints: `moonshotai-cn` with `moonshot`, and `zhipuai` and the coding-plan endpoints with `zai`. An allowlist rule still permits only the endpoint it names. A denylist rule for Google's models (`google:*`, `gemini:*`, `google/*`) also blocks them on Vertex AI; an allowlist permits them there with `vertex:*` or the model's ID. A rule for a Vertex model covers the ID with a region at its end. The message for a refused tool no longer says to choose another model with `/model`.
