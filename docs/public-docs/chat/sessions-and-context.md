# Sessions and context
<!-- page: type=core-component status=ready evidence=ci applies-to=cli,chat -->

A chat session is saved after every turn in the project's `.omega/` directory, so you can resume, rewind, fork or compact it. This page also shows what reaches the model each turn: project instructions, files you add, memory, and the transcript. Read this after [The terminal agent](index.md).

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

Each command is a separate launch in the same directory:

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

The first process saved two turns and a title. The second restored both, listed them, and rewound the last; the dry-run compaction had nothing old enough to fold. The third found the session by its title and restored one turn, because the rewind was saved too. None of them calls the model.

## Options

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `--continue[=title]` | launch flag | off | Reopen the most recently active session in this project that has a saved turn, or the one whose title matches. A word after a bare `--continue` reopens the session whose title it matches, whole or in part. Typed at a terminal, a word that matches no title is a prompt for the most recently active session; without a terminal, with `--json` or with `CI` set it exits 1. With a prompt after it (`--continue "<title>" "<prompt>"`) the word is always a title |
| `--session <id>` | launch flag | a new session | Reopen one session by id |
| `/resume <n\|id>`, `/sessions` | command | none | Switch to another saved session; list this project's sessions, newest first. In the full-screen interface `/sessions` and ⌃X open the list of saved chats, and `/resume <n>` opens its row `n`. `omega chat --resume` without a title starts with this list. Its last line, **Delete a chat**, deletes one that is not open, after a question |
| `/history [query]`, `/history --all <query>` | command | the whole chat in a reader on the full screen, else the last 12 messages | Show or search this transcript, or every saved session |
| `/rewind` in the full-screen terminal | command | list | Lists your own messages, the newest first. Choose one, then `Chat and files`, `Only the chat` or `Not now`. Your text comes back into the message box |
| Esc twice in an empty box of the full-screen terminal | keys | none | Brings your last message back into the box. What you send from there takes its place: the old message and its answer leave the chat, files stay as they are. `/rewind` brings them back, also in a later window. Behind a command, Esc twice brings that command back |
| `/rewind [turns]` | command | 1 | Remove the last turns from the context and the saved transcript. Alias `/checkpoint` |
| `/rewind [turns] --files`, `/rewind [turns] --both` | command | 1 | Restore the files the agent's tools named to how they were before those turns; `--both` also rewinds the conversation. It asks first. `/redo` right after it, in the same chat, puts the files back as they were, but not the conversation. In a git repository, a file over 32 MB can make `/rewind` or `/redo` stop without changing any file. A file that the agent moved or copied to a new name, with `file_move` or a command such as `mv`, stays there and is listed: move it back, or delete the copy, yourself. Of these, only what a command moved or copied, and no file tool used since, goes back with `--include-unscoped`; when `file_move` ran in the same turns, it stays even then if no other file would have its text. A file that `file_move` overwrote does not get its earlier text back. After a shell or MCP call with unknown paths, other changed files are listed and left alone unless you add `--include-unscoped`, which also reverts your own edits since then |
| `/fork [name] [turn]`, `/export [file]`, `/title <title>` | command | none | Copy the session into a new one and switch to it; write the transcript as Markdown; name the session |
| `/new`, `/clear [chat\|context\|screen]` | command | none | Start a fresh session (memory stays); clear the context or the screen |
| `/compact [--dry-run] [--keep-recent <turns>] [instructions]` | command | keeps the 4 most recent messages, or fewer recent turns when the older ones are too short to summarize; `--keep-recent <n>` keeps the last n turns | Fold older turns into a summary written by the model |
| `/compact --auto on` / `/compact --auto off` | command | on | Save whether interactive chat folds older turns at 90% pressure |
| `--no-auto-compact` | launch flag | unset | Skip automatic folds for this invocation without changing the saved preference |
| `/instructions [reload]` | command | none | Show which project instruction files are in the prompt, or read them again |
| `/add <path>`, `/read-only <path>`, `/drop <path\|all>` | command | none | Pin files or folders as context on every turn, editable or read-only; unpin them |
| `@path` | message prefix | none | Attach one file to one message |
| `/memory`, `/learned`, `/learn <convention>` | command | none | See what the project remembers; list learned conventions; teach one |
| `--no-learning` | launch flag | learning on | Turn off capturing and promoting lessons |

