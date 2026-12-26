---
"@omega/cli": patch
---

Fixed: The row at the bottom of the chat names only what really runs beside it. A command that Omega ran as a step of its answer could stand there for some seconds after it was over, as "npm ended after 2s" or with the name of a program of Omega's own. What was started beside the chat now ends with the right word: "stopped", "failed" or "ended". A connector that you turned off with `/mcp disable` no longer "does not answer", and after `/mcp enable` the row is right at once. The list under Down counts the seconds like the row below it.
