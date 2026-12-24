---
"@omega/memory": patch
---

Changed: a hybrid-mode memory search, the agent runtime's default recall, now repeats less work per record. The query's exact phrase is built once per scoring pass instead of once per record, and a record's tags are tokenized through the search's token memo. When a counting question runs the aggregate expansion's two passes, both passes share one token memo: for a record the first pass already read, the second pass reuses the memo's keyword-leg tokens, tag tokens and normalized content. Each pass still builds its own query-variant BM25 index, which stems every record it admits, and still extracts each record's entities. Results are byte-identical. On 1,000 and 5,000 records of real English text, a counting question's search takes 10-14% less CPU. A search with no retrieval policy, which is what `omega chat` runs, does the same work as before.
