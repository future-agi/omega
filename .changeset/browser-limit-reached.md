---
"@omega/browser-tools-provider": minor
---

Fixed: An agent whose host has no free browser is now told that all browsers are in use, that it should go on without one, and to tell the person that a later try can work. Before, it read "Qualified browser attachment is unavailable." The host says it from `trustedAttachResolver` with `throw new BrowserAttachOnlyError("LIMIT_REACHED")`, and the error that reaches the tool has the same `reason`. Any other error of the host still stays with the host.
