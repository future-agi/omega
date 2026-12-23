---
"@omega/cli": patch
---

Fixed: other common spellings of `omega --version` and `omega --help` now print the version and the help. `omega --v`, `-V`, `--ver`, `ver` and `-version` print the version; `-help`, `--h`, `-?`, `/?`, `?`, `/help` and `omega help me` print the help, and so does a flag whose two hyphens a web page or an editor turned into a long dash. Before, each was an unknown command. `omega help <command>` prints that command's page instead of refusing the name. `omega <command> -h` prints the same page as `--help` for every command; 27 of them refused it, most with "Unknown ... command: -h". `omega <command> --version` prints the version for every command; before, most refused it, and `omega evolve --version`, `omega worker --version` and `omega logout --version` ran the command. `omega <command> help` prints the page for the commands that refused the word or ran without reading it, such as `login`, `doctor`, `setup` and `logout` (`omega logout help` signed out).
