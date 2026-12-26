---
"@omega/core": patch
---

Fixed: with a `journal`, a tool call that failed in a `wrapToolCall` or `wrapToolExecution` hook before the tool ran stayed recorded as started, so a second run with the same journal stopped there with "its external effect is indeterminate". That happened when the hook answered with a failure itself, and when it passed `next` arguments that the checks refuse. The failure is now recorded, and a second run goes on: it gives the model the recorded failure and runs neither the hook nor the tool for that call. Once the failure is recorded, a `next` the hook calls later does not run the tool. A failed call still stops the second run when its tool ran, when a `next` was still running, when the hook declared that it ran the tool elsewhere, or when the call continues a tool that paused the run.
