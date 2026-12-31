---
"@omega/cli": minor
"@omega/studio": minor
"@omega/studio-protocol": minor
"@omega/studio-adapter-bridge": minor
---

Added: `omega dev` names the Python your agents run in, for example `Python: .venv/bin/python (3.12.3)`, and says when an active environment is not used because the project folder has a `.venv`. The agent's card in Omega Studio shows it too, and `GET /studio/v1/entries` gives it as `runtime.path`.

A Python script beside your agent no longer does its work again at every save. Omega still runs it at the start to look for an agent, once without your project's keys and once with them when there are any, and names it in the terminal. It runs it again only when a Python or settings file of the project changes, when a key is given, or when `omega dev` is started again.
