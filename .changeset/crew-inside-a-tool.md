---
"@omega/core": minor
---

Added: `crew.kickoff(inputs, { within: context })` for a crew that a tool starts. `context` is what the tool's `execute` received. The task runs then act for the caller's `userId`, `orgId` and `workspaceId`, stop when the run is cancelled, join the call's trace, and need no `executionId` on an app with a journal. Under `omega serve`, where every app has one, such a crew failed on each call while the run said it succeeded; the error now names the option.

Upgrade: with `@omega/core`, add `{ within: context }` to a kickoff inside a tool. A kickoff without it works as before: in a program it runs for nobody unless you name a customer, and on an app with a journal it still needs an `executionId`. Options you pass win: naming any one of the three ids keeps exactly the ids you name, and so do your own `signal`, `traceParent` and `executionId`.
