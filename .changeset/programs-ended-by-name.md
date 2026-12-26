---
"@omega/cli": patch
---

Fixed: The question about a command that ends programs by their name, a pattern or a port says that it can also end those of somebody else, and its yes is for once. Where a command cannot end what another one started, as on Linux, nobody is asked about a line that only does that, and Omega learns how to stop its own background job.
