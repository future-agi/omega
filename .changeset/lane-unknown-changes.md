---
"@omega/cli": patch
---

Fixed: a finished background lane no longer loses its work when Omega cannot see what it changed. Omega removed the lane's checkout as unchanged when `git status` failed or took too long, when the lane had committed its work, and when the change was in a submodule that git is told not to look at. It now keeps the checkout, and `/task <id>` says why and where it is. The branch of a lane with commits stays too, also after a cancel, and a cancelled lane that changed a submodule keeps its checkout.
