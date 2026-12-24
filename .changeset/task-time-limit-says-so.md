---
"@omega/core": patch
---

Changed: when a managed task reaches `perTask.maxWallMs`, its `failureReason` says that it was the time limit, how long that is and which setting gives it more time. The text still starts with `Task exceeded perTask.maxWallMs (<n> ms).`, and the code stays `budget_exceeded`.
