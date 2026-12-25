---
"@omega/core": patch
---

Fixed: when a member of a named team (`runNamedTeam`) fails with an error that holds what looks like a credential (a key or token in a known form, a password in an address), the members that work after it no longer get it in their input. It is written as `[redacted]`, also in the team's `output` and in its `trace`. A secret in another form is not found, so keep secrets out of error texts. When a member throws an object, only its own `message` is passed on, or the texts of a list, never the other fields, such as a server's headers. A failed or cancelled `output` is passed on when it is a string or a list with texts, never as any other object.

Upgrade: nothing to change in your code. `memberResults` from `@omega/core` still gives your program each member's error as it was thrown, so do not show those rows to people unchecked. Code that read the raw error text from `trace` should read it from `memberResults`.
