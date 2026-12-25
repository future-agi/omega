---
"@omega/computer-use-provider": minor
---

Fixed: the model is told only of the desktop apps whose program is installed. Each desktop looks its apps up when it starts, and again when one opens that was not there before; `desktop.openableApps` holds that list, and `desktop.apps` stays the set you gave. A program installed after the start still opens, as before.
