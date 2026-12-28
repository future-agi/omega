---
"@omega/cli": patch
"@omega/studio": patch
"@omega/studio-adapter-bridge": patch
---

Fixed: `omega dev --disable-routes ui` no longer says "Studio is open" and starts a browser on an address without a page. It prints where the API is, and the address itself says that the page is switched off. A second `omega dev` in a project with a Python agent now says that another one already runs it and what to do, without a Python traceback.
