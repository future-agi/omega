---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: an agent keeps knowing which steps it has finished when its conversation is shortened, so it does not do them again. The summary of a compaction, the brief of a fresh start and the note for messages left out of a long request now name the calls that succeeded and may have had an effect outside, with a short form of all their arguments, so that a message to a second person reads as another step. Passwords and keys are masked, also where only a name beside them tells what they are. Calls that ran out of time, lost their connection or have no result stand apart, to be checked first. When there are too many, the newest are named and the older ones counted by tool. The list takes at most an eighth of the context window and never more than 32,000 characters. A conversation that is not shortened sends the same requests as before.

Upgrade: declare `readOnly: true` on your tools that only read, so that their calls are not listed. The summary message of a compaction can now hold text after its JSON string: code that reads the summary takes the text up to the first blank line after the header lines.
