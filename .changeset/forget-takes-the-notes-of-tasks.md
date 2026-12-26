---
"@omega/cli": patch
---

Fixed: the note that memory keeps of a task goes with an erased fact, however you erase it. For "please remember that ..." memory also keeps a one-line note with your request, and the model's own forget tool and `omega memory delete` take it out too. A request to forget something leaves nothing in memory, neither such a note nor the message itself. That is so for the whole message, also when it asks for other work; what it asks to remember is kept.
