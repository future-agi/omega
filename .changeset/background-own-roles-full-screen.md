---
"@omega/cli": patch
---

Fixed: `/background <role> <task>` in the full-screen chat now starts the project's own role from `.omega/agents`, as `/delegate` and the line-mode chat already did. It started the researcher instead, with the role's name as part of the task.
