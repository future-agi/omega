---
"@omega/cli": patch
---

Fixed: a background lane's checkout is now removed whole or not at all. On Windows a file that another program had open, or a chat that closed quickly, could leave a folder with only some of its files. Omega now gives the folder a name ending in `.omega-leaving` first and then deletes it; when that is cut short, the next chat finishes it. When the folder cannot be renamed, the checkout stays complete. When several checkouts stay, the line you see on leaving the chat also has one command that removes them all, if Omega made each of them; for checkouts from an older version it names only the folder. When a checkout stays, that line also names the patch Omega made of its files, and the same files are no longer saved as two patches.
