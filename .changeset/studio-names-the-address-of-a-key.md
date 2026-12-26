---
"@omega/studio": patch
"@omega/studio-ui": patch
"@omega/cli": patch
---

Fixed: when your runs send a model provider's key to an address of your own (`OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL`), Omega Studio names that address before you paste the key ("Paste an API key for gateway.example.com for this session") and in what it says about the check. An address without encryption is shown with `http://`. A gateway that answers 400 because it lists no models no longer counts as refusing the key: the key is kept, and Send anyway goes on with it. When a project's `langgraph.json` sends the key somewhere else, Studio does not check it.
