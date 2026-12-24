---
"@omega/cli": patch
---

Changed: some command output has more in it than in 1.9.0. If a script reads it, check the places below.

Upgrade: check a script that reads one of these.
- `/config --json`: `modelRegistry.contextWindowSource` is `"default"` when Omega does not know the model's context window and uses its default. It was `"catalog"`.
- `/diff --json` has one row for each changed file, not one for each of the last five edits. `max` is 5, or the number of rows when there are more.
- `/config`, `/context`, `/model` and `/permissions` print more text, also into a pipe: `/config` names the source of each setting, `/context` counts the system prompt and the tool schemas and shows the context window, `/model` shows the context window, and `/permissions` says when a command can reach the host's Unix sockets.
- `omega doctor sandbox` has a line `resolved shell`, with the shell that chat starts and where that choice comes from.
- `omega chat --json --events`: when the connection drops in the middle of an answer and the request is sent again, `model.retracted` follows `run.retry`. The text printed before it no longer counts. If the last try drops too, its text is printed without `model.completed`, and `run.finished` has the status `failed`.
- `omega chat` in a trusted folder whose `.omega/hooks.json` is not valid or cannot be read: the lines that say so stand before the answer on stdout, not behind it. With `--json` they are on stderr, as before. The text of a JSON error is also new.
