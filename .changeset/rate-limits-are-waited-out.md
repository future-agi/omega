---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a turn no longer ends after 3.5 seconds when the provider answers 429, 529 or that it is overloaded, and names no time to wait. Omega now keeps trying for 75 to 90 seconds, longer than the minute most limits are counted by, with waits that grow and differ from call to call. One line says so and counts the seconds down; Esc or Ctrl-C ends the wait at once and keeps the work so far. For `-p`, `--json` and every other script the line goes to stderr. Nothing is waited out for a plan that is used up, an account without credit or a limit for each day, when you gave `--max-retries`, when the chat can go on with another provider, or for a call beside the work, such as the check of an answer. A program that embeds `@omega/core` waits as long as before.
