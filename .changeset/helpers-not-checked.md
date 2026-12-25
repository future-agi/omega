---
"@omega/core": minor
---

Fixed: helpers that did their work are no longer reported as failed because a machine cannot check it. A host that checks helpers with `workerCriterionVerifier` can now return `checked: false` next to `satisfied: false` when it had nothing to check the criterion against: an opinion, pros and cons, a summary. Such a helper counts as done and not checked, never as verified. When nothing failed, the answer starts with one short sentence, for example "3 of 3 helper results could not be checked by a machine (0 of 3 checked)", in place of the long verification notice. A test, a command or a file check that failed still fails the helper and keeps that notice.

The result of `delegate_to_society` then has `notCheckedMemberCount` and `answerNote`, its member and its receipt have `checked: false`, and `metadata.societyAnswerQualification` has `uncheckedCriteria`. No field was renamed.

Upgrade: nothing to change. A verifier that does not return `checked` gives the results it gave before, and receipts saved by earlier versions stay valid. An earlier version that reads a saved receipt with `checked: false` counts it as unverified.
