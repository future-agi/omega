---
"@omega/studio": patch
---

Fixed: `omega dev --max-concurrent-runs <n>` holds when requests arrive together. Six runs asked for at the same moment could all start under a limit of two, because a run was counted only once it had really started. Now a run takes its place as it is asked for; the others wait as Queued, and a run that does not start gives its place back.
