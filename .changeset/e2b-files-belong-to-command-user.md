---
"@omega/sandbox-hosted-provider": patch
---

Changed: files that Omega writes into an E2B sandbox belong to `user`, the user its commands run as, also when the `template` names another default user. The commands can now change these files, and a managed sandbox on such a template keeps its file permissions when it sleeps and wakes up.

Upgrade: nothing to do, unless something in your template changes these files as its own default user. Give it write access with `chmod` in a command.
