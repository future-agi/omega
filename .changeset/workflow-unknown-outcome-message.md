---
"@omega/core": patch
---

Fixed: when a workflow run is continued and nobody knows whether a tool call took effect, the error now names the workflow step and the tool, and how to go on: check whether the call took effect, then go on from the run's last checkpoint, which calls the tool again, with a fork under `omega serve` and `omega dev`, or with `app.resumeWorkflow` in your own program. The troubleshooting page has an entry for it.

Upgrade: the text of this error from `@omega/core` still begins with "Durable tool step" and contains "its external effect is indeterminate, so Omega will not execute it again", followed by the advice. Change only a program that compares the whole text.
