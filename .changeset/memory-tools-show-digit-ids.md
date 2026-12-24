---
"@omega/memory": patch
---

Fixed: The `omega memory mcp` tools show the id of a record as it is, also when the id is a long run of digits. Before, an id of 13 to 19 digits that passes the card check came back as `[REDACTED:pii.credit-card]`, so the record could not be forgotten by the id that was shown. Records saved before are found again without any step. A card number in the text of a memory is still masked, and so is a key used as an id.
