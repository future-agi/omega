# Project instructions, context files and restarts
<!-- page: type=reference status=ready applies-to=cli,chat -->

This page holds project instruction loading, context file conventions, the context percentage, dropped messages, several chats in one project and restart context behavior for [Sessions and context](sessions-and-context.md).

## Project instructions

In a directory you trusted, the chat reads at launch the instruction files your other tools already use and puts them in the system prompt: `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, `.cursor/rules.md`, `.github/copilot-instructions.md`, `.omega/instructions.md` and `.omega/team-policy.md`. Each file is capped at 8,000 characters and all of them at 24,000 by default; `instructions.maxFileChars` and `instructions.maxTotalChars` in your own config, or in a trusted directory's `.omega/chat.config.json`, change the caps. `/instructions` shows which files were found and included, and `/instructions reload` reads them again after you edit one. A directory that is not trusted, one you marked reduced or one with no decision, keeps them out of the prompt, with their imports and rules, along with the `setup.projectInstructions` note from its `.omega/chat.config.json` ([Directory trust](sandbox-and-safety-trust.md#directory-trust)); so does any directory while the trust log fails verification. The note from your own config is kept, within the caps.

The files load in layers, in this order. First comes `AGENTS.md` in your Omega home (`~/.omega` by default), which the prompt names `~/.omega/AGENTS.md`. Next is the workspace root: `AGENTS.override.md`, or else `AGENTS.md`, then every other file from the list above that exists there. Each folder from the workspace root down to the directory you launched from then adds its own `AGENTS.override.md` or `AGENTS.md`, and `AGENTS.local.md` at the workspace root comes last. Discovery reads nothing above the workspace root, even when the git repository starts higher up.

A line that starts with `@path` in its first column is replaced by that file, resolved from the folder of the file that names it. Imports nest at most four levels, stay inside the workspace, and read only `.md`, `.mdc` and `.txt` files; dotenv files, anything under `.git`, `.omega`, `.ssh` or `secrets`, the home credential stores the file tools deny (such as `~/.aws`), and a file with another hard link are refused, and `/instructions` lists each refusal. An `@` line inside a fenced code block, one that names no file, and one refused for its location or file type stay in the text as written.

Rule files in `.omega/rules/` (`.md`) and `.cursor/rules/` (`.md` and `.mdc`) apply on every turn unless their frontmatter scopes them. A `paths: ["src/**/*.ts"]` list, or a Cursor `globs:` entry, attaches the rule on the turn after a successful `file_read` or `file_write` on a matching file, and the frontmatter itself stays out of the prompt. A Cursor rule with `alwaysApply: true` applies on every turn; one with `alwaysApply: false` and no globs is not attached.

`/init` scans the project's top level and tries to save a summary unless it finds an existing `/init` summary; later sessions with the same project ID and memory store may receive it as context. In a directory that is not trusted, `/instructions --json` lists every repo instruction file that exists, and every rule file in a rules folder it can open inside the workspace, by its name, without opening the file, so an empty or unreadable file is listed too: each entry has `included: false`, `chars: 0`, `omittedReason: "not trusted"` and an empty preview, as does a setup note from the repo's config. A rules folder that resolves outside the workspace is one entry with `omittedReason: "outside the workspace"`. Your own `~/.omega/AGENTS.md` loads as usual. There, `/init` still scans top-level names, skips its instruction-file reads when building a new summary, and reports that instruction files were not read (`withheld` in `/init --json`); existing memory is not purged. [Sandbox and safety](sandbox-and-safety-trust.md#directory-trust) shows that case.

<details><summary>Source</summary>

The file list: `packages/cli/src/instruction-files.ts:32` and `:355`; the limits: `packages/cli/src/chat/project-instructions.ts:24-25`. The layer order: `packages/cli/src/instruction-files.ts:345-362`. Imports and their refusals: `packages/cli/src/instruction-files.ts:243-257` and `:270`. Rule scope: `packages/cli/src/instruction-files.ts:118-150` and `:363-379`. Reduced trust withholds the files: `packages/cli/src/instruction-files.ts:263` and `packages/cli/src/chat/project-instructions.ts:125`. `/init`: `packages/cli/src/chat/project-init-surface.ts:158`.

</details>

## Add files to the context, and teach conventions

`/add` pins a file to every turn and `@path` attaches one to a single message. On the echo backend the reply repeats your message as the model got it, so this transcript shows how a mentioned file arrives. A convention taught with `/learn` in one session is listed by `/learned` in the next:

<!-- verified-by: examples/docs/chat/ch1/context.test.ts -->
```bash
printf '/add README.md\n@README.md what does this say?\n/learn always use pnpm, never npm\n' | omega chat --backend echo --json
printf '/learned\n/memory\n' | omega chat --backend echo --json
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/context.ts timeout=90 -->
```text
$ omega chat --backend echo --json    # first session
> /add README.md
  pinned README.md (editable)
> @README.md what does this say?
  the reply (echo repeats your message as the model got it):
  | Echo: @README.md what does this say?
  |
  | Referenced files:
  | <file path="README.md">
  | # Billing service
  | Issues invoices every Monday.
  |
  | </file>
> /learn always use pnpm, never npm
  learned: always use pnpm, never npm
$ omega chat --backend echo --json    # a new session in the same project
> /learned
  always use pnpm, never npm  (corrected, gate: promote)
> /memory
  1 record (1 convention) · scopes project 1 / session 0 · search yes · ops yes · rollback yes · no secret reads · no model turn · no network
```

