---
"@omega/studio": patch
"@omega/studio-protocol": patch
"@omega/studio-ui": patch
"@omega/cli": patch
---

Changed: A chat that you open from a file in Omega Studio shows its turns in **Chat**, with the versions of its replies, and the agent is given the earlier messages when you go on. Each imported run keeps the input and the steps that its last checkpoint holds; before, it kept only the checkpoints, and Chat was empty. `POST /studio/v1/threads/import` takes the same body as before. A step in it that is not one is left out with the run's other steps, and the run is read as before.
