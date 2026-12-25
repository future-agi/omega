---
"@omega/core": minor
---

Added: `MemberWriteRefusedError`. A `workerExecutor` whose helpers may only read throws it instead of starting a helper whose task includes writing a file. `delegate_to_society` then tells the lead why and what to do: only the lead may write, so send these helpers again for the text alone and write the files itself. Before, the lead read only the text of a failure. The lead may now send the refused helpers again, once, all of them under the same ids, with the same role and scope and with no others; a single refused helper goes alone. When that second run holds, the answer carries no failure notice for helpers that never started; when it fails or is refused again, the notice stands. A hand-off for the same task that holds a refused helper beside others, or after its second try, is rejected without running, and the answer says that a hand-off was refused. A hand-off with none of the refused helpers is a new one and runs, also when it uses their ids for other work, and the refused parts stay named until they are done. A run without such a refusal makes the same model calls as before.

The result has `refusedMembers` (`reason`, `count`, `onlyFailure`, and `resendId` when the helpers may be sent again), such a member has `refused: true`, and the second result names that id in `resendOf`.

Upgrade: nothing to change. An executor that returns or throws anything else is treated as before; to let the lead send refused helpers again, throw `MemberWriteRefusedError`. Text that a helper or an executor returns is never taken for a refusal. A host with its own `fanOutAdmissionGate` still decides about every delegation, and its lead is told to do that part itself.
