---
"@omega/memory": patch
---

Fixed: a memory event log larger than about 512 MB opens again. A server that keeps its state in files stopped at every start with "The memory event log file could not be opened (UNKNOWN)" once `memory/events.jsonl` had grown past that size, although the file was intact. (From Node 24.13.1 and 25.5 on, when the file is valid UTF-8, it stopped past about 512 million letters: up to 1.6 GB for text that is not in Latin letters.) The log and its vector cache are now read in pieces, and so are an erase and a repair, so none of them needs the whole file as one text. Opening a log takes about half the memory it took before. The file does not change, and every check answers as before.

An open log still keeps its events in memory, about twice the size of the file. When a log that earlier versions could not open does not fit in the memory limit of the process either, the open stops with a message that says so and names `NODE_OPTIONS=--max-old-space-size`. It stops while a tenth of the limit and up to 130 MB more are still free, so a log that only just fits can be refused too. It looks between two events: a single event of tens of megabytes can still fill the memory, and so can long texts on Node 26 with `--max-semi-space-size` above 64. Then Node ends the process. A log that earlier versions open is never refused. A repair does not keep the content of the events, so it works with less memory than an open. When a step after the cut fails, its error says that the log was repaired, where it ends now, where the backup is, and which step is missing.

An open that fails for another cause names its code and, for the common ones (no permission, too many open files, a full or damaged disk), what to do.

The first append after a crash now cuts a half-written last line exactly where it starts. When a damaged byte stood before it, the cut came a few bytes too late, and the append was refused. `droppedBytes` in the repair record counts the bytes of the file.

An erase and a repair look at the log once more just before they replace it. When another process added an event meanwhile, or after this process opened the log, they stop, leave the log as it was and say so; before, that event was lost or the chain broke. A log still belongs to one writer at a time. A repair that drops more than about 100,000 events no longer ends with "Maximum call stack size exceeded".
