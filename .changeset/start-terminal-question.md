---
"@omega/cli": patch
---

Fixed: in a terminal that answers questions about itself, the full-screen chat waited 0.3 seconds at every start for an answer that could not come. The last letter of the question for the background color was held back; it is now sent with the rest.
