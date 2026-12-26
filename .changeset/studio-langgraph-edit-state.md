---
"@omega/studio-ui": patch
---

Fixed: "Edit state" works for a LangGraph graph. In the menu of a turn, at a pause point and in the history it said that no step had finished, or sent the name of a step that the graph does not have, was refused, and lost what had been typed without a word. It now shows the graph's own state, sends only the values that were changed, and the new branch goes on after the step that wrote it. A refused edit says why and keeps what was typed.
