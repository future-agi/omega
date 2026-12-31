---
"@omega/cli": patch
"@omega/studio": patch
"@omega/studio-ui": patch
---

Fixed: Studio shows what a LangGraph graph asks with `interrupt()`, on the card where you answer, in the list of what waits, on Home and beside the other questions of the turn. When the question lists its answers (`answer_with`, `options` or `choices`), they are buttons. Two questions that come at once are each named by the step that asks. The second press of a double click on "Undo turn" no longer opens another page, and the question says that what the steps did outside the chat stays.
