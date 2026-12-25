---
"@omega/cli": patch
---

Fixed: a stopped `omega worker --swarm` ends sooner, because it no longer finishes the transcripts of members it has handed back. A long JSON web token that a length limit cuts shows none of its start in a progress line or a transcript.

Upgrade: nothing to do.
