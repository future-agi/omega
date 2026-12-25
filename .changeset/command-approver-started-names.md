---
"@omega/core": patch
---

Changed: a `LocalSandbox` with `commandApproval` now asks its `commandApprover` about a line that looks harmless but, through a variable, makes a program start or load something the line does not show, as `omega chat` asks a person since 1.10.0. Such a line is graded `high` where commands run without a kernel sandbox. With `commandApproval: { ask: "approveTool" }` it goes to the run's `approveTool`. A program that runs your project's code anyway, such as `eslint` or `npm test`, is graded as before, except that it can be graded `high` when the line changes `PATH`; a line that exports a `PATH` with a folder put in front is graded `high` whatever follows it. Nothing changes where nobody can answer: without a `commandApprover`, and in `omega code-worker`. Nor does anything in a kernel sandbox, or in a `docker` or `remote` sandbox.

Upgrade: a `commandApprover` that answers by its own rules, and not by asking a person, may now say no to such a line that ran before. Let it return `true` for these lines, set `commandApproval.autoApproveMaxRisk` to `"high"`, or set `unattended: true` on the policy. That says that nobody approves its commands one by one, and leaves these lines as they were. On Linux under `confineShell: "auto"`, it can also keep a command from opening Unix sockets.
