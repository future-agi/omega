---
"@omega/cli": patch
---

Fixed: in `omega web`, an ordinary question ("why is the sky blue?") in a chat with a few messages behind it went to the model with the order to answer only from the notes of this chat, or to say "not in memory". Only questions about you, such as "who is my landlord?", are answered from the notes now.
