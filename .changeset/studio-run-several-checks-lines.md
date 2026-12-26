---
"@omega/studio-ui": patch
---

Fixed: "Run several inputs" in Studio holds every line against what the agent declares it takes, as the ordinary box does. It started runs for lines with a missing field or a value of the wrong type. Now a wrong line is named with its field ("Line 3: /customer must be an object."), nothing starts, and the fields that the agent takes stand under the box.
