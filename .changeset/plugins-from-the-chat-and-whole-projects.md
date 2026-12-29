---
"@omega/cli": minor
---

Added: `/plugins` in the chat lists each installed plugin with its real state and inspects, verifies, enables, disables, updates and reloads one. An update approves exactly the files that were shown. Hooks and marketplaces of plugins made for other tools are read; what has no counterpart is named with the reason. `/reload-plugins` and `/reload-skills` now do what they say.

`omega project export --full` and `/export --archive` put the settings, skills and rules of a project in one archive, without its keys. `/doctor perf` compares the turn times of this version with the one before. `/sandbox` and `/permissions` show the rules that are in force.
