---
"@omega/cli": patch
---

Fixed: `omega delegated-work worker-pool` and `dispatch-run` run the other workers when no worker can be started for the recipient of a queued message. That worker counts as failed, and the message is set aside: it stays in the mailbox as failed, with the reason. `dispatch-run` does the same for the adapter id of a queued message, and it checks the ids of its plan before it saves anything, so a corrected plan can use the same session id.
