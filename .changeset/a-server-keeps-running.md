---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a server that Omega starts in the background of a chat, such as `npm run dev`, keeps running until you stop it or leave the chat. Before, it was ended after 30 minutes at the latest, and often after one second: the model wrote a second into the field for the longest time. In a chat less than a minute there counts as no limit now. Up to four commands run beside a chat at once. Omega sees at once what such a command prints first, so it no longer says that a server runs when it did not come up, and it asks you less often for a command that checks it. A line with `nohup` or `&` leaves nothing running; Omega is told so. With each message Omega knows what it has running beside the chat and what has ended: asked to stop the server, it stops exactly this one.
