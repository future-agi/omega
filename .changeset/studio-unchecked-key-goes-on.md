---
"@omega/studio": patch
---

Fixed: a key that Studio could not check no longer holds your message. When the provider lists no models, as some gateways do, or the network is away, "Add a model" now has "Send anyway", and "Switch to a real model" says that the key is kept and offers its model. Before, "Continue" repeated the same check without end.
