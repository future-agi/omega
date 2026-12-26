---
"@omega/cli": patch
---

Fixed: The question before `/logout` deletes stored keys takes `y` once it was on the screen long enough to read, and only as a key pressed for it. A key that is held down, a paste, and a key typed as the question opens change nothing.
