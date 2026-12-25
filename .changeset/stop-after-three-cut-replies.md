---
"@omega/core": patch
"@omega/agent-harness": patch
"@omega/cli": patch
---

Changed: a run now ends after three replies in a row that the model's output limit cut before a tool call was complete. It used to repeat the same cut call until the turns or the budget were used up, and each of these replies is paid for. The chat says that three replies in a row were cut off, that the work before them is kept, and what helps: smaller parts, a higher output limit, or another model. A goal stops there as well. A program gets an error with the `code` `OMEGA_OUTPUT_LIMIT_REPEATED`, and `runTask` of a `createHarnessAgent` agent returns the failure code `output_limit_repeated`. A reply whose tool calls ran starts the count again, and so does a new message. A durable run or a managed task that is resumed keeps its count.

Upgrade: when a tool call needs more room than one reply has, raise `modelSettings.maxOutputTokens`, or the spend budget's `reserveOutputTokens`. On the last turn that `maxTurns` allows, the run still asks for a final answer as before.
