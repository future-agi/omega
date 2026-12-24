---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Windows the credential stores a command may not touch include the ones Windows programs keep under `AppData\Roaming`: Google Cloud, GitHub CLI, GnuPG, Terraform and PostgreSQL. A store moved elsewhere with `%APPDATA%` is not in the list; add its path to `antiLeak.forbiddenPaths`.

Upgrade: `SANDBOX_DEFAULT_HOME_SECRET_PATHS` in `@omega/core` has five more entries on Windows and the same ones as before on Linux and macOS. Code that counts or copies the list on Windows sees the new ones.
