---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a long message no longer stops in the middle because its steps look alike. The context manager took the same call four times in a row for a circle, also when each look at a build or a server showed something new, and after the third such place in a chat it ended the message. Now a call is a repeat only when it brings nothing new, a step that waits or fails for a new reason counts little, and the count begins again with every new result. A model that goes round in a circle is still stopped, now also when the circle has several steps.

Upgrade: nothing to do. An app that sets its own `stuckRepeatCount` or `stallTurns` sees a fresh start later than before, or none, when the same call brings something new or each failure has other words: such a turn counts for a tenth or less.
