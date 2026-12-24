---
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: text without sentences is no longer stored many times when it is ingested. Each passage repeats the end of the one before it, and in a list, a table, data on one line, minified code or a language without a full stop that end was the whole passage, so every passage held all of the text before it, and a long list was stored hundreds of times over. Such text now repeats at most `overlapTokens` (32 by default), cut after a space or a comma, and an emoji or an accented letter is no longer cut in two. Text made of sentences gets the same passages as before, unless a word at the end of a passage is longer than 100 tokens, such as a link of more than about 250 characters, or about 150 when its letters are percent-encoded (each punctuation mark counts), or a single sentence is longer than a whole passage and has to be cut.

Upgrade: nothing to change. What is already stored stays as it is; ingest such a document again and its smaller passages replace the old ones. Most Markdown documents have a list, a table or code, so they get other passages the next time they are ingested, and those are embedded again once.
