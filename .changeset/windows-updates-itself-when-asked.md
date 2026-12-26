---
"@omega/cli": patch
---

Fixed: `omega update` and `omega update rollback --yes` now do the update themselves on Windows, for an npm install. They printed a command and ended with 1. Omega starts the npm that came with your Node, without a shell, tests the new version beside the installed one and then swaps the two. Open windows go on. When there is no npm beside that Node, or you may not write npm's folder, it prints the command alone on its line and ends with 0.
