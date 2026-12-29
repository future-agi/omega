---
"@omega/studio-protocol": minor
---

Fixed: the API document (`/studio/v1/openapi.json` and `/docs`) has the routes that lists, searches, counts and reads schedules and starts one now, and the five routes of the keyed store. They worked before, but a client made from the document did not have them.

Upgrade: `StudioOperationTag` has one more value, `Store`, for the routes of the keyed store. Code that handles every tag one by one, such as a `switch` without a default, needs a case for it.
