---
"@omega/cli": patch
---

Fixed: `omega chat` hides a saved value as a whole when the output limit cuts an answer in the middle of it. The parts of such an answer are now read as one text in the plain chat and with `--output-schema`, as `--json` and `--events` already did. The start of a saved value directly before the cut is hidden from three characters on, also when the answer ends there or the model writes the word or the sentence again: on screen, in the plain chat, in `--json` and `--events`, and in the saved chat. An answer that was not cut stays as it was. In a cut one, a word whose last three or more letters before the cut happen to be the start of a saved value is hidden too.
