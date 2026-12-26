---
"@omega/studio-ui": patch
"@omega/studio-protocol": patch
---

Fixed: in Studio's Chat a message that the server refuses says why, and the words stay until you send again. In a chat that already existed they were gone after a few milliseconds, so Send seemed to do nothing. When `omega dev` does not answer, Chat says that, keeps your text, and takes the words away when it is back. A message that is too long is told while it stands in the box ("33,000 of 32,000 characters"), and Send waits. And a first message that is refused no longer leaves an empty chat in the list for each try: the next try goes into the same one.
