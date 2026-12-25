---
"@omega/core": patch
---

Fixed: a command line that goes through many folders is checked quickly, and without a question: loops with `cd`, `pushd` and `popd`, lists of `(cd folder && command)`, and lines that go back with `cd ..`. The check now follows where the shell stands: a folder change in brackets ends with them, and `cd ..` leads back to where the shell came from.

A relative path is checked from every folder the shell may stand in, in each round of a loop, in each call of a function, and for the text of a `trap`. It is also checked from where the shell would stand if a `cd` had failed. Folders that the line, or a program in it, makes one in another are followed at any depth. When a line may lead to more folders than are followed, a relative path that comes later is asked about; so it is after a `cd` whose folder the line does not name plainly.

Upgrade: nothing to do. `@omega/core` has no changed exports. If Omega asks about a relative path in a line with very many folders, put each folder change in brackets, `(cd folder && command)`, or use an absolute path.
