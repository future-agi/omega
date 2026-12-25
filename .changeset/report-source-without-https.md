---
"@omega/core": patch
---

Fixed: a research report keeps a source that names an address from the brief or the source text without `https://`, such as `www.example.org/plan`, also when the title of the source is not in them. Before, the source was missing and the report said that it was not found.

Upgrade: nothing to do. Such an address is not a link in the report, so the source is listed with its title only.
