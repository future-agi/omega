---
"@omega/core": patch
---

Fixed: a named team (`runNamedTeam`) no longer hangs, with an unhandled rejection, when a member completes with an `output` that is not a string, as a program in plain JavaScript or a server's answer can give it. A list that holds only text parts is read as its texts, one per line; any other list or object as its JSON, so nothing in it is lost; a missing or empty `output` as no answer. A model's thinking parts are left out. The other parts are still joined.

Upgrade: nothing to change in your code. `memberResults` from `@omega/core` still holds the `output` as the member gave it.
