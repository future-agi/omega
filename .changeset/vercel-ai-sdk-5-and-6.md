---
"@omega/cli": patch
---

Fixed: an agent made with version 5 or 6 of the Vercel AI SDK is found. `omega dev`, `omega serve` and a deployment showed such a project as "Entries: none", without a reason, or did not open it. Agents in CommonJS files (`require("ai")`, `require("@mastra/core/agent")`) are found as well, in a project where no file with an `import` holds one. An export that has the methods of an agent and cannot be taken is now listed with the reason when nothing else is found.
