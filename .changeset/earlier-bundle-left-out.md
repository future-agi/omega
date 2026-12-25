---
"@omega/agent-server": patch
"@omega/cli": patch
---

Changed: every `omega deploy`, and the Python client, leaves out an earlier Omega bundle that lies in the project, as `omega deploy bundle` already did. The `Left out` line names it. Any other archive is sent as before.

Upgrade: to send such a file, name it with `--allow-secret-file <path>`, or with `allow_secret_files=["<path>"]` in Python. `omega deploy build` and `omega deploy dockerfile` take the flag too.
