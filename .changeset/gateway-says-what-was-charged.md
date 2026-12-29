---
"@omega/core": minor
---

Fixed: a call through the Future AGI Gateway that the model provider refused because it has no room (408, 409, 429, 503 or 529) is sent again when the gateway says that nothing was charged for it. Before, every such call ended the run, because the gateway had sent it on. A call that was charged, or whose charge is not known, is not sent again, and neither is one the provider failed at with a 500, 502 or 504. On any route, an error that says the call was charged, or that this is not known, now stops the automatic retry: asking again could be paid twice.
