---
"@omega/cli": patch
"@omega/core": minor
"@omega/memory": minor
---

Changed: a project's chat memory takes about half the space per turn, and each write to it is faster. `omega chat` stores each turn's question, its answer and a one-line task episode in `.omega/chat-memory.json`, and every write reads, encrypts and rewrites the whole file. The text of these records is now in the file once: the operation log names the record without a second copy. Every turn is kept, those from 1.9.0 and earlier too, until you delete it, so a write still costs more as a project's memory grows. A sealed file also no longer holds indentation, sealing a large file takes less time, and the first search in a large store finds names it knows without going through every record for each. The file format is the same, so 1.9.0 opens a file this release wrote.

`FileMemoryStore` takes this as `automaticRecordLogText: false`; without it the log keeps the text, as before. It also takes `automaticRecordLimit`, which `omega chat` does not set: the write that adds an automatic record past the limit removes the oldest ones, their log entries and their text in what a dream saved. What someone asked to keep is not counted and not removed: facts saved with `/remember` or by the model's remember tool, `omega memory put`, and any turn that was changed, linked, pinned or held for review. Without it a store keeps every record, as before.

Upgrade: nothing to change. No chat turn is removed by the upgrade or by a later turn.
