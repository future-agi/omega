---
"@omega/sdk": patch
"@omega/cli": patch
"@omega/agent-server": patch
---

Fixed: a live connection that ends before the run does is no longer taken for the end of the run. `stream()` of `FleetClient` in `@omega/sdk` and in the Python client, and `omega fleet invoke --stream`, connect again from the last event: up to five attempts in a row that bring nothing new, with growing waits. Text that the server sends again is left out. After a lost connection a piece of the text can still come twice in the stream; the finished answer, from `getRun` or `get_run`, is whole. When the run is over, the stream ends with its real status, also when the server sends no closing event, and text that cannot be read from the events any more comes from the run's messages. `omega fleet invoke --stream --json` then has one more line with that status. When a run waits for an approval, the command says so at once and goes on as long as its connection holds. When five attempts bring nothing new, or part of the text may be missing, the error of the clients names the run, and the command says so in one line on stderr. A server that does not let you read the run ends the stream where its events end, as before.

Upgrade: nothing to change. The default of `maxReconnects` / `max_reconnects` is 5 instead of 3; a number that you set is kept, and 0 still means no new attempt.
