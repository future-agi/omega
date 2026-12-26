---
"@omega/cli": patch
---

Fixed: a hook in `.omega/hooks.json` that cannot run is said once, with the reason, where the step went on without a word. On Windows a hook that is written as several lines runs them all, not only the first; where only a script file can do what they say, the first runs as before and the chat says so. When the project lies on a network path, such a hook no longer runs in the folder of Windows: it does not run, and the chat says how to write it. A hook that takes too long ends with everything that it started. In a folder that you trust, a hook also finds the project under `CLAUDE_PROJECT_DIR`, so a check that you bring along from another tool runs.
