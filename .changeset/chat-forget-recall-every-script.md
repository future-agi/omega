---
"@omega/cli": patch
---

Fixed: `/forget <words>` in the chat erases only memories that hold every word you name, or your words as one piece. Before, half of three or more words were enough, so `--yes` could also erase memories about something else. `/recall` still shows what holds half of the words. Both now read words in every script: words with accents and words in Chinese, Hindi, Arabic and other scripts were cut at each such letter or ignored.

Upgrade: a `/forget <words> --yes` that names a word the memory does not hold now erases nothing and says that nothing matched. Name only words that are in the memory; `/memory` lists them.
