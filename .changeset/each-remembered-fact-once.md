---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: in the full-screen chat, a remembered fact that belongs to your message is now sent to the model once. Before, it stood in the chat's memory section and again in front of your message, so you paid for it twice. A fact that the memory section does not show still goes with your message, and a team still gets all of them.
In code, `OmegaRuntimeRunOptions.factsInInput` names the memory records that you wrote into a run's input yourself (`factsInInputText` writes them); the run takes out those that it recalls too.
