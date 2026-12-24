---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: three checks now take time linear in the length of what they read, with the same answers as before. `defaultPromptCacheRetention` and `defaultCacheSystemInInput` compare a base URL with OpenAI's own, slashes at its end allowed; the Ollama context window reads the server's root from its address; and an unknown `omega` command word is taken for an agent file when its last part holds "agent" and it ends in `.json`. A base URL or word of 100,000 characters or more is now read in well under a millisecond.
