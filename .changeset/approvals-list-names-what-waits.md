---
"@omega/cli": patch
"@omega/sdk": patch
---

Fixed: `omega fleet approvals list` names each approval of a Console server and the tool that waits for it. It printed `-` for both, so the id for `omega fleet approve` was only in the JSON output, one level deeper. `fleet.approvals()` in TypeScript and Python gave these approvals an empty id and no tool; it now gives the id, the title, the tool and its arguments. In JSON the command puts the id, the tool and the title on the row as well.
