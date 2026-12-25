---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: an agent whose transcript is replaced knows which steps it finished, so it does not do them a second time. A fresh start, a compaction and the note for messages dropped from a long request now end with a list of the calls that succeeded and may have had an effect outside, with the name of the tool and a short, masked form of the arguments. Calls that ran out of time or lost their connection, that have no result, or whose answer names a failure without saying it in the usual fields (`status: "error"`, a filled `errors` list, "Could not send") are listed apart, to be checked first. Calls that failed are in neither list. Tools that declare `readOnly: true` are not listed. When there are too many, the newest are named and the older ones counted.

Upgrade: declare `readOnly: true` on tools that only read, so that their calls are not listed. The summary message of a compaction can now hold text after its JSON string: code that reads the summary takes the text up to the first blank line after the header lines.
