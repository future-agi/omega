---
"@omega/studio-ui": patch
---

Fixed: the name of the agent gets the room first in Studio's header at 320 px and on windows 481 to 899 px wide. There the start of the project's name stood beside it and took its room, so behind `omega serve` a short name such as "Router" was cut, or gone once a turn had run. The project's name now stands there only when the agent's name is whole beside it, and the caller's chip gives way first, down to its icon. An open chat has one header row from 481 to 599 px, where it had two or three. At 320 px the name has a line of its own above **Story**, **Map** and **History**, with the theme button at its end while **History** is there; that button stood partly outside the window. The name of a deployment is not in that header; Home shows it, cut to fit.
