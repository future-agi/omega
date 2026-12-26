---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a command that is stopped by its time limit, by Ctrl+C or Esc in `omega chat`, or by an abort in your program has the full 1.5 seconds after SIGTERM to clean up, for example to put back a file it was changing. Before, it was killed after 0.1 to 0.5 seconds, or as soon as the shell that had started it was gone. A command that ends sooner is not waited for. What still runs after that time is killed, also when its shell has ended before or when Omega itself ends meanwhile. No further command of the line begins after the stop, unless the line handles SIGTERM itself. On Linux a confined program that is the whole command and has no handler for SIGTERM does not notice it, so it runs on and is killed after the 1.5 seconds. `omega chat -p` says `Stopping the command ...` on stderr while it waits for one.

Upgrade: with `@omega/core`, `LocalSandbox.dispose()`, the end of an aborted run and the exit of your process can take up to about 2 seconds while a stopped command cleans up. Nothing needs to change in your code.
