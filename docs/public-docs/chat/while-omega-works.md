# While Omega works
<!-- page: type=reference status=ready applies-to=chat -->

What the full-screen terminal shows while Omega works on a message and afterwards, and how to see every step and what it printed. `/verbose` draws every step in the chat instead: see [Customize the terminal agent](customize.md#while-a-turn-runs).

## The rows above the input

The rows above the input say what Omega is doing, for how long, what it has reached, and what runs now: four rows at most, two in a window below 60 columns or 16 rows. They are rewritten in place: the chat does not grow with the number of steps, whether a task takes 5 steps or 100,000.

```text
● Looking at how the age is counted · 1m 12s · Esc stops
  ✓ Found the cause: the clock of the test is behind
  ✓ Changed session.ts and login.ts
  › Running npm test -- login · 6s
```

- The first row is the part of a plan that Omega works on, else what it said last about its work, or the newest line of its thoughts when that is newer. When it says nothing, the row names the action, such as `Looking through src` or `Checking the changes`. Before the first step there is only this row, such as `Thinking · 4s · Esc stops`. Your own message is never repeated there.
- Up to two rows say what is done, the newest last: the finished parts of a plan, else what Omega found, the files it changed, and how the tests ended. `✓ The tests passed` needs a command that runs nothing but tests, says how many ran, names none that failed and ends without an error; after a later change the row says `The tests passed before the last change`; a command for some of them says `Some of the tests passed`. `✗ The tests failed` stays until the same command passes. What Omega only says it has done does not stand there.
- The last row names what runs now: `Running npm run build`, `Reading 3 files`, `Changing index.html`. A script or a long command is named by what it is, such as `Running a Python script`. When nothing runs it says what the model does: `Thinking`, `Writing index.html, 12,000 characters`, `Trying again in 4s`, or `No word from the model for 18s`. With helpers it says how many work, wait, are done and failed, and what one of them said last; the first Esc then asks whether to stop them, because a helper that was stopped cannot go on. The [team board](background-tasks.md#see-who-does-what-team) shows each of them.
- When Omega needs you or seems to be stuck, the first row says that and what helps: `Waiting for your answer`, `2 helpers need you`, or `It may be stuck` after the same command failed three times in a row. With a limit for the cost it says so when nine tenths are used.
- A stop and a pause stand in the same place: `Stopped by you`, `Paused: the last 32 steps brought nothing new`, with how it goes on below. What Omega says at a pause stays in the chat, because it may be a question. A command or change that was cut off by a stop is named there, because it may have done a part of its work.
- After 10, 20, 40, 80 … minutes one row with the time and the numbers stays in the chat.

When the work is done one or two rows stay in front of the answer, such as `✓ 22 steps in 4m 02s · read 14 files, ran 6 commands, changed 3 files`. Deleted and moved files have their own words there: `deleted 1 file, moved 2`. `✓` means that it ended by itself, that the last command and the last change did not fail, and that none was cut off without running again; when one of them failed, its last three lines follow. A step that failed or was cut off always has its word there, and a longer row counts them: `read 14 files, ran 6 commands, 1 cut off, 2 failed`. Work that you stopped, or that a failure ended, says when it stopped and what was done until then, in a second row when one is too short: `■ Stopped at 14:19 after 21m 05s · 148 steps, ran 40 commands`, and below it `changed package.json, deleted old.ts`. In a narrow window the names of files become numbers. Up to three long texts between the steps stay in the chat; more of them are counted as notes, and the list has every text.

Three things stand in the chat by themselves:

- `■ Omega stopped by itself after 17 steps in 5s: the same step again and again, no progress`. Omega gives up when fresh starts did not help. Write what it should do instead; `/checkpoint-fresh` goes on from a short summary, `/new` starts over. When the model's last reply had no text, the chat says `Message failed` in place of this row.
- `⚠ src/mod003.ts had changed since this chat last read it`, when Omega wrote over a version it had not read, for example one with your own changes. The step in the list has the lines that are gone. After three files the others are counted in the row that stays.
- A question or a refusal of the chat itself, such as `9% context left — compact now? run /compact`.

## The rows at the bottom

Two rows below the input are always there in the full-screen chat: from its start, while Omega works, and beside questions and lists.

```text
  asks first · npm run dev, 12m · 62% context left
  shop, main · Opus 5.6 · $1.84
```

The first row begins with what Omega may do:

| The row says | Omega |
| --- | --- |
| `asks first` | asks before edits and commands |
| `asks before commands` | asked first, and you allowed all edits for this chat |
| `edits without asking` | edits files, and asks before commands and deletions |
| `only plans` | reads and plans, and changes nothing |
| `rarely asks` | asks only before a few steps that cannot be undone (`/mode full-access`) |

`Shift+Tab` goes from `asks first` to `edits without asking` and `only plans`; `/mode` sets any of them. `folder not trusted` stands there until you trust the folder with `/trust`.

Then comes what runs beside the answer: one command, background task or helper by its name and with its time, several as a number, each counted once. A sign-in that waits, schedules, and what ended a moment ago stand there too.

The row ends with how much context is left. `~` marks an estimate. When nothing says how large the model's window is, the row says `context size not known`; `omega models edit <id> --context 200k` sets it. `/compact` makes room.

The second row has the folder and the branch, the model with its effort when it is not the ordinary one, and what the chat has cost with its helpers; where the price is not known, the tokens. It begins with a warning when a question waits for you that you do not see, when a connected tool does not answer, or when less than $1 of credit is left.

Down below the last line of your message opens the list behind these rows; the message stays as it is. Up and Down move, Enter opens the marked line, Esc goes back. The list names everything that runs, each with a line that stops it, the steps of the chat, what Omega may do, and the context: what fills it, and `Shorten the chat`.

In a narrow window a name becomes a number, and branch, effort, money and folder go; the level, the number, the context and the model stay. A window below 22 rows has one row. `/statusline off` hides them, but never `rarely asks`.

## When a message ends

A message has no number of steps: it goes on for as long as it gets on, whether that takes 5 steps or 10,000. It ends

- with its answer;
- when you press Esc. What was done stays, and `/continue` goes on from there;
- at a limit that you set, such as `--max-budget-usd` or `--token-budget`;
- when 32 steps in a row brought nothing new: each of them was done at least twice before with the same result, or failed like one before it. Omega then says what it tried, and `/continue` goes on. Waiting is no such step: a message that looks at a long build or a server every half minute goes on for a day and longer. A step that takes ten seconds or more for another reason counts a tenth;
- when its steps are new each time and find nothing, such as a search without a hit, the part of a file behind its end, or a failure. After 50 of them in a row Omega asks the model what it looks for. A model that says so goes on, and is asked again after four times as many. One that goes on without a word gets 16 steps more, and then says what is done and what is missing. Commands and tools that do their work without a word never end a message;
- when the model provider refuses to go on.

The same holds for a task in the background. A helper of a team only looks and cannot change anything, so it ends after 12 repeated steps and hands over what it has. The rules for a message hold for every other run too: `/delegate`, `/btw`, `/plan`, an agent in a saved workflow, `omega chat --no-tui` and `omega chat -p`. `/goal run <goal>` goes on until the goal is met, until you stop it, or until it stalls; `--max-iterations N` and `--max-tokens T` set a limit. For a limit of steps in each message, set `OMEGA_MAX_TOOL_CALLS_PER_TURN` before you start Omega.

## See every step

`/steps` opens the list of steps at any time, also while Omega works. So does `Ctrl+O`, unless the message has helpers: then it opens the team board, and Tab goes from the steps to it. It opens on the newest step and follows the work until you go up.

| Key | In the list |
| --- | --- |
| Up, Down, PageUp, PageDown, `g`, `G` | choose a step; first, newest |
| Enter, or a click | open the step with its output; again closes it |
| `/`, then `n` and `N` | search in commands, files and outputs; next and previous |
| `f` | only failed steps |
| `c` | copy the output |
| Tab | the team board, when the message has helpers |
| Esc, `q` or `Ctrl+O` | back |

`/steps failed`, `/steps 120` and `/steps npm test` open it on the failed steps, on step 120 and on a search. Of a long output with many lines that look alike Omega keeps the beginning and the end, and a line there says how many were left out. The newest 2,000 steps and the newest 500 that failed are kept, with up to 16 MB of output, until the chat closes; older ones are only counted, and the list says so.

## A page it made

When Omega made or changed a web page for your message, it opens the page before it answers, in a browser you do not see. The rows say `opening the page index.html`. It looks for errors, missing files and an empty window. In a game it presses the start button, holds W, A, S, D and the arrow keys, and looks whether anything moves that does not move by itself. When nothing is wrong you get the answer, and a row says `opened the page index.html`. Otherwise what it found goes to the model, which repairs the page, and the page is opened again, up to three times for one message. How a page looks and plays is not judged; `Ctrl+O` shows what was seen.

The page gets the files of your folder from a small server on this computer, and nothing else: no internet, no other address in your network, no profile and no sign-in of your own browser. A page that loads code from the internet is opened too, but not judged; the answer says so once in a chat. Omega uses the Chromium of Playwright, or the Chrome or Edge on this computer. Without one the answer says once in a chat that the page was not opened, and what helps; Omega installs no browser unasked. The same holds where the browser cannot start its own sandbox: for the root user, as in many containers, and on Ubuntu 23.10 and newer with the Chromium of Playwright alone; an installed Google Chrome works there. A page that is built first, with Vite for example, is opened when Omega made its project in this chat: the page that the build wrote into `dist`, `build` or `out`, never an older one than the last change. Omega starts no build for that; without a built page the answer says that the page was not opened. Not opened are the pages of other projects that are built first, templates of a server, pages in a folder for tests, and pages in a folder you have not trusted.

## When the provider does not answer

A provider that does not answer, or a server of your own such as the one in `ANTHROPIC_BASE_URL`, is not replaced by another company unasked. The full-screen chat tries again, then keeps your message and asks: wait and try again, go on with another provider that is connected, go on with it whenever this happens in this chat, or not now. Without an answer it waits for the provider by itself after 20 seconds. The choice counts for this chat: a new one starts where it did before. With `--model auto` Omega chooses the provider of each message, also after a "not now". With `OMEGA_ALLOW_REMOTE_FAILOVER=1`, or an order in `OMEGA_BENCH_FAILOVER`, it goes on with another configured key by itself. `omega gateway` has nobody to ask: it goes on by itself between providers, and ends the turn when a server of your own does not answer.

<details><summary>Source</summary>

The rows at the bottom are `packages/cli/src/chat/tui/bottom-rows.ts` and `packages/cli/src/chat/tui/components/StatusBar.tsx`. The running rows and the rows that stay are `packages/cli/src/chat/tui/run-status.ts`, `packages/cli/src/chat/tui/run-block.ts`, `packages/cli/src/chat/tui/run-reached.ts` and `packages/cli/src/chat/tui/run-closing.ts`; which rows of the engine reach the chat is `packages/cli/src/chat/tui/run-rows.ts`; the list is `packages/cli/src/chat/tui/components/StepsView.tsx` on `packages/cli/src/chat/tui/step-source.ts`. Which pages are opened is `packages/cli/src/chat/made-pages.ts`, and what is looked at is `packages/cli/src/chat/page-look.ts`.

</details>
