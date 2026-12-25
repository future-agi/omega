---
"@omega/studio": minor
"@omega/agent-server": patch
---

Fixed: feedback on a run (`POST /studio/v1/runs/{runId}/feedback`, `addRunFeedback` of the client, and the thumbs in Studio) works on a server started with `omega serve --run-store-url`. Since 1.0.0 every such request answered 500 there, and filtering runs by feedback and the feedback in the run analytics were empty. The feedback is now kept in Postgres with the run, every server on that database shows it, and it is deleted with its run.

Upgrade: nothing to do. Feedback that was refused before was never kept, so there is none to move; send it again if you still have it. The first start adds one table, `studio_run_feedback`. The version of the schema stays the same, so an earlier release still opens the database.
