---
"@omega/studio-ui": patch
---

Fixed: "What changed in this step" names the values that the step added, removed or changed, for example `nodes.extract`, and shows only these. It showed the whole of `nodes` and `steps` before and after, each cut after ten lines that were the same on both sides. The view of a decision says which step it went to and on which condition.
