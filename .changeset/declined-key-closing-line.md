---
"@omega/cli": patch
---

Fixed: when you close setup and the only key found is one you said no to, the closing line now says that you did, and that `/model <provider>` uses it all the same. Before, it offered the command as if you had never answered. With another key at hand, that one is named instead.
