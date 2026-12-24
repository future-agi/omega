---
"@omega/agent-server": patch
---

Fixed: the Python client leaves out the same files as `omega deploy` when it bundles a folder, and refuses the same folders. `create_from_directory` logs the names it leaves out, and `bundle_project(folder).excluded` has the reason for each. `allow_secret_files` lists files to bundle without the check of their text, like `--allow-secret-file`.

Upgrade: nothing to do when `omega deploy` already takes your folder. Otherwise look at `bundle_project(folder).excluded` once before you deploy.
