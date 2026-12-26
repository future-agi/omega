---
"@omega/cli": patch
---

Fixed: a key that is pasted at a question which shows its answer is no longer shown. It happened in `omega setup` and `omega login` when Enter was pressed a moment before the paste: the key then stood in the next question, and in the memory of the terminal. Now a text that looks like a key, also one that comes in pieces, is not written and is no answer: the hidden field comes back, or the question is asked again. Enter alone at the question for a key asks once more, so that the paste does not land in the shell.
