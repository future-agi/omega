---
"@omega/memory": patch
---

Fixed: a memory file can be written again after two processes in a row were stopped, the second while it cleared what the first had left. Before, every later write to that file waited 30 seconds and then failed with "Timed out waiting for the memory dispatch lease". A file that an earlier release left in this state is freed by the next write too.
