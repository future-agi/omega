# TUI PTY E2E harness

This directory owns the repeatable terminal acceptance harness for the built chat TUI. It runs
the real `packages/cli/dist/index.js` under `script(1)` and a parent PTY, never a pipe-only fake.
The standard journey runs the non-demo managed TUI controller against an in-process loopback
daemon. It uses the real managed client (`packages/managed-client`) and an admitted fixture account-session bearer inherited
through the child environment; it does not use a daemon/operator key or provider credential.

## Run

```sh
cd packages/cli
./scripts/tui-e2e/run-tests.sh
./scripts/tui-e2e/drive.sh --out /tmp/omega-tui-e2e
python3 ./scripts/tui-e2e/drive_story_echo.py --out /tmp/omega-tui-e2e-story
```

`screen_pty.py` runs one command in a PTY of a given size with a given environment, sends keys, waits on text and returns every byte it wrote; `src/chat/tui/login-first-screen.pty.test.ts` uses it and replays the bytes in a headless terminal to read the screen.

`drive_story_echo.py` is the depth-harness echo story (start → Esc trust → type → submit → Esc cancel → unknown-model error → `/exit`). It never sends a paid-model request. Cancel is scored `unsupported` when echo settles before Esc — that is honest, not a false pass.

`drive.sh` builds `@omega/cli` only when `dist/index.js` is absent, then runs a CLI launch smoke,
the fullscreen managed TUI, typed input, streamed progress, terminal resize, managed cancellation,
second-process `/sessions` selection, transcript resume, and Society/memory/task-tree/evidence/browser/artifact feedback. It also runs bounded 40-column
managed and 60-column local journeys. It writes:

- `managed.raw` and `managed-resume.raw`: initial and restarted managed-TUI recordings.
- `managed-40.raw` and `local-60.raw`: narrow-terminal parent-PTY captures.
- `sigterm.raw` and `sighup.raw`: parent-PTY captures of direct child signal cleanup.
- `receipt.json`: stable `omega.tui-e2e.receipt.v1` JSON with exactly 24 milestones.

`TUI_E2E_REPO` may point at any checkout root. The runner otherwise finds the checkout by walking
up from its own file. `TUI_E2E_OUT_DIR` sets the default output directory. Neither credentials nor
credential-like values are accepted on command-line arguments or printed in receipts.

## Platform and cleanup contract

The adapter intentionally has two command shapes, unit-tested without requiring both hosts:

- Darwin/BSD: `script -q -e <recording> <command> [args...]`
- Linux/util-linux: `script -q -e -c '<quoted command>' <recording>`

The Python parent opens a PTY, applies `TIOCSWINSZ`, and starts `script` in a new session. Cleanup
targets only `killpg(script_pid, SIGTERM)` followed by a bounded exact `SIGKILL` fallback. There is
no checkout-specific path and no broad process search or `pkill -f`.

For signal receipts, an exec-only shell shim writes its own PID before it becomes the real Node
child. The probe sends SIGTERM or SIGHUP directly to that child, then asserts that the child exits
and that the parent PTY capture contains both alternate-screen enter and restore sequences. It
does not forward or synthesize a signal. The parent PTY capture is the receipt because a forced
`script(1)` recording can be incomplete during shutdown.

The narrow journeys reconstruct synchronized Ink alternate-screen frames from their bounded ANSI
output. The 40-column managed run must retain the compact trust-overlay `esc decide later` hint (T4: bare
`t`/`r` are inert) and a later composer/cancel-status frame. The synthetic 60-column local echo/layout fixture alone uses
`--lean`: otherwise the echo provider repeats the alpha adversarial-verifier prompt as a second
assistant response and overwrites the layout frame being measured. It must retain the process
overlay with its `echo` status and a later composer/Echo-result frame. The real-provider gate never
uses `--lean`. Missing or overwritten text fails the receipt rather than being inferred from a
concatenated redraw stream.

`pty_bridge.py` runs one command in a PTY of a given size and relays it both ways: bytes on its stdin are keys, and every byte the command writes comes back on its stdout. Closing its stdin ends the command (SIGTERM to its process group, SIGKILL 3 s later). `src/chat/tui/model-binds.pty.test.ts` types into the chat through it while it reads the screen from a headless terminal of the same size.

## Managed fixture coverage

