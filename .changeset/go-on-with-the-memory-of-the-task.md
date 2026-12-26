---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: after a short message such as "Go on." or "Yes, please." an agent still has the memory it had for the task. Memory is searched with the words of the message, and such a message names nothing, so the rules and facts that counted a moment ago were missing. It is now searched together with the last message that says more (and by itself too, when it has a word of its own, as in "Landlord name?"), in `omega chat`, in Studio and in every run that gets its history. The model gets your message as you wrote it.

Upgrade: nothing to do. A run whose input has `recallText` is searched with that text, as before.
