---
"@omega/cli": patch
---

Fixed: a permission card that comes while you are typing can be answered. A 1 or 2 then goes into your message, and the card now says so: "2 went into your message: press 2 again". The second press answers. Before, every press went into the message, however often you pressed, and after a moment the card did not say a word about it. A number that you take back with another key, or that turns out to be the beginning of your message, such as "22 files", answers nothing.