The mentioned file arrives in a `<file>` block after your message. The pinned one is not in the echo: it goes ahead of the conversation, in a text that starts `Pinned context:` and holds one `<pinned-file>` block per file. On Chat Completions routes that text opens the first user message, and what chat adds for one turn goes inside your message in a `<system-reminder>` block, because some of these servers refuse a system message after an answer. The learned convention went through the memory gate ("promote") and is stored for the project, not the session, so the second session sees it. The question is not stored: a turn that only asks stays in the session transcript and writes no project note, so the project holds one record, the convention. Memory is scoped to the project and fails closed: one project's memory is not used to answer in another.

With `--json`, `/learned` and `/memory` each print one record on stdout instead of the rendered text. Both carry `protocol` (`omega-chat-memory-transparency/v0`), `command` (`learned` or `memory`), `projectId`, `sessionId`, `agentId`, `modelTurn` (`false`), a `scope` object (`projectId`, `sessionId`, `agentId`, `records`, `isolation: "fail-closed"`), a `source` object and a `safety` object (`writes`, `startsServer`, `readsSecrets`, `liveNetwork`, `modelTurn`, all `false`). The rest differs:

| Command | Extra fields |
| --- | --- |
| `/learned` | `conventions`: one entry per learned convention, with `id`, `convention` (the text), `projectId`, `createdAt`, `provenanceClass` (`corrected` for `/learn`), `via`, `gateDecision` (`promote`), `gateFingerprint` and a `source` object |
| `/memory` | `summary` (the line shown above), `recordCount`, `learnedCount`, `scopes`, `capabilities`, `workflow` and `records`: one entry per record with `id`, `scope`, `kind`, `workspaceId`, `projectId`, `createdAt`, `content`, `tags`, `learned` and `source` |

The word "project" is a display label, not a separate scope. `scopes.visible` is `["workspace", "session"]`, `scopes.labels` maps `workspace` to `project`, and `scopes.counts` is keyed by `workspace` and `session`. The text line's "scopes project 1 / session 0" counts records whose `scope` is `workspace` and `session`. Each `records` entry keeps the store's own scope name, `workspace`, which is also what the recalled-memory block prints (`[workspace]`) and what `omega memory` and the SDK use. The chat memory view shows two scopes, `workspace` (labelled `project`) and `session`; the `omega memory` CLI and the SDK accept the store's six scopes, with no `project` value.

`/context` lists the project's memory blocks after `pinned context`, which counts `/add` files only: `memory blocks    : 1 for project dana · not sent to the model (omega chat pins no blocks)`, then one line per block, such as `workspace/goal v1 13/48 chars  ship the demo`. A project with none reads `memory blocks    : 0 for project dana · create one with omega memory block create`, and a store that cannot list blocks reads `memory blocks    : not readable from this store`. `/context --json` carries the same blocks in `memoryBlocks`, each with `id`, `scope`, `label`, `version`, `chars`, `limit`, `content` and `inPrompt: false`. Blocks of another project are not counted or shown.

<details><summary>Source</summary>

`/add`, `@path` and `/learn` are registry commands ([Slash commands](slash-commands.md)); the `@` prefix is `packages/cli/src/chat/tui/keybindings.ts:76-82`. The memory store path is `packages/cli/src/chat-command.ts:1169-1197`. The `/memory` record states the scope and `"isolation": "fail-closed"` (`omega-chat-memory-transparency/v0`), which `context.test.ts` pins. The `workspace` to `project` label is `MemoryScopeStatus` and `scopeLabel` in `packages/cli/src/chat/memory-transparency-surface.ts:126-132`, `:1013-1017` and `:2032-2035`; the `scope` object is at `:1160-1167`.

</details>

## Read the pressure percentage

Each automatic trigger fires once per crossing. A 90% fold or prompt also uses up the forecast, so pressure that falls back to between 70% and 90% shows no forecast. At 90% or more with too few older turns to fold, chat shows neither and checks again after the next turn.

