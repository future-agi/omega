---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: a helper that waited for your approval lost its time meanwhile. In the chat it was stopped after three minutes even when it had mostly waited for you, and its work was gone. Its time now stands still from the question to your answer, also while the question waits behind another helper's, and so does the team's time while every helper at work waits for you. `omega society run --member-copies` does the same with `--member-timeout`; its `--max-seconds` still ends the run at the time you name. At that end no further card comes up for a moment. The list of helpers says how long a question waits, and counts nothing down meanwhile.
