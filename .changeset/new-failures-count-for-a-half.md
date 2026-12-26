---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a run whose steps all fail, each in another way, went on for about 240 model calls before it was ended as one that gets nowhere. Such a step counts for a half now and no longer for a tenth, so a run that only its context manager ends, such as one of an app on `@omega/core`, stops after about 50 of them in a row. A step that fails after ten seconds or more, such as a test run, still counts little, and one good new result begins the count again.

Upgrade: nothing to do.
