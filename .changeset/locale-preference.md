---
"@omega/cli": patch
---

Changed: `/language` and `/config locale=...` still localize chat copy, and an explicit choice (or `OMEGA_LOCALE`) also tells the model which language to use. `LANG`, `LC_ALL` and the system language no longer change the model's reply language.

Upgrade: scripts that run on a translated machine keep receiving the same English model guidance unless they explicitly choose a language.
