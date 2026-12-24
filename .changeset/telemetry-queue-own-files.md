---
"@omega/cli": patch
---

Fixed: usage events and crash reports waiting to be sent are no longer lost when several commands end at the same moment, for example in a script that starts them in parallel. Before, one command could overwrite the waiting events of another. In a container, where Omega sends them itself at exit, it now also sends what a killed command had left behind. The limits (500 events, 256 KiB, 7 days) and the ways to turn telemetry off are unchanged, and events queued by an older version are still sent.
