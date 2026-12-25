---
"@omega/cli": patch
---

Fixed: `/permissions revoke <id>` also removes a saved approval from before 1.10 that Omega asks for once more, and `/permissions rules` shows the id of each. When git cannot be asked whether the rules file came with the project, the message says so. A save that fails leaves an intact rules file as it was. Trusting a folder that is trusted already keeps the answers that count. In a folder that is not trusted, the "session" choice for a command says that Omega can ask again.
