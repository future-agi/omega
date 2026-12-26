# While Omega works
<!-- page: type=reference status=ready applies-to=chat -->

What the full-screen terminal shows while Omega works on a message and afterwards, and how to see every step and what it printed. `/verbose` draws every step in the chat instead: see [Customize the terminal agent](customize.md#while-a-turn-runs).

## The rows above the input

The rows above the input say what Omega is doing, for how long, what it has reached, and what runs now: four rows at most, two in a window below 60 columns or 16 rows. They are rewritten in place: the chat does not grow with the number of steps, whether a task takes 5 steps or 100,000.

```text
● Looking at how the age is counted · 1m 12s · Esc stops
  · Found the cause: the clock of the test is behind
  ✓ Changed session.ts and login.ts
  › Running npm test -- login · 6s
```

- The first row is the part of a plan that Omega works on, else what it said last about its work, or the newest line of its thoughts when that is newer. When it says nothing, the row names the action, such as `Looking through src` or `Checking the changes`. Before the first step there is only this row, such as `Thinking · 4s · Esc stops`. Your own message is never repeated there.
- Up to two rows say what is done, the newest last: the finished parts of a plan, else what Omega found, the files it changed, and how the tests ended. `✓ The tests passed` needs a command that runs nothing but tests, says how many ran, names none that failed and ends without an error; after a later change the row says `The tests passed before the last change`; a command for some of them says `Some of the tests passed`. `✗ The tests failed` stays until the same command passes. `✓` and `✗` stand only for what a step has shown. What Omega found is its own word and has a `·` in front; what it only says it has done does not stand there.
- The last row names what runs now: `Running npm run build`, `Reading 3 files`, `Changing index.html`. A script or a long command is named by what it is, such as `Running a Python script`. When nothing runs it says what the model does: `Thinking`, `Checking the answer`, `Writing index.html, 12,000 characters`, `Writing a command`, `Trying again in 4s`, or `No word from the model for 18s`. With helpers it says how many work, wait, are done and failed, and what one of them said last; the first Esc then asks whether to stop them, because a helper that was stopped cannot go on. The [team board](background-tasks.md#see-who-does-what-team) shows each of them.
- When Omega needs you or seems to be stuck, the first row says that and what helps: `Waiting for your answer`, `2 helpers need you`, or `It may be stuck` after the same command failed three times in a row. When the command before a question failed, the row below says so, for Omega often asks for almost the same command again. A known and short reason stands behind it, in marks when the command wrote it: `npm test failed: “Cannot find package 'left-pad'”`. With a limit for the cost it says so when nine tenths are used.
- A stop and a pause stand in the same place: `Stopped by you`, `Paused: the last 32 steps brought nothing new`, with how it goes on below. What Omega says at a pause stays in the chat, because it may be a question. A command or change that was cut off by a stop is named there, because it may have done a part of its work. When you stop it while it still checks an answer that you can read already, the row says `the answer is not checked`.
- After 10, 20, 40, 80 … minutes one row with the time and the numbers stays in the chat.

When the work is done one row stays in the chat: how long it took, what was changed, and whether it is tested, such as `✓ 2m 10s · changed login.ts, session.ts · tests pass`. New, deleted and moved files have their own words there: `added 1 file, changed 4, deleted 1`.

What the row says of the tests comes from the commands that ran and from the numbers that the test program printed, never from what the model says:

| The row says | It means |
|---|---|
| `tests pass` | a command that runs all tests of the open folder ran after the last change, and none failed |
| `3 tests pass` | only these ran, or they ran in another folder, or nobody saw how the command ended, for example behind a pipe |
| `13 tests pass, 1 skipped` | more tests are skipped than when they failed before, or more than ran |
| `tests ran, result not seen` | the output does not show how the tests ended |
| `tests fail: 2 of 14` | the tests ran after the last change, and two failed |
| `tests passed before the last change` | something was changed after they ran |
| `3 tests pass, not all ran again` | tests failed before, and only some of them ran again |
| `not tested` | code was changed, and nothing ran after that |
| `ran npm run build` | code was changed, and this ran after it, but no tests |

Of a question, a letter, a picture or a web page it says nothing about tests. Omega knows the test commands of the usual programs, such as `npm test`, `vitest`, `pytest`, `go test` and `cargo test`.

A step that failed and was done right later is not in the row. What still fails at the end is named, with `✗` in front: `✗ npm test failed · 2 of 14 tests`, or `✗ 40s · changed login.ts · npm run build failed: Cannot find module './cart'`, with the reason when the output names one and there is room for it; so is a command that was cut off and did not run again. A look that finds nothing, such as a search without a hit, is no failure, and neither is what Omega tried by itself, such as opening a new page where there is no browser. The output and every other step stand in the list of steps.

Work that you stopped, or that a failure ended, says when it stopped and what was done until then, in a second row when one is too short: `■ Stopped at 14:19 after 21m 05s · 148 steps, ran 40 commands`, and below it `changed package.json, deleted old.ts`. In a narrow window the names of files become numbers, and the time goes. Up to three long texts between the steps stay in the chat; the list has every text.

Three things stand in the chat by themselves:

- `■ Omega stopped by itself after 17 steps in 5s: the same step again and again, no progress`. Omega gives up when fresh starts did not help. Write what it should do instead; `/checkpoint-fresh` goes on from a short summary, `/new` starts over. When the model's last reply had no text, the chat says `Message failed` in place of this row.
- `src/mod003.ts had changed since this chat last read it`, when Omega wrote over a version it had not read, for example one with your own changes. The step in the list has the lines that are gone. After three files the others are counted in the row that stays.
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

The row ends with how much context is left. `~` marks an estimate. When nothing says how large the model's window is, the row says how much is used, such as `12k tokens of context used`; `omega models edit <id> --context 200k` sets it. `/compact` makes room. While your message is empty, `Down: more` stands behind it, until you have opened the list of the Down key three times. After an answer that made a page, or a picture, table or document that it names, `Down: open index.html` stands there.

The second row has the folder and the branch, the model with its effort when it is not the ordinary one, and what the chat has cost with its helpers; where the price is not known, the tokens. It begins with a warning when a question waits for you that you do not see, when a connected tool does not answer, or when less than $1 of credit is left.

Down below the last line of your message opens the list behind these rows; the message stays as it is. Up and Down move, Enter opens the marked line, Esc goes back. The list names everything that runs, each with a line that stops it, the steps of the chat, its files, the model, what Omega may do, and the context: what fills it, and `Shorten the chat`. What the last answer has made stands first, below what runs: Enter opens it with your computer's own program. Under `Files of this chat` such a file has `Open it` as its first line, and its changed lines behind that. Over SSH, in Linux inside Windows and on a computer without a screen nothing can open: the page of the file then says what to do and gives the path to copy. A file that can run something is only shown in its folder. Enter on the model opens the list of `/model`, and Esc comes back. A message that only asks for it, such as `I want to use another model`, opens the same list; Esc brings your words back, and Enter then sends them.

In a narrow window a name becomes a number, and branch, effort, money and folder go; the level, the number, the context and the model stay. A window below 22 rows has one row. `/statusline off` hides them, but never `rarely asks`.

## When a message ends

A message has no number of steps: it goes on for as long as it gets on, whether that takes 5 steps or 10,000. It ends

- with its answer;
- when you press Esc. What was done stays with its results, and `/continue` (with `--no-tui`: "go on") goes on from there, also after you closed the chat and opened it again with `omega chat --continue`;
- at a limit that you set, such as `--max-budget-usd` or `--token-budget`;
- when 32 steps in a row brought nothing new: each of them was done at least twice before with the same result, or failed like one before it. Omega then says what it tried, and `/continue` goes on. Waiting is no such step: a message that looks at a long build or a server every half minute goes on for a day and longer. A step that takes ten seconds or more for another reason counts a tenth;
- when its steps are new each time and find nothing, such as a search without a hit, the part of a file behind its end, or a failure. After 50 of them in a row Omega asks the model what it looks for. A model that says so goes on, and is asked again after four times as many. One that goes on without a word gets 16 steps more, and then says what is done and what is missing. Commands and tools that do their work without a word never end a message;
- when the model provider refuses to go on.

The same holds for a task in the background. A helper of a team only looks and cannot change anything, so it ends after 12 repeated steps and hands over what it has. The rules for a message hold for every other run too: `/delegate`, `/btw`, `/plan`, an agent in a saved workflow, `omega chat --no-tui` and `omega chat -p`. `/goal run <goal>` goes on until the goal is met, until you stop it, or until it stalls; `--max-iterations N` and `--max-tokens T` set a limit. It pauses when nobody could check a goal that looks met, or when five rounds in a row changed nothing, and `/goal resume` goes on. For a limit of steps in each message, set `OMEGA_MAX_TOOL_CALLS_PER_TURN` before you start Omega.

## See every step

`/steps` opens the list of steps at any time, also while Omega works. So does `Ctrl+O`, unless the message has helpers: then it opens the team board, and Tab goes from the steps to it. It opens on the newest step and follows the work until you go up. Down from the message leads there too, with "All steps of this chat". Up, Down, Enter and Esc are enough; the other keys are shorter ways.

| Key | In the list |
| --- | --- |
| Up, Down, PageUp, PageDown, `g`, `G` | choose a step; first, newest |
| Enter, or a click | open the step with its output; again closes it |
| `/`, then `n` and `N` | search in commands, files and outputs; next and previous |
| `f` | only failed steps |
| `c` | copy the output |
| Tab | the team board, when the message has helpers |
| Esc, `q` or `Ctrl+O` | back |

`/steps failed`, `/steps 120` and `/steps npm test` open it on the failed steps, on step 120 and on a search. Of a long output with many lines that look alike Omega keeps the beginning and the end, and a line there says how many were left out. The newest 2,000 steps and the newest 500 that failed are in the list, with up to 16 MB of output; older ones are only counted, and the list says so. When you open the chat again another day, its steps are there again. See [Sessions and context](sessions-and-context.md#where-a-session-lives) for where they stand.

## A page it made

When Omega made or changed a web page for your message, it opens the page before it answers, in a browser you do not see. The rows say `opening the page index.html`. It looks for errors, missing files and an empty window. In a game it presses the start button, holds W, A, S, D and the arrow keys, and looks whether anything moves that does not move by itself. When nothing is wrong you get the answer, and a row says `opened the page index.html`. Otherwise what it found goes to the model, which repairs the page, and the page is opened again, up to three times for one message. How a page looks and plays is not judged; `Ctrl+O` shows what was seen.

The page gets the files of your folder from a small server on this computer, and nothing else: no internet, no other address in your network, no profile and no sign-in of your own browser. A page that loads code from the internet is opened too, but not judged; a line below the answer says so. Omega uses the Chromium of Playwright, or the Chrome or Edge on this computer. When a page was not opened, one line below the answer says why and what helps, once for each page: no browser here, a folder that you have not trusted, a project that is not built, or more than three pages in one message. Do what it says, then say "try it", and the page is opened. Omega installs no browser unasked. The same holds where the browser cannot start its own sandbox: for the root user, as in many containers, and on Ubuntu 23.10 and newer with the Chromium of Playwright alone; an installed Google Chrome works there. A page that is built first, with Vite for example, is opened when Omega made its project in this chat: the page that the build wrote into `dist`, `build` or `out`, never an older one than the last change. Omega starts no build for that. Not opened, and not named, are the pages of other projects that are built first, templates of a server and pages in a folder for tests.

## When the provider does not answer

A provider that does not answer, or a server of your own such as the one in `ANTHROPIC_BASE_URL`, is not replaced by another company unasked. The full-screen chat tries again, then keeps your message and asks: wait and try again, go on with another provider that is connected, go on with it whenever this happens in this chat, or not now. Without an answer it waits for the provider by itself after 20 seconds. The choice counts for this chat: a new one starts where it did before. With `--model auto` Omega chooses the provider of each message, also after a "not now". With `OMEGA_ALLOW_REMOTE_FAILOVER=1`, or an order in `OMEGA_BENCH_FAILOVER`, it goes on with another configured key by itself. `omega gateway` has nobody to ask: it goes on by itself between providers, and ends the turn when a server of your own does not answer.

As long as words of an answer come, or pieces of a tool call, no limit of time ends it, however long it is. Esc stops it. Some providers keep a request in a queue at a busy hour and only send signs of life until its turn comes. The busy line then says how long no word has come, and from whom: `no word from OpenRouter for 2m 10s`. After 10 minutes without a word the message ends and says that. Omega does not send it again by itself, because it would stand at the end of the queue once more: `/retry` tries again, and `/model` picks another model. `OMEGA_MODEL_TOTAL_TIMEOUT_MS` sets another limit; it then holds for the whole answer, words or not.

<details><summary>Source</summary>

The rows at the bottom are `packages/cli/src/chat/tui/bottom-rows.ts` and `packages/cli/src/chat/tui/components/StatusBar.tsx`. The running rows and the rows that stay are `packages/cli/src/chat/tui/run-status.ts`, `packages/cli/src/chat/tui/run-block.ts`, `packages/cli/src/chat/tui/run-reached.ts` and `packages/cli/src/chat/tui/run-closing.ts`; what the steps show of the tests is `packages/cli/src/chat/tui/run-tested.ts`; which rows of the engine reach the chat is `packages/cli/src/chat/tui/run-rows.ts`; the list is `packages/cli/src/chat/tui/components/StepsView.tsx` on `packages/cli/src/chat/tui/step-source.ts`. Which pages are opened is `packages/cli/src/chat/made-pages.ts`, and what is looked at is `packages/cli/src/chat/page-look.ts`.

</details>
