---
"@omega/studio-ui": patch
---

Fixed: in Omega Studio, on the map of an agent's steps:

- The buttons for zoom, Fit and Overview are shown while the mouse is anywhere on the map. They were shown only when it stood on the buttons themselves.
- The line of a handoff and its lock go past the cards of the steps between where a way close to the map is free. With two steps side by side the line ran across them, and the lock covered the words of a step.
- The step of an agent that has run says which tools the agent has and to whom it may hand work, also when that agent is not in this graph. It named only the tools the agent had used.
- For a screen reader, the list of steps comes before the map, is one stop of the Tab key (the arrow keys move in it) and names each step as its card does. It came after every card and used the names in the code, as the spoken changes of a run did. The card of a handoff did so too after a run.
