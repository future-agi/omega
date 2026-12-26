---
"@omega/cli": patch
---

Fixed: before Omega opened a page, `omega chat` could say that "the address carries something that looks like a key or a password" when there were only long words, a date or letters of another script in it, and it then asked for each such page again. Words with signs and numbers between them are no key any more. For an address with something in it that looks like a key, Omega still asks each time.
