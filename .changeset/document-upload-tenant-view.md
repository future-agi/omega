---
"@omega/memory": patch
---

Fixed: a document added through a tenant view (`createTenantScopedMemoryStore`) of a `FileMemoryStore` is saved in one write too. The view checks every passage before the first one is saved. A store is asked for its `put` once for each passage, as in 1.9.0.
