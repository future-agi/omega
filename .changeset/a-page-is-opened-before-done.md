---
"@omega/cli": patch
"@omega/core": patch
"@omega/browser-tools-provider": patch
---

Fixed: `omega chat` could say that a web page or a game it made works, though the page did not start. Omega now opens a page it made or changed once before it answers, in a browser you do not see: it looks for errors, missing files and an empty window, and in a game whether the keys move anything. What is wrong goes to the model, which repairs it, up to three times for one message. The page gets the files of the open folder and no network, and nothing of your own browser is used. Without a browser on the computer the answer says once in a chat that the page was not opened, and what helps. This works in the full screen, in line mode and with `-p`. A page that needs a build first, such as a Vite project, is not opened yet: open it once yourself.