The session options decide which transcript the model continues from. `--continue` and `--session` pick one at launch, and `/resume` switches inside a session. `/rewind`, `/fork` and `/new` change which turns the next message carries. `/export` and `/history` only read.

`--continue` picks by last activity, not by when a session started: the session written to most recently that has a saved turn. A launch you closed before sending anything is skipped, and so is one you only gave a `/title`; `--continue="<title>"` reopens that one by name. The chat goes on [with its own provider and model](sessions-and-context-details.md#the-model-a-reopened-chat-goes-on-with).

The full-screen list shows the chats that have a saved turn or a `/title`, most recently active first. In a folder without chats it shows those of your other folders; elsewhere they stand behind its last line. A folder that you did not trust is left out. To open one of these, Omega starts anew in its folder: that folder asks its own trust question, and nothing you allowed goes along.

Each row shows the chat's `/title` or first message (up to 60 characters, fewer on a narrow terminal), when it was last used and how many messages you sent in it. Only two rows that would read alike show their ids.

The session you are in comes last, marked `this chat`, and the mark starts on row 1.

The list includes conversations on the managed service. Where the service reports no turn count, none appears.

Type or paste to search by title, first message, folder or id.

Ctrl+E shows a session's last lines; Esc closes that view first, then the picker.

The context options decide what else rides along. Files you pin with `/add` go with every turn until you `/drop` them. `@path` attaches a file to one message. A picture (PNG, JPEG, GIF or WebP), a PDF, a sound or a film of up to 4.5 MB goes as a file to a model that takes it, also in `omega chat "what is in @shot.png"`. Any other model gets the question with the name only and is told that it has not seen the content, and Omega says so in one line; its own tools can still open the file, such as a PDF for its text. The same holds for a file that is too large. A name without a file, as in `save the chart as @out.png`, is ordinary text. A name with spaces goes in quotes: `@"two words.png"`. In the full-screen chat you can drop such files into the window too, in whatever way your terminal writes their names. A text that you paste sends only the files that it names with `@`, also when you change it before you send it, and one line says which picture stayed behind or went along. When Up brings such a text back from another chat, its names count as if you had typed them. A picture that you paste with Ctrl+V lies in a folder that only you can open. It stays for a day after the chat, and the next chat that you start after that removes it. A file of more than 450 lines goes with its first 100 and its last 300 lines, and one line says so (`omega -p` sends the first 400). Project instruction files are read at launch, by `/instructions reload`, and again before the next message after a successful `file_read` or `file_write` on a file the session had not touched, which can change the instruction block without notice. `/compact` trades old turns for a summary when the transcript grows.

In the full-screen chat a message that begins with a clear order, such as "remember that ...", "always use ..." or "from now on answer ...", is kept also when the model does not save it itself, then as a fact of the project. The model keeps it as a rule when it says how Omega is to work, and as a fact when it says what is true ([rules and facts](sessions-and-context-details.md#rules-and-facts)). The chat says which. A question and a pasted text are not kept. `/forget <words>` removes a saved fact, and `/memory` shows the rules and takes one away. `--no-learning` switches off this keeping without the model.

In the local full-screen TUI, `/learn` and `/correct` submit text as a model message, not a direct convention write. In line mode (`--no-tui`), `/learn` and `/correct` can save project conventions when learning is on; `--no-learning` disables that storage, not all memory. Later recall is not guaranteed. In both surfaces, `/audit <id>` inspects a record; `/rollback <id> --dry-run` previews convention removal without deleting it. Omit `--dry-run` to request removal.

Ask the agent to forget something and it reads the closest memories, erases the ones it picks by id, or asks you which you mean. A search never decides what is erased. The card names each erased memory in its own words. `/forget <what>` shows a preview first. `/forget undo` brings back what you or the agent erased last this way, as long as the chat is open. `/forget` takes only memories that hold every word you name (small English words such as "the" do not count), or your words as one piece; `/recall` also shows those that hold half of them.

<details><summary>Source</summary>

The commands, aliases and usage lines are the chat's own registry, printed by `/commands --all --json` ([Slash commands](slash-commands.md)). `--continue` resolves before the surface starts, `packages/cli/src/chat-command.ts:687-714`. The pressure thresholds are in `packages/cli/src/chat/auto-compaction.ts`.

</details>

## Where a session lives

Each session is a file under `.omega/chat-sessions.v2/records/`, with a derived `index.json` beside it. The transcript is written after every turn, atomically and readable only by you (the `.omega/` directory is `0700`; `chat-memory.json` and the session records are `0600`). With `--json`, each turn record on stdout carries every tool call's arguments with secret-named scalar fields and text spans matching `scanSecretsAndPii` secret detectors masked (`--no-record-tool-arguments` keeps the digest only); the session file itself stores the steps of a message that ended without an answer: what ran and what it gave back, so that `/continue` can go on from there. When that work has its answer, only [a short form of some steps](sessions-and-context-details.md#what-the-model-sees-of-earlier-steps) stays. While Omega still works on a message, its finished steps stand in a file of their own in the folder of the chat under `.omega/chat-sessions.v2/tool-output/`, readable only by you as well; it goes when the message ends. The full-screen chat keeps the list of its steps in the same folder, with what each step printed, what your own `!` commands printed and what was said between two steps, so that `/steps` and the row about the work below each answer are there again when you open the chat another day. Keys are masked there as in the session file. A chat keeps at most about 40 MB of it, all chats of a project about 256 MB: then the oldest outputs go first, and the list says "Output not kept." `/delete confirm` and the erase commands remove it with the chat. What Omega started beside the chat, such as a server, is noted in `beside.json` in the same folder, so that a chat you open again says what no longer runs. A cross-process lock keeps two chats in one directory from overwriting each other. Token and cost totals follow the window that saved last. The `.omega/` directory carries its own `.gitignore`, so sessions stay out of your commits.

| One session in two windows | What happens |
| --- | --- |
| Both windows save turns. | Each save adds that window's own changes to the rows already on disk, so both windows' turns are kept. A rewind or a `/compact` in one window leaves the other's turns. |
| You open a session that another running chat has open. | The chat says so. |
| The session gets turns from the other window. | The chat says so once: this chat in the list of `/resume` brings them in, `/fork` goes on alone. |
| One window is an older version of Omega. | It writes its own turns over the others. The newer window puts its turns back with its next save and when it closes. Type `/restart` in the older window while the newer one is open. What the older one saves last stays, and the chat says so. |
| You use `/delete confirm` in one window. | The other window drops its messages before its next turn or command, and says so. |
| You use `/rewind` or `/compact` in the older window. | It does not hold while a newer window is open, because its turns come back the same way. Use them in the newer window. `/delete confirm` in the older window does hold. |

For recall, the chat copies each question and answer, and a one-line note of each task, into `.omega/chat-memory.json`. What was said on a model of your own computer is [recalled only there](sessions-and-context-details.md#words-said-on-a-model-of-your-own-computer). The copies stay until you use `/delete confirm`, `omega memory delete <id> --erase` or [`omega memory erase`](../how-to/memory/erase-a-users-data.md). `/forget <words>` erases [a fact and its copies](sessions-and-context-details.md#what-forget-erases). `omega chat "..."` also saves a project copy of the question and a record of its actions.

A session record keeps your messages and replies, including personal data as typed. On save, the session store masks known credential patterns and selected credential values of at least eight characters from its environment and connect store. Unknown credentials can remain as typed.

The memory write gate does not screen session records, so a masked-memory notice does not mean a session record was redacted. Records have no size or age limit and stay unless you delete them: `/delete confirm` empties the current session's stored transcript and its memory, and names the local files that still hold [what you typed](sessions-and-context-details.md#what-a-deleted-chat-leaves) (`/clear` and `/new` do not), or delete the session's file under `.omega/chat-sessions.v2/records/`. **Delete a chat** in the list of saved chats, or `/delete <session-id> confirm`, does it for [another saved chat](sessions-and-context-details.md#delete-another-saved-chat) of this folder.

An upgrade leaves an older copy in `.omega/chat-sessions.json`; delete it too.

If you started chat with `--session-store <path>`, the records are beside that file, in the same name with `.v2/records/` in place of `.json`, and `<path>` itself holds only the older copy. There is no setting to turn session saving off, and nothing screens memory on save.

<details><summary>Source</summary>

The store layout, atomic 0600 writes, quarantine and lock: `packages/cli/src/chat/session-store-v2.ts:1-15`. The self-ignoring `.omega/.gitignore` is written at `packages/cli/src/chat-command.ts:876-877`. Every record and index write is masked by shape and by selected credential values of at least 8 characters from the environment and connect store, at `packages/cli/src/chat/session-store-v2.ts:942-967` and `packages/cli/src/connect/known-secret-values.ts:14-55`. `/delete confirm` empties the stored transcript at `packages/cli/src/chat/session-lifecycle-surface.ts:265-269`.

</details>

### A key in a message

When a message holds a key, Enter asks before the message goes to the model: use the key to sign in, send it as it is, or go back to the message. The same question comes for the words behind a command and on a permission card. Commands that take a key themselves, such as `/login`, and `!` lines are not asked about. After you send it, the same key is not asked about again in this chat. The screen and the saved session show only its beginning and its end, `sk-••••9f2c`. Line mode asks too, `-p` does not; what both save has the short form.

### Input history

The full-screen chat saves the lines you submit to `chat-input-history.jsonl`, with surrounding whitespace trimmed. It does not save a line with a key in it, an answer to an open slash-command question or `/attach`. It also skips an answer to an MCP bridge offer, a line you send with Ctrl+S while a turn is running, and `/pause` and `/resume` while chat is driving a managed task.

The file is under `OMEGA_HOME` (`~/.omega/chat-input-history.jsonl` by default; with `OMEGA_PROFILE`, in that profile's directory), so ↑ and ⌃R can recall its lines in a later session. It includes prompts, `!` shell lines and slash commands, a paste in full, a draft you clear with Ctrl-C, and a draft still in the composer when you exit. Keys are known by their form, as in `sk-ant-…`. A password that Omega knows from its environment stands as `[redacted]`, unless it is one plain word; any other, or a key without a known form, is kept as typed. Lines with a key that an earlier version saved are taken out when a full-screen chat starts.

| What | How the file keeps it |
| --- | --- |
| Its size | Each open chat trims the file once its own running count passes 1,064 lines or 4 MiB. A trim keeps the newest entries that fit within both 1,000 entries and 4 MiB. |
| Several chats open at once | The file can grow past these limits before one of them trims it. |
| One entry | Over 64 KiB it is not stored. A line repeated right after itself is stored once. Nothing removes an entry by age. |

The file is created readable only by you (`0600`). To clear it, delete the file while no full-screen chat is running; `/clear`, `/new` and `/delete confirm` do not touch it.

There is no setting to turn it off. Line mode writes no history file. Within one run, the arrow keys recall up to 1,000 earlier lines, also those of a resumed session.

<details><summary>Source</summary>

The file and its limits: `packages/cli/src/chat/tui/input-history-store.ts:21-25`, `packages/cli/src/chat/tui/input-history-store.ts:38-41` and `packages/cli/src/chat/tui/input-history-store.ts:139-183`; `OMEGA_HOME` and `OMEGA_PROFILE` resolve at `packages/cli/src/connect/store.ts:205-210` and `packages/cli/src/connect/store.ts:231-235`. The full-screen interface stores the expanded paste at `packages/cli/src/chat/tui/App.tsx:1188-1205`, a draft cleared with Ctrl-C at `packages/cli/src/chat/tui/App.tsx:1222-1227` (called at `packages/cli/src/chat/tui/App.tsx:4567-4576`) and the draft left at exit at `packages/cli/src/chat/tui/App.tsx:3578-3589`.

</details>

## Keep a long session inside the context window

Use `/compact --dry-run` to preview a fold, or `/compact` to summarize older turns. Interactive chat can also fold automatically at 90% context pressure. See [Compact a long chat](compaction.md) for the automatic-fold preference, helper costs and refusal conditions.

After a fold, the resume line counts the turns kept as messages and names the folded ones apart, for example `2 turns restored, 2 summarized`. `/history` and `/export` show the messages that were folded, each question and its reply under one turn number; the model reads only the summary. A chat that was folded and saved by an earlier version has no such messages: there the summary is one row, labelled `summary (turns 1–2)`. `/status --json` counts all turns of the chat, folded ones too.
The `session_search` tool reads this project's sessions; `recent: true` lists the latest earlier ones with their summaries and turn counts, and a query of only common words such as "the" is refused with that hint.

How the percentage is counted: [Read the pressure percentage](sessions-and-context-details.md#read-the-pressure-percentage).

### When old messages drop

A long chat can leave old messages out of a request, with or without a fold. With organs on (the default; `--lean` or `--organs lean` turns them off), the context manager limits the history in each request to 60% of what its context window leaves after the instructions and tool schemas. This usually starts near 60% on the chat percentage. When the history passes that limit, the request leaves out the oldest messages, so that the rest fits half of it.

After a fold the adopted summary is the oldest message, so it goes first, and comes back in front of what is left. The messages left out stay in the session history, and chat prints no line for the cut.

In their place the model sees a user message that starts `[EARLIER IN THIS TASK] The oldest part of this conversation was dropped from view to fit the context window.` It lists the tool calls of that part with their outcomes, and the first line of each message of yours. When the first message you wrote is among those left out, it is quoted in front of that note, so a short "Yes, proceed" does not lose the task; your later messages may change or lift any of it. [What the model sees of the messages left out](sessions-and-context-details.md#what-the-model-sees-of-the-messages-left-out) has the details.

If the model loses facts from the summary, run `/compact` again to fold it with later turns.

<details><summary>Source</summary>

Dropped history and its note: `packages/core/src/runtime-context-manager.ts:1012-1059`, `packages/core/src/context-view-window.ts:49-67`, `packages/core/src/context-dropped-digest.ts:1371`.

</details>

For files in context, several chats in one project and restarts, see [Project instructions, context files and restarts](sessions-and-context-details.md).

## How it behaves under failure

What follows `--continue` decides which session opens:

| You type | What happens |
| --- | --- |
| `--continue=<title>`, in one word | It is read only when you start the full screen at a terminal without a prompt. A title or id that matches nothing, or a title that matches several sessions, then starts a new session, and one line says so. In a script, or beside a prompt, chat passes over this form and says so on stderr. Use `--continue "<title>"` there. |
| `--continue <word>` that matches one session's title, whole or in part | It reopens that session, runs no turn and says so. If it matches several sessions, chat lists them and exits 1 without starting a turn. It does the same when no title matches but a saved session cannot be read. |
| `--continue <word>` that matches no title | At a terminal it is a prompt: it runs as one turn in the most recently active session. In a script (no terminal, `--json`, or `CI` set) chat exits 1 and runs no turn; use `omega chat --continue -p "<prompt>"` there. A session id is refused in both places: use `--session <id>`. |
| `--continue "<title>" "<prompt>"` | It sends the prompt to the session with that title. When no title or several titles match, it exits 1 and sends nothing, so a prompt never reaches another session. |
| `--continue -- "<prompt>"` or `--continue -p "<prompt>"` | It always sends the prompt to the most recently active session, also from a script. |
| `--continue` twice | It counts as one. In a script the word after the second one is left out, with a line on stderr. |

| What | In detail |
| --- | --- |
| Nothing to continue | (no session in this project has a saved turn): `--continue` prints `no saved sessions in this project yet — starting a new session.` and starts one. When no session has a saved turn but one was given a `/title`, the line reads `no session in this project has a saved turn yet — starting a new session (--continue="<title>" reopens a titled one).` |
| While the full screen opens a saved session, | the input box takes keys already, and a line above it names the session. A message that you send then goes into that session once it is open. When `--continue` finds no such session and a new one starts, the message is not sent: it stands in the box. `--session <id>` with an id that is not there starts a session under that id, and the message goes into it. On Windows the box comes when the session is open. |
| A corrupt session file | is moved aside to `*.corrupt-<time>`, and a corrupt index is rebuilt from the record files. |
| A killed process | loses at most its last moments. Your message and the steps taken are saved while Omega works: open the chat again and type `/continue`, or "go on" with `--no-tui`. |
| A chat that cannot be saved | [goes on and tries again](sessions-and-context-details.md#a-chat-that-cannot-be-saved). |
| `/compact` without `--dry-run` | makes one model call if turns can be folded. If that fails, the transcript stays. |
| `/rewind` more turns than exist | removes all and says how many messages remain. |

<details><summary>Source</summary>

Title matching: `packages/cli/src/chat-command.ts:687-714`. Quarantine and index rebuild: `packages/cli/src/chat/session-store-v2.ts:11-14`. A compaction that is stopped, returns an empty summary or races another change folds nothing: `packages/cli/src/chat/slash-command-composition.ts:2039-2309`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - In the full-screen terminal, `/rewind` alone takes back a file only when it is exactly as Omega's own file tools left it. A file that you or a command changed since stays, and Omega names it. What commands did, such as an install, is not taken back. The longer chat stays among your saved chats.
> - `/rewind 1`, and plain `/rewind` in line mode, removes turns from the conversation, not their effects: add `--files` or `--both` to restore files, or use `/undo`.
> - `/undo` takes back what the file tools changed for your last message, and asks first when that is more than one file. A file that changed since stays as it is unless you say otherwise; then, or with `--force`, a copy goes to `.omega/undo-copies`. What a command did stays. `/redo` brings the changes back.
> - A file restore puts back the whole file, so `/rewind --files` also reverts your own edits in it. The confirmation shows the diff first.
> - Outside git, or in a home folder kept in git, `/rewind` restores at most 5,000 files of 8 MB each, 64 MB together, and fewer in a very large folder. The order of their paths decides which of them fit. An older file that does not fit stays as it is; the answer names up to 20. Folders such as `node_modules`, `dist`, `build` and `vendor` are skipped.
> - Turn numbers restart at 1 in a resumed process; the session id and the restored turn count identify the session.
> - `/undo` and `/redo` cover only edits made in the current process. After `--continue`, `--session` or `/resume`, earlier edits stay on disk and `/undo` says they are not tracked, in the TUI and in `--no-tui` line mode; use `/diff` to see them.
> - With `--no-auto-compact` or a saved `/compact --auto off`, line mode prints no forecast, no 90% prompt and no `autoCompaction` JSON line; run `/compact` yourself.
> - Project instruction files over the caps (8,000 characters each, or 24,000 together, by default) are cut.

## Rules and facts

What you ask Omega to remember is a rule or a fact, and the line under the answer says which. A rule goes along with every message, in every chat or in every chat of one project; a fact while the project has few, later when a message has to do with it. See [Rules and facts](sessions-and-context-details.md#rules-and-facts).

## Project memory blocks

A memory block is a short labelled text the project keeps, such as a goal (`omega memory block create --label goal --content "..." --workspace-id <project> --store .omega/chat-memory.json`). `omega chat` reads the project's blocks when it builds each turn's context, so a block created during a session is used from the next turn.

Each block is cut at its own limit, and the blocks together are capped at 1000 estimated tokens per turn: blocks are taken in store order while they fit, and a block that does not fit is not sent. The blocks reach the model as data, not instructions: under a header that says so, each block's text is one JSON string.

The full-screen chat and line mode (`--no-tui`) both send the blocks.

`/context` lists each block with its size, its estimated tokens and whether it is sent:

```text
    memory blocks    : 1 for project dana · sent to the model each turn (goal, 13/48 chars) · cap 1000 tokens per turn, ~25 used
      workspace/goal v1 13/48 chars · ~25 tokens · sent to the model each turn  ship the demo
```

`--no-memory-blocks`, or `"memoryBlocks": false` in the chat config, sends no block; `/context` then says `not sent to the model`. A project with no block gets no block section, so its model request bytes do not change. To erase a block, run `omega memory block delete --label <label> --workspace-id <project>`.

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
