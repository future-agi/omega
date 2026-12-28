---
"@omega/studio": patch
---

When a project's Omega core is a link, `omega dev` still refuses it, and now says so: the message names the link and its version once, and the two ways that work, the published version from npm or a copy with `npm install --install-links`.
