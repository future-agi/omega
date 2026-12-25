---
"@omega/cli": patch
---

Changed: `omega memory erase --user <id>` and `omega memory delete <id>` also take a playbook that names no user and was made of the erased task of a named user. `omega evolve --apply` can have made such a playbook with an earlier release. The answer of a delete says how many went (`playbooksDeleted` with `--json`), and an erase counts them with the records. Playbooks that name a user, and those made of tasks that name none, stay. So does one that an erase by an earlier release left behind: `omega memory list` shows it, and `omega memory delete <id> --erase` removes it, both with the `--store` of that erase.
