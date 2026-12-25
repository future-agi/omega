---
"@omega/studio": minor
"@omega/studio-protocol": patch
"@omega/cli": patch
---

Fixed: an `output.regex` test in a Studio experiment gets one second for each answer. A pattern that does not finish in that time fails its own test with a sentence that says so, and everything else goes on meanwhile.
