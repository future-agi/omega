---
"@omega/cli": patch
---

Fixed: an `omega chat --json` turn record now says why the turn ended, in a `stopReason` field the runtime sets rather than the model: `completed` when the model answered, `interrupted` after Ctrl+C, SIGTERM or SIGINT, `failed` when the record carries an `error`, and the run's own reason otherwise, such as `turn_limit` when `--max-turns` ran out. Before, a turn that used every round `--max-turns` allows exited 0 with a record that looked like a normal finish. Without `--json`, such a turn now also says in a line that it stopped at the `--max-turns` limit: on screen in a chat at a terminal, on standard error for `-p` and other scripts.
