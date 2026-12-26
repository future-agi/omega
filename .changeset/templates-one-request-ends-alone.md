---
"@omega/cli": patch
---

Fixed: in the hub templates `web-chat-app`, `cafe-chat-page` and `slack-and-whatsapp`, a client that goes away in the middle of a request, or an address that cannot be read, ends that request only.

Upgrade: if you copied one of these templates before, take over two places: read the address with `URL.parse` and answer 400 when it gives `null`, and pass `createServer` a listener that catches the errors of each request, as `createShopServer`, `createCafeServer` and `createWebhookServer` do now.
