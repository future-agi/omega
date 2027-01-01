# While Omega works
<!-- page: type=reference status=ready applies-to=chat -->

What the full-screen terminal shows while Omega works on a message and afterwards, and how to see every step and what it printed. `/verbose` draws every step in the chat instead: see [Customize the terminal agent](customize.md#while-a-turn-runs).

## The rows above the input

The rows above the input say what Omega is doing, for how long, what it has reached, and what runs now: four rows at most, two in a window below 60 columns or 16 rows. With the message box at the bottom, what is done stands right below your message while the chat is lower than the window, and what runs now right above the box. They are rewritten in place: the chat does not grow with the number of steps, whether a task takes 5 steps or 100,000.

```text
● Looking at how the age is counted · 1m 12s · Esc stops
  · Found the cause: the clock of the test is behind
  ✓ Changed session.ts and login.ts
  › Running npm test -- login · 6s
```

- The first row is the part of a plan that Omega works on, else what it said last about its work, or the newest line of its thoughts when that is newer. When it says nothing, the row names the action, such as `Looking through src` or `Checking the changes`. Before the first step there is only this row, such as `Opus 5.6 is thinking · 4s · Esc stops`. Your own message is never repeated there.
- Up to two rows say what is done, the newest last: the finished parts of a plan, else what Omega found, the files it changed, and how the tests ended. `✓ The tests passed` needs a command that runs nothing but tests, says how many ran, names none that failed and ends without an error; after a later change the row says `The tests passed before the last change`; a command for some of them says `Some of the tests passed`. `✗ The tests failed` stays until the same command passes. `✓` and `✗` stand only for what a step has shown. What Omega found is its own word and has a `·` in front; what it only says it has done does not stand there.
- The last row names what runs now: `Running npm run build`, `Reading 3 files`, `Changing index.html`. A script or a long command is named by what it is, such as `Running a Python script`. When nothing runs it says what the model does: `Asking Opus 5.6`, `Anthropic has your message` when only signs of life come, `Opus 5.6 works on your message` once the service has begun to answer, `Opus 5.6 is thinking` when it reports that, `Writing, 340 words`, `Checking the answer`, `Writing index.html, 12,000 characters`, `Writing a command`, or `Trying again in 4s`. When nothing at all has come for ten seconds it says `No answer from Opus 5.6 for 12s, still waiting`, and between two words of an answer `No new words for 6s, still waiting for the rest`. While something comes a light goes over the words; it stands still when nothing has come for ten seconds. A model that thinks can send nothing for minutes: then the row below says when the last sign came, such as `Its thoughts are not shown. Last sign 41s ago`, and the light stands still only after a minute. Steps of its own that take longer than a second have a name too, such as `Planning the work`. What Omega does itself before it asks is named too, such as `Starting the MCP server github · 6s`. When the service cannot be reached it says `OpenAI cannot be reached, trying again · 34s`. With helpers it says how many work, wait, are done and failed, and what one of them said last; the first Esc then asks whether to stop them, because a helper that was stopped cannot go on. The [team board](background-tasks.md#see-who-does-what-team) shows each of them.
- When Omega needs you or seems to be stuck, the first row says that and what helps: `Waiting for your answer`, `2 agents need you`, or `It may be stuck` after the same command failed three times in a row. When the command before a question failed, the row below says so, for Omega often asks for almost the same command again. A known and short reason stands behind it, in marks when the command wrote it: `npm test failed: “Cannot find package 'left-pad'”`. With a limit for the cost it says so when nine tenths are used.
- A stop and a pause stand in the same place: `Stopped by you`, `Paused after 40 steps, the limit for one go`, with how it goes on below. What Omega says at a pause stays in the chat, because it may be a question. A command or change that was cut off by a stop is named there, because it may have done a part of its work. When you stop it while it still checks an answer that you can read already, the row says `the answer is not checked`.
- After 10, 20, 40, 80 … minutes one row with the time and the numbers stays in the chat.

## The work above the answer

What was done for a message stands between the message and the answer, as one row: how long it took, what was done, what was changed, and whether it is tested. While Omega works the row is there already, and says `Working` in place of `Worked for`.

```text
▸ Worked for 2m 10s · 5 reads · 4 commands · 3 agents · changed login.ts, +12 −3 · tests pass
```

With the message box at the bottom the row opens in its place, and nothing above it moves:

- Click it, and it lists the steps in the order in which they happened. Steps of one kind that came right after each other are one row, such as `Read 5 files`; a step that failed always has a row of its own.
- Click a step to see the command with the end of what it printed, the beginning of a file, or the lines that were changed. `Ctrl+O` shows all of it.
- Click an agent to see its task, its newest steps and what it told the others. `Open the whole thread` leads to its page on the team board.
- With the keys: `F4` marks the newest row on the screen, `Up` and `Down` go on, `Enter` opens and closes, and `Esc` leads back to the message.

In a chat that the terminal scrolls the row is one sentence above the answer, such as `Changed login.ts and session.ts in 2m 10s · tests pass`, and does not open. New, deleted and moved files have their own words in both: `added 1 file, changed 4, deleted 1`.

What the row says of the tests comes from the commands that ran and from the numbers that the test program printed, never from what the model says:

| The row says | It means |
|---|---|
| `tests pass` | a command that runs all tests of the open folder ran after the last change, and none failed |
| `3 tests pass` | only these ran, or they ran in another folder, or nobody saw how the command ended, for example behind a pipe |
| `13 tests pass, 1 skipped` | more tests are skipped than when they failed before, or more than ran |
| `tests ran, result not seen` | the output does not show how the tests ended |
| `tests fail: 2 of 14` | the tests ran after the last change, and two failed |
| `tests passed before the last change` | something was changed after they ran |
| `3 tests pass, not all ran again` | tests failed before, and fewer of them ran after that |
| `3 tests pass, an earlier run failed` | tests failed before, and nobody can say whether the same ones ran again |
| `not tested` | code was changed, and nothing ran after that |
| `ran npm run build` | code was changed, and this ran after it, but no tests |

Of a question, a letter, a picture or a web page it says nothing about tests. Omega knows the test commands of the usual programs, such as `npm test`, `vitest`, `pytest`, `go test` and `cargo test`.

A step that failed and was done right later is only counted in the row that opens, as a quiet `1 failed`. What still fails at the end is named in red: `npm test failed · 2 of 14 tests`, or `changed login.ts · npm run build failed: Cannot find module './cart'`, with the reason when the output names one and there is room for it; so is a command that was cut off and did not run again. A look that finds nothing, such as a search without a hit, is no failure, and neither is what Omega tried by itself, such as opening a new page where there is no browser. The output and every other step stand in the list of steps.

When a step did not run, the row says how many did not, and how many failed: `✓ Took 3s · tests pass · 3 steps not run, 1 failed · Ctrl+O shows them`. A step counts each time it was left out. What was done later in the same message does not count, and neither does what Omega held back by itself, such as a change of a file that had changed meanwhile and that it then made on the new text. `you said no` stands only at a step that Omega asked you about. After a change of a file that did not happen, Omega can leave out other commands too, until your next message and without a question, when it cannot be sure that they leave the file alone; [for some it asks you](what-a-yes-covers.md). Such a step says `because of your no to cart.js`, or `because changing cart.js was not allowed` when it was no answer of yours, for example a rule. If you want it after all, say so in your next message.

Work that you stopped, or that a failure ended, says when it stopped and what was done until then, in a second row when one is too short: `■ Stopped at 14:19 after 21m 05s · 148 steps, ran 40 commands`, and below it `changed package.json, deleted old.ts`. In a narrow window the names of files become numbers, and the time goes. Up to three long texts between the steps stay in the chat; the list has every text.

Three things stand in the chat by themselves:

- `■ Omega stopped by itself after 17 steps in 5s: the same step again and again, no progress`. Omega gives up when fresh starts did not help. Write what it should do instead; `/checkpoint-fresh` goes on from a short summary, `/new` starts over. When the model's last reply had no text, the chat says `Message failed` in place of this row.
- `src/mod003.ts had changed since this chat last read it`, when Omega wrote over a version it had not read, for example one with your own changes. The step in the list has the lines that are gone. After three files the others are counted in the row that stays.
- A question or a refusal of the chat itself, such as `9% of context left — compact now? run /compact`.

## The rows of the agents

When a swarm, a workflow or an agent works, the full-screen chat has rows directly below the message box: one for each of them, and one for each command that runs beside them.

```text
  checkout             swarm of 5      4 working    make the checkout fast and safe           1 of 5 done
    security                           working      Reading src/checkout.js                        1m 08s
  languages            swarm of 12     8 working    german: Reading src/text/de.json         1 of 12 done
  npm start            command         running      localhost:3000                                    35m
```

- A row says the name, what it is, how it stands, what is done now, and how far it is. A swarm is several agents on one job. Rows that are left show agents below their swarm: first whoever needs you, then one that failed, then who works.
- There are always the same number of rows, however many agents work: 6 in a window of 40 rows and more, 5 from 30, 3 from 24, 1 from 16. When there are more jobs than rows the last one says `and 2 more`, and Enter there shows all of them. In a window below 100 columns the rows do not say what it is.
- They come once the first agent has worked for a second. While words stand in the message box, and right after a key, they wait, so that the box does not move under your hand; the row at the bottom counts meanwhile. They go when you send a message that you began after everything had ended.
- Whoever needs you says so in the second column, and its job goes to the top. The box says it too: `security needs you · Down`.
- The numbers change together, once a second. That somebody needs you, that one failed and that a job ended stand there at once.

| Key | What it does |
| --- | --- |
| Down, from the last line of your message | marks whoever needs you, else the first row |
| Up, Down | move. Up from the first row leads back to the message, Down after the last one opens the list behind the rows at the bottom |
| Enter, or a click on a row | opens it in the place of the chat: the message box and the rows stay where they are. For a command it shows what it printed last |
| Esc | back to writing; it stops nothing. On an open one it goes a step back |
| any letter | goes into your message |

A question of Omega takes the place of the message box and of these rows; the row at the bottom goes on counting. A chat without the full screen has one such row.

## The row at the bottom

One row below the input is always there in the full-screen chat: from its start, while Omega works, and beside questions and lists.

```text
  asks first · npm run dev, 12m      shop, main · Opus 5.6 · effort high · $1.84 · 62% of context left
```

It begins with what Omega may do:

| The row says | Omega |
| --- | --- |
| `asks first` | asks before edits and commands |
| `asks before commands` | asked first, and you allowed all edits for this chat |
| `edits without asking` | edits files, and asks before commands and deletions |
| `only plans` | reads and plans, and changes nothing |
| `rarely asks` | asks only before a few steps that cannot be undone (`/mode full-access`) |

`Shift+Tab` goes from `asks first` to `edits without asking` and `only plans`; `/mode` sets any of them. `folder not trusted` stands there until you trust the folder with `/trust`.

Then comes what runs beside the answer: who needs you, then all agents in one sentence, such as `2 swarms, 1 workflow, 13 agents working`, with the same numbers as the rows of the agents. A command or background task stands there by its name and with its time, several as a number, each counted once; while agents work commands are only counted. A sign-in that waits, schedules, and what ended a moment ago stand there too.

The row ends with how much context is left. `~` marks an estimate. When nothing says how large the model's window is, the row says how much is used, such as `12k of context used`; `omega models edit <id> --context 200k` sets it. `/compact` makes room. While your message is empty, `Down: more` stands behind what runs, until you have opened the list of the Down key three times. After an answer that made a page, or a picture, table or document that it names, `Down: open index.html` stands there.

At its right end, before the context, stand the folder and the branch, the model with its effort when it is not the ordinary one, and what the chat has cost with its helpers; where the price is not known, the tokens. A warning stands behind what runs when a connected tool does not answer, or when less than $1 of credit is left.

`/processes` lists what runs. For a command that the answer waits for, Enter there offers `Go on while it runs`: the answer continues, and the command runs on beside the chat until it ends or you stop it.

Down below the last line of your message opens the list behind this row, or leads first to the rows of the agents while they stand there; the message stays as it is. Up and Down move, Enter opens the marked line, Esc goes back. The list names everything that runs, each with a line that stops it, the steps of the chat, its files, the model, what Omega may do, the context (what fills it, and `Shorten the chat`), and your cost limit. In it a model counts as $0 when Omega finds its file on this disk, also when the address is a tunnel to another computer with the same file. What the last answer has made stands first, below what runs: Enter opens it with your computer's own program. Under `Files of this chat` Enter on a text file shows the file itself, with colours and line numbers, at the first line that Omega changed: Up and Down read, letters look for words, a number goes to that line, and Enter shows what you can do with the file, such as opening it in your own program or asking about the lines on the screen. The mouse marks and copies there as your terminal does it. The last row says what Omega does meanwhile. A log opens at its end and shows new lines as they come, the End key goes back there, and `Only the errors` puts equal ones together. Nothing that you look at goes to the model, keys are hidden as everywhere, a protected file such as `.env` stays closed, and after a question of Omega you are back on the same line. A file on a disk that does not answer holds nothing up: Esc leads back. A page, a picture or a document has `Open it` as its first line instead, and its changed lines behind that. Over SSH, in Linux inside Windows and on a computer without a screen nothing can open: the page of the file then says what to do and gives the path to copy. A file that can run something is looked at or shown in its folder, and never started. Enter on the model opens the list of `/model`, and Esc comes back. A message that only asks for it, such as `I want to use another model`, opens the same list; Esc brings your words back, and Enter then sends them.

In a narrow window the folder, the effort, the branch and the money go, in this order, and a name becomes a number; the level, the number, the context and the model stay. Below 60 columns they stand in two rows, unless the window has fewer than 22 rows. `/statusline off` hides them, but never `rarely asks`.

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

In the full-screen chat the row below an answer names its steps: `▸ 5 steps`. Click it, or press `Ctrl+N`, and they open right there. A click on a step opens the end of what it printed, and the same click closes it again. One message and one step are open at a time, so the chat stays short.

`/steps` opens the list of steps at any time, also while Omega works. So does `Ctrl+O`, unless the message has helpers: then it opens the team board, and Tab goes from the steps to it. It opens on the newest step and follows the work until you go up. Down from the message leads there too, with "All steps of this chat". Up, Down, Enter and Esc are enough. Typing searches the list at once.

| Key | In the list |
| --- | --- |
| Up, Down, PageUp, PageDown, Home, End | choose a step; first, newest |
| Enter, or a click | open the step with its output; again closes it |
| any letter or number | search in commands, files and outputs. A number goes to that step, `failed` shows only failed steps. A step that was found by its output shows the line |
| `c` in an opened step | copy its output |
| Tab | the team board, when the message has helpers |
| Esc | ends the search, then back |
| `Ctrl+O` | back to the chat |

`/steps failed`, `/steps 120` and `/steps npm test` open it on the failed steps, on step 120 and on a search. Of a long output with many lines that look alike Omega keeps the beginning and the end, and a line there says how many were left out. The newest 2,000 steps and the newest 500 that failed are in the list, with up to 16 MB of output; older ones are only counted, and the list says so. When you open the chat again another day, its steps are there again. See [Sessions and context](sessions-and-context.md#where-a-session-lives) for where they stand.

## A page it made

When Omega made or changed a web page for your message, it opens the page behind its answer, in a browser you do not see. You read the answer while it is written, and the rows then say `opening the page index.html`. It looks for errors, missing files and an empty window. In a game it presses the start button, holds W, A, S, D and the arrow keys, and looks whether anything moves that does not move by itself. When nothing is wrong the answer stays as it is, and a row says `opened the page index.html`. Otherwise what it found goes to the model, which repairs the page and says below the answer what it repaired, and the page is opened again, up to three times for one message. A script (`-p`, `--json`) gets its answer after the look. How a page looks and plays is not judged; `Ctrl+O` shows what was seen.

A model fills a gap with what sounds right. When a new page holds a mail address, a phone number, a street or a postcode that stands neither in your words nor in a file or page that Omega read in this chat, one line below the answer names it: `Not in your words, please check before you publish`. Other made-up facts, such as prices, hours or a parking place, are not found this way. Read a page before you publish it.

The page gets the files of your folder from a small server on this computer, and nothing else: no internet, no other address in your network, no profile and no sign-in of your own browser. A page that loads code from the internet is opened too, but not judged; a line below the answer says so. Omega uses the Chromium of Playwright, or the Chrome or Edge on this computer. When a page was not opened, one line below the answer says why and what helps, once for each page: no browser here, a folder that you have not trusted, a project that is not built, or more than three pages in one message. Do what it says, then say "try it", and the page is opened. Omega installs no browser unasked. The same holds where the browser cannot start its own sandbox: for the root user, as in many containers, and on Ubuntu 23.10 and newer with the Chromium of Playwright alone; an installed Google Chrome works there. A page that is built first, with Vite for example, is opened when Omega made its project in this chat: the page that the build wrote into `dist`, `build` or `out`, never an older one than the last change. Omega starts no build for that. Not opened, and not named, are the pages of other projects that are built first, templates of a server and pages in a folder for tests.

## When the provider does not answer

A provider that does not answer, or a server of your own such as the one in `ANTHROPIC_BASE_URL`, is not replaced by another company unasked. The full-screen chat tries again, then keeps your message and asks: wait and try again, go on with another provider that is connected, go on with it whenever this happens in this chat, or not now. Without an answer it waits for the provider by itself after 20 seconds. The choice counts for this chat: a new one starts where it did before. With `--model auto` Omega chooses the provider of each message, also after a "not now". With `OMEGA_ALLOW_REMOTE_FAILOVER=1`, or an order in `OMEGA_BENCH_FAILOVER`, it goes on with another configured key by itself. `omega gateway` has nobody to ask: it goes on by itself between providers, and ends the turn when a server of your own does not answer.

As long as words of an answer come, or pieces of a tool call, no limit of time ends it, however long it is. Esc stops it. Some providers keep a request in a queue at a busy hour and only send signs of life until its turn comes. The busy line then says how long no word has come, and from whom: `no word from OpenRouter for 2m 10s`. After 10 minutes without a word the message ends and says that. Omega does not send it again by itself, because it would stand at the end of the queue once more: `/retry` tries again, and `/model` picks another model. `OMEGA_MODEL_TOTAL_TIMEOUT_MS` sets another limit; it then holds for the whole answer, words or not.

<details><summary>Source</summary>

The rows of the agents are `packages/cli/src/chat/tui/agent-rows.ts`, `packages/cli/src/chat/tui/rows-below.ts` and `packages/cli/src/chat/tui/use-agent-rows.ts`. The rows at the bottom are `packages/cli/src/chat/tui/bottom-rows.ts` and `packages/cli/src/chat/tui/components/StatusBar.tsx`. The running rows and the rows that stay are `packages/cli/src/chat/tui/run-status.ts`, `packages/cli/src/chat/tui/run-block.ts`, `packages/cli/src/chat/tui/run-reached.ts` and `packages/cli/src/chat/tui/run-closing.ts`; what the steps show of the tests is `packages/cli/src/chat/tui/run-tested.ts`; which rows of the engine reach the chat is `packages/cli/src/chat/tui/run-rows.ts`; the list is `packages/cli/src/chat/tui/components/StepsView.tsx` on `packages/cli/src/chat/tui/step-source.ts`. Which pages are opened is `packages/cli/src/chat/made-pages.ts`, and what is looked at is `packages/cli/src/chat/page-look.ts`.

</details>

## When the provider goes away

With `--retry-window <seconds>` a run waits while its provider is away: its servers fail, are overloaded or cannot be reached. The run is parked at its last finished step. It asks again after half a second, then after longer and longer waits of up to five minutes, and goes on by itself with its tools. What it has done it does not do again. When the time is up it ends and says how long it waited. A refused key or an account without credit is not waited for. Esc or Ctrl-C ends the waiting.

## When Omega ended in the middle of a command

Omega writes down each command, edit and other change before it runs. When Omega is killed while one runs, the next start of that chat says `Outcome unknown, not run again` and names it, because nobody knows whether it took effect. Omega asks you before it runs the same again. A script or a bot, where nobody can answer, does not run it again.

## When a plan is used up

`omega chat` says until when. It asks again by itself only when the limit resets within a minute, or for as long as `--retry-window <seconds>` says.

The full screen can wait for you. It asks how to go on, and `Go on by itself at 14:30` takes up your work at that time. Until then no model is asked, and Esc or a new message ends the waiting. Keep the window open, or open the chat again later: the next chat in that folder asks whether to go on, and says who pays when it uses another sign-in or key. On a plan, a piece of work that the limit cut off also goes on when you do nothing, once.
