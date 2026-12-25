---
"@omega/cli": patch
"@omega/agent-server": minor
---

Added: `omega serve`, `omega dev` and `omega studio` print one line on stderr when they start and the managed settings have a list of allowed providers (`auth.allowedProviders`) that does not name a provider of the project. The line names the provider and the settings file, and says when `future-agi` is missing because `AGENTCC_API_KEY` answers for a provider. The server starts and runs as before: the list is for the commands with which a person asks a model, and a server's providers are limited by the keys you give it. The server that `omega deploy` starts goes by the managed settings of its own container and prints the line in its log, and `omega deploy --local-docker` repeats it. In `prepareManagedRevisionServer`, `onActive` now also gets the project that is served.
