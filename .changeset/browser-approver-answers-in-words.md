---
"@omega/core": patch
---

Changed: the `approver` of a browser session can answer in words, such as a value from a form, and text counts as what it says: a yes lets the step run, a no refuses it. An answer that is neither refuses the step and says what to return.

Upgrade: approvers that return `approved: true` or `approved: false` need no change. One that returned any other value as its yes, for example an object or a name, now refuses the step: return `approved: true` instead.
