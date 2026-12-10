# @omega/code-worker-adapter

Helpers for plugging an outside coding CLI into Omega's delegated work as a governed worker. It builds the worker's adapter manifest (command, how the task is delivered, role, capabilities, required evidence), the lane policy and subagent profile that go with it, a long-lived terminal-worker profile, and the result of the admission kit that checks all of it.

It is open source (Apache-2.0) but not published to npm yet. Build the repository (`pnpm install && pnpm build`) and import the built package.

## What is in it

- `createOmegaCodeWorkerAdapterManifest`: a delegated-worker manifest with code-worker defaults filled in.
- `createOmegaTerminalWorkerProfile`: compiles a long-lived terminal worker into a worker-runtime contract plus its manifest.
- `createOmegaCodeWorkerLanePolicy` and `createOmegaCodeWorkerAdapterSubagentProfile`: the lane policy and subagent profile for that worker.
- `createOmegaCodeWorkerAdapterKitResult`: the admission kit's result, with its gates.
- The `omega-code-worker-adapter-kit` bin: `manifest`, `terminal-profile` and `run <kit-module|manifest.json>`.
- The Claude Code launcher, behind `omega code-worker chat --provider claude-code`. This is how Omega uses a Claude subscription: Claude Code signs in with the user's Claude account itself, and Omega reads no Claude credential and never presents itself as Claude Code.
  - `findClaudeCodeBinary` finds the user's own `claude` on `PATH`, or a named path, and says how to install it when it is absent.
  - `runClaudeCodeWorker` runs `claude -p --output-format json --permission-mode default` in a directory, with the task on standard input. `--model` and `--max-turns` can be set, and so can the mode: `plan` and `dontAsk` (in which Claude Code denies every tool call that is not pre-approved) as they are, `acceptEdits` only with `allowAcceptEdits: true`, and `bypassPermissions` only with `allowBypassPermissions: true`. Any other mode is refused, `auto` among them: in it a classifier approves tool calls outside Omega's approval gate. `claudeCodePermissionModeProblem` says why a mode is refused, and the run then never starts.
  - Claude Code runs without `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` in its environment, and the run returns the JSON result it prints (`omega-claude-code-worker-run/v0`) with a `status`: `success`, `failed`, or `refused` when Claude Code refused a tool call under the mode. Each of the run's `refusals` names the flags of a wider mode for that call (`claudeCodeRefusalOf`): in `default`, `plan` and `dontAsk`, `acceptEdits` for a file edit inside the directory and `bypassPermissions` for any other call; in `acceptEdits`, `bypassPermissions` for every call; in `bypassPermissions`, none. Under the named mode Claude Code may still refuse the call (a deny rule, a hook, or a path it protects).

The admission that actually runs a worker is `omega delegated-work code-worker-admit` in the CLI; this package supplies what it checks. Admission is evidence, not a sandbox: `delegated-work run` runs whatever command the manifest names.

## Example

From [cookbook 53](../../examples/cookbook/53-delegated-worker-admission/README.md), which runs a `/bin/sh` worker without an API key: the manifest for a worker that fixes a shell script.

<!-- include: examples/cookbook/53-delegated-worker-admission/index.mjs#L98-L110 -->
```js
// 2. The manifest: what the worker is and how Omega talks to it. The code-worker defaults fill in
//    the rest: runtimeKind code_worker, single_command mode, the task on stdin, role implementer, and
//    an evidence contract that requires review, merge and rest.
export function writeManifest(project, { args = [WORKER], file = "worker.manifest.json" } = {}) {
  const manifest = createOmegaCodeWorkerAdapterManifest({
    name: "greet.sh fixer",
    command: "/bin/sh",
    args,
    capabilityRefs: ["code_edit", "shell"]
  });
  writeFileSync(join(project.dir, file), `${JSON.stringify(manifest, null, 2)}\n`);
  return { file, manifest };
}
```

## Read more

- [Subagents and delegated workers](../../docs/public-docs/orchestration/subagents.md).
- [CLI reference: `omega delegated-work`](../../docs/public-docs/reference/cli.md#omega-delegated-work) and [`omega code-worker`](../../docs/public-docs/reference/cli.md#omega-code-worker).
