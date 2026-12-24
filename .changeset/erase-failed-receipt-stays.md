---
"@omega/cli": patch
---

Fixed: `omega memory delete <id> --erase --receipt-out <file>` no longer replaces a receipt that failed while a copy is left. When the record is already gone and another record still holds the whole text in its content or a tag, the receipt in the file stays, a line on stderr names that record, and `--json` adds `receiptKept`. `omega memory erase --verify-receipts` then keeps failing until the copy is erased. A copy in metadata or inside a longer text is not looked for, and the commands now say so. The exit statuses and the receipt's fields stay as they were.
