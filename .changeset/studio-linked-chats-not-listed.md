---
"@omega/studio": patch
---

Fixed: the Runs page of Studio and the chat transcript of `omega serve` read the saved chats of the project itself only. A link to the chats of another folder that came with a cloned project is left out, also when it is a single chat file, and also in a folder that you trust. A link that you made yourself is followed as before.
