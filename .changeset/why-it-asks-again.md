---
"@omega/cli": patch
---

Added: when the command before a question failed, a line above the question says so, with the reason when it is known and short: "npm test failed: “Cannot find package 'left-pad'”". The marks say that the command has written these words, not Omega. Before, a second question about almost the same command came without a word about the first one.
