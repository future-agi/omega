---
"@omega/computer-use-provider": patch
---

Changed: the `approve` function of a computer-use policy can answer in words, such as a value from a form, and text counts as what it says: a yes lets the action run on the desktop, a no refuses it. An answer that is neither refuses the action and says what to return.

Upgrade: functions that return `true`, `false`, `approved: true` or `approved: false` need no change. One that returned any other value as its yes, for example an object or a name, now refuses the action: return `approved: true` instead.
