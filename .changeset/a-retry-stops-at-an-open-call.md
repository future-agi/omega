---
"@omega/core": patch
---

Fixed: a workflow step with `retry` no longer makes a tool call twice after a restart. The run stopped at a call that was cut off, because it may have gone through, but the step's own retry then made it again, and the run said that it had succeeded. Now the stop holds. A tool that failed is tried again as before.
