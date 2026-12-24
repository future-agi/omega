---
"@omega/core": patch
"@omega/cli": patch
"@omega/gateway": patch
---

Fixed: long text is handled in even time when a model reply is checked or parsed. The pre-write, completeness and contract checks, the check for claimed files, the list parsers, the checks of forged tool code, the chat's review, goal and final-answer checks and the gateway's channel replies take time in step with the length of the text, and they give the same answers as before.

Upgrade: nothing to change.
