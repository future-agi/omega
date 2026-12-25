---
"@omega/cli": patch
---

Fixed: the picture button of `omega web` takes photos and large screenshots. Before, everything above about 140 kB was refused, because a message could have 200,000 characters with its picture. The page now makes a picture smaller in the browser, at most 2,000 pixels on its longest side, and turns a phone's photo the right way. What the file says beside the picture, such as the place where it was taken, is not sent. The file itself stays as it is.

You can also paste a picture or drop it on the page, and take it out again with a click on the paperclip. A file that is no picture, or one that this browser cannot read, is answered with one sentence.
