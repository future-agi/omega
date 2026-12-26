---
"@omega/cli": patch
"@omega/studio-ui": patch
---

Fixed: in Studio, a person who scrolled up while a run goes on is now told when an approval or a question waits below: the line above the composer says "↓ Waiting for you" instead of a count of new steps. Before, it said nothing when a tool asked for approval inside a step that was already running. A click goes to the card and gives it focus.
