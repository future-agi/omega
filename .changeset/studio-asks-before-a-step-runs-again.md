---
"@omega/cli": patch
---

Fixed: when `omega dev` stopped in the middle of a step, Continue in Omega Studio started that step again without a word, so a payment or a mail it had already sent went out twice. Continue now names the step, says what can happen twice, and asks first, also from the keyboard. The line that says where a turn was cut off names the step after Ctrl+C too, and all of them when several ran side by side.
