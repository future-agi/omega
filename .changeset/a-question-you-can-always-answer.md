---
"@omega/cli": patch
---

Changed: when Omega asks before it does something, you see one question with its choices below each other. Up, Down, Enter and Esc are enough. `1` still is the first line; `2` and `3` now only mark the yes that covers more, and Enter chooses it. The question says in plain words what happens, for example "Omega wants to type 640 characters into example.com", and each choice says what it covers. "Show the whole text" shows everything, also the fields that a tool gets.

A question with more text than it has room for can always be answered. Until you have seen the text there is no yes on it: "Show the rest first, 31 more lines" stands there, then "Show the next 10 lines, 22 are left", and after the last line all choices. Enter alone goes on through the text. A change that `/undo` takes back can be allowed before the end, and that yes says how many lines you have not seen.

"No" stands right below "Yes", and what allows more than this one time stands below both. "Yes, also after I close Omega" is no longer offered for a text or a form on a web page.

"Yes" is marked for a change to a file in the open folder, which `/undo` takes back, for a web search, and for a page that you or a search named. Everywhere else, and for every command, "No" is marked. While a message stands in the box, Enter answers nothing until you have moved the mark.
