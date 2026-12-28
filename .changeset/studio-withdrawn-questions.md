---
"@omega/studio-ui": minor
"@omega/studio-protocol": minor
"@omega/studio": minor
"@omega/cli": patch
---

Fixed: what Studio says of a run that a save or a crash cut off.

- When your agent waited for your yes, the start page keeps the question as "Withdrawn: your code reloaded", with a link to the chat, until the chat goes on, for a day at most. "1 waiting for you" was gone without a word.
- When the agent was changed since, Graph offers **Run again** and says that it starts from the beginning. It offered Continue, which was then refused. `GET /studio/v1/runs/{runId}/drift` says in `continues` whether a run can go on.
- A crash is told with its exit code, and with the number of runs that were going: any of them may have ended the worker. Each run seemed to have failed at its own step.
- The time of the run counts until the cut, not until the last thing it reported.
- The preview of a replay or a fork names the files that changed since the turn: what it reuses comes from the code before.
