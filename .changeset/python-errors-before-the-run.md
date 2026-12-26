---
"@omega/cli": patch
---

Fixed: an error of a Python project that is raised before its graph or agent runs, such as one of a `context` that does not fit the graph's schema, hides the secrets that were sent with the run, as other errors do, also a key that stands there cut short. With `--content-lane=off` the texts that were sent do not come back in an error, whole or cut at an end.
