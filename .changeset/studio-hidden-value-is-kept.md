---
"@omega/studio-ui": patch
"@omega/studio": patch
"@omega/cli": patch
---

Fixed: **Edit state** in Studio keeps a hidden value when you change something beside it. A channel that holds one is shown with the word "[redacted]" in its place. A hidden part that is sent back as it was shown stays as it is, and the page says so. In a list, hidden values stay only while every entry that has one comes back exactly as it was shown, in any order; entries without one may come, go and change. In any other list, and where the word is typed anywhere else, the page names the place and asks for the value. **Edit state** and **Edit nested graph state** of a LangGraph graph in Python, and the API that writes a thread's state, follow the same rule: such a write is refused with 422 and stores nothing. When you fork a run and send its state along, type the hidden values anew. Where nothing in the state is hidden, the word is a text like any other.

Fixed: a value of the wrong kind for a channel is named before the fork: "notes takes a list in [ ]". The fork was refused with "Workflow reducer type mismatch." And a channel that holds a text takes the text as it reads, without quotes.
