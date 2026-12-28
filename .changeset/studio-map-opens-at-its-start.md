---
"@omega/studio-ui": patch
---

Fixed in Omega Studio: a graph that is wider than the map now opens with its first step in view. It opened at the graph's left edge, so with five or six steps side by side the first step was cut or out of view, and with a wider graph the map could look empty. While a run goes on, the map brings the running step into view when it is outside, or the step that waits for you when none runs, until you move the map or select a step. A click on a tool's small card on the map now opens the step at that tool's call; it opened at the top of the step, with the call further down the page.
