---
"@omega/studio": patch
"@omega/studio-protocol": patch
---

Fixed: a run whose request nests more than 1,000 levels deep is refused with one sentence as it is asked for. From about 3,000 levels on such a run was started, and neither its page nor `GET /studio/v1/runs/{runId}` could open it.
