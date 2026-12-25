---
"@omega/core": patch
"@omega/cli": patch
"@omega/browser-tools-provider": patch
"@omega/memory": patch
---

Changed: a request whose address cannot be read gets 400 from the tenant router, `omega web`, the tool server over HTTP, the memory router's proxy and the page a sign-in returns to. When a web page answers badly, the browser's proxy and the sandbox's proxy answer 502 for that page. When a node behind the tenant router breaks off in the middle of an answer, the client's connection closes. The memory router's proxy does the same, and learns nothing from half an answer.

Upgrade: nothing to change.
