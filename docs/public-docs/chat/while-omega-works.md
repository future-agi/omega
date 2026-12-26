# While Omega works
<!-- page: type=reference status=ready applies-to=chat -->

What the full-screen terminal shows while Omega works on a message and afterwards, and how to see every step and what it printed. `/verbose` draws every step in the chat instead: see [Customize the terminal agent](customize.md#while-a-turn-runs).

## The rows above the input

Four rows above the input say what Omega works on, the command or file of this moment, how much is done, and whether it needs you. They are rewritten in place: the chat does not grow with the number of steps, whether a task takes 5 steps or 100,000.

```text
▌ The test only fails when the clock is behind. I look at how the age is counted.             1m 12s
  running   npm test -- login                                                                     6s
  so far    12 steps · ran 3 commands
  Nothing needs you · Esc stops · Ctrl+O all steps
```

- The first row is what Omega said last, or the newest line of its thoughts when that is newer, with the time since your message. Before the first step there is only this row, such as `Thinking · Esc stops`.
- The second row names what runs now, or what ran last and how it ended: `ran  npm test -- login · failed: 2 failed, 12 passed · 6s`. Its right edge says what the model does: `thinking 4s`, `writing`, `trying again in 4s`, or `no word from the model for 18s`. While the model writes a long file or command, the row says which and counts: `writing  index.html, 12,000 characters`. A same command that failed three times in a row is counted there, and the last row then says `It may be stuck`.
- The third row counts the steps and names up to three files that were changed, deleted or moved: `changed token.ts, deleted old.ts, moved a.ts to archive/a.ts`; more are counted. Omega knows the files of its own file tools only: once a command, another program or a helper worked, the row says how many commands ran and not that nothing changed; `/diff` shows what they changed. Then it shows the part of a plan, the money when you set a limit, and helpers in the background. After 32 steps it also says what the message has used: the cost where the price of the model is known, tokens otherwise. With helpers, however many, the second row first says `preparing helpers`, while they are chosen and the work is split up, then how many work, wait, are done and failed, and what one of them said last; the last row says how many need you. `Ctrl+O` opens the [team board](background-tasks.md#see-who-does-what-team) then. The first Esc asks whether to stop them, because a helper that was stopped cannot go on. When all are done and Omega goes on alone, the second row shows its own steps again and the third row says `3 helpers done, 1 failed`.
- A question, a stop and a pause stand in the same rows: `Waits for your answer since 14:02 (3m)`, `Stopped by you`, `Paused: the last 32 steps brought nothing new`. What Omega says at a pause stays in the chat, because it may be a question. A command or change that was cut off by a stop keeps that name, `cut off npm run migrate`, until the very same one has run again: it may have done a part of its work. What it said right before you stopped it stands in the row `it said`, and stays in the chat when you write something else.
- After 10, 20, 40, 80 … minutes one row with the time and the numbers stays in the chat.

When the work is done one or two rows stay in front of the answer, such as `✓ 22 steps in 4m 02s · read 14 files, ran 6 commands, changed 3 files`. Deleted and moved files have their own words there: `deleted 1 file, moved 2`. `✓` means that it ended by itself, that the last command and the last change did not fail, and that none was cut off without running again; when one of them failed, its last three lines follow. A step that failed or was cut off always has its word there, and a longer row counts them: `read 14 files, ran 6 commands, 1 cut off, 2 failed`. Work that you stopped, or that a failure ended, says when it stopped and what was done until then, in a second row when one is too short: `■ Stopped at 14:19 after 21m 05s · 148 steps, ran 40 commands`, and below it `changed package.json, deleted old.ts`. In a narrow window the names of files become numbers. Up to three long texts between the steps stay in the chat; more of them are counted as notes, and the list has every text.

Three things stand in the chat by themselves:

- `■ Omega stopped by itself after 17 steps in 5s: the same step again and again, no progress`. Omega gives up when fresh starts did not help. Write what it should do instead; `/checkpoint-fresh` goes on from a short summary, `/new` starts over. When the model's last reply had no text, the chat says `Message failed` in place of this row.
- `⚠ src/mod003.ts had changed since this chat last read it`, when Omega wrote over a version it had not read, for example one with your own changes. The step in the list has the lines that are gone. After three files the others are counted in the row that stays.
- A question or a refusal of the chat itself, such as `context 91% — compact now? run /compact`.

In a window below 60 columns or 16 rows the running rows are two.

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

The running rows and the rows that stay are `packages/cli/src/chat/tui/run-status.ts`, `packages/cli/src/chat/tui/run-block.ts` and `packages/cli/src/chat/tui/run-closing.ts`; which rows of the engine reach the chat is `packages/cli/src/chat/tui/run-rows.ts`; the list is `packages/cli/src/chat/tui/components/StepsView.tsx` on `packages/cli/src/chat/tui/step-source.ts`. Which pages are opened is `packages/cli/src/chat/made-pages.ts`, and what is looked at is `packages/cli/src/chat/page-look.ts`.

</details>
