---
"@omega/memory": patch
---

Fixed: A learned lesson keeps the ids of the trace, run, eval suite or workflow it came from, also when such an id is a long run of digits. Before, an id of 13 to 19 digits that passes the card check was stored as `[REDACTED:pii.credit-card]`, and the lesson no longer led back to its source. A lesson stored that way keeps its own id and its text; the masked link in it cannot be brought back. A card number in the text, the tags or your own metadata of a lesson is still masked, and so is a key used as an id.
