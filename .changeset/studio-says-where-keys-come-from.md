---
"@omega/cli": patch
"@omega/studio": patch
---

Fixed: Studio and `omega dev` say which keys a project reads. They told you to run `omega login` for a real model, but a project does not read the keys that `omega login` keeps for `omega chat`. Now they name the variable to set before `omega dev`, such as `OPENAI_API_KEY`.
