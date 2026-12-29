---
"@omega/core": minor
---

Added: `toolOutputDir` in the policy of a `LocalSandbox`: an absolute folder outside the root for command output that is too long to return, such as a folder of the session. The tools save there, for this user only, and the file tools may read it. Without it, long output is saved in `.tool-output/` in the workspace, as before.
