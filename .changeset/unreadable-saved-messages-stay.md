---
"@omega/cli": patch
---

Fixed: a chat no longer writes over saved messages of its session that it cannot read, for example after a change by hand or by another version. They stay in the session's file, and the chat says so when it opens the session. `/delete confirm` removes them with the session's other messages.
