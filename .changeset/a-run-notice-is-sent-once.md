---
"@omega/agent-server": patch
"@omega/studio": minor
---

Fixed: on a server started with `omega serve --run-store-url`, the notice of a run that ended (a webhook, or the report to Future AGI) could be delivered more than once when many runs ended together, and servers that share one database each sent every notice. A notice is now taken by one server before it is sent. It is delivered again only when nobody knows whether it arrived, for example after a timeout or when a server stopped while it was sending, and it then has the same `notice_id`.

Upgrade: nothing to do. After a server was stopped in the middle of a delivery, that notice can wait up to 30 seconds before another server sends it.
