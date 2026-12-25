---
"@omega/cli": patch
---

Fixed: `/cd` keeps what you set in the chat. The chat in the new folder starts in the permission mode that was in force when you moved: plan mode stays plan mode, and full access that you had turned off stays off, also when the chat was started with `--full-access`. The cap of `--max-budget-usd` goes on from what the chat had already spent. In the full screen, `/cost`, `--token-budget` and `--cost-budget-usd` go on from what was counted, too. The browser approval, the permission profile, whether turns may go to a team, the effort, `--session-messaging`, `--verify-tree` and `--contract-verifier` go along too, and a file that a start flag names by a relative path stays the file it was.

The new folder and your organization can make the mode stricter, never looser, and one line says so before the chat opens there. Full access that you turned on inside the chat ends with the move, as do the approvals you gave for this chat only and the folders you added to it. When the permission profile of the chat does not exist in the new folder, or a profile of that name has other rules there, the chat stays where it is and says why.