The percentage in the forecast and fold notices, and the `pct` field of the line-mode JSON record `{"autoCompaction":{"kind":"forecast","pct":89}}`, is tokens used divided by the model's context window, times 100, rounded. It can pass 100. Tokens used is the larger of two counts:

- An estimate of the next request at about four characters per token: the conversation history, the agent instructions and the tool schemas. The full-screen interface also counts pinned files, and after a turn with a single model call it scales the estimate to match the provider's reported tokens.
- The token count the provider reported for the latest model call: input plus output tokens in line mode, input tokens in the full-screen interface.

The estimate leaves out recalled memory, skills and other text the runtime adds to the system prompt. The provider count includes them, but only when the provider reports usage; otherwise the percentage can read low. The window comes from your `models.json`, else from the provider route, else from the model family, else 128,000 tokens; `/model` in line mode and `/context` say which. It is the same for one provider and model however the chat starts: full screen, line mode, `-p` or a resumed session. If the percentage looks low next to the provider's input tokens for one request (a turn with tool calls bills several), run `/compact --dry-run` to see what a fold keeps, then `/compact` to fold before 90%.

## When old messages drop

A long chat can leave old messages out of a request, with or without a fold. With organs on (the default; `--lean` or `--organs lean` turns them off), the context manager limits the history in each request to 60% of what its context window leaves after the instructions, the tool schemas and the files you pinned. Pinned files are not left out this way. This usually starts near 60% on the chat percentage. When the history passes that limit, the request leaves out the oldest messages, so that the rest fits half of it.

After a fold the adopted summary is the oldest message, so it goes first. Its window falls back to 180,000 tokens, not 128,000. They stay in the session history, and chat prints no line for the cut.

In their place the model sees a user message that starts `[EARLIER IN THIS TASK] The oldest part of this conversation was dropped from view to fit the context window.` When that part held tool calls, each call follows with its main argument and outcome. Next comes how many messages were left out and how many were the user's, then the first line of each of the user's messages, up to 160 characters, for at most 20 messages.

For a dropped summary that line is `[Earlier conversation summary — reference only — the latest user message wins]`. Last comes `If you need something from that part that is not shown here, ask the user for it rather than guess.` If the model loses facts from the summary, run `/compact` again; the new fold summarizes the earlier summary with the later turns.

<details><summary>Source</summary>

The percentage: `packages/cli/src/chat/auto-compaction.ts:73-91`, `packages/cli/src/chat-command.ts:3562-3563`, `packages/cli/src/chat/tui/context-ledger.ts:187-189`, `packages/core/src/context-budget.ts:39-52`. Dropped history and its note: `packages/core/src/runtime-context-manager.ts:1006-1053`, `packages/core/src/context-view-window.ts:49-67`, `packages/core/src/context-dropped-digest.ts:25`.

</details>

## Two chats in one project

You can open as many chats in one project as you like, and run `omega chat "<question>"`, `-p`, `--json` or piped input beside them. Nothing is refused. When you open the full-screen chat or line mode (`--no-tui`) and another chat is open there, the new one says so once, at its start:

```text
Another chat is open in this folder. Both can change the same files. To give a chat its own copy, start it with omega chat --worktree <name>.
```

- **The same folder** means this folder, one inside it or one above it, in the same git checkout. When the other chat is in a folder above, the line says `in a folder above this one`. Outside git, the line leaves out the `--worktree` sentence.
- **`--shared`** hides the line, and does nothing else.
- **A script** never sees the line: a question on the command line, `-p`, `--json` and piped input print what they print when they run alone.
- **`omega chat --worktree <name>`** opens the chat in its own git worktree, `.omega/worktrees/<name>`, on its own branch. The first launch makes it, and a later one reopens it, also while another chat uses it. That chat then says that another one is open.

The file tools of the chats on one machine take turns: `edit_file` and `file_write` on one file run one after the other, so an edit from one chat does not undo an edit another chat makes at the same moment. An edit waits up to 40 seconds for the other chat; then it fails and nothing is written. When a chat writes a whole file that something else changed after the chat last read it, the write replaces that version. An open chat then says so under the card and shows the removed lines, and the model gets a warning with those lines.

> [!NOTE]
> The line covers the chats of one Omega home (`OMEGA_HOME`) on one machine, not a chat with another Omega home, of another user or on another computer. The file tools of two Omega homes still take turns; those of two users or two computers do not. A shell command and your editor never wait for a chat.

<details><summary>Source</summary>

The line is `anotherChatNotice` in `packages/cli/src/chat/live-sessions.ts`, and the worktree is `packages/cli/src/chat/chat-worktree.ts`. The file tools take turns in `packages/core/src/file-mutation-queue.ts`, and the warning is `packages/core/src/file-last-seen.ts`.

</details>

## Send a prompt to an open chat

