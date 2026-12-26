---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when a long run no longer fits the context window, a list that the run still works through, such as customers or files, is kept while the steps done from it are left out. When it does not fit either, the note in its place says that it is gone, that the steps named there are only what is done so far, and that it has to be read again. The note for a removed result of a tool that only reads says the same; no note asks for a second call of a tool that may do something. Where room is short, each finished step is named by what tells it apart alone, such as the customer, before steps are only counted. Before, nothing told the model that the list was missing, and it could go on without it or do steps again.

Upgrade: nothing to change. The text of the note for a removed result is new.
