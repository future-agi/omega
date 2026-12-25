---
"@omega/cli": patch
---

Fixed: when a model request of a line mode or one-shot `omega chat` fails and is sent again, the retry line now says why and how long until the next try: `nothing is listening at 127.0.0.1:11434 (connection refused); trying again in 0.5s (retry 1 of 3)`, or that the provider is busy, has a server error or its rate limit is reached. It no longer shows the provider's own text at a terminal. In a script, standard output keeps its line and the new one goes to standard error.
