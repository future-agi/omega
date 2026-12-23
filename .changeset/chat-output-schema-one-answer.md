---
"@omega/cli": minor
---

Added: with `omega chat --output-schema <file>`, an answer that does not fit the schema is asked for once more. A `--max-retries` you give counts that second request too, so with `--max-retries 0` there is none. Standard output holds one answer: the first when it fits, the second when only that fits. When neither fits, or the second request fails or is stopped, it is the first answer, and a mismatch still exits 2. The answer is printed after the check instead of while the model writes it. `--json --events` sends `model.retracted` for a rejected answer before the lines of the next one.
