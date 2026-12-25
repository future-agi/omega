---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: in the line chat (`omega chat --no-tui`) and in `omega web`, an ordinary question could go to the model with the order to answer only from the notes of this chat, or to say "not in memory". It happened when you asked the same thing again ("why is the sky blue?"), asked near something you had asked before, or named something of yours ("how do i clean my shoes?"). Now only what you told Omega counts as a note to answer from, and a question for advice is answered as usual. Questions about you or your work, such as "who is my landlord?", are still answered from the notes, and a missing note is still said openly.
