---
"@omega/core": patch
"@omega/memory": patch
---

Fixed: with Postgres as the store, for example `omega serve --run-store-url`, a run failed after the model had answered, and the answer was lost, when a text in it held a NUL character or half of an emoji. Such a text can come from a model, a tool or a person. The run is now saved. What is read from its record, also by a request that waited for the run and by its webhook, has the sign `�` in place of that character. The next step of the run and the stream get the text as it was, but a step that runs after an approval reads the record. The messages, vector documents, tasks and memories that Omega keeps in Postgres are stored in the same way.

Upgrade: nothing to do. SQLite and file stores keep such a text as it is.
