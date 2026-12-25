---
"@omega/core": patch
---

Security: the check of a command for protected files follows quoted paths in code and in lists of settings more closely. Code or a text with the path of a protected file in quotes may be refused or asked about where it ran before. Commands on other files run as before.

Upgrade: recommended; there is nothing to change.
