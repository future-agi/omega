---
"@omega/cli": patch
---

Fixed: `/schedule every 1d workflow /nightly` works for a saved workflow that the chat has loaded. Since 1.10.0 it answered that the workflow "was not found or is invalid", although `/nightly` started it. A one-time schedule is no longer used up when the chat has not loaded its workflow: it stays due, the chat says so once, and it runs in the next chat that has the workflow. The same holds for a scheduled task that waits for another one or for an event and cannot start in this chat.

Upgrade: nothing to do. A schedule whose workflow is gone for good stays in the list until you remove it with `/schedule cancel <id>`.
