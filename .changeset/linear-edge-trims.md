---
"@omega/core": patch
"@omega/cli": patch
"@omega/memory": patch
---

Fixed: the slashes at the end of a base URL or server URL, the underscores or dashes at the ends of a session or mailbox id, and the symbols around the words of a memory query are now taken off in time linear in the text's length, with the same results as before. This covers the Anthropic, OpenAI, Cohere, Ollama and Bedrock routes, `ANTHROPIC_BASE_URL`, `OLLAMA_HOST`, the code-worker server flags, the GitLab Duo exchange, the reasoning-capture key and the sticky prompt cache key. The URL check that turns native structured output on for OpenAI's and Anthropic's own URLs is unchanged: exact, apart from slashes at the end. Before, a long run of one of those characters inside the text made the time grow with the square of its length: on our test machine, 100,000 slashes took about 3 seconds per trim, and a delegated session id or a memory query with such a run took 7 to 10 seconds. Now each takes under 2 milliseconds.
