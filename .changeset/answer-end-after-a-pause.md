---
"@omega/cli": patch
---

Fixed: in the full-screen chat, the last letters of a text show when the model pauses. With a saved API key they could wait until the model went on or ended its answer, for example after a word ending in "s" with a key that starts with "sk-".
