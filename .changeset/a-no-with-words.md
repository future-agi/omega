---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: when you type what to do instead on a card ("run only the cart test please"), Omega now does that. Before, it took your words for a no to everything of the kind, and did nothing. The call you said no to stays refused.
After a no to a change of a file, Omega asks again before it runs a script of the project, such as `npm test`, and the card names that file. Before, it refused the command without asking you. Cards no longer say "from · foreground".
