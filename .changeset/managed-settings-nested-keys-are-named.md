---
"@omega/cli": patch
---

Fixed: `omega chat` and `omega doctor` also name a key of the managed settings that is not in force when it stands inside `telemetry`, such as `"enabledd": false`, or when its value is `false`. Telemetry stayed on with such a key, and nobody was told. A list with items that Omega does not know, such as `"allowedModes": ["plan", "readonly"]`, gets a line that names them. The chat starts as before.

Fixed: the names and rules of a permission profile are printed as one line each by the message for an unknown profile name and by `/permission-profile list` and `show`. A project's file could put line breaks and control characters into them.
