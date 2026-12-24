---
"@omega/core": minor
---

Changed: when a part of a team's work was not finished or could not be confirmed, one short sentence now stands above the answer and says which part and whose it was, for example `_Note: Researcher did not finish the part "Check the prices", so it may be missing from this answer._`. It used to be a long paragraph about receipts and criteria. When another hand-off of the same run was refused, broke or was not confirmed, the sentence says that too. A part that failed is not named when a later hand-off of the same run asked for the same work and finished it: the same text, scope, role and success criterion, and the same work in every lane it waits for. A failed `delegate_to_society` result has a new field, `unconfirmedParts`, with each such part, its member, its status and, for a lane the lead wrote, a short `work` key; a later result lists in `finishedParts` the ones it finished, by the same key.

Upgrade: nothing to do when you read `metadata.societyAnswerQualification`: every field, also `notice` with the full text, is as before, and `answerNotice` holds the new sentence. The field is absent when later hand-offs finished all that had failed. A program that looked for `_Verification notice` at the start of the answer should read that metadata instead.
