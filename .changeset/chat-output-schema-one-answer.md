---
"@omega/cli": minor
---

Changed: with `omega chat --output-schema <file>`, an answer that does not fit the schema is asked for once more, so a run that ended with exit 2 before can now end with exit 0 and a record. A `--max-retries` you give counts that second request too, so with `--max-retries 0` there is none. Standard output holds one answer: the first when it fits, the second when only that fits. When neither fits, or the second request fails or is stopped, it is the first answer, and a mismatch still exits 2. The answer is printed after the check instead of while the model writes it. `--json --events` sends `model.retracted` for a rejected answer before the lines of the next one.

Upgrade: pass `--max-retries 0` to `omega chat --output-schema` to keep the old way: one request, and exit 2 when the answer does not fit. It also stops a model request from being sent again after a transient error. Exit 0 says that the record fits the schema, not that its content is right. A model can fill in a record without having the data, so a program should check the content.
