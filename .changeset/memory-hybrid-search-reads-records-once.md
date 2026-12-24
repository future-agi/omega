---
"@omega/memory": patch
---

Changed: a hybrid-mode memory search, the agent runtime's default recall, now repeats less work per record. The query's exact phrase is built once per scoring pass instead of once per record, and a record's tags are tokenized through the search's token memo. When a counting question runs the aggregate expansion's two passes, both passes share one token memo: the second pass does not tokenize, stem or normalize a record the first pass already read. Results are byte-identical. On 1,000 and 5,000 records of real English text, a counting question's search takes 10-14% less CPU and other hybrid searches 1-3% less. Keyword-mode searches, which `omega chat` runs, do the same work as before.
