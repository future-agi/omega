---
"@omega/cli": patch
---

Fixed: When Omega stops a server again that it had started beside the chat, the row below its answer says so and stays there: "npm start was stopped". When the answer names the address of that server, the row adds "Start it again to open" and the address. Before, the answer could name an address that no longer opened, and nothing on the screen said why.
