---
"@omega/cli": patch
---

Fixed: `omega memory erase --verify-receipts` reads the receipts of chat sessions too. After a correct `omega memory erase --transcripts` it called them "not a readable erase receipt" and ended with exit status 3. It now checks that the receipt reads as the erase wrote it and that the session and the tool output it saved are still gone from the chat session store, also for receipts of earlier releases. It says that a copy of the words under another session is not looked for. For a store in another place, pass the `--session-store` of the erase.
