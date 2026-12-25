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
- The second row names what runs now, or what ran last and how it ended: `ran  npm test -- login · failed: 2 failed, 12 passed · 6s`. Its right edge says what the model does: `thinking 4s`, `writing`, `trying again in 4s`, or `no word from the model for 18s`. A same command that failed three times in a row is counted there, and the last row then says `It may be stuck`.
- The third row counts the steps and names up to three changed files. Omega knows the files of its own edits only: once a command, another program or an agent worked, the row says how many commands ran and not that nothing changed; `/diff` shows what they changed. Then it shows the part of a plan, the money when you set a limit, and helpers in the background. For a team of any size the second row shows how many agents work, are done and failed, and the last row how many need you.
- A question, a stop and the limit of steps stand in the same rows: `Waits for your answer since 14:02 (3m)`, `Stopped by you`, `Paused after 32 steps, the limit for one go`. What Omega says at that limit stays in the chat, because it may be a question. What it said right before you stopped it stands in the row `it said`, and stays in the chat when you write something else.
- After 10, 20, 40, 80 … minutes one row with the time and the numbers stays in the chat.

When the work is done one or two rows stay in front of the answer, such as `✓ 22 steps in 4m 02s · read 14 files, ran 6 commands, changed 3 files`. `✓` means that it ended by itself, and that the last command and the last change did not fail; when one of them did, its last three lines follow. A step that failed always has the word `failed` there, and a longer row counts them: `read 14 files, ran 6 commands, 2 failed`. A text between the steps that found no place in the chat is counted as a note; the list has it. In a window below 60 columns or 16 rows the running rows are two.

## See every step

`Ctrl+O` or `/steps` opens the list of steps at any time, also while Omega works. It opens on the newest step and follows the work until you go up.

| Key | In the list |
| --- | --- |
| Up, Down, PageUp, PageDown, `g`, `G` | choose a step; first, newest |
| Enter, or a click | open the step with its output; again closes it |
| `/`, then `n` and `N` | search in commands, files and outputs; next and previous |
| `f` | only failed steps |
| `c` | copy the output |
| Tab | the agents, while a team works |
| Esc, `q` or `Ctrl+O` | back |

`/steps failed`, `/steps 120` and `/steps npm test` open it on the failed steps, on step 120 and on a search. Of a long output with many lines that look alike Omega keeps the beginning and the end, and a line there says how many were left out. The newest 2,000 steps and the newest 500 that failed are kept, with up to 16 MB of output, until the chat closes; older ones are only counted, and the list says so.

## When the provider does not answer

A provider that does not answer, or a server of your own such as the one in `ANTHROPIC_BASE_URL`, is not replaced by another company unasked. The full-screen chat tries again, then keeps your message and asks: wait and try again, go on with another provider that is connected, go on with it whenever this happens in this chat, or not now. Without an answer it waits for the provider by itself after 20 seconds. The choice counts for this chat: a new one starts where it did before. With `--model auto` Omega chooses the provider of each message, also after a "not now". With `OMEGA_ALLOW_REMOTE_FAILOVER=1`, or an order in `OMEGA_BENCH_FAILOVER`, it goes on with another configured key by itself. `omega gateway` has nobody to ask: it goes on by itself between providers, and ends the turn when a server of your own does not answer.

<details><summary>Source</summary>

The running rows and the rows that stay are `packages/cli/src/chat/tui/run-status.ts`, `packages/cli/src/chat/tui/run-block.ts` and `packages/cli/src/chat/tui/run-closing.ts`; which rows of the engine reach the chat is `packages/cli/src/chat/tui/run-rows.ts`; the list is `packages/cli/src/chat/tui/components/StepsView.tsx` on `packages/cli/src/chat/tui/step-source.ts`.

</details>
