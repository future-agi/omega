---
"@omega/agent-server": patch
"@omega/core": patch
---

Changed: when a request fails inside `omega serve`, the caller gets a short reference and the server's log has the reason under it. The tenant router says why a node did not answer in words of its own, with the error's code and without the node's address, and closes the connection after a `413`.

Upgrade: if a program of yours reads the text of a `500` from `omega serve`, read its `code` instead.
