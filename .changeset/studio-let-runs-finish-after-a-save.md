---
"@omega/studio-ui": minor
"@omega/studio-protocol": minor
"@omega/studio": minor
"@omega/agent-server": patch
"@omega/cli": patch
---

Added: Studio says what a save does to the runs that are going. The start page, Graph and Chat count down to the moment they are stopped, with **Let it finish**: your change is then loaded when the run has ended, however long it takes. With `--reload defer` they say that the change and new messages wait. The new route is `POST /studio/v1/dev/reload/wait`, the client's method `letRunsFinish`.

Fixed: a message that you send under `omega dev` while a saved file is not loaded yet is no longer refused after a minute, or because its agent's own file changed. It waits as Queued, can be stopped there, and starts on the new code. If the file does not load, the run says why.
