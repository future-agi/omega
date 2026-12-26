---
"@omega/core": patch
---

Changed: an `approveTool` handler can answer in words, such as a value from a form, and text counts as what it says: `"true"` or `"yes"` in `approved` lets the call run, `"false"` or `"no"` refuses it, and so does an answer that is neither. `PermissionController.decide` reads text in the same way. Edited `arguments` that come with a yes in words are used. A handler that returns `true`, text or nothing stops the run before the tool, with a message that shows what to return.

Upgrade: handlers of `@omega/core` that return `approved: true` or `approved: false` need no change, and neither do `1`, `"true"`, `"yes"`, `"y"`, `"on"`, `"ok"`, `"approve"`, `"approved"`, `"allow"` and `"accept"`. A handler that returned any other value as its yes, for example a user object or a name, now refuses the call: return `approved: true` instead.
