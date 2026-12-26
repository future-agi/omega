---
"@omega/studio-protocol": minor
"@omega/studio": minor
"@omega/studio-ui": minor
"@omega/agent-server": patch
"@omega/studio-adapter-bridge": patch
---

Added: Studio shows what your project prints. Under `omega dev`, **⋯ > Program output** beside a turn, and in Chat's ⋯, opens the lines that `console.log`, `print` or an error's trace wrote while that turn ran, each with its time, and adds new lines as they come. **Everything** shows the other lines too, **Find** picks out the lines with a word, and **Save** writes the lines on the screen to a text file. A line is placed by its time. When several runs were going at that moment, the line says how many, because any of them may have printed it.

Studio hides the values of your project's environment variables and text that looks like a key before it keeps a line. It keeps the newest 2,000 lines, 1 MB at most, in memory until `omega dev` stops, says how many older lines are missing, and never makes a run wait. The terminal prints as before, and each line that a Python project prints comes at once, not when its process ends. What a graph in a process of its own writes to its standard output goes to that of `omega dev`, no longer to its error output. Nothing is kept with `--content-lane=off` or under `omega serve`.

The new route is `GET /studio/v1/dev/output`, a stream of `studio.output` and `studio.output.dropped` events that only Studio's own page on the same machine can read. A server that has it lists the capability `dev-output`. `@omega/studio-protocol` adds `StudioOutputEvent`, `StudioOutputDroppedEvent`, `STUDIO_OUTPUT_LIMITS` and the client's `streamDevOutput`.
