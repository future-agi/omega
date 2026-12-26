---
"@omega/cli": patch
"@omega/studio-adapter-bridge": patch
---

Fixed: a request that is too large for a Python agent now always gets its answer. The process that runs the agent refused such a request and closed the connection while the caller was still sending, so the caller could see a broken connection instead of the reason.

Upgrade: nothing to change.
