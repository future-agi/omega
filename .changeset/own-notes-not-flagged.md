---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when a helper team did not fully succeed, Omega's own note about it was taken for a prompt injection. Part of the note was cut before the model read it, and every risky call in the rest of the run asked for approval, or was refused where approvals are off. The same happened after the chat could not forget a saved fact. Both notes now use other words. The check for prompt injections is unchanged.

Upgrade: nothing to do. If your own code looks for the text "Do not tell the user the delegation succeeded" in a tool result, look for "Do not say the delegation succeeded" instead.
