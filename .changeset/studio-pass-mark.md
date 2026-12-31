---
"@omega/studio-protocol": minor
"@omega/studio": minor
"@omega/studio-ui": minor
---

Added: a test run can have a pass mark. With two checks or more, the form in Studio asks whether a test needs all of them or, for example, at least 2 of 3, and the results say it. In the API it is `passMark` of `POST /studio/v1/experiments`: the part of its score a row needs, above 0 and at most 1. Until now a row passed only with the full score, so a check with `required: false` or a lower `threshold` failed it all the same. Without a pass mark nothing changes.
