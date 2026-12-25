---
"@omega/cli": minor
---

Added: four ready-made roles in `omega chat`, next to `researcher` and `coder`: `tutor`, `writer`, `design-reviewer` and `data-helper`. Use them with `/delegate <role> <task>`, `/background <role> <task>` or `/agent <role>`; `/agents` lists them. Only `writer` edits files, and none of them runs commands. A role of the same name in the project's own `.omega/agents` is used instead.

Upgrade: a `/background` task whose first word is `tutor`, `writer`, `design-reviewer` or `data-helper` now goes to that role instead of the researcher. To keep the researcher, name it first: `/background researcher writer guidelines`.
