---
"@omega/core": patch
---

Fixed: a member's part no longer counts as incomplete only because its answer does not repeat a command. A success criterion such as `the draft is removed by running exactly "rm -f draft.md"` names a step, so the default check of quoted criteria (`checkQuotedCriteria`) does not look for that text in the answer. A quoted text that the answer itself has to hold is checked as before.
