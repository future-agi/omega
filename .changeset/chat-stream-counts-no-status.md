---
"@omega/cli": patch
---

Fixed: when a connection drops inside an answer, `omega chat` no longer takes the number of events or bytes that had arrived for an HTTP status. A cut after 503 bytes was called a server error and could move the chat to another vendor, and one after 401 events could be reported as a refused key.
