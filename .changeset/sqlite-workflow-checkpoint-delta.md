---
"@omega/core": minor
"@omega/studio": patch
---

Added: `openSqliteWorkflowRunStore(path, { workflowCheckpointEncoding: "delta" })` opens a `SqliteWorkflowRunStore` whose `save`, `saveIf` and `saveIfOwned` write a run's first checkpoint whole and each later one as its change from the one before, as the file and Postgres workflow run stores already do. Every checkpoint holds the run's state so far, so a full row grows with the square of the run's length. Reads decode both kinds of row, and the default, `"full"`, writes the same rows as `SqliteWorkflowRunStore.open`. Turn `"delta"` on only when every process that opens the file runs a release with this option: older releases misread delta rows without an error.

Fixed: Studio decodes core's run record before it copies the record's checkpoints into its run index (recovering a run whose process died after core saved it) and before a thread prune keeps only the newest checkpoint, so a delta-encoded row written by another process keeps every checkpoint whole. Rows Studio writes itself are full, and are copied and trimmed byte for byte as before.