`fixture_daemon.py` is a local-loopback managed-workspace contract used by the standard PTY run,
not a side exercise. It implements `/healthz`, list/create/detail `/workspace/conversations`, managed
SSE events, control status/cancel, and tree/evidence/browser references. The first SSE response
ends immediately after durable cursor `3`; the TUI must reconnect with `Last-Event-ID: 3` and see
durable IDs `4..6` exactly once.

The fixture receipt in `receipt.json` records only safe counts, cursors, delivered IDs, and boolean
authentication status. It never retains a bearer or prompt. The harness fails connection-loss,
cursor-resume, no-duplicate, managed-wire, reference, and authentication milestones unless those
requests came from the launched managed TUI through the SDK.

## Current harness gap recorded in the receipt

The receipt uses `unsupported` rather than a false pass for terminal-parent loss beyond POSIX
signals; inducing it would kill the PTY harness that records the restoration evidence. Public
managed-session selection is exercised by restarting the built TUI and selecting the durable fixture
conversation through `/sessions`.

An optional real-provider probe is separately gated:

```sh
TUI_E2E_REAL_PROVIDER=1 \
TUI_E2E_REAL_PROVIDER_BACKEND=openai \
TUI_E2E_REAL_PROVIDER_MODEL=gpt-5.6-terra \
OMEGA_TUI_SIM_SANDBOX_IMAGE=omega-omega-sandbox:latest \
./scripts/tui-e2e/drive.sh --out /tmp/omega-tui-e2e-real
```

It adds no token, turn, or cost cap. A 90-second PTY safety timeout only reaps a hung child process;
it is not passed to the model or runtime. The probe uses inherited provider authentication or the
existing secure store, explicitly enables the live chat path for the child, and submits its prompt
directly to the current no-onboarding composer. It accepts no credential argument and removes its
temporary terminal recording after checking the fixed response marker.
The alpha receipt is deliberately pinned to OpenAI OAuth and `gpt-5.6-terra`; a different provider or
model is not release evidence.

The live TUI receives two separate, versioned artifacts: `TUI_SIM_RELEASE_RUNTIME_LIMITS_WITNESS_PATH`
for the pre-run configuration witness and `OMEGA_TUI_AGENT_PARITY_EVIDENCE_OUT` for post-run evidence.
The latter is created only after an in-process, runtime-issued strict alpha receipt or isolated
execution attestation has been validated; serialized JSON cannot revive either capability. The two
forms are mutually exclusive. A receipt records verified public evidence, while an execution
attestation remains explicitly unverified and delegates quality solely to the bound official grader.
Batch and gate validate the same canonical contract, including every physical provider attempt,
direct receipt hashes, terminal-tool ledger, and final observed maxima:

```json
{
  "protocol": "omega-tui-release-runtime-evidence/v4",
  "kind": "omega-terminal-bench-release-active-route/v1",
  "phase": "post-run",
  "origin": "live-runtime-produced",
  "runtime": {
    "providerOperations": { "attempts": [{ "directRuntimeReceiptSha256": "<sha256>" }] },
    "terminalToolOperations": { "operations": [{ "directRuntimeReceiptSha256": "<sha256>" }] },
    "observations": { "completedModelTurns": 1 }
  },
  "agentParity": { "receiptProtocol": "omega-alpha-parity-receipt/v4" }
}
```

When the executed verifier emits no fully verified public requirement-to-check set, the final field is instead
`"agentExecutionAttestation": { "protocol": "omega-alpha-parity-execution-attestation/v2" }`;
it never satisfies an official-grader pass by itself.

Version `v3` is intentionally incompatible with the former `v2` artifact; old files must be
regenerated and are never parsed permissively. This attestation lane is implemented only by the
exact TUI release route. The separate code-worker release surface remains strict-v4-receipt-only
and returns an explicit unsupported-surface diagnostic for an unverified attestation until it has
its own independently bound official grader.

The writer uses no-follow exclusive creation, flushes the bytes, checks the linked inode, and makes
the release turn fail immediately if emission is refused. The harness rejects missing fields,
extra fields, malformed values, test-only evidence, or an
unbound pre-run/post-run pair and then deletes both temporary files. `real-provider.json` retains
only safe receipt hashes, direct-receipt hashes, and observed counts. A successful model response
without matching live runtime evidence remains a failure, and an enabled failed live-provider gate
makes the harness exit nonzero.
