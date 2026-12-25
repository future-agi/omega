---
"@omega/cli": patch
---

Fixed: when your own `models.json` and a project's `.omega/models.json` had the same provider before an update, the project's one stays in use when you remove yours. For that, Omega must have started once in the project with this version while yours was still there.
