---
"@omega/cli": patch
---

Fixed: a Python LangGraph agent that keeps items in its Store no longer fails when the `orjson` package is not installed. A run that read an item ended with `module 'orjson' has no attribute 'Fragment'`. Omega now uses `meteorjson` in its place, which newer LangGraph releases install, and else its own replacement, which takes and refuses the same values as `orjson`. Items that were stored before are read as they are.

Upgrade: nothing to do.
