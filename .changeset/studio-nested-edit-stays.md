---
"@omega/studio-ui": patch
"@omega/studio": patch
"@omega/cli": patch
---

Fixed: **Edit nested graph state** of a LangGraph run that waits for an answer. After Save the page went to a branch that looked finished; it now stays with the question, shows the saved values and says that the agent asks once more with them, since it had put its question together before the change. A field that the nested graph does not have was refused without a word, and every later change was refused too; the page now names the fields that it has, and a second change goes through.
