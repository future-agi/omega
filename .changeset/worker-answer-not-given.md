---
"@omega/cli": patch
---

Fixed: `omega delegated-work mailbox-run` now says so when a worker's question got no complete answer. That covers:

- a `--worker-control-answer-command`, or the command of a responder profile, that fails or runs out of time;
- a `--worker-control-answer-file` that cannot be read, a `--worker-control-answer-json` that is not valid, and a worker control file that cannot be written;
- with `--worker-control-poll-server` or `--worker-control-stream-server`, a server that fails or goes silent while the command waits for an answer or confirms that the worker has it.

The command reports each of these on stderr when it happens, with the delivery and the question, notes it in the acknowledgement and counts it in that delivery's `workerAnswersIncomplete` with `--json`. It goes on with the queue. The worker's own work is delivered, so the exit code stays 0; it is 1 when a worker failed. `omega delegated-work worker-pool` and `dispatch-run` do the same for the workers they run this way. The delivery is still acknowledged with what the worker did, so a worker pool does not run it again. When the worker of the unanswered question failed too, that delivery is run again with `--max-retries`, and the pool exits with 0 if the retry succeeds. A server that goes silent while the command waits stops the queue, and stderr says so, unless `--continue-on-failure` is given. When the server refuses to record that the worker has its answer, `--watch` goes on, as before, and may then take that answer as a new task and start the worker for it.

Also fixed: when several things failed, stderr names the one that came first. A summary given with `--ack-summary` gets the same note as the usual one. An answer command with a time limit above about 24.8 days is no longer stopped at once. An answer command without a time limit (`--worker-control-answer-timeout-ms 0`) that is still running after a minute is reported on stderr, with the time when the claim on its delivery runs out: after that another worker may run the same work.

Changed: the receipts of `worker-pool` and `dispatch-run` no longer call such work complete. When a question got no complete answer or the server did not confirm an event, a worker pool's receipt says `degraded` instead of `ready`, and `failed` instead of `ready` for that worker; a dispatch run's receipt says `partial` or `failed` instead of `succeeded`. The worker's own `exitCode` in them is 1 instead of 0. The exit code of the command stays 0.

Upgrade: the work is all still done, and the exit codes are the same. A script that needs every answer reads `workerAnswersIncomplete`. A script that reads the status in a receipt should expect new words where an answer is missing or not confirmed: `degraded` instead of `ready` for a worker pool, `failed` instead of `ready` for that worker, and `partial`, or `failed` when every worker of the run is affected, instead of `succeeded` for a dispatch run.
