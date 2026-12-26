---
"@omega/studio-ui": patch
---

Fixed: when a LangGraph graph pauses with `interrupt(value)`, Studio shows what it asked on the card where you answer. Before, the card asked for an answer without the question, and the value was visible only after a click on the step. A string is shown as it is; an object's `question` (or `ask`) is shown in words with its other fields beneath; a long value folds behind "Show all" and is never cut.
