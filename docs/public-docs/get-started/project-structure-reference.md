# Project launch checklist and chat history boundaries
<!-- page: type=reference status=ready -->

This page holds the project launch checklist and chat history boundaries for [Project structure](project-structure.md).

## The launch checklist

`omega first-run status` reads `.omega/first-run.json` for release readiness. `Recorded by omega init:` repeats what `omega init` recorded and names the items to review or blocked; `omega init`'s own `Checks:` line prints how many are ready. Both commands count items alike: ready means the check passed. Differences from recorded state appear below each item. This example uses `omega init greeter --sandbox docker`, with the same sandbox posture on every host:

<!-- output-of: node packages/cli/dist/index.js init "$TMPDIR/greeter" --sandbox docker > /dev/null && node packages/cli/dist/index.js first-run status --dir "$TMPDIR/greeter" -->
```text
First-run status: ready (4 of 5 ready; to review: release packet)
Setup progress: 91%
Recorded by omega init: 4 of 5 ready; to review: release packet
Next: Sandbox Posture
      omega validate --spec omega.agent.json --json
complete Model Credential
   omega init recorded ready; now complete: echo model uses the local provider and does not require an external model secret
ready Sandbox Posture
ready Trace Path
ready Proof Gates
to review Release Packet
```

The item status `to review` means `omega init` left a review open; `complete` means evidence exists and counts as ready. Both commands accept echo or a configured key without recording its value. `Setup progress` is the recorded score.

For a retained local sandbox refusing network `none` ([Sandbox modes](project-structure.md#sandbox-modes)), status repeats the host check. It reports `First-run status: blocked (3 of 5 ready; to review: release packet; blocked: sandbox posture)` and `Setup progress: 71%`, the recorded posture and fix, and exits 1. This is Ubuntu 24.04's default without Docker: `kernel.apparmor_restrict_unprivileged_userns=1` restricts user namespaces.

Install Docker and rerun `omega init` without `--sandbox local` for a Docker spec. The `next:` line points here. Orchestration scripts: [Sandbox refusals](../reference/orchestration-script-sandbox.md#sandbox-refusals). Changed host capability, credentials, traces or proof evidence likewise show recorded versus current state; new evidence changes its item to `complete`.

## Chat history is not screened memory

TUI history at `$OMEGA_HOME/chat-input-history.jsonl` defaults to `~/.omega/chat-input-history.jsonl`, or the `OMEGA_PROFILE` directory. Unlike masked memory, its `text` entries retain personal data and most passwords; one that Omega knows from its environment is masked, unless it is one plain word. They hold submitted lines trimmed but otherwise as typed, full pastes, and drafts cleared with Ctrl-C or left on exit. A line with a key of a known form is not saved. See [Sessions and context](../chat/sessions-and-context.md#input-history) for lines excluded from saving.

Each chat trims history after its own count passes 1,064 lines or 4 MiB, keeping the newest entries fitting both 1,000 entries and 4 MiB. Concurrent chats can exceed these limits between trims. Entries over 64 KiB are excluded; there is no age limit. To clear history, stop all full-screen chats and delete the file. Saving cannot be disabled this release.

Workspace session records (`.omega/chat-sessions.v2/records/<run>.json`) keep replies and **what you typed** in `metadata.transcript[n].content`. Saving masks only recognised key shapes (`ghp_...`, `sk-...`), values beside secret-like names and keys Omega holds. Other secrets and personal data remain and can reappear on resume.

The memory write gate does not redact conversation records on save this release; its masked-memory notice covers neither session records nor TUI history.

Session records have no size or age limit. `/delete confirm` empties the current stored transcript; deleting its record file also clears it. Upgrades retain old transcripts in `.omega/chat-sessions.json`; delete that too. Session saving cannot be disabled this release. Avoid secrets and protect these files like shell history. [Sessions and context](../chat/sessions-and-context.md#where-a-session-lives) details both formats.

`.omega/*` ignores, but does not erase, sessions and chat memory. The launch checklist and framework bundle remain committable. [Write guards](../memory/write-guards-scanning.md#masked-writes-say-what-was-masked) explains the memory notice.
