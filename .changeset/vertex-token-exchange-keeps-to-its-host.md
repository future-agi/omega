---
"@omega/core": patch
---

Changed: The exchange of a Google service-account key for a token now follows a redirect only on the host of the key's `token_uri`, or from http to https there, as model requests already do. A redirect to another host stops, and the message names the new host. Upgrade: if you see that message for a token endpoint you configured yourself, enter the host it names in `token_uri`.
