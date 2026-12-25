---
"@omega/cli": patch
---

Fixed: the installed `omega serve` starts the Python web app of a project, given as `http.mounts` with `asgi` in omega.studio.json or as `http.app` in langgraph.json, and it can give a deployment a Postgres role of its own. In the installed program neither worked since 1.0.0.
