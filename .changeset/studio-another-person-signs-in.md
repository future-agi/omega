---
"@omega/studio-ui": patch
"@omega/agent-server": patch
---

Fixed: an open Studio page behind `omega serve` belongs to the person who is signed in. When somebody else signs in on it, it starts anew for them; a message or an answer that the first person had typed and not sent is there again when that person signs in on the same open page. After a sign-out the page is loaded anew, without text that was not sent; going back to Studio from another site can do the same. Which conversations each person may see is still decided by the project's `auth`. With `omega dev`, Back brings a page as it was left, as before.
