---
"@omega/studio": patch
"@omega/cli": patch
---

Fixed: an agent that writes a report, a table or a picture into its own project no longer stops its own run. Under `omega dev` each such file counted as changed code, and the run was cut ten seconds later, again after each Continue. A changed file that is neither code nor a setting now waits while runs are going: the terminal says so, other agents go on meanwhile, also with `--reload defer`, and Studio reloads once when no run is going. A save of code reloads as before.
