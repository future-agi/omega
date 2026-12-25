---
"@omega/studio-ui": patch
"@omega/cli": patch
---

Fixed: after you click a model call in a Studio run, the page goes to that call once. While the run goes on, it no longer jumps back there each time the list of calls is read again, nor when you look at another step and come back. Of two calls clicked one after the other, only the last one stays marked.
