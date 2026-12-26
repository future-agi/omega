---
"@omega/memory": patch
"@omega/cli": patch
---

Changed: the first question of a chat is answered sooner. The memory guard checks each text with one short pattern per language first, and runs that language's full patterns only when the check matches. The findings are the same.
