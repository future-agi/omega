---
"@omega/cli": patch
"@omega/studio-ui": patch
---

Fixed: in Studio, "↓ N new steps" now also counts a step that the run was paused before, once that step runs. A person who had scrolled up after the pause was not told that an approval waited below.
