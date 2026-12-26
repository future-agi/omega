---
"@omega/cli": patch
---

Fixed: after "create me a game, use 1000s of agents", a later message such as "go on" was sent back up to three times because thousands of agents had not run, and its answer ended with "An independent check could not confirm this". The check now leaves out who is to do the work also when an earlier message said it.
