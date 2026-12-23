---
"@omega/cli": patch
---

Fixed: on Windows, the next steps of a new project run as written. `omega init --template langgraph-python` prints one command a line, because Windows PowerShell has no `&&`, and its steps without uv use `python` and `.venv\Scripts\python` instead of `python3` and `.venv/bin/pip`, which Windows does not have. The starter's README says the same, and the README of the default project gives `npm install` and `omega dev` as two commands. The `--json` result and every other platform are unchanged.
