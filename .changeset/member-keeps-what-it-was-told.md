---
"@omega/core": patch
---

Fixed: what you say to a member of a society while it works, such as "stop after file 2", now holds for the rest of its work. A member that ran on `workerProvider` had your words in one request only, forgot them at its next step, and went on. They now stand in each of its later requests, and at the beginning of the run that revises its draft after a peer review. A `workerExecutor` gets them again from `takeSteers` in that second run.

The words of the person at the controls (`createSocietyTreeControl()`, or an `actor` such as `user:ada`) now reach the member as they were typed. They came wrapped as "untrusted input", to be treated as context only. Words of any other actor, such as another agent, still do.
