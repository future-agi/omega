---
"@omega/core": patch
---

Fixed: after a delegation that did not succeed, the lead reads the whole `answerConstraint`. Omega took its own sentence "Do not tell the user the delegation succeeded" for an instruction injected into a tool result: it removed the sentence, and asked for approval before the next risky tool call of the run. The sentence now says "Do not claim that the delegation succeeded".

Upgrade: nothing to change, unless a program looks for the old sentence in `answerConstraint`; the field itself, `ok` and `executionSucceeded` are the same.
