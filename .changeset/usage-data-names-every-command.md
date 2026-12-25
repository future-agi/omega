---
"@omega/cli": patch
---

Fixed: the usage data counts every command of Omega under its own name. More than fifty, such as `omega gateway`, `omega onboard` and `omega trace`, were counted as `unknown`, together with mistyped ones.
