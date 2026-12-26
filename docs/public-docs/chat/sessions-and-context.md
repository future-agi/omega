# Sessions and context
<!-- page: type=core-component status=ready evidence=ci applies-to=cli,chat -->

A chat session is saved after every turn in the project's `.omega/` directory, so you can close the terminal, resume, rewind, fork or compact it. This page also shows what reaches the model each turn: project instructions, files you add, memory, and the transcript. Read this after [The terminal agent](index.md).

<!-- glance -->
- **Where it lives:** `<workspace>/.omega/chat-sessions.v2/` for sessions and `<workspace>/.omega/chat-memory.json` for memory; the full-screen interface also keeps your typed input in `$OMEGA_HOME/chat-input-history.jsonl` (`~/.omega/` by default). See [Input history](#input-history)
- **Commands:** `omega chat --continue[=title]`, `--session <id>`; inside a session `/resume`, `/sessions`, `/history`, `/rewind`, `/fork`, `/export`, `/compact`, `/instructions`, `/add`, `/memory`, `/learn`
- **Evidence:** tested in CI: the transcripts on this page are the built CLI in a temporary project; the restart example runs a scripted model over real HTTP
- **Run it:** `pnpm docs:snippets --only chat/ch1`
- **Errors:** a title that matches no session, or several, lists the candidates and exits; a corrupt session file is set aside, not deleted. See [How it behaves under failure](#how-it-behaves-under-failure)
<!-- /glance -->

## When to use

- **You close the terminal** and want to pick the work up later ([Smallest working example](#smallest-working-example)).
- **A long session nears the context limit** ([Keep a long session inside the context window](#keep-a-long-session-inside-the-context-window)).
- **The agent must follow project rules** from a file ([Project instructions](sessions-and-context-details.md#project-instructions)).
- **You want to see what the model saw** after a restart ([What the model sees after a restart](sessions-and-context-details.md#what-the-model-sees-after-a-restart)).

## When not to use

- **Conversations in your own app** ([Continue a conversation](../how-to/agents/continue-a-conversation.md)).
- **Facts that must outlive every session** ([Remember a user](../how-to/memory/remember-a-user.md)).

## Smallest working example

Chat, quit, and pick the session up in a new process. Each command below is a separate launch in the same directory:

<!-- verified-by: examples/docs/chat/ch1/sessions.test.ts -->
```bash
printf 'What changed in the last release?\nDraft the release notes\n/title release notes\n' | omega chat --backend echo --json
printf '/history\n/rewind 1\n/compact --dry-run\n/sessions\n' | omega chat --backend echo --json --continue
echo "/history" | omega chat --backend echo --json --continue "release notes"
```

The script behind the test prints one digest line per record:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/sessions.ts timeout=90 -->
```text
$ omega chat --backend echo --json    # first process
  turn 1: Echo: What changed in the last release?
  turn 2: Echo: Draft the release notes
  title: release notes
  .omega/chat-sessions.v2: index.json, migration.json, records
$ omega chat --backend echo --json --continue    # second process
  resumed: 2 turns restored
  history: 2 turns: user "What changed in the last release?", assistant "Echo: What changed in the last release?", user "Draft the release notes", assistant "Echo: Draft the release notes"
  rewind: removed 1 turn (2 messages), 2 left, modelTurn=false
  compact --dry-run: noop, 0 to summarize, 2 kept, modelSummaryCall=false
  sessions: "release notes" (1 turn)
$ omega chat --backend echo --json --continue "release notes"    # third process
  resumed: 1 turn restored
  history: 1 turn: user "What changed in the last release?", assistant "Echo: What changed in the last release?"
```

The dry-run compaction had nothing old enough to fold. The third process found the session by its title and restored one turn, because the rewind was saved too. None of these commands calls the model.

## Options

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `--continue[=title]` | launch flag | off | Reopen the most recently active session in this project that has a saved turn, or the one whose title matches. A word after a bare `--continue` reopens the session whose title it matches, whole or in part. Typed at a terminal, a word that matches no title is a prompt for the most recently active session; without a terminal, with `--json` or with `CI` set it exits 1. With a prompt after it (`--continue "<title>" "<prompt>"`) the word is always a title |
| `--session <id>` | launch flag | a new session | Reopen one session by id |
| `/resume <n\|id>`, `/sessions` | command | none | Switch to another saved session; list this project's sessions, newest first. In the full-screen interface `/sessions` and ⌃X open the resume picker, and `/resume <n>` picks its row `n` |
| `/history [query]`, `/history --all <query>` | command | the last 12 messages | Show or search this transcript, or every saved session |
| `/rewind [turns]` | command | 1 | Remove the last turns from the context and the saved transcript. Alias `/checkpoint` |
| `/rewind [turns] --files`, `/rewind [turns] --both` | command | 1 | Restore the files the agent's tools named to how they were before those turns; `--both` also rewinds the conversation. It asks first. `/redo` right after it, in the same chat, puts the files back as they were, but not the conversation. A file that the agent moved or copied to a new name, with `file_move` or a command such as `mv`, stays there and is listed: move it back, or delete the copy, yourself. Of these, only what a command moved or copied, and no file tool used since, goes back with `--include-unscoped`, and it stays even then if no other file would have its text. When a file was moved over one that `/rewind` changes back, and no other file would have its text, `/rewind` first copies it to `.omega/undo-copies` and names the copy. A file that `file_move` overwrote does not get its earlier text back. After a shell or MCP call with unknown paths, other changed files are listed and left alone unless you add `--include-unscoped`, which also reverts your own edits since then |
| `/fork [id]`, `/export [file]`, `/title <title>` | command | none | Copy the session into a new one and switch to it; write the transcript as Markdown; name the session |
| `/new`, `/clear [chat\|context\|screen]` | command | none | Start a fresh session (memory stays); clear the context or the screen |
| `/compact [--dry-run] [--keep-recent <turns>] [instructions]` | command | keeps the 4 most recent messages; `--keep-recent <n>` keeps the last n turns | Fold older turns into a summary written by the model |
| `/compact --auto on` / `/compact --auto off` | command | on | Save whether interactive chat folds older turns at 90% pressure |
| `--no-auto-compact` | launch flag | unset | Skip automatic folds for this invocation without changing the saved preference |
| `/instructions [reload]` | command | none | Show which project instruction files are in the prompt, or read them again |
| `/add <path>`, `/read-only <path>`, `/drop <path\|all>` | command | none | Pin files or folders as context on every turn, editable or read-only; unpin them |
| `@path` | message prefix | none | Attach one file to one message |
| `/memory`, `/learned`, `/learn <convention>` | command | none | See what the project remembers; list learned conventions; teach one |
| `--no-learning` | launch flag | learning on | Turn off capturing and promoting lessons |

The session options decide which transcript the model continues from. `--continue` and `--session` pick one at launch, and `/resume` switches inside a session. `/rewind`, `/fork` and `/new` change which turns the next message carries. `/export` and `/history` only read.

`--continue` picks the session written to most recently that has a saved turn. A launch in which you sent nothing is skipped, also one you gave a `/title`; `--continue="<title>"` reopens that one by name.

The full-screen resume picker lists the sessions that have a saved turn or a `/title`, most recently active first.

Each row shows the age of the session's last activity, its `/title` or first message (up to 60 characters, fewer on a narrow terminal), its turn count and its id.

The session you are in comes last, with `● current` in place of its id, and the highlight starts on row 1.

A terminal too narrow for the id column drops it, and the current session's row then ends in `●`.

Conversations on the managed service are listed too, without a turn count when the service reports none.

Type or paste to filter by title, first message or id.

Ctrl+E shows a session's last lines; Esc closes that view first, then the picker.

The context options decide what else rides along. Files you pin with `/add` go with every turn, read again each time. When one agent answers, they stand first in the conversation, so a provider can cache them while they stay the same. Use `/drop` to stop sending them. `@path` attaches a file to one message, up to its first 400 lines or 64 KB. A big paste, shown as `[pasted N lines — sent in full]`, attaches nothing: only the words you type around it are read for `@path`. Project instruction files are read at launch, by `/instructions reload`, and again before the next message after a successful `file_read` or `file_write` on a file the session had not touched, which can change the instruction block without a notice. `/compact` trades old turns for a summary when the transcript grows.

In the local full-screen TUI, `/learn` and `/correct` submit text as a model message, not a direct convention write. In line mode (`--no-tui`), `/learn` and `/correct` can save project conventions when learning is on; `--no-learning` disables that storage, not all memory. Later recall is not guaranteed. In both, `/audit <id>` inspects a record; `/rollback <id> --dry-run` previews convention removal without deleting it. Omit `--dry-run` to request removal.

Ask the agent to forget something and it reads the closest memories, erases the ones it picks by id, or asks you which you mean. A search never decides what is erased. The card names each erased memory in its own words. This erase is final; `/forget <what>` shows a preview first and can be undone in the same session. `/forget` takes only memories that hold every word you name (small English words such as "the" do not count), or your words as one piece; `/recall` also shows those that hold half of them.

<details><summary>Source</summary>

The commands, aliases and usage lines are the chat's own registry, printed by `/commands --all --json` ([Slash commands](slash-commands.md)). `--continue` resolves before the surface starts, `packages/cli/src/chat-command.ts:679-705`. The pressure thresholds are in `packages/cli/src/chat/auto-compaction.ts`.

</details>

## Where a session lives

Each session is a file under `.omega/chat-sessions.v2/records/`, with a derived `index.json` beside it. The transcript is written after every turn, atomically and readable only by you (the `.omega/` directory is `0700`; `chat-memory.json` and the session records are `0600`). With `--json`, each turn record on stdout carries every tool call's arguments with secret-named scalar fields and text spans matching `scanSecretsAndPii` secret detectors masked (`--no-record-tool-arguments` keeps the digest only); the session file itself does not store them. A cross-process lock keeps two chats in one directory from overwriting each other. If a save fails, for example on a full disk, the exit line says how many of your messages are not saved. `/delete confirm` empties the whole record. Token and cost totals follow the window that saved last. The `.omega/` directory carries its own `.gitignore`, so sessions stay out of your commits.

| One session in two windows | What happens |
| --- | --- |
| Both windows save turns. | Each save adds that window's own changes to the rows already on disk, so both windows' turns are kept. A rewind or a `/compact` in one window leaves the other's turns. |
| You open a session that another running chat has open. | The chat says so. |
| The session gets turns from the other window. | The chat says so once: `/resume <id>` loads them, `/fork <name>` continues on its own. |
| One window is an older version of Omega. | It writes its own turns over the others; the newer window puts its turns back with its next save, and once more when it closes. Close the older window first: what it saves after the newer window has closed stays, and the chat says so when you open the session again. |
| You use `/rewind` or `/compact` in the older window. | It does not hold while a newer window is open, because its turns come back the same way. Use them in the newer window. `/delete confirm` in the older window does hold. |

Sessions belong to the workspace: two directories keep two separate histories, and `/sessions` lists only this project's.

For recall, the chat also copies each turn's question and answer, and a one-line note of each task, into `.omega/chat-memory.json`. It keeps all of them until you delete them with `omega memory delete <id> --erase` or [`omega memory erase`](../how-to/memory/erase-a-users-data.md); `/forget` looks only at remembered facts. Every write rewrites the file, so writes take longer as it grows. A prompt given on the command line (`omega chat "..."`) also saves a project copy of the question and a record of its actions.

A session record keeps your messages and replies, including personal data as typed. On save, the session store masks known credential patterns and credential values of at least eight characters from its environment and from every key saved on this machine. Unknown credentials can remain as typed, and an answer can show a short saved key: one of fewer than 12 characters in the full-screen chat, and one of fewer than 16 in line mode or `-p` output. A key is masked as it was saved, and as JSON text or a web address writes it. In base64, in hex or in another letter case it is not masked.

The memory write gate does not screen session records, so a masked-memory notice does not mean a session record was redacted. Project memory and the session record keep a long message whole. A recalled message over 2,000 characters (a pasted log, say) reaches the model as a note: its length, start, end and the part that matches the question.

Saved sessions stay until you remove them: by default, a launch removes none. These commands remove them:

| Command | Removes | Keeps |
| --- | --- | --- |
| `/delete confirm` | The current session, its prompts in input history (also what a compaction folded) and the local records of its past turns | The project's memory, which also holds chat turns |
| Ctrl+D, then Enter, in the picker | The selected session and its prompts in input history | A session open in another running chat; the records of its past turns |
| `omega sessions rm <session-id> --confirm` | The named session and its prompts in input history; `--user <id>` says whose, when several users have one of that name | A session open in a running chat; the records of its past turns |
| `/delete --all confirm` | Every session of the project with its prompts and turn records, your memories of the project (its workspace facts, your user facts, the turns of your chats), the original files `/ingest` saved, and copies of remembered facts in the shared brain (`~/.omega/brain`) | Sessions open in another running chat; organisation and agent facts; facts of another user; in a chat with `--user`, memories without an owner |
| `/sessions prune` | Sessions older than 90 days, then the oldest beyond 100 sessions and beyond 50 MiB in total; it shows them first, and `/sessions prune confirm` removes them | The current, titled (`/title`) and pinned sessions, and those open in another running chat; sessions without a message do not count |

| Case | What happens |
| --- | --- |
| Something is still on disk, such as saved plans, uploaded files, recorded runs, or turn records that can be another session's | The receipt names it. `/delete --all confirm --json` then answers `ok: false`, and so does `/delete confirm --json` when turn records are left |
| Turn records of a session are left | The session is noted in `.omega/deleted-turn-records.json`, and a later `/delete --all confirm`, or an `omega memory erase --transcripts` that would take the session, looks for them again |
| `/delete --all confirm` stops in between | It erases the memories first: run it again |
| A background task still runs during `/delete --all confirm` | What it finds is not saved in memory, and the chat says so. The chat itself still shows its result |
| `/delete --all confirm` cannot read the sessions or the memory | It deletes nothing |
| Entries that an earlier Omega saved in the input history, which name no session | The receipt counts those that may be from what was deleted, and lines with the same words that another session typed |
| The input history cannot be changed | The receipt says so, and `omega sessions rm` exits 1 |
| A folder or session name looks like a key | The store saves it as a hash. Sessions an earlier Omega saved in such a folder have no hash: you can open them, and `/delete --all confirm` keeps and counts them |
| A session limit removes the saved record of a running chat | The chat says so and saves itself again after its next turn |
| A person deletes the saved record of a running chat from another window | The chat says so and is no longer saved, but later prompts still go to the input history and the recorded runs |

To change a pruning limit, set `OMEGA_CHAT_SESSION_MAX_AGE_DAYS`, `OMEGA_CHAT_SESSION_MAX_COUNT` or `OMEGA_CHAT_SESSION_MAX_BYTES`. Each one you set also applies at every chat launch. `0` turns a limit off, also for `/sessions prune`. `/sessions` warns above 40 MiB; `OMEGA_CHAT_SESSION_WARNING_BYTES` changes that.

If the workspace was upgraded from an earlier Omega, an older copy of any record not yet selected for pruning stays in `.omega/chat-sessions.json`.

With `--session-store <path>`, the records are beside that file, with `.v2/records/` in place of `.json` (for `s.json`, `s.v2/records/`), and `<path>` itself holds only the older copy. There is no setting to turn session saving off, and no memory screening on save, in this release.

<details><summary>Source</summary>

The store layout, atomic 0600 writes, quarantine, lock, deletion and retention deletion: `packages/cli/src/chat/session-store-v2.ts`. The policy and protected-record rules are in `packages/cli/src/chat/session-retention.ts`; `/sessions prune` is in `packages/cli/src/chat/sessions-surface.ts`. The self-ignoring `.omega/.gitignore` is written at `packages/cli/src/chat-command.ts:877-878`. Every record and index write is masked by shape and by selected credential values of at least 8 characters from the environment and from every key saved on this machine (the connect store, saved providers, the sign-in file and key files), at `packages/cli/src/chat/session-store-v2.ts` and `packages/cli/src/connect/known-secret-values.ts:41-73`. `/delete` wires session deletion at `packages/cli/src/chat/slash-command-composition.ts`.

</details>

### Input history

The full-screen chat saves the lines you submit to `chat-input-history.jsonl`, with surrounding whitespace trimmed. Secret-looking strings are masked before they are written, using Omega's shared secret detector. It does not save an answer to an open slash-command question or `/attach`. It also skips an answer to an MCP bridge offer, a line you send with Ctrl+S while a turn is running, and `/pause` and `/resume` while chat is driving a managed task.

`[key left out]` stands where something was masked, and a word with the shape of a key counts too. While that chat runs, `↑` recalls the whole line. In a later chat such a line is not sent until you put the key there or take the mark out; `/login <name>`, `/secret <name>` and `/mcp key <name>` ask for the key instead. Lines that an earlier version of Omega wrote are masked when the next full-screen chat starts, but a secret without such a shape, for example a password that is an ordinary word, stays in the file until you remove it with `/history prompts --clear`.

The file is under `OMEGA_HOME` (`~/.omega/chat-input-history.jsonl` by default; with `OMEGA_PROFILE`, in that profile's directory), so ↑ and ⌃R can recall its lines in a later session. It includes prompts, `!` shell lines and slash commands, a paste in full, a draft you clear with Ctrl-C, and a draft still in the composer when you exit. In ⌃R, Ctrl-D removes the selected entry; `/history prompts` lists entries, `/history prompts --delete <number>` removes one (newest first), and `/history prompts --clear` removes all entries.

Each open chat trims the file to the newest 1,000 entries and 4 MiB. Configure retention in `~/.omega/config.json` under `chat.inputHistory`. The file replacements are atomic, so clearing from one chat does not resurrect an older snapshot from another chat.

| Setting | Effect |
| --- | --- |
| `{ "retention": { "days": 30 } }` | Keeps recent days |
| `{ "retention": { "count": 200 } }` | Keeps a count |
| `{ "retention": "off" }` | Disables and clears prompt history |
| `{ "maskSecrets": false }` | Opts out of masking |

An entry over 64 KiB is not stored, nor is an immediate repeat of a line. Only you can read the file (`0600`). `/clear` and `/new` do not touch it. Deleting a session removes its submitted prompts from this file; other sessions keep theirs, also one of the same name. Line mode writes no history file. Within one run, the arrow keys also recall a resumed session's entries, as retention allows.

<details><summary>Source</summary>

The file and its limits: `packages/cli/src/chat/tui/input-history-store.ts:12-31`, `packages/cli/src/chat/tui/input-history-store.ts:70-73` and `packages/cli/src/chat/tui/input-history-store.ts:333-370`; `OMEGA_HOME` and `OMEGA_PROFILE` resolve at `packages/cli/src/connect/store.ts:197-202` and `packages/cli/src/connect/store.ts:223-227`. The full-screen interface stores the expanded paste at `packages/cli/src/chat/tui/App.tsx:991-1007`, a draft cleared with Ctrl-C at `packages/cli/src/chat/tui/App.tsx:1008-1013` (called at `packages/cli/src/chat/tui/App.tsx:3413-3421`) and the draft left at exit at `packages/cli/src/chat/tui/App.tsx:2731-2742`.

</details>

## Keep a long session inside the context window

Use `/compact --dry-run` to preview a fold, or `/compact` to summarize older turns. Interactive chat can also fold automatically at 90% context pressure. See [Compact a long chat](compaction.md) for the automatic-fold preference, helper costs and refusal conditions, [what the percentage measures](sessions-and-context-details.md#read-the-pressure-percentage) and [when old messages drop](sessions-and-context-details.md#when-old-messages-drop).

After a fold, the resume line counts kept and folded turns apart, for example `2 turns restored, 2 summarized`. `/history` shows the summary as one row labelled `summary (turns 1–2)`. Each later question and its reply share one turn number. A row that Omega wrote to the model itself, such as a step of `/goal run`, is labelled `note from Omega (turn 1)`; in `--json` its `role` is `user` and it has `"note": true`.
The `session_search` tool reads this project's sessions; `recent: true` lists the latest earlier ones with their summaries and turn counts, and a query of only common words such as "the" is refused with that hint.

For project instructions, adding files to context, several chats in one project and restarts, see [Project instructions, context files and restarts](sessions-and-context-details.md).

## How it behaves under failure

- **An empty input**, such as `omega chat < /dev/null`, runs no turn and exits 0. One line on stderr says how to give a prompt, and no session is saved unless `--session` names one.
- **`--continue=<title>`, in one word,** is read only when you start the full screen at a terminal without a prompt. A title or id that matches nothing, or several sessions, then starts a new session, and one line says so. In a script, or beside a prompt, chat passes over this form and says so on stderr. Use `--continue "<title>"` there.
- **A word after a bare `--continue` that matches one session's title,** whole or in part, reopens that session, runs no turn and says so. If it matches several sessions, chat lists them and exits 1 without starting a turn. It does the same when no title matches but a saved session cannot be read.
- **A word after a bare `--continue` that matches no title** is a prompt when you type the command at a terminal: it runs as one turn in the most recently active session. In a script (no terminal, `--json`, or `CI` set) chat exits 1 and runs no turn; use `omega chat --continue -p "<prompt>"` there. A session id is refused in both places: use `--session <id>`.
- **`omega chat --continue "<title>" "<prompt>"`** sends the prompt to the session with that title. When no title or several titles match, it exits 1 and sends nothing, so a prompt never reaches another session. `omega chat --continue -- "<prompt>"` and `omega chat --continue -p "<prompt>"` always send the prompt to the most recently active session, also from a script. A repeated `--continue` counts as one. In a script the word after the second one is left out, as in 1.9.0, with a line on stderr.
- **Nothing to continue** (no session in this project has a saved turn): `--continue` prints `no saved sessions in this project yet — starting a new session.` and starts one. When no session has a saved turn but one was given a `/title`, the line reads `no session in this project has a saved turn yet — starting a new session (--continue="<title>" reopens a titled one).`
- **A folder Omega cannot write to**: the chat still runs, but nothing is saved. It says so before the first turn, with the path and the system error, and again at exit. Restart with `--session-store <file>` in a folder you can write to. With `--json --events` the same text is a `run.warning` record (`code` `session_not_saved`). When the saved sessions cannot be opened, `--continue` says that instead of reporting that there are none, and `--continue=<title>` exits with code 1.
- **A corrupt session file** is moved aside to `*.corrupt-<time>` and kept, and a corrupt index is rebuilt from the record files.
- **Another provider or model**: a reopened session runs on this launch's provider and model, not on the ones it last used. When they differ, the chat says so, and how to go back, before your first message sends the history there. In the full-screen chat that is `/model <provider>/<model>`. In line mode `/model` does not change the provider, so leave and run the command it prints: `omega chat --session <id> --backend <provider> --model <model>`.
- **A killed process**: your message is saved when you send it, and the answer at the end of its turn. The full-screen chat also saves the reply so far when its terminal is closed or it gets SIGTERM or SIGHUP. If the process is killed mid-turn, the resumed chat shows your message and says it has no saved answer; send it again to get one. A turn held by `/pause` keeps no more either; files its tools changed stay changed. A message sent right after an answer Omega verified against a fixed answer format is saved at the end of its own turn. A stopped or failed turn also keeps its [finished steps](../components/context-engineering.md#finished-steps) for the model.
- **`/compact` without `--dry-run`** makes one model call if selected turns can usefully be folded. A refusal or a failed summary call preserves the transcript.
- **`/rewind` more turns than exist** removes what there is and says how many messages remain.

<details><summary>Source</summary>

Title matching: `packages/cli/src/chat-command.ts:679-705`. Quarantine and index rebuild: `packages/cli/src/chat/session-store-v2.ts:11-14`. A compaction that is stopped, returns an empty summary or races another change folds nothing: `packages/cli/src/chat/slash-command-composition.ts:2041-2312`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Plain `/rewind` removes turns from the conversation, not their effects: add `--files` or `--both` to restore files, or use `/undo` to take back the last file changes.
> - A file restore puts back the whole file. When that also removes a change this chat did not make, such as your own edit or another chat's, the preview, the approval card and the receipt name the file, unless a shell command in that turn may have made the change; `/redo` brings it back. The confirmation shows the diff first.
> - Turn numbers restart at 1 in a resumed process; the session id and the restored turn count identify the session.
> - With `--no-auto-compact` or a saved `/compact --auto off`, line mode prints no forecast, no 90% prompt and no `autoCompaction` JSON line; run `/compact` yourself.
> - Project instruction files over the caps (8,000 characters each, or 24,000 together, by default) are cut.
> - `omega chat --help` gives the session store's base name, `.omega/chat-sessions.json`; the records are in `.omega/chat-sessions.v2/` beside it.

What each command puts back:

| Command | What it does | What it leaves |
| --- | --- | --- |
| `/undo` | Takes back what Omega's file tools wrote, edited, deleted or moved, byte for byte and in every permission mode: all changes of the last reply in the full-screen chat, one change at a time in line mode | What a shell command or a background lane changed, a folder, a link, a file outside the workspace or in `.git`, or a file larger than 64 MB. It keeps up to 64 MB of old content while the chat is open |
| `/redo` | Brings back what `/undo` took | The same |
| `/undo` and `/redo` on a file that is not as Omega left it, for example after your own edit | Nothing. With `--force` they try it anyway, and first keep a copy of the current file in `.omega/undo-copies` | A change that something else makes while a hook on Omega's edit runs counts as Omega's |
| `/rewind` outside git | Restores up to 5,000 files, of 8 MB each and 64 MB together | Every other file stays as it is, and is named |

## Project memory blocks

A memory block is a short labelled text the project keeps, such as a goal (`omega memory block create --label goal --content "..." --workspace-id <project> --store .omega/chat-memory.json`). `omega chat` reads the project's blocks when it builds each turn's context, so a block created during a session is used from the next turn.

Each block is cut at its own limit, and the blocks together are capped at 1000 estimated tokens per turn: they are taken in store order, and a block that does not fit is not sent. The blocks reach the model as data, not instructions: under a header that says so, each block's text is one JSON string.

The full-screen chat and line mode (`--no-tui`) send the blocks the same way.

`/context` lists each block with its size, its estimated tokens and whether it is sent:

```text
    memory blocks    : 1 for project dana · sent to the model each turn (goal, 13/48 chars) · cap 1000 tokens per turn, ~25 used
      workspace/goal v1 13/48 chars · ~25 tokens · sent to the model each turn  ship the demo
```

`--no-memory-blocks`, or `"memoryBlocks": false` in the chat config, sends no block; `/context` then says `not sent to the model`. A project with no block sends no block section. To erase a block, run `omega memory block delete --label <label> --workspace-id <project>`.

## Related

<!-- cards cols=3 -->
- [Slash commands](slash-commands.md): every session, context and memory command.
- [Memory in agents](../memory/in-agents.md): the same governed memory, from code.
- [Context engineering](../components/context-engineering.md): how the runtime keeps a long run inside the window.
<!-- /cards -->

## Next steps

<!-- cards cols=3 -->
- [Approvals and safety](approvals-and-safety.md): what the agent may do without asking.
- [Set up and log in](setup-and-login.md): connect a model.
- [The terminal agent](index.md): routes, teams and the task tree.
<!-- /cards -->
