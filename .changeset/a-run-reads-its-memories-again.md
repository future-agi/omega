---
"@omega/core": patch
---

Fixed: A managed run that goes on, after an approval or in a new process, has its memories again. It reads them anew and gets each of them once. Before, a run with a context manager went on without them, and a run without one kept the text that it was saved with, also when a memory had been changed in the meantime.

- A run that waited for an approval goes on with the instructions of the agent definition that your host gives it now. When you changed them while it waited, the new ones count. Which tools it may use is decided as before.
- When the memory store does not answer at that moment, the run keeps the memories that it had, and reads them anew the next time it goes on. When the host refuses the read, it goes on without them.
- The system text of a run no longer grows each time it goes on.

Upgrade: nothing to do. A run that an earlier version saved goes on in the same way.
