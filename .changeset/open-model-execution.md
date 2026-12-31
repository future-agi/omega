---
"@omega/core": minor
"@omega/agent-harness": minor
"@omega/cli": minor
---

Added: `<omega home>/model-capabilities.json`, or the file `OMEGA_MODEL_CAPABILITIES_FILE` names, says whether a model behind the `gateway` backend, or one made with `gatewayModel()`, reads images. With `"input_modalities": ["text", "image"]` the model is offered `view_image`; with `["text"]` never, whatever its name suggests. This holds for the Chat Completions route; the Responses route always sends images.

Added: a long unattended `omega chat` run (`--json`, a one-shot message or no terminal) replaces older turns with a summary the model writes when the transcript nears the context window. `OMEGA_CONTEXT_COMPACTION=0` turns it off, and so does `--no-auto-compact`.

Changed: a model that writes a tool call as text, in one of the common shapes, is told that nothing was run and asked to send the call properly, at most twice before it sends a proper call. The text is never run. A tag that is only mentioned in an answer is not taken for a call. Before, several shapes ended the run as completed.

Changed: tool arguments with one clear JSON fault (a trailing comma, typographic quotes, a raw line break in a string, a stray backslash) are repaired once and used only when they then fit the tool's schema. Text that was cut off is never completed, and a string that mixes a stray backslash with `\b`, `\f`, `\n`, `\r` or `\t` is refused, because its meaning is not certain. `cmd` for `command` and a few such names of Omega's own tools are accepted.

Changed: a command in an unattended run stops after 300 seconds when the call names no limit. With a person at the terminal it stays 60 seconds.

Changed: with full access in a trusted directory and an unconfined shell (inside a container, or with `OMEGA_SHELL_CONFINEMENT=off`), the file tools read and write outside the workspace, as the shell already could. The home credential stores, the Omega home and the workspace's `.omega` stay closed, also when the workspace lies in `/tmp` or inside the Omega home, and `/sandbox` and `/permissions` say how far the file tools reach. `OMEGA_SHELL_CONFINEMENT=required` keeps the file tools in the workspace.

Changed: `omega chat` offers no web tools with `OMEGA_OFFLINE=1`, or in an unattended run whose sandbox network is `none`. An unattended run that finds the network has no route out (`ENETUNREACH`) stops offering them for the rest of the run.

Changed: `omega code-worker chat` reads `OMEGA_CONTEXT_COMPACTION`. `OMEGA_TB_CONTEXT_COMPACTION` is no longer read; `--context-compaction` works as before.
