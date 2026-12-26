---
"@omega/cli": patch
---

Fixed: a file with a space in its name could be chosen from the list behind `@`, and then the message said `could not include docs/My: No such file or directory`, and the model got no file. The name now goes into the message in quotes, `@"docs/My Plan.md"`, and is read whole, also with lines behind it (`:10-20`) and inside a folder that has a space in its name. The same form can be typed by hand.
