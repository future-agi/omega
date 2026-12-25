---
"@omega/studio-ui": patch
---

Fixed: **Monitor** says so when its code does not load. A press on **Monitor** showed nothing then, and nothing again until Studio was reloaded. Its sheet now opens at once with a loading line, says that it did not load and why, tries again by itself, and then offers **Try again** beside **Close**.
