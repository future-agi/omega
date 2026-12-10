# Memory journey demo driver

`drive.mjs` plays the memory area journey (MEMORY-AREA-JOURNEY-1129, steps 1 to 8) through `omega chat` in its default terminal UI. It types each line into a real pseudo-terminal with a human rhythm, waits for each reply, draws a caption per step on a reserved bottom row, and records the screen as an asciicast v2 file. It also writes `journey.json`, a value-free log with one row per step. The driver exits non-zero when a step fails, so a failed rehearsal shows before the cast goes to review. A step that needs a feature from another line is marked `needs-composed-head` and does not fail the run (see below).

It makes no product change. It runs the CLI that the checkout builds, the repository's pty helper (`packages/cli/scripts/tui-e2e/pty_bridge.py`), and `@xterm/headless` to read the screen. Python 3 and a built checkout are the only extra requirements: run `pnpm install && pnpm build` first.

## The rig command (live model through the relay)

```sh
omega-cloud exec --lane demo-memory --repo <composed-head checkout> --model-relay --model-cap-usd 5 --standard \
  --pull '.omega/demo/**' -- \
  node examples/demos/memory-journey/drive.mjs --model <id> \
    --cast .omega/demo/memory-journey.cast --log .omega/demo/journey.json
```

`<id>` is the relay's model id (for example `anthropic/claude-opus-5.5`). `--pull '.omega/demo/**'` brings the cast and `journey.json` back from the rig. Check the cast after the pull:

```sh
node examples/demos/memory-journey/check-cast.mjs .omega/demo/memory-journey.cast
```

The live run reads the relay's OpenAI-compatible endpoint from `OMEGA_MODEL_RELAY_URL` (or `OMEGA_MODEL_BASE_URL`), and its key, if it needs one, from `OMEGA_MODEL_RELAY_API_KEY`, else the rig's per-lease `OMEGA_MODEL_RELAY_TOKEN`, else `OMEGA_MODEL_API_KEY`; the key counts as a leak if it reaches the screen. The model id comes from `--model`, else from `OMEGA_DEMO_MODEL`. Chat runs with `--backend gateway`, and the model id reaches the wire through `OMEGA_MODEL`. The driver does not print the endpoint or the key.

## The keyless rehearsal

```sh
node examples/demos/memory-journey/drive.mjs --scripted \
  --cast .omega/demo/memory-journey.cast --log .omega/demo/journey.json
```

`--scripted` starts `lib/scripted-model.mjs`, a loopback OpenAI-compatible endpoint, and points the same `--backend gateway` at it. It scripts the tool calls (`remember`, `file_read`) and the internal calls (memory selection, `/compact` summary). It builds each answer from what the product put in the request, the recalled memory and the transcript. So a recall step passes only when the product recalled the right record. It cannot show answer quality: wording, judgement, and whether a live model calls `remember` unprompted all belong to the live run.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--scripted` | off | Use the loopback scripted model in place of the relay. |
| `--model <id>` | `OMEGA_DEMO_MODEL` | The relay's model id for a live run. |
| `--cast <file>` | `.omega/demo/memory-journey.cast` | The asciicast v2 recording. |
| `--log <file>` | `.omega/demo/journey.json` | The run log. |
| `--cols <n>`, `--rows <n>` | 110, 34 | The chat terminal's size; the cast is one row taller for the caption. |
| `--typing <x>` | 1 | Typing delay multiplier (0.2 is fast, 1.5 is slow). |
| `--strict` | off | Exit non-zero when a step shows a spec gap or needs the composed head (see below), not only when it fails. |
| `--last-step <n>` | 8 | Stop after step n, then show the closing caption. |
| `--keep`, `--debug` | off | Keep the temporary demo folder; with `--scripted`, log the scripted model's turns there. |

## What the driver sets up

Everything lives in a new temporary folder, which is removed at the end unless `--keep` is given:

- a project folder `acme/` with the chat store `.omega/chat-memory.json`, sealed with a keyfile that the driver writes (32 random bytes, mode 0600) before the store's first write;
- `handbook.md` with three sections, where section 3 holds a fake GitHub-style token that the driver builds at run time from parts. The whole token does not appear in the repository, the screen, the cast or the log, and the driver scans the cast and the log for each part at the end;
- a separate HOME, OMEGA_HOME and brain folder, so the run reads nothing from the machine;
- the people `dana` and `lee`.

## The steps, and what this head shows

Each row in `journey.json` has a `status`, a value-free `outcome`, and a `spec` (`"met"`, or the gaps between MEMORY-AREA-JOURNEY-1129 and what the checked-out head offers). The status is one of:

- `ok`: the step ran and showed what the journey asks of it;
- `needs-composed-head`: the step ran and showed what this head does, but a feature the journey names sits on another line (the lv6 recap, the OME-70 blocks and compaction fence, the OME-69 erase receipts, the OME-963 ingest refusal). The row's `needs` lists each one. It does not fail the run, so the same driver runs on the composed head, where the mark goes away;
- `failed`: something this head does broke (for example the token reached the store, a fact or a handbook section was not written, `omega memory` did not load, or a recall came back wrong). A failed row carries no `needs`. The driver exits 1.

The driver finds these out at run time: it reads `omega chat --help` and `omega memory --help`, looks for the erase receipt functions in the built core, and reads each step's result (redacted or refused, cut or refused, fenced or not). The top of `journey.json` repeats the steps that need the composed head (`needsComposedHead`) and the full `gaps` and `needs` lists. What the three `--scripted` proof runs of this driver showed on this branch (on c1bdc1a8, OME-987 S6):

| Step | What the viewer sees | Status | Gap or needed feature |
| --- | --- | --- | --- |
| 1 | dana tells three facts; the store holds them, sealed | ok | gap: `omega chat` takes no user id, so the facts are workspace records of dana's project, stored by the `remember` tool; OME-987 user-scope writes are not reached from chat |
| 2 | "remember our team handbook, one memory per section"; the agent reads it, stores the sections (a section counts when a record holds its title or its opening), and says which one held a credential; then `omega memory search` shows the stored staging section and the driver prints how many records hold the token (0), without printing it | ok | chat masks the token in the `file_read` result before the model sees it (`[REDACTED:secret.github-token]`), so section 3 is stored without it; the section-level refusal (OME-963) is the SDK ingest path, `ingestMemoryDocument`, which chat does not call |
| 3 | "Actually, I moved to Porto"; "Where do I live?" answers Porto; an unknown answers "not in memory" | ok | none |
| 4 | `omega memory block create`, an over-limit `block update --content-file goal.txt` (its size shown first), `block list`, then `/context` in chat | ok | gap: `block update` keeps the first n characters of an over-limit edit (`--limit`, [CLI options](../../../docs/public-docs/memory/cli-options.md)); the refusal with size and limit is the agent tool `update_working_memory`, which `omega chat` does not offer; chat `/context` does not list blocks |
| 5 | `/compact`, `/quit`, resume, `/history` | ok | `/history` shows the summary row as `summary (turns 1–N)` (OME-989); gap: the TUI resume line counts messages (OME-1102) where that fix is absent |
| 6 | a new conversation recaps and recalls Biscuit; lee asks and gets nothing | ok | gap: the isolation shown is per project (`--project lee`), not per user |
| 7 | `erase-user.mjs` erases dana's records with receipts (the first erase of a fact that chat stored twice reads `verified: false`, OME-1134; `erase-user.mjs rerun`, the re-run that [Erasure known limits](../../../docs/public-docs/memory/erasure-known-limits.md) documents, then reads `verified: true`; both are on screen; the keyed copy check also counts an identical record in another project, so the scripted model words each "not in memory" reply for the question asked), verifies them, chat restarts and dana asks again, the receipts verify again, and the read log names no erased record | ok | gap: there is no `omega memory erase --user`; the helper runs the SDK recipe from [Erase a user's data](../../../docs/public-docs/how-to/memory/erase-a-users-data.md) on screen |
| 8 | the closing caption: what was shown (✓ ok, ◐ needs the composed head, ✗ failed), and the known limits (OME-1102, OME-1109, OME-1094, each gap and each needed feature above) | ok | none |

A step marks a feature as needed only after the part of the step this head can do has passed: in step 2 sections 1 and 2 are stored, the token stays out of the store, and the reply names section 3 and what happened to it; in step 4 the block is created and listed, and an accepted over-limit edit is stored within the limit; in step 5 `/compact` folds the conversation, the resume line shows, and `/history` lists the questions and replies; in step 6 Biscuit is recalled and lee sees nothing. If that part breaks, the step is `failed`. The recap in step 6 counts only when the reply names something from the first conversation and is not a "no record of that" answer.

The surface is the default terminal UI throughout. No step uses `--no-tui`. Steps 4 and 7 run their commands in a shell between two chat processes, because a second writer must not change the store while chat has it open.

## Files

- `drive.mjs`: the journey.
- `erase-user.mjs`: the erase, verify and read-log helper for step 7 (value-free output).
- `check-cast.mjs`: checks a cast (asciicast v2 header, event shape and order, a full replay) and lists its captions.
- `lib/terminal.mjs`: the pseudo-terminal, the headless screen, the caption row and the asciicast writer.
- `lib/scripted-model.mjs`: the keyless model for `--scripted`.
- `lib/journey-log.mjs`: `journey.json`.
