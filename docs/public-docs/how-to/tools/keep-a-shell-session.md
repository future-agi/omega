# Keep a shell session
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/tools/keep-a-shell-session.ts applies-to=sdk -->

Give an agent a `shell` tool whose working directory and exported variables carry from one call to the next, so a `cd` or an `export` still counts on the following call.

## When to use

- **A task takes several commands in one folder.** The agent changes into it once ([Steps](#steps)).
- **Later commands need a variable an earlier one set**, such as a build flag or a path.
- **Each line must still pass the sandbox's checks.** The session does not start a long-lived shell, so the denylist, the allowlist, approval and grants judge every line.

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root, and `bash` on the machine.
- Read [Run commands in a sandbox](run-commands-in-a-sandbox.md). The session tool is the `shell` tool of that page with a memory between calls.

## Steps

<!-- steps -->
### Build the session tool

`createShellSessionTool` returns the tool, a `middleware` that closes the session when a run ends, and `close(runId)`. Give the tool to the agent in place of `shell`.

<!-- include: examples/docs/how-to/tools/keep-a-shell-session.ts#L6-L9 -->
```ts
import { createShellSessionTool, LocalSandbox, type JsonObject, type ToolExecutionContext } from "@omega/core";

// Step 1: build the session tool.
export const session = createShellSessionTool({ loginShell: false }); // (1)
```

<!-- annotations -->
1. The options of `createBaselineBashTools` that apply to `shell` pass through: `cwd`, `loginShell`, `shellApproval`, `permissionController`, `permissionEnforcement`, `maxOutputChars` and `defaultTimeoutMs`.

### Call it twice in one run

<!-- include: examples/docs/how-to/tools/keep-a-shell-session.ts#L11-L16 -->
```ts
// Step 2: call it twice in one run.
export async function carryOver(context: ToolExecutionContext) {
  const first = await session.tool.execute({ command: "cd reports && export REPORT_NAME=q3" }, context); // (1)
  const second = await session.tool.execute({ command: 'echo "$REPORT_NAME in $(basename "$PWD")"' }, context); // (2)
  return { first, second };
}
```

<!-- annotations -->
1. The directory and the variable this line leaves behind are kept for the run.
2. This line starts in `reports` and sees `REPORT_NAME`.

### Start over, then end the run

<!-- include: examples/docs/how-to/tools/keep-a-shell-session.ts#L18-L24 -->
```ts
// Step 3: start over, then end the run.
export async function reset(context: ToolExecutionContext) {
  await session.tool.execute({ restart: true }, context); // (1)
  const after = await session.tool.execute({ command: 'test -d reports && echo "[$REPORT_NAME] back at the root"' }, context);
  session.close(context.runId); // (2)
  return after;
}
```

<!-- annotations -->
1. `restart: true` with no command puts the directory and variables back to the start of the run.
2. In a runtime, register `session.middleware` and the session closes when the run ends.
<!-- /steps -->

## Check that it works

The check runs the three steps in a temporary workspace with a local sandbox and no model:

<!-- verified-by: examples/docs/how-to/tools/keep-a-shell-session.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/keep-a-shell-session.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/keep-a-shell-session.ts -->
```text
after cd and export: cwd reports
next call: q3 in reports
after restart: [] back at the root
sessions open: 0
```

## What carries and what does not

| Carries | Does not carry |
| --- | --- |
| The working directory, relative to the sandbox root | A directory outside the root: the call reports `cwdRefused` and the directory stays |
| Exported variables the line added or changed | Names that look like secrets, such as `API_KEY` or `DB_PASSWORD` |
| | `PATH`, `HOME`, `PWD`, `OLDPWD`, `SHLVL`, `_`, `IFS`, `ENV`, `BASH_ENV`, `CDPATH`, `GLOBIGNORE`, `SHELLOPTS`, `BASHOPTS`, `PS4`, `PROMPT_COMMAND` and names that start with `BASH_FUNC_`, `LD_` or `DYLD_` |
| | Shell variables that are not exported, functions, aliases, `set` options and background jobs |

Each result gains `session`: `cwd`, `envCarried` (a count), `updated`, and `cwdRefused` or `envDropped` when they apply. It holds no variable name or value. A call with its own `cwd` runs there and leaves the session directory as it was.

## Restart and run end

- `restart: true` resets the directory and variables. With no command it returns `{ restarted: true }`.
- `session.middleware` closes a run's session after the agent finishes. A run that fails keeps its session for as long as `maxSessions` does not evict it as the least recently used one.
- Calls of one run wait for each other, so two parallel calls do not share a half-updated directory.

## Limits

> [!WARNING]
> **Limits.**
> - A command that calls `exit`, times out or is cut off leaves the session as it was, and the result says `updated: false`.
> - A sandbox with a `commandAllowlist` refuses the probe that reads the directory and variables back. There the tool runs each line as `shell` does and carries nothing.
> - Variables carry as text up to `maxEnvValueChars` (4096 by default), at most `maxEnvVars` of them (64); the rest are counted in `envDropped`.
> - `timeoutMs` must be an integer from 1 to `maxTimeoutMs` (600000 by default).
> - Sessions live in the memory of the process: a restart of the process starts every run at the root.
> - Unless `carryEnv` and `carryCwd` are both `false`, the first line of a run that passes the grant check, and the first after `restart`, is preceded by one probe from the sandbox root. It reads the root as the shell sees it (a container path in Docker) and the variables the shell starts with. When it fails, the run carries nothing and is not probed again before `restart`.

## If something goes wrong

- `Invalid option <name>: out of range.`: a numeric factory option is outside its range. `createShellSessionTool: <name> must be true or false.` (a `TypeError`): a boolean option is something other than `true` or `false`. Both messages name the option, not its value.
- `Input timeoutMs is out of range.`: the call asked for more than `maxTimeoutMs`, or for a value that is not an integer.
- `session.updated` is `false` after a command that should have changed the directory: the command exited early or timed out, the sandbox has a `commandAllowlist`, or the run's first probe failed (`restart: true` tries it again).

## Related

<!-- cards -->
- [Run commands in a sandbox](run-commands-in-a-sandbox.md): the sandbox and the `shell` tool this one wraps.
- [Require approval](require-approval.md): who is asked before a line runs.
<!-- /cards -->
