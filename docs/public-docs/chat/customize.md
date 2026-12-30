# Customize the terminal agent
<!-- page: type=core-component status=ready evidence=ci applies-to=chat -->

Set how `omega chat` looks and answers, which keys it uses, what a project's shared settings may change, and when it tells you that work has finished. Read this after [The terminal agent](index.md).

<!-- glance -->
- **Surface:** `omega chat`, in line mode and in the full-screen terminal; in a checkout, `omega` is `node packages/cli/dist/index.js`
- **Files:** `~/.omega/config.json` (yours), `<project>/.omega/chat.config.json` (the project's; `omega mcp add --scope project` writes MCP `env` and header values to it in plain text), and in `~/.omega/`: `tui-preferences.json`, `tui-keymap.json`, `notify-settings.json`
- **Evidence:** every example on this page runs in CI with no key; the full-screen settings are tested through the modules the full-screen terminal runs
- **Run it:** `node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/customize.ts`
- **Errors:** a config file that does not parse is ignored with a warning, and the chat still starts; see [How it behaves under failure](#how-it-behaves-under-failure)
<!-- /glance -->

## When to use

- **You want the chat to look or answer differently** ([Smallest working example](#smallest-working-example)).
- **A team shares project settings** safely ([Share settings with your team](#share-settings-with-your-team)).
- **You want a notification when work finishes** ([Get told when work finishes](#get-told-when-work-finishes)).

## When not to use

- **You need different tools,** not different settings ([MCP, plugins and skills](mcp-plugins-and-skills.md)).
- **You need to change what the agent may do** ([Approvals and safety](approvals-and-safety.md)).

## Smallest working example

These commands change how the chat looks and answers. None sends anything to the model:

<!-- include: examples/docs/chat/ch2/customize.session -->
```text
/theme plain
/statusline off
/personality concise
/output-style bullet
/goal ship the 2.4 release notes
/side cite a file path for every claim
```

Type them in a session, or pipe the file in:

<!-- verified-by: examples/docs/chat/ch2/customize.test.ts -->
```bash
omega chat --backend echo --json < examples/docs/chat/ch2/customize.session
```

Each command prints a receipt with the new setting, and `/config` shows them all in force:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/customize.ts timeout=120 -->
```text
/theme        theme plain, rich rendering false
/statusline   statusline false
/personality  personality concise
/output-style output style bullet
/goal         goal "ship the 2.4 release notes"
/side         side notes ["cite a file path for every claim"]
/config       theme plain, statusline false, personality concise, output style bullet
```

The first two change the display: `plain` turns off rich rendering, and the status line after each reply goes away. In the full-screen chat `/statusline off` only shortens the last row; what Omega may do, what runs and how much context is left always stay on the screen. The last four change what the agent is told on every turn. Settings made this way expire when the process ends; [Share settings with your team](#share-settings-with-your-team) shows how to keep them.

<details><summary>Source</summary>

The display commands are `createTerminalPreferenceSlashCommands`, `packages/cli/src/chat/terminal-preferences-surface.ts:56-97`, and rich rendering follows `chatRichEnabled`, `packages/cli/src/chat/operator-state.ts:333-335`. The answer commands are `packages/cli/src/chat/operator-controls-surface.ts:103-129`. A personality or style of `default`, `reset` or `clear` resets it, and a goal of `clear`, `reset` or `none` clears it (`packages/cli/src/chat/operator-controls-surface.ts:346-372`).

</details>

## Open work answers

In the full-screen chat, an answer that says requested steps are still open does not start another model call. One line says so; send `continue` to go on. To go on once by itself, set `OMEGA_TUI_AUTO_CONTINUE=on`, or put `"autoContinue": true` in `.omega/chat.config.json` or your user config. Line mode, JSON output and piped chat print no such line. See also [Checked answers](sessions-and-context-details.md#checked-answers).

## What the model sees

<!-- model-view -->
<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/customize-model-view.ts timeout=120 -->
```text
<operator-control-plane>
Personality: concise.
Output style: bullet.
Active goal: ship the 2.4 release notes
Side-channel notes:
- cite a file path for every claim
</operator-control-plane>

What is left before the release?
```

The model received this when the session above asked "What is left before the release?". The chat puts the block in front of every message while a setting is on. It carries the last five side notes, and `/agent researcher` adds a line that asks the main agent to stay in the researcher's scope. A personality or style is cut at 120 characters and a goal at 240.

<details><summary>Source</summary>

`applyOperatorControlFrame`, `packages/cli/src/chat/operator-state.ts:337-365`, applied to each turn in line mode at `packages/cli/src/chat-command.ts:2814` and in the full-screen terminal at `packages/cli/src/chat/tui/live-controller.ts:9631`. The limits are `packages/cli/src/chat/operator-controls-surface.ts:356` and `:254`.

</details>

## Share settings with your team

A project can commit `.omega/chat.config.json` so everyone who opens a chat there starts with the same backend, budgets and display. Your own `~/.omega/config.json` still sets the floor. Here your config turns learning off and caps tokens:

<!-- include: examples/docs/chat/ch2/config/user.json -->
```json
{
  "chat": {
    "learning": false,
    "tokenBudget": 50000,
    "terminalPreferences": { "statusline": false }
  }
}
```

The project asks for more, and declares an MCP server:

<!-- include: examples/docs/chat/ch2/config/project.json -->
```json
{
  "backend": "echo",
  "learning": true,
  "tokenBudget": 200000,
  "costBudgetUsd": 2,
  "terminalPreferences": { "theme": "plain" },
  "mcpServers": [
    { "name": "deploy", "command": "node", "args": ["scripts/deploy-mcp.js"] }
  ]
}
```

Open line mode in the project without other flags; it warns before the first prompt, and `/config` shows what is in force:

<!-- verified-by: examples/docs/chat/ch2/team-config.test.ts -->
```bash
omega chat --no-tui
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/team-config.ts timeout=120 -->
```text
startup warnings:
  learning: Project chat config requested learning=true, but user config keeps learning=false.
  tokenBudget: Project chat config requested tokenBudget=200000, but user config keeps the tighter 50000 token budget.
  mcpServers: Project chat config declared 1 MCP server(s); ignored for safety (project-scope MCP servers are never auto-spawned). Add them to ~/.omega/config.json to trust them.
in force (/config):
  backend echo, learning false
  budgets: 50000 tokens, $2
  theme plain, statusline false
  MCP servers: 0
```

The two files merge key by key: the project's backend and theme apply, and your status line setting stays. Flags on the command line override both files. On the first start in a [trusted folder](sandbox-and-safety-trust.md), the chat stamps a `_configVersion` into the project file.

The project cannot loosen five things:

| What it cannot do |
| --- |
| Turn learning back on. |
| Raise a token or dollar budget above yours. |
| Turn off `preactionDeny` once you turned it on. |
| Widen your browser policy: its `browser.allowedOrigins` is cut to your list, and its `browser.blockIpLiterals` cannot turn your block off. |
| Start an MCP server. A cloned repository would otherwise run a program on your machine the moment you open a chat in it. |

<details><summary>Source</summary>

The two paths and the load are `packages/cli/src/chat/config.ts:568-918`, and the merge with its floors is `mergeChatConfigs`, `packages/cli/src/chat/config.ts:965-1131`. Config values become launch flags only where no flag was given: `augmentArgsWithConfig`, `packages/cli/src/chat/config.ts:1165-1205`. `"memoryBlocks": false` becomes `--no-memory-blocks` for `omega chat` alone: `augmentChatArgsWithMemoryBlocksConfig`, `packages/cli/src/chat/memory-block-flag.ts:14-16`. The version stamp is `migrateProjectChatConfigFile`, `packages/cli/src/chat/config.ts:929-963`.

</details>

## Get told when work finishes

A long task tree or a background lane can run for minutes. Turn off the per-turn notification, and send every other one to a program of yours:

<!-- include: examples/docs/chat/ch2/notifications.session -->
```text
/notifications off turn-complete
/notifications command node notify-hook.ts notifications.log
```

The chat runs the command with the notification's JSON (`omega-notify-event/v1`) appended as its last argument. This hook appends one line per notification to a log:

<!-- include: examples/docs/chat/ch2/notify-hook.ts#L5-L19 -->
```ts
import { appendFileSync } from "node:fs";

/** The fields of the notification JSON this hook uses (protocol `omega-notify-event/v1`). */
export interface NotifyEvent {
  readonly protocol: string;
  readonly kind: string;
  readonly message: string;
  readonly at: string;
}

export function record(log: string, payloadJson: string): NotifyEvent {
  const event = JSON.parse(payloadJson) as NotifyEvent;
  appendFileSync(log, `${event.kind}\t${event.message}\n`);
  return event;
}
```

The example saves those two settings in line mode, then feeds three events to the notification router the full-screen terminal runs: a finished turn, a cancelled background lane and a finished one.

<!-- verified-by: examples/docs/chat/ch2/notifications.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/notifications.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/notifications.ts timeout=120 -->
```text
/notifications off turn-complete: persisted true
/notifications command ...: persisted true
~/.omega/notify-settings.json: events {"turn-complete":false}, hook node notify-hook.ts notifications.log
a turn completes: no notification
lane bg-2 is cancelled: no notification
lane bg-1 finishes: Omega — background bg-1 done: summarize README.md
notifications.log: lane-settled | Omega — background bg-1 done: summarize README.md
```

There are six events, each on unless you turn it off: `turn-complete`, `turn-failed`, `approval`, `lane-settled`, `schedule-fired` and `merge-pending`. A finished or failed turn notifies only when it took 10 seconds or more or used a tool, and a lane you cancelled stays silent. While the terminal says that its window has the focus, only an approval notifies.

Each notification goes to three places: the terminal (a desktop notification where the terminal supports one; the bell for approvals and, where no desktop notification is shown, for a turn of 10 seconds or more), your hook, and Telegram when you set `/notifications telegram <chat-id>` and `TELEGRAM_BOT_TOKEN`. A failing hook or Telegram call does not interrupt the session.

<details><summary>Source</summary>

The settings file, the payload and the router are `packages/cli/src/chat/notify-sinks.ts:2-36`, `packages/cli/src/chat/notify-sinks.ts:206-244` and `createNotifyRouter`, `packages/cli/src/chat/notify-sinks.ts:288-327`. The events are `NOTIFY_EVENT_KINDS`, `packages/cli/src/chat/tui/notify-policy.ts:31-38`, and the 10-second rule is `packages/cli/src/chat/tui/notify-policy.ts:51` and `packages/cli/src/chat/tui/notify-policy.ts:164-166`; a cancelled lane returns no notification at `packages/cli/src/chat/tui/notify-policy.ts:132-134`. The full-screen terminal is the caller: `packages/cli/src/chat/tui/live-controller.ts` and `packages/cli/src/chat/tui/App.tsx` import the router, and nothing in line mode does.

</details>

## The full-screen terminal's look and keys

The full-screen terminal saves its own display settings to `~/.omega/tui-preferences.json`. The names each command accepts, and what `/keymap set` does, read from the modules the full-screen terminal runs:

<!-- verified-by: examples/docs/chat/ch2/tui-settings.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/tui-settings.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/tui-settings.ts timeout=60 -->
```text
/theme      future-agi, midnight-obsidian, tokyo-night, catppuccin-mocha, nord-frost, solarized-light, paper-light, color, dark, auto, terminal, light, plain, forge, nebula, matrix, ice
/skin       default, mono, neon, paper
/indicator  star, braille, line, arc, circle, bounce, dots, pulse
/motion     full, reduced, off
/keymap set palette ctrl+o  ok: palette → ctrl+o
/keymap set palette ctrl+t  refused: ctrl+t is reserved (transcript pager). Free: ctrl+n, ctrl+q
/keymap set editor ctrl+x   refused: ctrl+x is taken by sessions: switch session (resume picker). Free: ctrl+n, ctrl+q
tui-keymap.json             {"palette":"ctrl+o"}
```

- The theme starts as `auto`, which follows your terminal's background:
  - At launch the chat asks the terminal for its background colour, with OSC 11, then DA1. It does not ask under `/theme plain`, with `NO_COLOR`, when `TERM` is `dumb`, or without a terminal. An ordinary start does not wait for the answer, and does not ask on Windows, the Linux console or in Emacs' terminal.
  - When nothing says whether that is light or dark (no answer, no `COLORFGBG`, no earlier measurement), it opens on a neutral palette with no fill behind cards.
- A theme you choose yourself (a saved `/theme <name>`, or one kept in the `/theme` picker) wins over detection.

    Only `auto` lets the background choose between the light and the dark palette, and `/theme forge` between its light and dark versions; unless the background is known to be light, forge is its dark version.

    When nothing says which background the terminal has, a chosen theme is drawn in full, card fills included.

    When the terminal's answer, `COLORFGBG`, an earlier measurement or `OMEGA_TUI_BACKGROUND` gives the other background, any other chosen theme leaves out its card fill.
  - A late answer is never typed into the prompt of an ordinary start. One that waits, as with `--trust-directory`, discards it before your first keystroke or within 3 seconds.
  - Set `OMEGA_TUI_BACKGROUND=light` or `dark` when detection guesses wrong.
- On a background Omega knows, every theme's words have a contrast of at least 4.5 to 1. On any other, hues may fall to 3 to 1 or less and hints use your terminal's text colour, as body text, the `omega` and `you` headers and the prompt always do. `/skin neon` and `/skin paper` recolour the headers and the prompt; `/skin mono` keeps them in your terminal's colour and draws its accents bold.
- `/theme plain` uses no colour, and the chat switches to it whenever `NO_COLOR` is set, without the colours of a `/skin`. Only frames are faint; accents, warnings and errors are bold. The card the chat shows if it fails itself takes the theme's error colour, and none under `NO_COLOR` or a saved `/theme plain`, where a `✗` and bold mark it.
- `/access on` is the calm profile: no motion, no colour (`/theme plain` with `/skin mono`), quiet notifications, and the terminal's own cursor kept at the input point for screen magnifiers. It also names linear mode, `omega chat --no-tui --plain`. `/access off` puts back what you had before.
- `OMEGA_REDUCED_MOTION=1` starts the full-screen chat with no motion (like `/motion off`) for that session, without changing the saved `/motion`. The chat also starts with no motion when its output is not a terminal (a pipe or a log). With no motion, spinners are a still `●` and elapsed times still count, every few seconds.
- The message box stays at the bottom while the chat scrolls above it, in the terminal's alternate screen. `/message-box off` gives the scrolling to your terminal and writes the chat there, `/message-box on` takes it back; both are remembered. `--no-fullscreen` and `--fullscreen` choose for one start. `OMEGA_TUI_FULLSCREEN_MOUSE=0` leaves the mouse to the terminal. Your terminal scrolls by itself after `/access on`, with `--plain`, on Windows, in CI, Emacs, `tmux -CC`, on a Linux console and in fewer than 12 rows.
- Further up in the chat, `↓ Jump to bottom (End)` stands above the message box, and `↓ New messages · Jump to bottom (End)` when something came below. A click on it, or End, goes to the newest line.
- Further up in the chat, the top row holds your own message to which the text belongs, until your next message comes up to it. A click on it, or `⇧↑`, goes to it. A thin bar at the right edge, on Windows in the chat started with `--fullscreen`, shows where in the whole chat you are and can be held with the mouse. When Omega has said something new meanwhile, `New message` stands right above the message box. A click on it, Esc or End goes to the newest line. While Omega works, the first Esc goes there and the next one stops the work. With `/access on` the top row stays free.
- With `/message-box off`, no frame the chat draws reaches the terminal's height, so opening a menu, a picker or an approval card, or typing a long draft, leaves the shell output above the chat in place.

  Something taller than the terminal shows its bottom rows, with the composer, its hints and the status bar, and leaves out its top.

  The commands `/clear` (and `/cls`), `/new`, `/resume`, `/rewind` and `/delete confirm`, and coming back from the ⌃G editor, clear the screen and scrollback; the transcript is redrawn from its start.
- `/terminal-setup`, in either mode, reports what the chat detected: whether the terminal is interactive, rich rendering, the theme, the status line and the keymap. It lists setup commands and changes nothing.
- `/vim on|off`, `/keymap vim|default` and `/config vim=` or `keymap=` turn vim keys on or off in the composer and save the choice in `tui-preferences.json`. With no saved choice, the composer starts from `terminalPreferences.vimMode` or `terminalPreferences.keymap` in the chat config. Line mode has no vim editing: there `/vim` and `/keymap` only show the preference.
- `/keymap set <action> <key>` rebinds one of nine actions (`palette`, `sessions`, `editor`, `history-search`, `clipboard-paste`, `effort-down`, `effort-up`, `newline`, `submit`) to a `ctrl+` or `meta+` chord, or to `enter` with or without a modifier, and saves it to `~/.omega/tui-keymap.json`. Chords the terminal needs for itself are refused, and so is a chord another action holds. `/keymap reset` restores the defaults, and `/keys` shows the keys in force.

The keys, as `/keys` lists them:

| Keys | In the composer |
| --- | --- |
| `⏎` | send (queues while a turn is running) |
| `⌃S` | steer now while a turn is running |
| `⌃J · ⌥⏎ · \⏎` | newline (⇧⏎ too, on terminals that report it) |
| `⇥` | complete / apply slash item |
| `↑ ↓` | history (or move in the slash menu) |
| `⌥↑` | edit the newest queued item (pops it into the composer; ↑ in an empty box does the same) |
| `⌃A · ⌃E · Home · End` | line start · line end (⌃Home · ⌃End: whole draft) |
| `⌃← ⌃→ · ⌥← ⌥→` | move by word |
| `⌃W · ⌥⌫` | delete word before cursor |
| `⌃K · ⌃D` | delete to end of line · delete the character under the cursor |
| `⌃U` | delete to start of line |
| `⌃Y` | yank the last ⌃K/⌃U/⌃W cut (survives submit) |
| `⌃⇧Z · ⌃_` | undo · redo the draft (up to 200 steps) |
| `⌃R` | search your earlier messages |
| `⌃L` | draw the screen again · open the paste under the cursor |
| `⌃V` | paste clipboard (text · image attaches as @file) |
| `⌃G` | edit draft in $EDITOR |

A card that asks you something, such as an approval, takes the keys while it is open. There `⌥⏎` is Esc and refuses. A key that approves counts once the card could be read for a moment (0.6 s), and not while it is still held down from before; a choice made with the arrows before then takes one more `⏎`. Refusing never waits.

`↑ ↓` and `⌃R` recall the lines that the full-screen interface keeps on disk ([Input history](sessions-and-context.md#input-history)). ↑ brings your own words in this chat first, then its commands, then your words of earlier chats. Commands of earlier chats only `⌃R` finds.

| Keys | With the message box at the bottom |
| --- | --- |
| `wheel · PgUp · PgDn` | scroll the chat (Esc, End, or ⏎ in an empty box, goes to the newest line) |
| `⇧↑ ⇧↓` | go to your message above, or to the next one (a click on the one at the top goes there too) |
| `drag` | mark and copy (two clicks take a word, three a line) |
| `⌥ drag · ⇧ drag` | mark the terminal's own way |

| Keys | Anywhere |
| --- | --- |
| `⌃Z` | suspend to the shell; `fg` resumes the TUI |
| `⌃C` | interrupt the turn · clear the draft · exit when idle (press twice) |
| `⌃P` | command palette |
| `⌃O` | all steps, also while Omega works (your helpers when the message has a team) |
| `⌃N` | open the last steps in the chat, and close them again (a click does it too, on any step) |
| `⌃F` | find words in the chat (↑ ↓ the next one) |
| `⌃T` | transcript pager — full tool output · /copy · /raw |
| `⌃X` | switch session (resume picker) |
| `⌃A` | see your helpers (on an empty line while they work; /team always) |
| `⌃,` | reasoning effort — lower (⌥, also) |
| `⌃.` | reasoning effort — deeper (⌥. also) |

With no shell, `⌃Z` undoes in the draft. With the message box at the bottom, `⌃F` works also while Omega asks something.

<details><summary>Source</summary>

The names are `TUI_THEME_NAMES` and `SPINNER_STYLE_NAMES` (`packages/cli/src/chat/tui/theme.ts:252`, `packages/cli/src/chat/tui/theme.ts:674-684`), `SKIN_NAMES` (`packages/cli/src/chat/tui/skin.ts:76`) and `MOTION_LEVELS` (`packages/cli/src/chat/tui/motion.ts:24`); the commands' summaries, `/access` among them, are `packages/cli/src/chat/tui/slash.ts:157-169`. The preferences file is `packages/cli/src/chat/tui/preferences.ts:20-33`. The keymap, its reserved chords and its file are `packages/cli/src/chat/tui/keymap.ts:1-99` and `packages/cli/src/chat/tui/keymap.ts:188-222`. The key reference is `KEYBINDINGS`, `packages/cli/src/chat/tui/keybindings.ts:22-97`. The default theme is `DEFAULT_TUI_THEME_NAME`, `packages/cli/src/chat/tui/theme.ts:261-267`. The background detection, its order and the override are `packages/cli/src/chat/tui/terminal-background.ts:1-24` and `packages/cli/src/chat/tui/terminal-background.ts:63-67`; the launch asks the terminal when `shouldQueryTerminalBackground` says so, `packages/cli/src/chat/tui/terminal-background.ts:287-303`, with OSC 11 and the DA1 reply that ends the wait, `packages/cli/src/chat/tui/terminal-background.ts:194-259`, wired at `packages/cli/src/chat/tui/entry.tsx:864-901`; an ordinary start asks in `askBeforeFirstScreen`, `packages/cli/src/chat/tui/background-question.ts:115-140`, and puts a cut answer together in `replyReader`, `packages/cli/src/chat/tui/background-question.ts:315-358`. A late answer is dropped by `createTerminalReplyFilter`, `packages/cli/src/chat/tui/terminal-input.ts:266-402`, which the input guard runs outside a paste once it has decoded any Windows console key record, `packages/cli/src/chat/tui/terminal-input-guard.ts:356-430`. The terminal's own text colour is `TERMINAL_DEFAULT_FOREGROUND`, `packages/cli/src/chat/tui/theme.ts:74-80`; the plain and neutral palettes are `packages/cli/src/chat/tui/theme.ts:175-224`, the mono skin is `packages/cli/src/chat/tui/skin.ts:46-53`, the crash card's palette is `crashCardTheme`, `packages/cli/src/chat/tui/components/TuiCrashBoundary.tsx:50-77`, and `readablePalette` corrects every theme for the terminal, `packages/cli/src/chat/tui/readable-palette.ts:509-601`. `--fullscreen` takes the alternate screen at `packages/cli/src/chat/tui/entry.tsx:906-920`, and the transcript scrolls itself at `packages/cli/src/chat/tui/App.tsx:3244-3258`. Without it, every frame is held below the terminal's height, keeping its bottom rows, at `packages/cli/src/chat/tui/live-region-cap.ts:89-106`; the commands that clear the screen on purpose call `clearScreen`, `packages/cli/src/chat/tui/App.tsx:1659`. `/terminal-setup` is `packages/cli/src/chat/terminal-setup-surface.ts:295-313`.

</details>

## Open files in your editor

One click on what is blue in an answer opens it. A file with a line number behind its name opens in your editor at that line. Scripts such as `cart.js`, `main.py` and `run.sh` open the same way, as text: nothing runs them. A page, a table, a picture or a document opens with your computer's own program, a folder in your file manager, and a web address in your browser. A name that does not exist or lies outside your folders is not blue. To mark text, drag or click twice.

The first click on code asks once where your code should open, and then opens the file. "Read it here" comes first: it shows the file in Omega, at its line, and Esc comes back. Then come the editors on this computer: VS Code, Cursor, Windsurf, Zed, VS Code Insiders, VSCodium, and in this window nano, Neovim, vim or Helix, each with its keys back to Omega. `/editor` asks again, and `/editor cursor` or `/editor here` answers at once. Omega does not ask when one of these names your editor, in this order: `OMEGA_EDITOR`, the terminal of the editor itself, `VISUAL`, `EDITOR`. A project cannot choose your editor.

`/links` lists the files and addresses of the last answer, and `/links open 3` hands the third one to your editor, whatever kind of file it is. Without a choice of yours it takes `OMEGA_EDITOR`, `VISUAL` or `EDITOR`, else VS Code, and it asks only when it finds no editor.

The message box says what was opened, or why not: `Opened src/cart.js, line 12, in VS Code. /editor changes it`. When nothing can open here, as over SSH, the path is copied. vim and its like need this window, so they open while Omega is idle. On Windows a click opens web addresses only, and `/links open` opens files. With "None of these" a file opens with your computer's own program, and a script shows only its folder, because some computers would run it.

### When your terminal opens the links

This is for `/message-box off`, `OMEGA_TUI_FULLSCREEN_MOUSE=0`, and Cmd or Ctrl with Shift and a click at any time. Most terminals want Cmd (macOS) or Ctrl with the click.

| Terminal | What a click does |
| --- | --- |
| VS Code, VS Code Insiders, VSCodium from 1.105 on | opens the file in that same window; a script as from any other terminal, see below |
| Zed | opens the file in Zed |
| Cursor, Windsurf | opens it in that editor; the first time it asks whether such links may open |
| iTerm2, WezTerm, kitty, GNOME Terminal, Konsole | opens it in the editor you chose |
| Ghostty | the same; from 1.4 on it asks before every link to an editor on macOS |
| over SSH, in tmux, in a container, on Windows | no link: the path stands there as text |

VS Code asks before it opens a link from a terminal: "An external application wants to open …". Choose *Yes*, and tick *Allow opening local paths without asking* if it shall not ask again.

Down, then *Files of this chat*, has "Open in Cursor, line 12" too, even where a click does nothing. The editor must be on this computer. Omega hands it the path of the file and never its text; any program on your computer can register for such addresses (`vscode://` and the like) in its place.

## While a turn runs

[While Omega works](while-omega-works.md) shows the rows above the input and `Ctrl+O`.

`/verbose` draws every step instead, with one activity line below:

```text
⠹ Opus 5.6 is thinking · Planning the migration  8s · ~25 tokens · esc to interrupt
⠼ reading 3 files  14s · ~1.2k tokens · esc to interrupt
⠴ Writing, 900 words  21s · ~2.4k tokens · esc to interrupt
⠦ No answer from Opus 5.6 for 18s, still waiting · esc to interrupt
↻ trying again in 2 s · the provider is overloaded  1s · esc to stop
! No new words for 34s, still waiting for the rest  ~2.4k tokens · esc to stop, then ↑ to resend
● Opus 5.6 is thinking, no sign for 1m 00s  1m 01s · esc to interrupt
```

| Good to know |
| --- |
| The line says `Opus 5.6 is thinking` while the model reasons (with its latest reasoning summary, when the provider sends one), what the running tools do (`reading 3 files`, `searching the code`, `running tests`, `fetching docs.example.com`), and `Writing, 340 words` while the answer streams. A command or a pass shows its own label, such as `running /plan` or `verifying answer grounding`. |
| The time is the whole turn's; it is left out where the words name a time of their own. The token count is an estimate (characters ÷ 4) of the answer and reasoning streamed so far. |
| A wait before a retry, or a reconnect, counts down, and a switch of provider shows for a few seconds. |
| When nothing at all has come for ten seconds the line says `No answer from Opus 5.6 for 12s, still waiting`, and when an answer stops in the middle, `No new words for 6s, still waiting for the rest`. At 30 seconds it turns to a warning with a still `!`, never a spinner over a quiet stream, and names what to do: Esc stops the turn, then ↑ brings your message back to send again. Without Esc both messages are answered. While the model thinks there is no warning: after a minute a still dot stands there, and the line says for how long no sign has come. A running tool is not counted as silence, and neither is an answer the chat holds back to check before showing it, or reasoning the provider streams that the chat does not show; a tool that runs over a minute shows `still running after 1m 02s`. `OMEGA_TUI_STALL_NOTICE_MS` sets the warning's threshold in milliseconds. |
| When the turn ends, the status line keeps how it ended until the next one starts: `✓ done in 12s · 3 tools`, or `✓ done in 12s · 5 tools · 3 not run, 1 failed` when steps did not run, `✗ failed after 4s — <reason>` or `■ interrupted after 9s`. |
| The line animates at no more than 10 frames a second, the tools above it and the answer's cursor stay still while it is up, and nothing repaints while the chat is idle. It fits one row at any width: the token count, then the summary, then the hint give way first. |
| Shell commands and connecting MCP servers show in a tray above the status line, background lanes in the row about the helpers ([Run work in the background](background-tasks.md#run-work-in-the-background)). |

The activity line of `/verbose`, the tray and the settled summary are `packages/cli/src/chat/tui/live-activity.ts`, `packages/cli/src/chat/tui/background-tray.ts` and `packages/cli/src/chat/tui/use-live-activity.ts`, painted by `packages/cli/src/chat/tui/components/WorkingIndicator.tsx` and `packages/cli/src/chat/tui/components/StatusBar.tsx`.

## Options

**Check-call cost:** The skeptic asks a model to review completion claims about executed work; it does not guarantee correctness. Local interactive chat with `flagship` organs (TTY, without `--json`) sends an answer to its skeptic when your message asks for it ("double-check it") and in the rounds of `/goal run`, for one model call each. Repairs and continuations can add checks. `--lean` removes the organs, skeptic calls and skeptic-triggered repairs; with a streaming provider and no other output check, it can show reply text as it arrives. Separate full-screen completion checks can still run and can add model calls. See [Answer display and check calls](index.md#answer-display-and-check-calls) for answer display and [check eligibility](approvals-and-safety.md#checking-work-before-it-finishes).

The keys of `~/.omega/config.json` and `.omega/chat.config.json`. Either file may nest them under `"chat"`.

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `backend`, `model` | string | none | The backend and model a launch uses when it names none; the model applies only while you stay on that backend. See [Set up and log in](setup-and-login.md) |
| `maxRetries` | whole number | `3`, or `6` through the gateway | How often one failed model request is sent again, as `--max-retries`. A society's model calls follow it too; unset, one that fails is sent again up to 6 times. Unset, a rate limit is waited out for up to 90 seconds instead. While such calls wait, the full-screen chat shows how many and when the next one is sent. `omega society run` ignores a saved `0` |
| `plain` | boolean | `false` | No rich rendering, as `--plain` |
| `learning` | boolean | `true` | `false` turns off capturing lessons, as `--no-learning`; a project cannot turn it back on |
| `memoryBlocks` | boolean | `true` | `false` sends no project memory block to the model, as `--no-memory-blocks` |
| `preactionDeny` | boolean | `false` | Refuse every tool call not marked read-only, by a claim that counts, before it runs, as `--preaction-deny`; a project cannot turn it off |
| `tokenBudget`, `costBudgetUsd` | number | none | Budgets that warn and, past them, start no further member of a society route or task-tree team, without stopping the lead's turn (`delegate_to_society`, `plan_task_tree` and `wide_research` are counted but not stopped); a project cannot raise yours |
| `terminalPreferences.theme` | `auto`, `plain`, `color` | `auto` | Line-mode colour |
| `terminalPreferences.statusline` | boolean | `true` | The status line after each reply; in the full-screen chat, the effort and the cost in the last row |
| `terminalPreferences.keymap`, `terminalPreferences.vimMode` | `default` or `vim`; boolean | `default`; `false` | `vim` or `true` starts the full-screen composer with vim keys while no `/vim` choice is saved in `tui-preferences.json`; a saved choice wins, and `vimMode` wins over `keymap`. `/status`, `/vim` and `/keymap` show it. Line mode has no vim editing |
| `terminalPreferences.title` | string | none | The title a new session starts with, as `/title`; up to 120 characters |
| `worktree.root` | string | `.omega/worktrees` | Destination for `omega chat --worktree <name>`, relative to the repository or an absolute path on another drive |
| `worktree.allowedRoots` | list of strings | repository default root | Required boundary for a configured `worktree.root`; each entry is relative to the repository or absolute |
| `swarmWorktree` | `auto`, `always`, `off` | `auto` | Whether the agents of a team that write each get a git worktree and a branch of their own. They can also run commands there where the kernel keeps commands inside it: on macOS, and on Linux with Landlock and user namespaces. `auto`: as soon as several write in the repository. `always`: also one that writes alone. `off`: they share one copy and run no commands. `OMEGA_SWARM_WORKTREE` wins for one start. With any other value no agent that writes starts until it is put right. A project file counts only in a trusted directory and cannot turn on what you turned `off`. `/settings` shows what is in force |
| `setup` | object | none | What `omega setup` recorded; see [Set up and log in](setup-and-login.md). In a directory that is not trusted, the project file's `setup` is not used, and yours applies ([Directory trust](sandbox-and-safety-trust.md#directory-trust)) |
| `mcpServers` | list | none | MCP servers; read from your own file only. See [MCP servers, plugins and skills](mcp-plugins-and-skills.md) |
| `browser.allowedOrigins` | list of origins | any http(s) origin, private and loopback hosts included | The exact origins the chat's browser may reach; every other request is refused. A project file can narrow your list and cannot widen it |
| `browser.deniedOrigins` | list of origins | none | Origins the browser may not reach, even when allowed: exact origins such as `https://ads.example.com` and `*.tracker.example` patterns for every subdomain. A project file adds to your list |
| `browser.blockIpLiterals` | boolean | `false` | Refuse every request whose host is an IP literal, IPv4 or IPv6, in any spelling; a project cannot turn it off. See [Browser options](../integrations/tools/browser-options.md#network-boundary) |
| `browser.profile` | string | none | Persist cookies and local storage under `~/.omega/browser-profiles/` with owner-only permissions. `workspace` creates a workspace-scoped profile; `/browser profile save` and `/browser profile clear` manage it. A profile is loaded when the browser opens and saved when the session ends. Project config cannot set it |
| `browser.cdpEndpoint` | string | none | Explicitly attach to an already-running Chrome/Chromium DevTools endpoint. This shares that browser's tabs, cookies and actions; `/browser` shows a warning, and `/browser close` disconnects Omega without closing Chrome. Keep the endpoint private; project config cannot set it |

To keep named worktrees beside a repository, configure both the destination and its boundary in `~/.omega/config.json`:

<!-- include: examples/docs/chat/ch2/config/worktree.json -->
```json
{
  "chat": {
    "worktree": {
      "root": "../omega-worktrees",
      "allowedRoots": [".."]
    }
  }
}
```

`root` may also be an absolute path on another drive. Existing worktrees remain where they are; the setting applies when a name is first created.

Omega's own git calls start only the filters, hooks and other programs your global git settings name, plus Git LFS and git-crypt. `--worktree` also runs the project's git hooks. A background lane's worktree does not.

`~/.omega/notify-settings.json`, written by `/notifications`:

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `events` | map of event to boolean | every event on | `/notifications on\|off <event>\|all` |
| `notifyCommand` | argv list | none | `/notifications command <program …>`; `/notifications command off` removes it |
| `telegramChatId` | string | none | `/notifications telegram <chat-id>`; sends only while `TELEGRAM_BOT_TOKEN` is set |

`~/.omega/tui-preferences.json`, written by the full-screen terminal:

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `theme` | a `/theme` name | `auto` | Colours |
| `skin` | a `/skin` name | `default` | Branding |
| `indicator` | an `/indicator` name | `star` | The busy spinner |
| `motion` | `full`, `reduced`, `off` | `full` | Animation; `off` is what `/access on` sets |
| `hardwareCursor` | boolean | `true` | Keep the terminal's cursor at the composer's insertion point so Japanese, Chinese, Korean and other IME candidate windows follow the caret; `/ime on\|off` controls it independently, and `/access on` also enables it |
| `backgrounds` | map of terminal to `light` or `dark` | none | The background measured for each terminal program, used when a later start gets no answer from the terminal and no `COLORFGBG` |
| `vim`, `verbose` | boolean | `false` | Vim keys in the composer (with no `vim` saved, the chat config's `terminalPreferences` decides); full tool output and thinking |
| `scrollSpeed` | whole number from 1 to 10 | `1`; `3` on Windows, in Windows Terminal (WSL too), VS Code, Konsole, xterm, urxvt and st, and on a Linux computer without a touchpad also in GNOME Terminal and others built on VTE, in foot, kitty and WezTerm; `1` over SSH | Rows that the full-screen chat moves for one report of the wheel or of two fingers. Where nothing is set and the usual is `1`, a hard flick goes up to three rows for each report. `/scroll-speed` changes it at once; `null` is the usual again |

Set `OMEGA_HOME` and the chat keeps `config.json`, `notify-settings.json`, `tui-preferences.json` and `tui-keymap.json` in that directory instead of `~/.omega`. With `OMEGA_PROFILE=<name>` set to a profile other than `default`, they move to `profiles/<name>/` under it.

`/browser` prints the browser policy in force, one line each: the allowed origins (or any http(s) origin), the denied origins, and whether IP literals are blocked. Set it in either file:

<!-- include: examples/docs/chat/ch2/config/browser.json -->
```json
{
  "browser": {
    "allowedOrigins": ["https://docs.example.com", "https://api.example.com"],
    "deniedOrigins": ["https://ads.example.com", "*.tracker.example"],
    "blockIpLiterals": true
  }
}
```

A denied origin is refused even when it is also allowed. A malformed entry makes the browser tools unavailable for the session instead of widening the policy, and the startup note says why.

The run record's surface attestation states the same policy: `unrestricted` when none is set, `allowlist` with its origins when only `browser.allowedOrigins` is set, and `restricted` when a deny list or the IP-literal block is set. A `restricted` record counts the allowed and denied origins (`allowedOriginCount` is null with no allow list) and says whether IP literals are blocked; it names no origin. An `allowlist` record, which is the case with an allow list and no deny list or IP-literal block, does name its origins. Every surface that attests states the policy the session's browser tools were built with.

Other commands that shape answers for the session:

- `/effort` shows the reasoning-effort levels the current model takes, and the one in use; `/effort low|medium|high|xhigh|max` sets one. A model gets only the levels its vendor accepts for it: Claude 4.6 takes `low`, `medium`, `high` and `max`, later Claude models add `xhigh`, OpenAI's full-size GPT-5 models from 5.2 on stop at `xhigh`, OpenAI's GPT-6 models reach `max`, and Gemini takes `low`, `medium` and `high` (the Gemini 3 Pro preview only `low` and `high`). A model that was never sent a level before (OpenAI's GPT-6 models, Gemini 4, the Gemini 3 Pro preview) keeps its own default until you pick one. A level the model lacks falls back to its closest lower level and says so. Each model remembers its own level until you close the chat; a chat opened later, also with `--continue`, starts with the default again. Switching to a model that cannot take the current level prints the level it gets instead. A model without effort control says so. In the full-screen terminal `/effort` opens the list of the current model's levels, and `alt+,` and `alt+.` step through them.
- `/fast` is the switch of the speed, apart from the effort and there for every model. In the full-screen terminal it opens a card with "Standard" and "Fast" that says what Fast does on this model and what it costs, and the list of `/model` shows the speed of now in its own line. `/fast on` turns on the route's fast tier where it has one: Anthropic fast mode (up to 2.5x faster output at twice the token price, on its own rate limit) for `claude-opus-5-5`, `claude-fable-5-2` and `claude-mythos-5-2` on Anthropic's own API, and OpenAI priority processing (faster, at the higher priority rate) on OpenAI's API, for every model, and on the ChatGPT-account route for the models that offer it. It is off until you turn it on, and it lasts for the session. It never changes the effort level, and the status line shows `fast` while it is on. On a model without a fast tier, `/fast on` lowers the effort to `low` instead, says so and, on Anthropic's own API, names the models that have one. `/fast off` restores the effort, and so does the fast tier of a model you switch to.
- `/verbose on` shows every step with its full output, and `/raw on` turns off rich rendering in line mode; it does not bypass the answer check. See [Answer display and check calls](index.md#answer-display-and-check-calls) for the default delay, check-call cost and the `--lean` alternative.

<details><summary>Source</summary>

The config keys are `ChatConfig`, `ChatTerminalPreferencesConfig` and `ChatBrowserConfig`, `packages/cli/src/chat/config.ts:133-232`, parsed at `packages/cli/src/chat/config.ts:413-561` and `packages/cli/src/chat/config.ts:1641-1674`. The title seeds the session title at `packages/cli/src/chat/operator-state.ts:281-283`. `preactionDeny` becomes the default-deny authorizer at `packages/cli/src/chat/omega-runtime.ts:512-524`. Notification settings are `NotifySettings`, `packages/cli/src/chat/notify-sinks.ts:39-47`. Full-screen preferences are `TuiPreferences`, `packages/cli/src/chat/tui/preferences.ts:35-86`. `backgrounds` is filled at `packages/cli/src/chat/tui/terminal-background.ts:69-78` and `packages/cli/src/chat/tui/terminal-background.ts:324-337`, and read when the query gets no answer and `COLORFGBG` says nothing at `packages/cli/src/chat/tui/terminal-background.ts:270-285`. Every file above resolves its directory through `connectHomeDir`, `packages/cli/src/connect/store.ts:201-236`: `packages/cli/src/chat/config.ts:568-570`, `packages/cli/src/chat/notify-sinks.ts:63-65`, `packages/cli/src/chat/tui/preferences.ts:104-106` and `packages/cli/src/chat/tui/keymap.ts:187-189`. Effort and the fast tier reach the model request through `createChatReasoningEffortProvider`, `packages/cli/src/chat/reasoning-effort-provider.ts:48-91`. The levels and fast tier of a model come from `chatModelEffortProfile`, `packages/cli/src/chat/model-effort-profile.ts:419-439`, and `/effort`, `/fast` and `/config effort=|fast=` write through `packages/cli/src/chat/operator-effort-selection.ts:63-163`.

</details>

## How it behaves under failure

| Good to know |
| --- |
| A config file that is not valid JSON is ignored with an `invalid-json` warning at startup, and the chat starts with the other file. A write to a corrupt project file is refused rather than rebuilt from nothing. |
| A project setting that asks for less safety than yours is replaced by yours, with a warning naming the key. |
| The full-screen chat shows the first three warnings at startup; `omega doctor` lists all of them. |
| `/keymap set` refuses a reserved chord, or one another action holds, and names its use and two free ones. |
| A corrupt `tui-preferences.json` reads as the defaults, except that automatic folds are off. `/compact --auto status` names the file, and `/compact --auto on` or `off` replaces it with that one setting. A corrupt `notify-settings.json` is set aside under a `.corrupt-<time>` name, and the defaults apply. |
| `/color`, `/focus`, `/tui` and `/profile` are not offered in any menu, and `/scroll-speed` only in the full-screen terminal, where it opens a list. Typed anywhere else, each prints one line naming what to use instead, such as `/color → /theme sets the colours`, and changes nothing, in either mode. In the full-screen terminal, ⇥ on `/profile` fills in `/profiles`. |

The docs tests check the first three and the last one.

<details><summary>Source</summary>

Parse failures become warnings at `packages/cli/src/chat/config.ts:277-310`; a corrupt project file refuses writes at `packages/cli/src/chat/config.ts:1273-1301`. The preferences store falls back at `packages/cli/src/chat/tui/preferences.ts:194-239`, and the notification store quarantines at `packages/cli/src/chat/notify-sinks.ts:2-19`.

</details>

## Limits

> [!WARNING]
> **Limits.**
>
> - Settings made with slash commands in line mode last for the process; a resumed session starts from the config files again.
>
>   Personality, output style, goal and side notes have no config key.
>
> - Notification hooks run in the full-screen terminal, line mode, and headless runs.
>
> - The full-screen settings on this page are checked against the full-screen terminal's own modules, not driven in a terminal.
>
## Related

<!-- cards -->
- [Slash commands](slash-commands.md): every command on this page, with its effect.
- [Sessions and context](sessions-and-context.md): project instructions, which also shape every answer.
- [Approvals and safety](approvals-and-safety.md): permission modes and the settings that guard them.
<!-- /cards -->

## Next steps

<!-- cards -->
- [Background tasks and task trees](background-tasks.md): the long-running work notifications are for.
- [MCP servers, plugins and skills](mcp-plugins-and-skills.md): more tools for the agent.
- [The terminal agent tutorial](../tutorials/terminal-agent.md): a real change, planned and split across agents.
<!-- /cards -->
