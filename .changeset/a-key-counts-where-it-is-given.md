---
"@omega/studio": patch
"@omega/studio-ui": patch
"@omega/cli": patch
---

Fixed: a model key counts wherever you give it to Omega Studio.

- **Pasted into the page**, it now counts for a project that `omega init` wrote, from the next run on, and so does each later key. Before, the page kept the key and every run still failed with "No credential for openai:gpt-6-luna: set OPENAI_API_KEY." until you saved a file.
- **In the `env` of `omega.studio.json`**, for the project or for one agent, it counts when Studio asks whether a model has a key, so the project runs without one in the shell.
- **In the project's `.env`**, a file `omega dev` does not read by itself, the terminal and the page say that it is there and name the start that uses it: `omega --env-file .env dev`.

`POST /studio/v1/runs` names the missing key when a model lacks only that, where it answered "Unknown model". While the page asks for a key, the start page no longer says "Send not confirmed" of a message that has not gone out.
