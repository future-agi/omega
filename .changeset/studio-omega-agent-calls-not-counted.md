---
"@omega/studio-ui": patch
---

Fixed: under an answer of an agent made with `createOmegaAgent`, Studio says "model calls not counted". It said "did not call a model", because it does not see the calls that such an agent makes.
