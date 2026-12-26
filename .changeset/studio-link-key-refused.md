---
"@omega/cli": patch
"@omega/studio-ui": patch
---

Fixed: a Studio sign-in link whose key the server does not accept now says so. On an `omega serve` project with its own sign-in, the page used to show the plain card `Studio needs the server token.` It now shows `You're not signed in to this server.` with `That access key was not accepted. Check it and paste it again. If it still fails, ask your operator for a new access key.`, the same words for a key from a link and for one typed into the card. With `omega dev`, a link that carries a wrong Studio key now shows `Studio needs the Studio key to open.` with `That key was not accepted. Check it and paste it again.` in place of a card that only said the tab lost its connection. That also holds for a link opened in a tab whose card already asked for a key. A tab whose key `omega dev --new-key` replaced now says that the Studio key changed, and a refused key that you typed stays in its masked field, so you can correct it. The key itself is not shown.
