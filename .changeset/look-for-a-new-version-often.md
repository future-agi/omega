---
"@omega/cli": patch
---

Changed: Omega looks for a newer version at each start, and once an hour in a chat that stays open, when npm or Homebrew installed it. Before, it looked once in 24 hours, so a repair could reach you a day late. A global npm install still replaces itself after you close it. It now waits until every open Omega of that install has ended; before, it gave up for the day when a second one was open. An open chat names one new version a day at most, and none that npm does not hand out yet.

With `"telemetry": false` in `~/.omega/config.json` Omega does not look for new versions, as before. It says so once now, when npm or Homebrew installed it. To get updates all the same, set `"autoUpdate": true` in that file or `OMEGA_AUTO_UPDATE=1`; until now that did not help. `OMEGA_NO_UPDATE_CHECK=1` and `OMEGA_OFFLINE=1` stop the look for everybody. To keep a global npm install as it is, set `"autoUpdate": false` or `OMEGA_NO_AUTO_UPDATE=1`.
