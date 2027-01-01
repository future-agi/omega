---
"@omega/core": minor
---

Added: `VerifiedCandidateCheckpoint` keeps the best verified version of an artifact in a run's state directory, for a loop that goes on improving something that already works. `save` keeps a copy with its SHA-256 and the result of its check when the check passed and the version is not worse than the kept one. `restore` puts it back when a later turn broke the file or the run ended in the middle of an edit. A killed process leaves the version before or the new one, whole; a damaged version is never given back, and the one before it is used instead. Nothing uses it unless you create one.
