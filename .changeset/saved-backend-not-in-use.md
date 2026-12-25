---
"@omega/cli": patch
---

Fixed: a chat whose backend is a project's provider that is not in use yet is refused with exit code 2 for a one-shot, `--json` or piped `omega chat`, as for a backend that does not exist. The line names the provider and `omega permissions trust-directory trusted`, which puts it in use. At a terminal the chat still opens, where `/trust` answers it.
