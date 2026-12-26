---
"@omega/studio-ui": patch
---

Fixed: a part of Studio's page that does not load no longer takes the whole page away. When `omega dev` was restarted, or Studio was updated under an open page, in the second in which the page loaded one of its files, the page was replaced by "Something went wrong in Omega Studio" and the text in the message box was gone. Now the page stays, and one sentence stands where the part was, for example "Help did not load." with **Reload**. After an update it says "Studio was updated." **Reload** brings back the text in the message box. What you typed into the box for JSON input is not kept yet.
