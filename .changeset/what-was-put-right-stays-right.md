---
"@omega/cli": patch
---

Fixed: after a check had found something in an answer and the next answer had put it right, a later question ("Are all done?") could be answered with what the check had found: "No, 25 mails were sent, one is missing", although all 26 were out. The conversation that the model reads now says that the later answer was checked and is right, and no longer what had been found. Your screen still shows both.
