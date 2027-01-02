# Slash commands
<!-- page: type=reference status=ready applies-to=chat -->

Every command `omega chat` accepts, grouped the way `/help` groups them, with what each one does and whether it sends anything to the model. The tables match the chat's own command registry, and a docs test fails when they drift apart.

## When to use

- **You look for a command by what it does** ([Find a command](#find-a-command)).
- **You script the chat** and need commands that send nothing to the model ([Script the chat](#script-the-chat)).
- **You come from another terminal agent** ([Names from other terminal agents](#names-from-other-terminal-agents)).
- **You want a command of your own for this project** ([Add your own commands](#add-your-own-commands)).

## When not to use

- **You want a walkthrough,** not a reference ([The terminal agent](index.md), [Terminal agent tutorial](../tutorials/terminal-agent.md)).
- **Launch flags,** not in-session commands ([CLI reference](../reference/cli.md)).

## Find a command

- `/help <query>` searches commands by name and purpose. `/help --category <category>` lists one group.
- `/commands --all --json` prints the whole registry as one JSON object. Each row carries the name, aliases, summary, usage, category, turn effect, safety label, examples and safe next steps.
- Typing `/` opens a list of commands above the message box, and `@` a list of workspace files. Each has at most ten lines, fewer in a low window, and moves with the marked line. While nothing is typed yet, a line below the commands says how many more there are. A path wider than the window is cut in the middle and keeps its file name, as in `@tests/…/test_case_12.py`.
- `/diff` shows every changed line in the chat when they fit the terminal. A larger diff opens over the chat: the changed files, the first changed lines of the chosen one, and Enter opens the whole file. Esc goes back.
- The list filters as you type. Commands whose name starts with what you typed come first. When no name does, a command is found by its letters in order from the start of a word, so `/mdl` finds `/model` and `/cr` finds `/code-review`. After those come the commands whose description has a word that starts with it: `/cost` lists `/usage` too. The matched letters are underlined.
- Each line shows a name and what the command does. Among equal matches, the commands you ran most recently come first, and a bare `/` begins with up to three of them. A command that ends, deletes or starts something again, such as `/exit`, does not come first because it was used last.
- ↑ and ↓ move, ⏎ takes the marked line, and Esc closes the list and keeps your text. `❯` marks the line that ⏎ takes. Where nothing is marked, ⏎ sends what you typed. ⇥ puts the marked command into the message box without running it.
- A bare `/` lists every command: the ones you ran last, the everyday ones such as `/model`, `/login`, `/new` and `/help`, then the rest by name, the rare ones at the end. A few commands, such as `/debug`, come up only when you type.
- ⏎ takes the marked command also on a bare `/`: a command with a list or a page of its own, such as `/model`, `/login`, `/resume`, `/mode` or `/theme`, opens it at once. ⏎ fills in the name and waits in four cases:
  - the command needs words first (`/add`), and the line under it says which, or it offers a list of values and has no page of its own (`/effort`);
  - you typed part of the name, and the command asks the AI or starts a workflow (`/review`);
  - you typed part of the name, and the command quits, discards work, stops or restarts a turn, runs a shell command or rewrites memory (`/exit`, `/clear`, `/undo`, `/stop`, `/continue`, `/test`, `/dream` and the like);
  - the line is a bare `/`, and the marked command is a skill, a project command or one of your own.
- In the last three cases, moving to the row with the arrows runs it. A command name typed in full always runs as typed, including the unlisted ones. A row that matched only through its description runs exactly what you typed.
- After a command that takes a value, the menu lists the values. Examples are `/effort`, `/mode`, `/theme`, `/permissions` (`status`, `queue`, `grants`, `rules`, `revoke`), `/motion`, `/vim`, `/access`, `/clear` and `/trust`. `/model` lists the models of your accounts in the order of the list that `/model` alone opens, and says how many more there are than it shows. Typing filters the values the same way (`/model opus`).
- In the full-screen terminal, `/permissions` or `/mode` alone opens the list of what Omega may do without asking. Up and Down move, Enter takes the marked line, Esc goes back.
- In a value list, ⇥ fills in the highlighted value. ⏎ runs it once you have typed part of a value or moved to it. The value in use is marked and says `now`; with nothing typed, ⏎ keeps it and shows the current setting. Digits `1`–`9` pick a row in a short list, but never in a list of model ids, where a digit is part of the id.
- Two cases differ. A value that widens what Omega may do or discards something (`/mode full-access`, `/trust reset`, `/clear context`) is filled in first from part of its name or from its digit, and runs once it is whole. The `/model` list is a suggestion, not the whole set: ⏎ runs the id or shorthand you typed, and ↑ ↓ or ⇥ pick a listed one.
- `/mode full-access --task` turns on full access for the current task, or the next one when none is running, and puts the previous mode back when that task ends. It is refused in plan mode, in a directory you have not trusted, and when managed settings disable full access. A tool the model plans never changes the mode.
- The message box does not move while the list above it grows and shrinks. Behind a command that needs words stand what it does and what to type; behind one that can take some, its form, such as `/review [scope]`. Keys typed faster than the screen redraws act on what you typed, not on the last list drawn: `/mo` then ⇥ completes `/model` even before the list appears.
- In the full-screen terminal, ⌃P opens the same commands in a list of its own that is searched by typing: a command whose name matches comes before one whose summary does, so `perm` finds `/permissions` first.

Each command has one of three effects, shown in the Effect column of the tables below:

| Effect | What happens |
| --- | --- |
| instant | The command runs locally with no model call: it reads or changes local state, or runs a sandboxed command. |
| asks the AI | The command starts one model turn, for example `/retry` or `/review`. |
| runs an AI workflow | The command runs model calls or agents on your behalf, for example `/background` or `/task-tree`. |

Three prefixes start something other than a message to the model:

| You type | What runs |
| --- | --- |
| `/<command>` | A slash command from this page. |
| `!command` | One shell line in the sandbox. `! cd src` alone holds for the next ones, inside the open folder; `! cd` goes back to it. What it printed goes to the model with your next message, with keys masked. What a file with keys or passwords holds, such as `credentials.json`, `id_rsa` or `config/secrets.yml`, stays on your screen, where Omega can tell from the line or its output that it is such a file: the model reads only that you ran the line, and not the line itself where a password can stand in it, as in `echo "db: ..." >> config/secrets.yml`. To look at something without that, use another terminal, or type `/new` before your next message. Omega checks the line as it is written against the denylist and the protected paths first, and lines that it recognises as high-risk ask before they run. |
| `@path` | Your message, with that workspace file attached as context. |

<details><summary>Source</summary>

The effect labels are `packages/cli/src/chat/command-discovery-metadata.ts:50-54`; the categories and their labels are `packages/cli/src/chat/command-discovery-metadata.ts:1-37`. The prefixes are `packages/cli/src/chat/tui/keybindings.ts:91-97` and the help text at `packages/cli/src/chat/help-text.ts:131`. The first commands, their order and the line about each are `SLASH_MENU_TABS`, `SLASH_MENU_FIRST` and `SLASH_MENU_WORDS` (`packages/cli/src/chat/tui/slash-menu-words.ts:16-254`), and the order is `slashMenuOrder` (`packages/cli/src/chat/tui/slash-menu-words.ts:328-334`). The palette's search ranking is `commandSearchTier` (`packages/cli/src/chat/tui/command-search.ts:35-59`), and its height is `paletteRowsIn` (`packages/cli/src/chat/tui/components/CommandPalette.tsx:21-23`). The palette and completion keys are `packages/cli/src/chat/tui/keybindings.ts:30` and `packages/cli/src/chat/tui/keybindings.ts:53`. The registry is `ChatSlashRegistry` (`packages/cli/src/chat-slash-registry.ts:323`), filled by `registerBuiltinSlashCommands` (`packages/cli/src/chat/slash-command-registration.ts:172-179`).
The list's height is `slashMenuRowBudget` (`packages/cli/src/chat/tui/components/SlashMenu.tsx:97-101`) and `slashMenuWindow` (`packages/cli/src/chat/tui/components/SlashMenu.tsx:379-386`); it is drawn by `SlashMenu` (`packages/cli/src/chat/tui/components/SlashMenu.tsx:481-539`), the form of a command with free words by `SlashCommandHint` (`packages/cli/src/chat/tui/components/SlashMenu.tsx:555-568`), and a long path is cut by `truncatePathMiddle` (`packages/cli/src/chat/tui/components/SlashMenu.tsx:396-409`).
Matching and its order are `filterSlashEntries` (`packages/cli/src/chat/tui/components/SlashMenu.tsx:120-217`), and the bare `/` view with its recent commands is `bareSlashEntries` (`packages/cli/src/chat/tui/components/SlashMenu.tsx:231-245`). The letter matcher is `fuzzyMatch` (`packages/cli/src/chat/tui/slash-fuzzy.ts:56-129`), and recent use is `slashRecency` (`packages/cli/src/chat/tui/slash-fuzzy.ts:145-162`), read from the input history. The underline is `packages/cli/src/chat/tui/components/SlashMenu.tsx:460-487`. What ⏎ and ⇥ do in the menu is `resolveSlashMenuEnter` (`packages/cli/src/chat/tui/slash-menu-enter.ts:115-156`); the commands ⏎ only fills in from a partial name are `packages/cli/src/chat/tui/slash-menu-enter.ts:75-79`; in a value list it is `resolveSlashArgEnter` (`packages/cli/src/chat/tui/slash-menu-enter.ts:283-303`). The added value lists are `packages/cli/src/chat/tui/slash-args.ts:121-170`, their filter is `packages/cli/src/chat/tui/slash-args.ts:317-343`, and the `/model` ids are `modelArgChoices` (`packages/cli/src/chat/tui/slash-arg-sources.ts:32-78`). The most rows it takes is `MENU_ROWS` (`packages/cli/src/chat/tui/components/SlashMenu.tsx:83`). The composer reads the menu from the draft at each keystroke (`packages/cli/src/chat/tui/slash-menu-state.ts:53-97`, `packages/cli/src/chat/tui/components/Composer.tsx:1880-1889`) and replays a Tab that arrived inside typed text as the completion key (`packages/cli/src/chat/tui/slash-menu-state.ts:105-113`, `packages/cli/src/chat/tui/components/Composer.tsx:2662-2671`). The tests type into the real chat in a terminal: `packages/cli/src/chat/tui/slash-picker.pty.test.ts`.

</details>

## The commands most sessions use

- **Start and check:** `/help`, `/model`, `/login`, `/init`, `/status`, `/cost`. See [Set up and log in](setup-and-login.md).
- **Sessions and context:** `/resume`, `/rewind`, `/compact`, `/diff`, `/undo`. See [Sessions and context](sessions-and-context.md).
- **Code work:** `/review`, `/security-review`, `/plan`, `/commit`, `/test`.
- **Safety:** `/mode`, `/permissions`, `/approve`, `/sandbox`. See [Approvals and safety](approvals-and-safety.md).
- **A team of agents:** `/agents`, `/delegate`, `/background`, `/tasks`, `/merge-task`, `/task-tree`, `/route`, `/society`. See [Background tasks and task trees](background-tasks.md).
- **Memory:** `/memory`, `/learned`, `/correct`, `/why`.
- **Tools and settings:** `/mcp`, `/tools`, `/skills`, `/theme`, `/notifications`, [`/schedule`](background-tasks.md#scheduled-tasks-run-prompt-text-only). See [MCP servers, plugins and skills](mcp-plugins-and-skills.md) and [Customize the terminal agent](customize.md).

## Script the chat

For wizard answers on stdin, use [Pipe answers to the setup wizard](setup-and-login.md#pipe-answers-to-the-setup-wizard). For JSON inspection in CI, the session below prints one JSON object per command. It checks the model, switches to plan mode (read-only), and reads the sandbox, privacy, route and cost state:

<!-- include: examples/docs/chat/ch2/inspect.session -->
```text
/model
/mode plan
/permissions
/privacy
/route
/cost
```

Pipe it into the chat. The offline `echo` backend needs no key:

<!-- verified-by: examples/docs/chat/ch2/slash-commands.test.ts -->
```bash
omega chat --backend echo --json < examples/docs/chat/ch2/inspect.session
```

The chat prints six JSON receipts, keyed `model`, `mode`, `permissions`, `privacy`, `workflowRoute` and `cost`. A short script beside the session file reads the fields that matter from each one:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/inspect.ts -->
```text
/model       model echo, backend echo
/mode plan   mode plan: plan (read-only) — propose only; no edits or commands run
/permissions sandbox enabled true, file tools enforced
/privacy     telemetry false, phone home false
/route       route auto
/cost        0 input tokens, 0 output tokens
```

## Every command

The tables list 165 commands in nine groups and use the registry's summaries. In a default chat session, `/help --json` reports `home.inventory.total: 174`, and each registered saved workflow adds one to that total. Some commands run when typed but are not listed:

- The names below come from other terminal agents and do nothing in Omega's line mode, so no menu, palette, completion or `/help all` offers them. Typed, each prints one line that names what to use instead, for example `/yolo → /mode full-access lets Omega act without asking; or start it with omega chat --yolo`, and changes nothing. With `--json`, each prints a receipt with `status: "guidance-only"`.
  - Providers and your account: `/setup-vertex`, `/setup-bedrock`, `/claude-api`, `/usage-credits`, `/upgrade`, `/passes`, `/stickers`, `/privacy-settings`, `/profile`
  - The browser: `/chrome`
  - Sessions in other apps: `/desktop`, `/teleport`, `/remote-control`, `/mobile`, `/remote`, `/unarchive`
  - Display, keys and input: `/keybindings`, `/color`, `/focus`, `/scroll-speed`, `/tui`, `/image`
  - Settings: `/experimental`, `/enable`, `/disable`, `/fewer-permission-prompts`, `/yolo`, `/heapdump`
  - Guides: `/powerup`, `/team-onboarding`
- `/release`, `/release-notes`, `/dogfood`, `/readiness`, `/progress`, `/blockers`, `/todos`, `/components`, `/framework` and `/platforms` are for the people who ship Omega: they check a release and change nothing in your project. Typed, each one and each of its aliases runs, in both terminals and during a turn. They are offered only when `OMEGA_MAINTAINER=1` is set:
  - Without it, no view you read names them. These leave them out: the menus, ⌃P, Tab completion, `/help all`, `/home`, `/now`, `/now --debug`, the command cards, the footer after a turn and the startup screen's command list. So do the `release` line of `/mcp list`, the `verify` line of `/diff`, `coverage.next` of a filtered `/commands --json`, and the steps and next steps of `/setup`, `/actions`, `/context`, `/handoff`, `/recap`, `/workflow` and `/verify`.
  - Where the next step would be one of them, two views point at an offered command instead: once setup is done, `/setup` points at `/workflow m1`, and once context is pinned as well, `/now --debug` points at `/actions`.
  - The guide (`/help guide`, `/help cheatsheet`, `/cheatsheet`, `/quickstart --full`) drops its "PM order" and "Owner commands" lines, its release sections and its pointer to release proof. The operators' runbook `/help release`, and `/help /release`, say how to read them.
  - Views that still name one without the variable: none, apart from what you ask for by name: a maintainer command you run prints its own output, and `/help /release` names the command you asked about. In full-screen, /evidence opens the same page.
  - `--json` output still names them, the same with and without the variable: for example the home record of `/help --json`, `/help release --json`, `/quickstart --json`, `/help guide --json` and the `--json` of each view above. Only the command listings (the rows and `coverage.next` of `/commands --json` and the other filtered listings) and `/help /release --json` follow the variable.
- `/agent <name>` records which agent you prefer and hands no message to it. The main agent still answers, told to stay within that agent's scope; see [Background tasks and task trees](background-tasks.md#smallest-working-example).
- A chat attached to a managed workspace also lists that workspace's connector and webhook commands.
- In line mode, `/login` prints the `omega login` and `omega auth login` commands to run in a shell, and changes no credential. With `--json` it lists them by what they do: `oauth` and `reuse` hold the ChatGPT login. The Anthropic Console sign-in for an API key is `anthropicConsoleKey`, and the check for Claude Code, which runs a Claude subscription, is `claudeCodeRouteCheck`. The full-screen `/login` opens a sign-in menu itself; see [Set up and log in](setup-and-login.md).
- `/platforms --parity` compares the chat with Claude Code's command list. It counts a command as covered only when the Omega command it maps to runs here; a command that prints guidance only, or that the chat answers as not available in this release, counts as missing. A command Omega does another way is counted on its own, as an equivalent, not as covered. There are two: `/background`, served by Omega's `/background [researcher|coder] <task>`, which runs a bounded local background lane, and `/deep-research`, served by `/deep-research <question>`, which runs a local researcher lane and writes its brief to `research/`.
- Line mode has no vim editing. There, `/vim` and `/keymap` only show the vim-keys preference, which comes from `terminalPreferences` in the chat config ([Customize](customize.md#options)). `/vim on`, `/keymap vim`, `/config vim=on` and `/config keymap=vim`, and every other value, are refused with the error `full-screen-terminal-only` and change nothing. The error names what does set vim keys: `/vim on|off` or `/keymap vim|default` in the full-screen terminal, and `terminalPreferences.vimMode` or `terminalPreferences.keymap` in the config.

In the full-screen terminal, `/keybindings` runs `/keys`, which shows your keys. Enter on `/profile` prints its one line like the other unlisted names, although the menu highlights the listed command it begins, `/profiles`; ⇥ fills that listed command in.

### Core

**Check-call cost:** The skeptic asks a model to review completion claims about executed work; it does not guarantee correctness. Local interactive chat with `flagship` organs (TTY, without `--json`) sends an answer to its skeptic when your message asks for it ("double-check it") and in the rounds of `/goal run`, for one model call each. Repairs and continuations can add checks. `--lean` removes the organs, skeptic calls and skeptic-triggered repairs; with a streaming provider and no other output check, it can show reply text as it arrives. Separate full-screen completion checks can still run and can add model calls. See [Answer display and check calls](index.md#answer-display-and-check-calls) for answer display and [check eligibility](approvals-and-safety.md#checking-work-before-it-finishes).

| Command | Aliases | What it does | Effect |
| --- | --- | --- | --- |
| `/home` | `/dashboard`, `/menu` | where things stand — model, cost, running work | instant |
| `/now` | `/today`, `/next-step`, `/cockpit` | the model, the next step and the running work — `/now --debug` for the full state | instant |
| `/help` | `/commands`, `/?` | show this command palette | instant |
| `/quickstart` | `/cheatsheet`, `/start-here`, `/start` | show the first-run terminal quickstart cheatsheet | instant |
| `/init` |  | scan the project + seed project memory of its structure | instant |
| `/status` |  | model, level, folder, cost and running work of this chat | instant |
| `/activity` | `/loading`, `/working` | show loading states, active-turn queue behavior, and interrupt commands | instant |
| `/queue` | `/queued`, `/turn-queue` | show active-turn queued commands and next-turn input (/stop or Esc returns queued items to the composer draft) | instant |
| `/actions` | `/shortcuts`, `/after-turn` | show after-turn copy, review, verify, and handoff shortcuts | instant |
| `/usage` | `/stats` | token, cost, turn, context, account limits, and background-task usage | instant |
| `/limits` |  | account usage windows, credits, and live rate limits | instant |
| `/tokens` |  | token/cost usage alias with context and task counts | instant |
| `/paste` |  | paste clipboard contents into the next prompt | instant |
| `/eval` |  | score the last reply against a deterministic judge — `/eval <contains\|exact\|regex> <text>` | instant |
| `/forge` |  | show runtime tool-forge status + how to enable it (`--forge-tools`) | instant |
| `/tour` |  | take a 2-minute guided tour of what omega can do — `/tour [step]` | instant |
| `/getstarted` | `/get-started` | interactive first-run wizard — pick a model, index the project, see connectors | instant |
| `/browser` |  | show the governed browser tools the agent can drive (Chromium — `/browser` says headless or visible) | instant |
| `/schedule` | `/schedules` | run a prompt later, on a repeat, or as a reminder — `/schedule in 5m <prompt> · every 1h <prompt> · at <iso> <prompt> · list · cancel <id>` | instant |
| `/changelog` | `/whatsnew` | what changed in this build — `/changelog [all\|<version>]` | instant |
| `/privacy` |  | what Omega stores on this machine and where; toggle opt-in diagnostics (`/privacy diagnostics on`) | instant |
| `/profiles` |  | named tenants — separate credentials, budget, memory (one local user; not a security boundary); `/profiles [new\|use\|budget\|connection\|export]` | instant |
| `/offload` | `/cloud` | queue a task to run without a terminal; this version has no runner, so it stays queued — `/offload <task> \| confirm \| list \| review [id]` | instant |
| `/cloud` |  | queue a task for an E2B or Daytona sandbox; this version has no runner, so it stays queued — `/cloud <task>` | instant |
| `/model` | `/backend` | choose which AI model to use (also `/backend`) — `/model <name>` | instant |
| `/models` |  | show model/provider and how to switch | instant |
| `/cost` |  | session token + USD total | instant |
| `/budget` |  | the cost limit of this chat: /budget shows it, /budget 10 sets it to $10 | instant |
| `/checkpoint-fresh` | `/continue-fresh`, `/fresh-start` | checkpoint this task and continue in a fresh session from a compact brief | instant |
| `/stop` | `/cancel` | stop the active turn or session cleanly; queued messages are returned to the composer draft and transcript stays preserved | instant |
| `/exit` | `/quit`, `:q` | end the session (or Ctrl-D / EOF) | instant |
| `/add-dir --write` | `/add-repo`, `/repo-add` | grant an extra repository write root for this session — `/add-dir --write <path>` | instant |

### Sessions

| Command | Aliases | What it does | Effect |
| --- | --- | --- | --- |
| `/sessions` |  | list this project's resumable sessions (newest first) — `/sessions live` lists the chats running on this machine | instant |
| `/share` |  | share this chat as a read-only, redacted local page and link — `/share` · `/share list` · `/share revoke <id>` | instant |
| `/history` | `/transcript`, `/search`, `/find` | search or inspect the current transcript — `/history [query]` · `--all <query>` searches every saved session | instant |
| `/last` | `/last-reply`, `/response`, `/answer` | show the latest assistant response | instant |
| `/new` | `/reset` | start a fresh chat (memory stays) | instant |
| `/rewind` | `/checkpoint` | remove recent conversation turns (files untouched) — /rewind [turns] [--conversation\|--files\|--both] [--include-unscoped] [--dry-run]; file restores ask first, /redo re-applies | instant |
| `/retry` | `/again`, `/rerun`, `/regenerate` | rerun the latest user request as a new model turn | asks the AI |
| `/clear` | `/cls` | clear chat context; use `/cls` or `/clear screen` for screen-only clearing | instant |
| `/restart` |  | start Omega again on this chat, on the new version when one is installed | instant |
| `/handoff` | `/handover` | package this session for another person or later pickup | instant |
| `/recap` | `/summary` | recap what happened this session | instant |
| `/export` |  | save this chat as a file — `/export [file]` | instant |
| `/state` |  | show or copy project chat state — `/state [move]` | instant |
| `/fork` |  | go on in a chat of its own, with what was said so far — `/fork [name] [turn]` | instant |
| `/archive` |  | archive/checkpoint this session transcript | instant |
| `/delete` |  | clear this session transcript — requires `/delete confirm` | instant |
| `/resume` | `/continue` | load another session transcript into this chat — `/resume <n\|session-id>` · `omega chat --continue` reopens the last | instant |
| `/title` | `/rename` | set or show the session title — `/title <title\|clear>` | instant |

### Context and Files

| Command | Aliases | What it does | Effect |
| --- | --- | --- | --- |
| `/context` |  | `what's in the chat context now, and how to adjust it` | instant |
| `/copy-context` |  | copy the current chat context to paste elsewhere | instant |
| `/add` |  | share a file or folder with the chat — `/add <path...>` | instant |
| `/mention` |  | pin a workspace file/dir as read-only context — `/mention <path...>` | instant |
| `/read-only` | `/readonly` | pin file/dir as read-only context — `/read-only <path...>` | instant |
| `/drop` |  | remove pinned context — `/drop <path\|all>` | instant |
| `/map` |  | show workspace file map | instant |
| `/map-refresh` |  | refresh and show workspace file map | instant |
| `/load` |  | load a workspace file as the next prompt — `/load <path>` | asks the AI |
| `/save` |  | save latest assistant reply — `/save <path>` | instant |
| `/ls` |  | list files through the chat sandbox — `/ls [path]` | instant |
| `/cd` |  | move this chat to another folder — `/cd <dir>`; asks for trust there and keeps the history | instant |
| `/import` |  | import a file, or copy settings from another AI CLI - `/import <path\|status>` | asks the AI |
| `/compact` | `/compress` | fold older turns into a summary — `/compact [instructions]` | runs an AI workflow |

### Workflow and Code

| Command | Aliases | What it does | Effect |
| --- | --- | --- | --- |
| `/run` |  | run a governed shell command — `/run <command>` | instant |
| `/test` |  | run tests; asks first where the sandbox cannot isolate the shell — `/test [command]` | instant |
| `/lint` |  | run lint; asks first where the sandbox cannot isolate the shell — `/lint [command]` | instant |
| `/git` |  | run a governed git command — `/git <args>` | instant |
| `/commit` |  | ask agent to prepare a governed git commit — `/commit [message]` | asks the AI |
| `/diff` |  | show recent agent edits from this session | instant |
| `/run-summary` |  | review this run's edits, commits, background tasks, and extra files — `/run-summary [--export <path>]` | instant |
| `/branch` |  | ask the agent to create/switch a governed git branch — `/branch <name>` (to branch this conversation, use /fork) | asks the AI |
| `/workflows` |  | list saved workflows and their last runs; `/workflows help` to save or fix one | instant |
| `/simplify` |  | simplify code with a governed cleanup workflow — `/simplify [target]` | asks the AI |
| `/verify` |  | build a command-only verification plan - `/verify [target]` | instant |
| `/copy` |  | copy the latest assistant reply — `/copy <n>` picks an earlier one (TUI: pager entry n); `/copy code [n]` copies one code block | instant |
| `/review` |  | code-review a diff — `/review [--uncommitted\|--staged\|--base [ref]\|--commit <ref>\|scope]` | asks the AI |
| `/code-review` |  | code-review a diff — `/code-review [--uncommitted\|--staged\|--base [ref]\|--commit <ref>\|scope]` | asks the AI |
| `/pr-comments` | `/pr_comments`, `/review-comments` | show PR review-comment inspection commands — `/pr-comments [pr]` | instant |
| `/pr` |  | push the current branch and open a draft pull request | instant |
| `/security-review` |  | security-review a diff — `/security-review [--uncommitted\|--staged\|--base\|--commit <ref>\|scope]` | asks the AI |
| `/ask` |  | ask/read-only mode prompt — `/ask <question>` | asks the AI |
| `/code` |  | implementation mode prompt — `/code <task>` | asks the AI |
| `/architect` |  | architecture/planning prompt — `/architect <problem>` | asks the AI |
| `/route` | `/routing`, `/workflow-mode`, `/society-mode` | choose how the next task runs — quick answer or a team of agents | instant |
| `/workflow` | `/recipe`, `/first-task`, `/acceptance` | show repeatable terminal workflow recipes — `/workflow [context-diff\|m1\|list]` | instant |
| `/undo` |  | undo the file changes from the last reply | instant |
| `/redo` |  | re-apply the most recently undone edit | instant |
| `/plan` |  | dependency-aware, reviewable plan — `/plan <goal> [--draft]`; runs independent waves with gates; `/plan resume` · `/plan retry [step]` · `/plan show` | runs an AI workflow |

Run `/workflows` to see `Saved workflows:` or `/workflows help` for how to save, run and fix one. See [Find and run a saved workflow](background-tasks.md#find-and-run-a-saved-workflow) for inventory rows and recovery, or [Save and fix a workflow](background-tasks.md#save-and-fix-a-workflow) for the help text. `/workflows --json` prints the full guide receipt and, when workflows are registered, `workflows.savedWorkflows` with `command`, `workflowId`, `scope` and `summary`. Listing workflows does not run them.

### Agents and Background

Run `/tasks` for lane IDs and `/task <id>` for one lane’s result. See [Background tasks and task trees](background-tasks.md#run-work-in-the-background) for tool denials, delivered follow-up counts, and workflow results without an artifact, and [Decide a saved workflow approval](background-tasks.md#decide-a-saved-workflow-approval-from-tasks) for `/workflow-approve <task-id> [--reject --reason <why>]`. If `/continue-task <id> <message>` reports `worktree_released`, see [coder worktree release](background-tasks.md#coder-lanes-get-their-own-git-worktree) for how to start a fresh lane; for a script lane (`script_lane`), [resume its run](orchestration-script-run-checks.md#resume-a-failed-or-paused-orchestration-script) instead. For a completed saved-workflow lane, `/tasks` shows `artifact: none` (nothing to merge); `/scripts inspect last` opens the newest run ([Progress and `/scripts`](orchestration-script-runs.md#progress-and-scripts)).

| Command | Aliases | What it does | Effect |
| --- | --- | --- | --- |
| `/agents` |  | see the agents working for you and what each can do | instant |
| `/society` |  | inspect or propose a team of agents — form does not launch; live toggle is `/society-mode` | instant |
| `/tasks` | `/bashes` | list background tasks and their latest results | instant |
| `/task-tree` | `/tree` | run or inspect a long task as a plan a team of agents works through | runs an AI workflow |
| `/resume-task` |  | resume a stalled background task — `/resume-task <id>` | runs an AI workflow |
| `/continue-task` |  | send a follow-up to a background task — `/continue-task <id> <message>` | runs an AI workflow |
| `/workflow-approve` |  | approve or reject a saved workflow waiting in the background — `/workflow-approve <task-id>` | runs an AI workflow |
| `/cancel-task` | `/stop-task` | cancel a background task — `/cancel-task <id>` | instant |
| `/task` |  | show one background task's result or its conversation — `/task <id> [--transcript]` | instant |
| `/merge-task` |  | bring a background task's result into this chat — `/merge-task <id>` | runs an AI workflow |
| `/scripts` |  | code scripts: on, list, inspect or cancel runs — `/scripts [on\|list\|inspect <runId\|row number\|last>\|cancel <runId>]` | instant |
| `/ps` |  | process view of active chat/background work | instant |
| `/background` | `/bg` | start an agent working in the background — `/background [researcher\|coder] <task>` | runs an AI workflow |
| `/deep-research` |  | start a cited research brief in the background — `/deep-research <question>` | runs an AI workflow |
| `/agent` |  | choose which agent handles your prompts — `/agent [main\|researcher\|coder]` | instant |
| `/build` |  | draft an agent from a brief, review the files and confirm before writing — `/build <what the agent should do>` | instant |
| `/delegate` |  | hand a task to a focused sub-agent — `/delegate <researcher\|coder> <task>` | runs an AI workflow |
| `/claims` |  | show which files and resources the active tasks have claimed | instant |

### Memory and Attribution

| Command | Aliases | What it does | Effect |
| --- | --- | --- | --- |
| `/memory` | `/memories`, `/learned`, `/audit`, `/rollback`, `/remember`, `/recall`, `/forget` | what Omega remembers in this project — search and audit (scoped, fail-closed) | instant |
| `/learned` |  | saved project conventions, with provenance | instant |
| `/correct` | `/learn` | submit a convention to the model | asks the AI |
| `/audit` |  | provenance + op-history for a record id (`/audit <id>`) | instant |
| `/rollback` |  | preview or retract a stored convention — `/rollback <id> --dry-run` | instant |
| `/why` | `/blame` | causal attribution for the last turn + advisory rollback proposal | instant |

### Capabilities and MCP

| Command | Aliases | What it does | Effect |
| --- | --- | --- | --- |
| `/health` | `/reliability` | full chat health report: session, cost, tools, memory, tasks, realtime | instant |
| `/doctor` |  | health check for provider, config, MCP, sandbox, memory, and tasks | instant |
| `/debug` |  | structured chat runtime snapshot for debugging | instant |
| `/tools` |  | what I can do — governed tools + risk (built-in + MCP) | instant |
| `/capabilities` | `/capability` | one governed inventory for tools, MCP, apps, plugins, and skills | instant |
| `/autonomy` |  | autonomous components and safety rails wired into this chat | instant |
| `/realtime` |  | live session events — list, replay, stats; network only with explicit `--live` or `--probe` | instant |
| `/apps` |  | apps and integrations visible to this chat | instant |
| `/plugins` | `/plugin`, `/reload-plugins` | installed plugins and extensions | instant |
| `/hooks` |  | active safety and runtime hooks | instant |
| `/ide` |  | editor/IDE bridge status | instant |
| `/skills` | `/reload-skills` | inspect skills, tools, sources, and load status | instant |
| `/mcp` |  | MCP servers, bridged tools, and safe control guidance | instant |
| `/resources` |  | MCP resources available (no servers contacted) | instant |
| `/prompts` |  | MCP prompt templates available (no servers contacted) | instant |

### Setup and Safety

| Command | Aliases | What it does | Effect |
| --- | --- | --- | --- |
| `/config` |  | show effective non-secret chat config | instant |
| `/settings` |  | show effective settings (alias of `/config`) | instant |
| `/language` | `/lang`, `/locale` | choose the chat language — `/language auto\|en\|es\|fr\|de\|pt-BR\|ja\|zh-CN` | instant |
| `/debug-config` |  | structured config/debug settings snapshot | instant |
| `/permissions` | `/allowed-tools` | what Omega may do without asking — sandbox, approvals, and granted tools | instant |
| `/setup` | `/onboarding`, `/onboard` | first-run setup — check progress, verify, and finish onboarding | instant |
| `/terminal-setup` | `/shell-setup` | terminal integration status and setup commands | instant |
| `/connect` | `/connections`, `/messaging` | connect apps and tools — see what's linked and how to add more | instant |
| `/channels` | `/channel`, `/messaging-status`, `/remotes` | ways to hand work off — terminal and manual channels | instant |
| `/notifications` | `/notify-status`, `/presence` | notification and presence status for terminal, tasks, and messaging | instant |
| `/login` | `/signin`, `/auth` | how to connect a provider — prints the omega login commands (the full-screen terminal opens the sign-in menu) | instant |
| `/accounts` | `/pool` | list or manage pooled provider accounts | instant |
| `/instructions` | `/project-instructions`, `/rules` | show or reload project instruction sources — `/instructions [reload]` | instant |
| `/sandbox-add-read-dir` | `/add-dir` | record an extra read directory request — `/sandbox-add-read-dir <path>` | instant |
| `/approve` |  | approve a shell command prefix for this session — `/approve <command>` | instant |
| `/logout` | `/signout` | how to log out of connected providers | instant |
| `/trust` |  | trust this folder so Omega reads its AGENTS.md — `/trust reset` forgets a saved trust | instant |

With `/language auto` the screen copy follows the operating-system locale; it does not tell the model to answer in that language. The model receives a reply-language instruction only after you choose a language with `/language`, `/config locale=...`, or `OMEGA_LOCALE`; `LANG` and `LC_ALL` alone never change it.

### Operator Controls

| Command | Aliases | What it does | Effect |
| --- | --- | --- | --- |
| `/feedback` |  | record operator feedback for this session — `/feedback <note>` | instant |
| `/bug` | `/report-bug` | record a local bug report — `/bug <summary>` | instant |
| `/raw` |  | toggle raw text formatting (not answer-check timing) — `/raw [on\|off]` | instant |
| `/verbose` | `/details` | toggle expanded tool/detail rendering - `/verbose [on\|off]` | instant |
| `/fast` |  | standard or fast answers, for every model - `/fast [on\|off\|status]` | instant |
| `/effort` |  | show or set reasoning effort for this model - `/effort [low\|medium\|high\|xhigh\|max]` | instant |
| `/personality` |  | set response personality — `/personality <style\|default>` | instant |
| `/output-style` | `/style` | set response output style — `/output-style <style\|default>` | instant |
| `/goal` |  | set or show active session goal — `/goal <goal\|clear>` | instant |
| `/side` |  | add side-channel instruction carried into future turns — `/side <note>` | instant |
| `/btw` |  | ask a quick side question; the answer is not added to the conversation — `/btw <question>` | asks the AI |
| `/mode` | `/permission-mode` | what Omega can do without asking — `/mode [default\|auto-edit\|plan\|full-access]` | instant |
| `/features` | `/feature` | list or toggle Omega features — `/features [list\|show\|set\|reset]` | instant |
| `/theme` |  | set terminal theme mode — `/theme auto\|plain\|color` | instant |
| `/sandbox` |  | active workspace sandbox status — `/sandbox [status\|on\|off]` | instant |
| `/permission-profile` | `/perm-profile` | list, inspect, or switch reusable permission profiles — `/permission-profile [list\|show <name>\|use <name>]` | instant |
| `/statusline` |  | toggle compact statusline metadata — `/statusline [on\|off]` | instant |
| `/keymap` |  | show the keymap preference — line mode has no vim editing; `/keymap vim\|default` works in the full-screen terminal | instant |
| `/vim` |  | show the vim-keys preference — line mode has no vim editing; `/vim on\|off` works in the full-screen terminal | instant |
| `/voice` |  | set up voice prompt input — terminal system dictation; web microphone button with `OMEGA_SPEECH_BASE_URL` | instant |

<details><summary>Source</summary>

The tables are what `/commands --all --json` prints. The guidance-only commands are the entries of `EXTERNAL_PLATFORM_COMMANDS` (`packages/cli/src/chat/external-platform-surface.ts:656-1230`) that are not marked inventory-only; they are registered at `packages/cli/src/chat/external-platform-surface.ts:1433-1520`, hidden from the registry's palette and completion at `packages/cli/src/chat/external-platform-surface.ts:1862-1865`, and each prints its one line from `CHAT_RETIRED_COMMANDS` (`packages/cli/src/chat/command-retirement.ts:20-51`) or, with `--json`, the receipt built at `packages/cli/src/chat/external-platform-surface.ts:2113-2167`, with `status: "guidance-only"` and no writes. The maintainer commands are `CHAT_MAINTAINER_COMMANDS` (`packages/cli/src/chat/command-retirement.ts:70-81`), listed only when `OMEGA_MAINTAINER` is `1` (`packages/cli/src/chat/command-retirement.ts:84-86`, `packages/cli/src/chat/command-palette.ts:3349-3355`, `packages/cli/src/chat/slash-command-runtime.ts:365-370`). A view you read leaves them out through `isMaintainerCommandHidden` and `offeredCommandLine` (`packages/cli/src/chat/command-retirement.ts:104-142`), which the `--json` receipts skip. In the full-screen terminal, `/keybindings` is an alias of `/keys` (`packages/cli/src/chat/tui/slash.ts:172`). `/agent` only records the preference (`packages/cli/src/chat/agent-control-surface.ts:35-87`), which becomes a line in front of each message (`packages/cli/src/chat/operator-state.ts:348-350`). Line-mode `/login` prints the receipt built at `packages/cli/src/chat/auth-surface.ts:162-209`, with `chatMutatesCredentials: false`; the full-screen terminal opens its sign-in menu instead (`packages/cli/src/chat/tui/slash.ts:1023-1034`).

</details>

## Commands the full-screen terminal adds

The full-screen terminal (`omega chat` in a terminal, or `omega chat --tui`) handles the commands below itself, then passes every other slash command to the table above. The Line mode column says whether line mode (`--json`, `--no-tui` or a pipe) has a command of the same name, has the name as an alias of another command, or does not have it. `/focus` also needs the message box at the bottom (`/message-box`); line mode answers it with the one-line pointer described [above](#every-command).

| Command | Aliases | What it does in the full-screen terminal | Line mode |
| --- | --- | --- | --- |
| `/help` | `/?`, `/commands` | see what you can do here | same name |
| `/new` |  | start a fresh chat | same name |
| `/model` | `/models` | choose which AI model to use (also `/backend`) — `/model add` · `edit` · `import` · `remove` change `~/.omega/models.json` | same name |
| `/provider` | `/providers` | add or list model providers — `/provider add` (OpenAI-compatible URL) · `list` · `discover` · `remove` | TUI only |
| `/features` | `/feature` | list or toggle Omega features live — `/features [list\|show\|set\|reset]` | same name |
| `/onboard` | `/getstarted`, `/get-started` | set up Omega — connect a model and pick your defaults (also `/getstarted`) | alias |
| `/clear` | `/cls` | clear the view; the conversation continues — `/clear context` starts a fresh one | same name |
| `/verbose` | `/details`, `/verbosity` | show more or less detail in replies (also `/details`) | same name |
| `/steps` |  | see all steps of this chat and what they printed | TUI only |
| `/focus` |  | keep the latest answer, failures, and edited files in view — `/focus on\|off\|status` | TUI only |
| `/message-box` |  | keep the message box at the bottom while the chat scrolls, or let the terminal scroll — `on\|off` | TUI only |
| `/scroll-speed` |  | how far the chat moves for a step of the wheel — 1 to 10 rows | TUI only |
| `/mouse` |  | toggle mouse capture (off lets your terminal select & copy natively) | TUI only |
| `/editor` |  | choose where your code opens when you click on a file | TUI only |
| `/resume` |  | pick up a past conversation | same name |
| `/continue` |  | resume cancelled work, or pick a past conversation | alias |
| `/sessions` |  | browse and resume past conversations — `/sessions live` lists the chats running on this machine | same name |
| `/manage` |  | browse agents, skills, memory, schedules and sessions in one manager | TUI only |
| `/stop` | `/cancel` | stop the current response | same name |
| `/theme` |  | switch theme — `future-agi · midnight-obsidian · tokyo-night · catppuccin-mocha · nord-frost · solarized-light · paper-light · color · dark · auto · terminal · light · plain · forge · nebula · matrix · ice` | same name |
| `/skin` |  | branding skin — `/skin default\|mono\|neon\|paper` | TUI only |
| `/indicator` | `/spinner` | busy-spinner style — `/indicator star\|braille\|line\|arc\|circle\|bounce\|dots\|pulse` | TUI only |
| `/motion` | `/animation` | animation motion — `full · reduced · off` (calmer / still) | TUI only |
| `/keys` | `/keybindings` | show the keys most people need; `/keys all` shows every one (also `/keymap`) | TUI only |
| `/vim` |  | vim editing mode in the composer — `/vim on · off · status` (bare toggles) | same name |
| `/ime` | `/hardware-cursor` | keep IME candidates at the input caret — `/ime on · off · status` | TUI only |
| `/access` | `/accessibility` | accessibility profile — calm & quiet: no motion, plain high-contrast, quiet notifications — `/access on\|off` | TUI only |
| `/keymap` |  | rebind keys — `/keymap list · set <action> <key> · reset [action]`; `/keymap vim\|default` turns vim keys on or off | same name |
| `/workflow` | `/workflow-mode`, `/route`, `/routing` | choose how tasks run — quick answer or a team of agents | same name |
| `/society-mode` | `/societymode`, `/society_mode` | have a team of agents work on each reply — on, off, or auto | alias |
| `/talk` | `/address` | talk to one agent on the team — `/talk researcher` | TUI only |
| `/team` |  | see your helpers: who does what, and what they say | TUI only |
| `/swarm` | `/swarms` | speak to the swarms that work, add agents or start another one | TUI only |
| `/processes` | `/ps` | show and manage running work (also `/ps`) | TUI only |
| `/memory` | `/memories` | project memory — facts, conventions, session notes — `/memory search <q>` | same name |
| `/recall` |  | list project memory, or `/recall <query>` to search | alias |
| `/remember` |  | save a fact about you — `/remember <fact>` (confirmed by read-back) | alias |
| `/forget` |  | erase a remembered fact — `/forget <what>` (with deletion proof) | alias |
| `/dream` |  | run or preview a 4-phase memory sleep consolidation cycle (`/dream [--dry-run\|status\|history\|rollback <id>]`) | same name |
| `/evolve` |  | run or preview a governed self-improvement & living reconciliation cycle (`/evolve [--dry-run\|--apply\|status]`) | same name |
| `/trajectdb` | `/traces` | inspect recorded trajectories, search past runs, and toggle TrajectDB recall (`/trajectdb [status\|recent\|search\|inspect\|connect\|recall]`) | same name |
| `/skills` | `/forged` | inspect stored custom tools and loaded skill entries | same name |
| `/society-config` | `/societyconfig`, `/society-settings` | set how many agents the team can use and how deeply it splits work | TUI only |
| `/overview` | `/glance` | session at a glance — model · memory · skills · tasks (also `/glance`) | TUI only |
| `/schedule` | `/schedules` | run a prompt later or on a schedule — `in 5m <p> \| every 1h <p> \| at <iso> <p> \| list \| cancel <id>` | same name |
| `/import` |  | bring another AI CLI in — `/import agents` scans Claude Code/Desktop, Codex, Gemini, Cursor, VS Code, Windsurf, OpenCode for MCP + instructions; `/import <tool>` for chats/world import; `/import <path>` or status runs the line-mode `/import` | same name |
| `/diff` |  | see what files were changed — `/diff` · `/diff --staged` · `/diff --base [ref]` | same name |
| `/undo` |  | undo the file changes from the last reply | same name |
| `/redo` |  | re-apply the last undone file changes | same name |
| `/mode` | `/permission-mode` | what Omega can do without asking — `default \| auto-edit \| plan \| full-access` | same name |
| `/browser` |  | browser autonomy — `auto` (default) \| `approve` (ask per action) \| `status` | same name |
| `/login` | `/signin` | connect Future AGI Gateway or an AI provider — sign in or paste a key (also `/signin`) | same name |
| `/logout` | `/signout` | sign out and delete stored provider or Gateway keys — asks to confirm (also `/signout`) | same name |
| `/credits` | `/billing` | show live Future AGI Gateway credit balance, session spend, and top-up URL (also `/billing`) | TUI only |
| `/subscribe` |  | view Future AGI Pricing V2 plans (Developer $0 · Team $29/mo ($312/yr) · Business $150/mo ($1,620/yr) · Enterprise from $30K/yr), 0% model markup, active compute ($0.03/vCPU-h + $0.008/GiB-h RAM, $0.00 paused/idle), and top-up URL | TUI only |
| `/migrate` |  | 1-command migration from Claude Code, OpenCode, Codex, Cursor, Windsurf, or LangGraph/CrewAI/Mem0/Composio (read-only source + 1-click rollback) | TUI only |
| `/tools` |  | search across Gateway's 2,000+ tools and active MCP/local tools — `/tools [query]` | same name |
| `/secret` |  | give the shell one named secret without inheriting your whole environment — `/secret <ENV_VAR>` | TUI only |
| `/trust` |  | trust this folder so Omega reads its AGENTS.md — `/trust reset` forgets a saved trust | same name |
| `/exit` | `/quit`, `/q`, `:q` | leave the chat (also `/quit`) | same name |

In the full-screen terminal, `/logout [vendor|gateway|all]` names what to sign out of: one provider, the Gateway, or everything stored. With no argument it signs out of the Gateway and the provider you are using.

## Pick a model

In the full-screen terminal, `/model` lists every model that works now, over all your accounts: the one in use first, then the ones that were in use before it in this window, then the newest of each account, then the rest by family, newest first. When not all fit, the last line of the list says how many more there are. Models that answer no chat (pictures, speech, embeddings) are left out. Typing finds a model or a company by its name, also one that is not connected yet, and `/model <provider> [model]` names one directly. The last line, `Connect another account or service`, opens the [ways to connect](setup-and-login.md#log-in). A pick works whatever the provider needs:

- **A company with no key** opens the hidden key field for it, titled `Paste your Together AI key` and naming the model it switches to. Enter stores the key in `~/.omega/connect.json` and switches to the model you picked. Esc stores nothing and goes back to the list.
- **A local server** (Ollama or LM Studio) needs no key. A pick asks the server which models it has and binds the model you chose when it is installed.
- **The gateway backend** (`--backend gateway`): `/model <id>` asks the gateway for its model list (`GET <base>/models`, awaited for four seconds at most) and switches only to an id it lists. Any other id is refused with `"<id>" isn't in the gateway's model list, so the model was not changed. To use it anyway: /model gateway <id>`. When the list cannot be read, the id is used as typed.
- **Vertex AI and custom providers** keep their own credentials: Vertex AI needs a service-account key file ([Use Vertex AI](setup-and-login.md#use-vertex-ai)), and a provider from a providers file reads the variable that file names. A pick without it is refused with `<provider> is not configured; log in before switching to it.`

`/login`, then **Paste an API key**, opens the same field for any company. When the key does not say by how it begins which one it is from, a list of all 39 companies asks; typing searches it. The key is sent nowhere before you chose.

### Keep the model list current

The model list is the models.dev catalog plus the list each connected provider gives: OpenAI, OpenRouter, Gemini, Anthropic (with an API key) and a local Ollama. The full-screen chat refreshes it in the background at launch, at most every 6 hours. To refresh now, type `/model refresh` (or `/models refresh`), pick **Look for new models** in `/model`, or run `omega models refresh` in a shell. Each says what it found, such as `model list updated: +2 new (<model>, <model>)`.

A model a refresh added reads `new` in its provider's list for 7 days, and one that models.dev marks as deprecated reads `deprecated`. No model is hidden for that; `/model` says so when you switch to one. The first answer from each source is kept as the baseline, so nothing is marked new until that source answers again. A refresh that fails keeps the previous list, and `OMEGA_OFFLINE=1` makes no request. An API key goes only to its own provider. A ChatGPT sign-in keeps the Codex model list, and no Anthropic sign-in (OAuth) token is ever sent.

### A model id the catalog does not know

A model id the catalog does not know for the chosen vendor is refused at launch, with `/model` and `omega models` as the fix. A [shorthand](setup-and-login.md#model-shorthands) is checked as the model it names, and its refusal names both: `model "claude-fable-5-1" is not available on anthropic (the shorthand "fable" names it)`.

<details><summary>Source</summary>

The refusal: `packages/cli/src/chat/backend-resolution.ts:348-444`; for a shorthand, the card keeps its clause (`packages/cli/src/chat/startup-runtime.ts:274-285`, `packages/cli/src/chat/startup-runtime.ts:354-358`).

</details>

### Local servers

Opening `/model`, or the setup chooser on a first launch, asks each local server which models it has. Ollama is asked at `GET /api/tags` on `OLLAMA_HOST` (default `http://localhost:11434`), and LM Studio at `GET http://localhost:1234/v1/models`. No key is sent, and each answer is awaited for one second at most.

A running server's row reads `● <n>. Ollama (local)  qwen3:8b · running · 2 models`, where `<n>` is its number in the list, and its model list holds the models it has installed. A server that does not answer reads `` not running: start it with `ollama serve` ``, and LM Studio's row names `lms server start`.

A model the server does not have, a server with no models and a server that does not answer are refused with the command to run, such as `` run `ollama pull qwen3` ``. For a server with no models Omega suggests one that can call tools and fits the memory of the computer, from Qwen3 0.6B (523 MB) to 14B (9.3 GB), with its download size. The model does not change. When no cloud provider is set up, the setup chooser's quick setup offers a running local server.

A local server often holds far fewer tokens than its model could. Chat asks the server and uses its answer for the status line, for `/compact` and for shortening a long chat: Ollama and LM Studio (once the model is loaded), llama.cpp and vLLM, also as an endpoint added with `omega provider add` at a local address. On `--backend ollama` chat loads the model with 32,768 tokens, or what the model and the computer allow, when Ollama would hold fewer, and counts with that window from the start, also when Ollama already holds the model with a smaller one. A window you set with `omega models edit <id> --context <tokens>` stays. When the window is smaller than chat's instructions and tools, about 7,000 tokens, chat says to start the server with a context length of 16,384 or more.

Loading a model, or reading a long chat, can take a local server many minutes. Chat waits as long as the server still answers questions, the screen says what it does (`the server is loading the model`, `the local model is reading the chat`), and Esc stops it. Chat gives up when the server neither sends anything nor answers a question for 5 minutes, after one more try, or when the model has sent nothing for an hour. To set the time yourself, start chat with `OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS`, `OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS` or `OMEGA_MODEL_TOTAL_TIMEOUT_MS` (milliseconds; 0 for no limit); a limit you set is kept exactly.

### Which model answers without a flag

A provider you signed in to, or whose key you saved with `omega login`, answers a plain `omega chat` in the full screen, with `--no-tui`, from piped input, with a prompt argument and with `--json`. The chat's first line says which, for example `Using OpenAI (gpt-6.2-sol) with your saved key.` A script reads that line on stderr. With several saved providers it is the one you used last, else the first in the order `omega setup` lists them, and the line says how to change it. With no saved provider, an endpoint you added with `omega provider add` answers in the full screen, with `--no-tui`, with a prompt argument and with `--json`; plain text from a pipe goes to it only when `--backend` names it, and an endpoint from a project's `.omega/models.json` answers only when you name it. One that your organization's settings do not permit is passed over. `--backend`, `--model` and a backend saved in the chat config come first, and `--backend echo` stays offline.

A key that is only in the environment is not a choice, because it costs money on a provider you did not pick. At a terminal the chat asks once: `Found a key for OpenAI on this computer (OPENAI_API_KEY).`, with the lines `Use it` and `Choose something else`. When `OPENAI_BASE_URL` sends the key to another address, the question names that address. `Use it` remembers the variable's name, so later chats do not ask. The other line, and Esc, open the ways to connect a model, and the variable is not asked about again. `--no-onboarding` asks nothing.

A script, piped input, a prompt argument, `--json` and a CI run are never asked. With your yes in the same Omega home they use the key like a saved provider, and a line on stderr says so. `--backend`, `--model`, a backend in the chat config and a saved sign-in or key come first. Without a yes they do not use the key: name it with `--backend openai`. `omega logout openai`, and `/logout openai` in the full screen, take the yes back, and the next chat at a terminal asks again.

`--model auto`, and `/model auto` in a chat, choose among the providers you saved a key or sign-in for and those whose key variable is set. At a terminal, a variable you said no to is left out, and so is a custom provider whose settings name it as the key or in a header. It is also left out when another provider takes over from one that fails. In the full-screen chat started with `--model auto`, the provider that the chat starts on comes first when another one is about as good for the question. Its key takes no question that a saved sign-in would get otherwise, except a picture that the sign-in can't read. `--backend <vendor>` keeps the choice on that provider, also when you said no to its variable. When only a variable you said no to is there, nothing is sent and the chat shows how to connect a model. A run in CI, and one where neither input nor output is a terminal, chooses from every set variable.

### When no model is in use

Closing the setup chooser with Esc says what the chat runs. With no model in use and a key in your environment, its last sentence is `OpenAI key found (OPENAI_API_KEY), not in use — /model openai to use it.` A key saved by `omega login` reads `credential found (saved in Omega)` instead, and a running local server `is running`. When the only key is one you said no to, the sentence says that, and that `/model openai` uses it all the same. With a model in use, it is `<provider> is ready.`

A message you send with no model connected is not answered by the offline echo. At a terminal it is kept and leads into setup: the full screen opens the login menu, and `--no-tui` runs `omega setup`. Once a model is connected the message is sent by itself. When setup connects nothing, `--no-tui` prints the message back and exits 1.

A local server is never chosen for you. With no model connected, `omega chat -p "question"` and `omega chat --json` exit with code 1, and when Ollama or LM Studio is running they name its model and the command, such as `omega chat --backend ollama "your question"`. At a terminal, without `--json` and outside CI, Omega asks whether to send that one message to it; only `y` or `yes` does.

The offline echo runs only when you ask for it with `--backend echo`; at a terminal, each of its answers is followed by a line that says it is a demo. Piped input without a model still gets a labelled echo, where each reply starts with a line that names the key it found, such as `` Using offline echo (no --backend given). Found OPENAI_API_KEY in the environment: run `omega chat --backend openai` to use it. `` The key itself is not printed.

### `omega setup` with a local server

Outside the chat, `omega setup` in a terminal shows the ways to connect a model as a list: an account to sign in with (ChatGPT, Claude or another), an API key, a login or a model server found on this computer, a service with its own address, and the Future AGI gateway. Up, Down and Enter choose, Esc goes one step back, and typing searches the accounts and the companies. After a refused key it says so and asks again. A running Ollama or LM Studio is a line of that list; `omega setup ollama` names it directly, and Enter at the key prompt then asks the server which models it has. Either way it saves `backend` and `model` in `~/.omega/config.json`, so a later `omega chat` uses them. When that file has a `chat` block the two keys go inside it, and the rest of the file is kept.

The model is `OMEGA_OLLAMA_MODEL` or `OMEGA_LMSTUDIO_MODEL` when that is set, and it must be installed. With neither set, it is the vendor's default when that is installed, else the first model the server lists. The command then prints, for example, `ollama is running at http://localhost:11434 (2 models installed).` and ``Saved: `omega chat` now uses ollama/qwen3:8b (~/.omega/config.json).``, with the file's full path.

A server that does not answer, or has no models, saves nothing and exits 1 with the command to run. A server that answers without a list of its models gets the model saved unchecked, and the command says so. When the project's `.omega/chat.config.json` chooses another backend, which wins in that project, the last line says so and names the `--backend` command that uses the server there.

<details><summary>Source</summary>

A pick in `/model` asks for a key when its row is not configured and its vendor takes one (`modelPickNeedsApiKey`, `packages/cli/src/chat/auth-actions.ts:61-68`); the App opens the key field for that vendor and, once the key is stored, switches to the model picked (`packages/cli/src/chat/tui/App.tsx:4271-4276`, `packages/cli/src/chat/tui/App.tsx:8641-8688`, `packages/cli/src/chat/tui/components/ApiKeyOverlay.tsx:119-198`). The vendors that take a key are every Connect vendor but the local servers (`packages/cli/src/chat/auth-actions.ts:28`, `packages/cli/src/connect/vendor-argument.ts:191`). The local-server probe, its timeout and its row text are `packages/cli/src/connect/local-server-probe.ts:153-192` and `packages/cli/src/connect/local-server-probe.ts:275-280`; the model it binds, `packages/cli/src/connect/local-server-probe.ts:295-329`. The chat asks the servers when `/model` or the chooser opens (`packages/cli/src/chat/tui/App.tsx:5270-5275`, `packages/cli/src/chat/tui/App.tsx:2966-2967`, `packages/cli/src/chat/tui/live-controller.ts:4265-4282`), and again on a pick (`packages/cli/src/chat/tui/live-controller.ts:4300-4308`, `packages/cli/src/chat/tui/live-controller.ts:4673-4676`). The row is `packages/cli/src/chat/tui/components/ModelPicker.tsx:114-118`. The setup chooser's closing line is `setupRecapModelLine`, `packages/cli/src/chat/onboarding-wizard.ts:223-248`, and the offline reply's variable notice `packages/cli/src/chat/backend-resolution.ts:96-104`. `omega setup`'s answer for a local server is `packages/cli/src/setup-command.ts:541-600`. The tests drive the real chat and `omega setup` in a terminal against a local Ollama stand-in: `packages/cli/src/chat/tui/model-binds.pty.test.ts`.

</details>
What some of them take in the full-screen terminal:

- A bare `/clear`, and `/clear screen`, clear only the view; the conversation and the stored transcript stay. `/clear context` (or `chat`, `conversation`, `history`) starts a fresh conversation, as `/new` and line-mode `/clear` do.
- `/keymap vim` and `/keymap default` turn vim keys on and off and save the choice, as `/vim on|off` and `/config keymap=vim|default` do.
- `/config raw=on|off` runs `/raw on|off`. In a remote session, `/config` or `/settings` assignments for `vim` and `keymap` also stay in this terminal; other backend settings still reach the server.
- `/import <path>` (an argument with a `/` or a `.`) and `/import status` run the line-mode `/import`: the file becomes your next prompt, or the import setup is listed. `/import claude memory` and `/import codex memory` import that tool's local auto-memory as learned conventions; the receipt lists what was skipped, and `/rollback <id>` removes one.
- The `/login` menu offers the [ways to connect](setup-and-login.md#log-in) that can work on this computer. A failed choice shows its reason; `--demo` refuses every choice before it starts.

## Add your own commands

A project can add its own slash commands. Each one is a JSON file in `.omega/slash-commands/` at the workspace root, and runs as `/user:<name>`. A project command asks the AI: it sends its prompt as your next message, and anything typed after the name is added below the prompt after a blank line.

Save this as `.omega/slash-commands/review-diff.json`:

<!-- include: examples/docs/chat/slash-commands/review-diff.json -->
```json
{
  "name": "review-diff",
  "summary": "Review the uncommitted changes",
  "usage": "/user:review-diff [focus]",
  "argumentHint": "optional area to focus on",
  "prompt": "Review the uncommitted changes in this repository. List bugs first, then risky changes, then style notes. Cite file:line for each finding."
}
```

Start `omega chat` in that folder and type `/user:review-diff error handling`. The model receives the prompt, a blank line, then `error handling`.

| Field | Required | What it does |
| --- | --- | --- |
| `name` | yes | The command name after `/user:`. Lowercase letters, digits and `-` only, starting with a letter or digit. |
| `prompt` | yes | The message the command sends. It is the only effect a project command can have. |
| `summary` | no | The one-line description in command lists. Without it the summary is `user command (<name>)`. |
| `usage` | no | The usage line shown when the command is inspected. |
| `argumentHint` | no | A hint for the text typed after the name. |

- Commands load when the chat starts; restart the chat after adding or changing a file.
- `.omega/slash-commands` is repository content, so the chat reads it only in a folder you have trusted (`/trust`, or `omega chat --trust-directory trusted`). In an untrusted folder it prints one line saying the commands were not loaded.
- A file that is not valid JSON, has no `name` or `prompt`, or uses a name another command already has is skipped, and the chat prints one `slash-commands: skipped <file> (<reason>)` line for it. Files load in name order, so the first of two files claiming the same name wins.
- The `/user:` prefix keeps a project command from replacing a built-in one: `/help` is always Omega's.
- A signed skill or a saved workflow runs under its bare name, and a built-in name wins over it. The exception is a built-in newer than 1.9.0, such as `/pr` or `/state`: your own command keeps the name, the menu shows both, and `/omega:pr` runs the built-in. At a terminal, a workflow file in the project's `.omega/workflows` never takes `/secret`, which asks for a secret: the chat says so and names the command that runs the file. With `-p` or piped input it runs, as in 1.9.0. The `/omega:` form works for every built-in command.
- Add `--json` before or after the arguments, as in `/user:review-diff --json`, to print a JSON receipt of the command (its name, usage and arguments) and send nothing.

## Names from other terminal agents

The full-screen terminal also accepts these names and runs the Omega command beside each one:

| You type | Omega runs |
| --- | --- |
| `/compress` | `/compact` |
| `/chat` | `/new` |
| `/extensions` | `/plugins` |
| `/every` | `/schedule every` |
| `/after` | `/schedule in` |
| `/about` | `/status` |
| `/auth` | `/login` |
| `/docs` | `/help` |

<details><summary>Source</summary>

The full-screen commands are `TUI_NATIVE_COMMANDS` (`packages/cli/src/chat/tui/slash.ts:151`) and the other names are `COMPETITOR_ALIASES` (`packages/cli/src/chat/tui/slash.ts:362`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Some commands need the interactive terminal. In line mode `/schedule` takes clock and `on-event` schedules but no file, URL or command monitors, `/mcp add` prints how to add a server with `omega mcp add` instead of adding one, and `/mcp key` is not available.
> - Names other terminal agents use for accounts, billing, remote sessions and renderer settings are not offered; typed, each prints one line naming what to use instead, and the notes under [Every command](#every-command) list them. The chat has no feature flags to switch; Bedrock chat uses `--backend bedrock --model <id>` through the SDK's `bedrock:` route, signed with static AWS keys (from the environment or a profile) or `AWS_BEARER_TOKEN_BEDROCK`, in a region set outside chat ([AWS Bedrock](../integrations/models/aws-bedrock.md)).
> - The full-screen tables on this page are checked against the code, by name and summary. How each full-screen command behaves is described from the source; the docs test runs line mode only.

## Related

- [Background tasks and task trees](background-tasks.md): `/delegate`, `/background`, `/task-tree`, `/route` and the society commands in depth.
- [MCP servers, plugins and skills](mcp-plugins-and-skills.md): `/mcp`, `/plugins`, `/skills` and `/tools`.
- [Customize the terminal agent](customize.md): `/theme`, `/keymap`, `/statusline` and the other settings.
- [The omega CLI](../get-started/cli.md): the command families outside the chat.
