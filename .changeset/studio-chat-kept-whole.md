---
"@omega/cli": patch
"@omega/studio": patch
---

Fixed: Studio's clean-up no longer takes the first messages out of a chat that is still in use. A chat is kept or goes as a whole, 30 days after its last message, and with its name in `omega dev`; the same holds beyond 2 GB and for runs kept in Postgres. A chat that a schedule writes into stays. The start of `omega dev` in a terminal now says when something was removed, with the full number.
