---
"@omega/studio": minor
"@omega/agent-server": patch
---

Fixed: annotation queues take runs on a server started with `omega serve --run-store-url`. Every run was skipped there with the reason `not_found`. The queues are now kept in Postgres with the runs, every server on that database shows them, two reviewers never get the same item, and an item goes with its run.

Upgrade: a queue that was made on such a server before is empty and is no longer shown. Make it again under the same name. The first start adds two tables, `studio_annotation_queues` and `studio_annotation_queue_items`. The version of the schema stays the same.
