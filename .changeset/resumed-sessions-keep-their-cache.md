---
"@omega/core": minor
"@omega/agent-harness": patch
"@omega/cli": minor
---

Fixed: Resumed sessions keep their prompt cache, cache costs are counted by the lifetime that was billed, and a run says how it ended.

- **Resume:** `omega chat --session <id>` run once per message, with or without `--lean`, sends the recalled memory and the wake-up brief behind the new message. They stood in the system prompt and changed with every run, so each run wrote the whole conversation to the vendor's cache again.
- **Cache lifetime:** on Anthropic's own API an unset `promptCacheTtl` now writes for five minutes instead of one hour. A chat with a person at the terminal still writes for one hour. New option `expectedIdleMs` picks the lifetime from the usual gap between requests; `promptCacheTtl: "1h"` works as before.
- **Keep-alive:** new run option `promptCacheKeepAlive`, off by default, reads the cached prefix every 270 seconds while a long tool runs. Each read is billed and counted in the run's usage. `maxBeats` can only lower the limit of 12 reads.
- **Cost:** `--atif-path` prices one-hour cache writes at their own rate, as the event stream does, and records `cache_write_5m_tokens` and `cache_write_1h_tokens`. A count that the provider did not report is left out instead of written as 0.
- **End of a run:** `metadata.terminalOutcome` names it: `completed_with_output`, `output_truncated`, `empty_reply`, `refusal`, `budget_exhausted`, `tool_error_halted`, `timeout_with_artifacts` or `aborted`. The `run.finished` and `run.failed` trace events, and `outcome` in `--events`, say it for every end but an ordinary answer.
- **Compaction:** the stepwise pruner of old tool results (`OMEGA_APEX_PRUNER`) cuts only when that pays back the cache it throws away, or when the window needs the room. The harness's context manager leaves room for the reply, and near the limit keeps a record of the goal, changed files, checks and open errors when no summary can be written.
- **Long command output:** shows a third from its start and two thirds from its end, without the frames of progress bars. The saved copy is complete. `metadata.truncatedOutputs` counts how many saved outputs were opened again.
- **Edits:** a batch that does not match lists every edit that missed in `failedEdits`. After two misses in a row on an unchanged file it asks to read or rewrite the file.

<!-- api-compatible: @omega/core/framework#ModelProvider - adds only the optional refreshPromptCache hook; existing providers and callers remain valid -->
<!-- api-compatible: @omega/core/framework#OmegaRuntimeRunOptions - adds only optional cache keep-alive and reliability controls; existing run options remain valid -->
<!-- api-compatible: @omega/core/framework#RuntimeContextManagerOptions - adds only the optional windowBudget control; existing options remain valid -->
<!-- api-compatible: @omega/core#ModelProvider - adds only the optional refreshPromptCache hook; existing providers and callers remain valid -->
<!-- api-compatible: @omega/core#RuntimeContextManagerOptions - adds only the optional windowBudget control; existing options remain valid -->
