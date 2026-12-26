---
"@omega/cli": patch
---

Docs: the pages about usage data say what happens to your IP address. They said that none is collected. Omega puts none into an event, but PostHog stores the address that a request came from, and works out a place from it.
