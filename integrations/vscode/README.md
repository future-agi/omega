# Omega VS Code & Cursor Extension (`integrations/vscode`)

Native sidebar chat, workspace file context attachment, inline diff preview/apply, and Agent Client Protocol (ACP) stdio bridge for **VS Code** and **Cursor**.

## Features

- **Sidebar Omega Chat (`omega.chatView`)** — Streamed responses, reasoning chunks, and session management directly in the Activity Bar.
- **An Agent That Works in the Folder** — The bundled server lists, reads and searches the files of the workspace, edits them, and runs commands, with the same tools as `omega acp`.
- **Workspace File Context (`omega.attachActiveFile`)** — Attach the active file as an embedded ACP `resource` block with one click.
- **Questions Before a Change** — A card in the chat shows the changed lines of an edit, or the whole command, with Allow once / Allow in this session / Reject. **Show change** opens the full diff side by side. The agent writes the file after the yes; the extension itself does not.
- **Inline Diff Review (`omega-diff:`)** — `omega ide diff` in the terminal opens a proposed edit side by side; **Omega: Apply Proposed Diff** writes it, only inside the workspace.
- **Cooperative Cancellation (`omega.cancelTurn`)** — Immediately cancels active turns via ACP `session/cancel`.

## Install

Each Omega release attaches `omega-vscode-<version>.vsix`. Install it with `code --install-extension omega-vscode-<version>.vsix` (or `cursor --install-extension ...`), or run **Extensions: Install from VSIX...** in the editor. The extension is not on the VS Code Marketplace or Open VSX yet. Full steps: [Install the VS Code and Cursor extension](../../docs/public-docs/get-started/editor-extension.md).

## Build & Test

From the repository root:

```bash
pnpm --filter @omega/agent-server build
node integrations/vscode/scripts/build.mjs
pnpm exec tsc -p integrations/vscode/tsconfig.json --noEmit
pnpm exec vitest run integrations/vscode/src
```

## Modes

The picker above the chat changes the mode at once, also while the agent works. The server enforces it.

| Mode | Setting | Edits | Commands and deletions |
| --- | --- | --- | --- |
| Ask | `read-only` | none | none |
| Plan | `plan` | none; the agent proposes and keeps a plan | none |
| Agent | `default` | asks | asks |
| Auto-edit | `auto-edit` | without asking | asks |
| Full access | `full-access` | without asking | without asking, except a command that deletes with `rm` |

Auto-edit still asks before a file that starts something by itself, such as `.vscode/tasks.json` or a shell profile. In every mode protected files (`.git`, `.env*`, `.ssh`, `.omega`, `secrets`, credential files) stay closed to the file tools, and `sudo` and similar programs are refused. Full access ends with the server: a session that is loaded again after a restart comes back as Agent.

## Configuration

| Setting | Default | Description |
| --- | --- | --- |
| `omega.acp.command` | empty | Executable override used to spawn the Omega ACP stdio server; empty uses the bundled server. User or remote settings only: a value in a project's `.vscode/settings.json` is ignored |
| `omega.acp.args` | `[]` | Arguments for `omega.acp.command`; empty uses the bundled server. User or remote settings only, as above |
| `omega.acp.mode` | `"default"` | Default ACP session mode (`default`, `auto-edit`, `plan`, `read-only`, `full-access`). User or remote settings; from a project's `.vscode/settings.json` only `read-only` is used. See [Modes](#modes) |
| `omega.telemetry.enabled` | `true` | Usage analytics and scrubbed crash reports |
| `omega.ideBridge.enabled` | `true` | Loopback bridge that lets `omega ide` read the active file and open diff previews |
