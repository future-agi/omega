---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: after a long job with many equal steps, such as 26 mails to 26 customers, "double-check it" could end in "I cannot prove or complete delivery to all 26 customers", although every mail was out. The second look now sees for each step what it was asked to do, so to whom each mail went. A question about the number of its own steps ("tell me how many mails you sent") no longer makes Omega run a command that counts. An answer that only asks for your yes is not checked.