`omega chat send --session <id> "<prompt>"` hands a prompt to a full-screen chat that is open on this machine. `omega sessions message <session-id> --text <message>` sends a message to a chat started with `--session-messaging`. The chat takes either only from a program that can write in its Omega home, which the sandbox keeps the chat's own commands from.

- **Refused, with the reason,** where the chat cannot tell its own commands from you: on a Linux host without user namespaces in a chat started in the folder that holds the Omega home, such as `~`, or in a folder inside that home, and on a Linux host that gives the shell no isolation, where `omega doctor sandbox` says what is missing. The same holds where a link leads to the Omega home and a command could replace it.
- **Not on Windows:** `omega chat send` does not reach an open chat there. The command says so and ends with exit code 1. Start the chat with `--session-messaging` and use `omega sessions message` instead.
- **A command can send prompts to the chat** with `OMEGA_SHELL_CONFINEMENT=off`, or in a chat started with full access in a Linux container. A command of another chat can too, if that chat lets it write in this Omega home.
- **Not covered:** on a Linux host without user namespaces a command can still reach services that run as you, such as Docker, and work it hands them runs outside the sandbox.

<details><summary>Source</summary>

The check is `packages/cli/src/chat/tui/operator-channel.ts`, and the refusal is `packages/cli/src/chat/chat-send-refusal.ts`.

</details>

## What the model sees after a restart

A resumed session is more than its transcript. This example runs a scripted model behind `--backend gateway`, so the requests the chat really sends can be read. In the first process the user states a release rule and the model saves it with the chat's `remember` tool. The second process resumes with `--continue` and asks about it:

<!-- verified-by: examples/docs/chat/ch1/context-across-sessions.test.ts -->
```bash
echo "Releases ship on Fridays after the smoke test. Remember that." | omega chat --backend gateway --json
echo "When do we ship?" | omega chat --backend gateway --json --continue
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/context-across-sessions.ts timeout=90 -->
```text
first process:
  tool remember -> ok
  reply: Noted: releases ship on Fridays.
second process (--continue):
  reply: On Fridays, after the smoke test.
what the model received on the second process's first request:
  system prompt, from AGENTS.md: Use pnpm, never npm.
  user: Releases ship on Fridays after the smoke test. Remember that.
  assistant: Noted: releases ship on Fridays.
  user: When do we ship?
  behind that message, recalled memory: - [mem:<id>] [workspace] recorded-at=<time> Releases ship on Fridays after the smoke test.
```

The second process's first request carried four things: the project's `AGENTS.md` in the system prompt, the restored turns from the first process, the new question, and behind it the remembered fact recalled from project memory with its scope and time. The scripted model is test code, not a product feature: `examples/docs/chat/ch1/scripted-model.ts` starts an OpenAI-compatible endpoint on `127.0.0.1` that answers `Remember that` with a `remember` tool call and `When do we ship` with the sentence above. To run the whole example yourself, from the repository root, with no key and no network beyond loopback:

<!-- verified-by: examples/docs/chat/ch1/context-across-sessions.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/context-across-sessions.ts
```

It sets `OMEGA_MODEL_BASE_URL` to that endpoint, `OMEGA_MODEL` to `local-model` and `OMEGA_MODEL_API_KEY` to `local`, and runs the two `omega chat --backend gateway --json` commands in a temporary project. Run the two commands above by hand only against your own OpenAI-compatible server (set the same three variables); a different model decides for itself whether to call `remember`. To check restart behaviour with no model server, use the echo example in [the previous section](#add-files-to-the-context-and-teach-conventions): a convention taught in one process is listed by `/learned` in the next. With `OMEGA_MODEL_BASE_URL` pointing at a real server, or `--backend <vendor>`, the same requests go to that model.

The chat's automatic memory writes keep one copy of a text per session and scope. When the model's `remember` call stores the sentence you typed in the same turn (the same after trimming), your message is not stored again as a session record. A message or reply whose exact text the session holds in that scope, such as a repeated "Got it, that is saved.", adds no second record.

Other copies of a text are not checked, and while one is live an erase of the other reads `verified: false` ([Memory in agents](../memory/in-agents.md#writeusermessages-writeassistantmessages-and-tags), [Erasure known limits](../memory/erasure-known-limits.md)):

- in line mode, the project note of each turn holds your message (a turn that only asks a question writes none);
- the same text can sit in another session;
- a sentence you repeat in a later turn, after `remember` stored it, is stored as a session record.

<details><summary>Source</summary>

The request bodies are what the chat sent to the endpoint; `context-across-sessions.test.ts` asserts the `## AGENTS.md` block in the first system message and the fact behind the new question. The `remember` tool and the recalled memory block come from the chat's governed memory (`/memory`), and the restored turns from `--continue` (`packages/cli/src/chat-command.ts:601-611`).

</details>
