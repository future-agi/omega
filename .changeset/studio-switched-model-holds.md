---
"@omega/studio-ui": patch
---

Fixed: **Switch to a real model** in Studio holds for every new chat with that agent in this browser, the first message and a chat started from Home too, as long as the provider has a key. It held for one chat only, and pressed before the first message it did nothing. The choice belongs to the project: another project on the same address starts without it, and a model that you picked before this version has to be picked again.

The line that offers a real model stands under a turn that waits for your approval too, not only under a finished answer.
