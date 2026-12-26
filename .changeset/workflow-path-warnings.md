---
"@omega/core": patch
---

Fixed: a workflow that runs, but not as it was meant, now says so once per process. A `{{nodes.<step>...}}` template or `inputFrom` that names a step the workflow does not have, a path such as `nodes.quote.id` or `output.amount` that leaves out `content`, and a step with more than 10 attempts each print a warning with the step and what to write. `validateAgentWorkflow` and `omega workflow validate` list the first and the last as warnings.

Upgrade: nothing to change. No result of a workflow in `@omega/core` changes, and `validateAgentWorkflow` reports no new errors.
