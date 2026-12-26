---
"@omega/cli": patch
---

Added: `! cd src` holds for the next lines behind `!`, as in a shell: `! npm test` then runs in `src`. `! cd ..` goes up, `! cd` alone goes back to the folder that is open in the chat, and no line runs outside it; `/cd` opens another folder. Before, each `!` line began in the open folder again. What Omega runs itself is not touched by it.
