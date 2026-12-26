---
"@omega/cli": minor
"@omega/studio": minor
---

Added: an open `omega chat` says when a new version is ready: "Omega 1.9.2 is ready. Restart to use it: /restart". A global npm install downloads and tests the new version while your windows stay open, and changes no file they use. The line comes once in each window, never while you type or while an answer runs.

Added: `/restart` starts Omega again in the same terminal, on the same chat, with the text you were typing. While an answer, a background task or a queued message is not finished, it says what it waits for; `/restart cancel` stops the wait. When the same chat is open in two windows, it keeps the messages of both. With `--max-budget-usd`, the new chat goes on with the money that was left. If you do nothing, the next `omega` you start is the new version.

Added: with a global npm or Homebrew install, a chat that stays open for more than a day also finds new versions. Omega still asks the npm registry or GitHub at most once a day, also when several windows are open.

Changed: `omega update` works while other omega windows are open on an npm install. They keep working on their old version until you type `/restart` in them. `omega update rollback --yes` needs no download when the version before is still on this computer.

Changed: where Omega cannot update itself (Homebrew, a project's `node_modules`, Windows, an npm folder you cannot write), the open chat shows the command to run, once for each version.

Fixed: the background update does not download a version again every day when that version does not start on this computer. The chat says so once, and you keep the version you have.

Fixed: after more than one `omega update rollback --yes`, none of the versions you left comes back by itself. `omega update` still installs them when you ask.
