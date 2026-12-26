---
"@omega/cli": patch
---

Fixed: "undo that" stays undone. Now and then Omega took its own undo back again within the same message. It does not bring the change back now before you say so. Work goes on as before: to show you that a test fails without a fix, it takes the fix out, runs the test and puts it back. The row below the answer says what the file is like at the end: `cart.js is as before "add tax to the total"`. `/undo` works as before.
