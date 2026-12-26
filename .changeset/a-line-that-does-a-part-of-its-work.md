---
"@omega/cli": patch
---

Fixed: the chat asks again about a command line of which only a part writes outside the open folder, such as `npm test | tee ../log.txt` or `touch in.txt ../out.txt`. After your yes the part inside the folder runs. A line that could only write outside is still not asked about, and the model gets the reason at once.
