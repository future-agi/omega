---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: three checks now take time linear in the length of what they read, with the same answers as before. `defaultPromptCacheRetention` and `defaultCacheSystemInInput` compare a base URL with OpenAI's own, slashes at its end allowed; the Ollama context window reads the server's root from its address; and an unknown `omega` command word is taken for an agent file when its last part holds "agent" and it ends in `.json`. Before, the time grew with the square of the length. On our test machine, a base URL or command word of about 160,000 characters took between 2 and 10 seconds before and now takes under half a millisecond.
