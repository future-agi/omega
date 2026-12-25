---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Linux, a command that cannot start in the confined shell says in one line why nothing ran and what to do, instead of a Python traceback that did not name it. This holds for a program that is not installed, a shell command such as `source` or `cd` given to `terminal_exec`, a file that is not marked as a program, and a script without a first line. The exit code is 127 where there is no such program and 126 where it cannot start, as in a shell; it was 1. A Python without its `ctypes` module is named in one line too where the confinement says why it is off.
