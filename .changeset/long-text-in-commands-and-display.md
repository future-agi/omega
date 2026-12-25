---
"@omega/core": patch
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: long text is handled in even time when Omega cleans display text, trims a tool card, looks for a snapshot update in a command, checks a sandboxed command for protected words, and decides whether a question needs more than one step. What is shown, masked, allowed and refused stays the same.

Upgrade: nothing to change for callers of `@omega/core`.
