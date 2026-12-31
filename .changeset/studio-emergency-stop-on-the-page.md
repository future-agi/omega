---
"@omega/studio": patch
"@omega/studio-ui": patch
---

Fixed: an emergency stop cancels the runs before it waits for open requests, also a run whose caller waits for the answer, so none of its later steps begins after the stop. While a stop is under way, the window says what happens. It had still said that the server is accepting new runs.
