---
"@omega/cli": minor
"@omega/studio": minor
"@omega/studio-protocol": minor
"@omega/studio-adapter-bridge": minor
---

Added: `omega dev` names the Python your agents run in, for example `Python: .venv/bin/python (3.12.3)`, and says when an active environment is not used because the project folder has a `.venv`. The agent's card in Omega Studio shows it too, and `GET /studio/v1/entries` gives it as `runtime.path`.

A Python script beside your agent no longer does its work twice at every start and again at every save. Omega still runs it once to look for an agent, names it in the terminal, and runs it again only when a Python file of the project changes or `omega dev` is started again.
