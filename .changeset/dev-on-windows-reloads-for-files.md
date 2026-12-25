---
"@omega/cli": patch
---

Fixed: on Windows `omega dev` no longer reloads because only a folder changed. It did so when a run made a file beside a `--store` in a folder of the project, and it named the folder among the changed files. A `--store` or `--token-file` whose path has a short Windows name (`NAME~1`) is known as such too. Saved files are seen as before.
