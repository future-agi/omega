---
"@omega/core": minor
---

Changed: when a part of a team's work was not finished or could not be confirmed, one short sentence now stands above the answer and says which part and whose it was, for example `_Note: Researcher did not finish the part "Check the prices", so it may be missing from this answer._`. When another hand-off of the same run was refused, broke or was not confirmed, the sentence says that too. A failed `delegate_to_society` result has a new field, `unconfirmedParts`, with each such part, its member and its status. It used to be a long paragraph about receipts and criteria.

Upgrade: nothing to do when you read `metadata.societyAnswerQualification`: every field, also `notice` with the full text, is as before, and `answerNotice` holds the new sentence. A program that looked for `_Verification notice` at the start of the answer should read that metadata instead.
