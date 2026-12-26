---
"@omega/core": patch
---

Fixed: the record of a managed agent's step no longer loses whom a long message was for. Arguments of more than 400 characters are kept only by their beginning, in the order of their names, so a long `message` pushed `to` out. The short values now stand first and whole, and the long one is cut at the end.

Upgrade: nothing to change. The record is as long as before, hides the same values, and ends with the same hash of all arguments. Code that reads a cut record must not count on the names being in alphabetical order. Steps that were stored before keep their form.
