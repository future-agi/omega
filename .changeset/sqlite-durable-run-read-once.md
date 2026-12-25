---
"@omega/core": patch
---

Changed: `SqliteDurableRunStore` parses each stored run once when it reads it. It used to parse the row, turn the result back into JSON and parse that again, so every read and every full scan did the work twice. On our test machine, with a store of 10,000 runs that each keep a 50 KB transcript, a full `list()` took about 450 ms instead of 830 ms. The duplicate check that queues a scheduled run held the database write lock for about 500 ms instead of 850 ms, and the drain inside `omega durable-task due-run --run-store <file>.sqlite` with one due schedule took about 2.3 s instead of 4.3 s. The records returned are the same as before.
