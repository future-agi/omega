---
"@omega/agent-harness": patch
---

Fixed: with `writeGuard: true`, a confirmed write runs only with the arguments the user was told. For a tool that declares `idParams`, the guard compared only the ids with the agent's message, so a confirmed call could run with another amount, text or flag for the same id. It now compares every argument value, nested ones included; a flag, `null` or an empty value counts as told when the message gives it by name (`notify: false`). A call whose arguments are not all in the message is refused, and the refusal asks the agent to state each argument and wait for the user's yes.
