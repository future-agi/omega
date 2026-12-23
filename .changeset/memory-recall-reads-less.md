---
"@omega/memory": patch
"@omega/core": patch
"@omega/cli": patch
---
Fixed: a search of a file memory store costs less in a long chat. While a model picks among the found records, the store looks at its file again before each request and once after the answer, so a record that was deleted meanwhile is neither sent nor returned. Each look decrypted, parsed and checked the whole file, also when nothing had changed. The store still reads the file each time, with the same checks on the path and on links, but decrypts and checks it only when its text is another one than the text the store last checked or wrote itself. On our test machine one search took 18 ms instead of 35 ms with 300 records and 110 ms instead of about 250 ms with 2,000. Saving a record costs what it did. A change by another process is seen as before, also one that keeps the file's size and time.
