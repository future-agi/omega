---
"@omega/cli": patch
"@omega/studio": patch
---

Fixed: when a step of an agent needs the key of another service than the model, a search for example, Studio names the variable and the place where to set it. It said "The model could not be reached with the credentials this machine has" and asked for the model's key. The card also no longer asks you to press **Retry this step** where that step cannot be retried.
