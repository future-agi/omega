# Background tasks and task trees
<!-- page: type=core-component status=ready evidence=ci applies-to=chat -->

In `omega chat`, one agent answers by default; teams work when requested. Read [The terminal agent](index.md) first.

<!-- glance -->
- **Surface:** `omega chat`, in line mode and in the full-screen terminal
- **Commands:** `/agents`, `/delegate`, `/background`, `/tasks`, `/task`, `/merge-task`, `/task-tree`, `/route`, `/society`
- **Built from:** the same `@omega/core` engines you import: `createAgentOrchestrationPlan`, `runSocietyTree`, `runElasticSociety` and `createDelegateSocietyTool`
- **Evidence:** keyless CI runs every example; the team example substitutes a scripted model.
- **Run it:** `node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/team.ts`
<!-- /glance -->

## When to use

- **A task is big enough to split** across a researcher, coders and a reviewer ([A team works a task inside chat](#a-team-works-a-task-inside-chat)).
- **Keep chatting while work runs** ([In the background](#run-work-in-the-background)).
- **List and run saved workflows** ([`/workflows`](#find-and-run-a-saved-workflow)).
- **Approve or reject a waiting workflow** ([Decide from `/tasks`](#decide-a-saved-workflow-approval-from-tasks)).
- **Coders must not clash** ([Coder lanes get their own git worktree](#coder-lanes-get-their-own-git-worktree)).
- **A prompt on a schedule** ([Schedule a prompt](#schedule-a-prompt)).

<details><summary>Source</summary>

The live test runs the team session on Gemini 3.5 Flash through Vertex AI in a scratch workspace: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/chat/ch2/chat.live.test.ts`. CI does not run it. It fails unless the model wrote the plan (a failed planner call is replaced by a fallback tree that says so) and lane `bg-1` did not fail. Recorded: the planner wrote three nodes on one run (`research-project`, `create-contributing-md`, `verify-and-integrate`) and four on another (`inspect-project`, `create-contributing-md`, `verify-and-review`, `finalize-contribution-guide`). Both times it started the researcher as `bg-1`, and the script stopped after `/tasks` with the coder waiting.

</details>

## When not to use

- **A small change.** One agent is faster ([The terminal agent](index.md)).
- **Teams in your own code** ([Run parallel coding lanes](../how-to/multi-agent/run-parallel-coding-lanes.md), [Verify a task tree](../how-to/multi-agent/verify-a-task-tree.md)).

## Smallest working example

The session lists read-only `researcher` and all-tool `coder`, delegates foreground research, then starts background work:

<!-- include: examples/docs/chat/ch2/delegate.session -->
```text
/agents
/delegate researcher list the files in this project
/background researcher summarize README.md
/tasks
```

<!-- verified-by: examples/docs/chat/ch2/delegate.test.ts -->
```bash
omega chat --backend echo --json < examples/docs/chat/ch2/delegate.session
```

Each command prints one JSON receipt. A script beside the session file prints the fields:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/delegate.ts -->
```text
/agents: researcher (read-only), coder (all)
/delegate researcher: success, scope read-only, result "Echo: list the files in this project"
/background researcher: started bg-1, scope read-only, artifact only true
/tasks: bg-1 researcher done
```

`/delegate` returns the sub-agent’s answer without a main-agent turn. `/background` returns a lane ID immediately.

`/agent researcher` asks the main agent to stay within the researcher’s scope; it keeps its own tools. `/agent main` clears the preference.

<details><summary>Source</summary>

The two sub-agents and their instructions are `CHAT_SUBAGENTS` (`packages/cli/src/chat/subagents.ts:33-51`); a read-only sub-agent keeps only the tools annotated read-only whose claim counts (`packages/cli/src/chat/subagents.ts:82-84`; [Read-only tool sets](approvals-and-safety.md#read-only-tool-sets)). The default single-agent answer is `resolveDefaultSocietyRouting` (`packages/cli/src/chat/tui/live-controller.ts:1032-1057`). `/agent` only sets the preference (`packages/cli/src/chat/agent-control-surface.ts:36-88`), which becomes a line in front of each message (`packages/cli/src/chat/operator-state.ts:348-350`).

</details>

## Run work in the background

| Command | What it does |
| --- | --- |
| `/background [researcher\|coder] <task>` | Start a lane (default: read-only researcher). |
| `/tasks`, `/task <id>` | List the lanes, those that need you first, with statuses, attempts, tool counts and results; inspect a lane's artifact and worktree or a saved workflow's steps and run ID. A lane whose provider asks for a pause is `waiting`, with the time of its next try. |
| `/task <id> --transcript` | Show what the lane was asked, what it did and what it found, as it was saved last. Add `--json` for the whole record. It goes with no other option. |
| `/merge-task <id>` | Merge a lane's artifact through a governed turn. See [Dependent lanes](#dependent-lanes) for the `outside` and `continue` lines from a repository subfolder. |
| `/resume-task <id>` | Resume a stalled lane. This command refuses script lanes with `script_lane`; [resume the orchestration run](orchestration-script-run-checks.md#resume-a-failed-or-paused-orchestration-script) instead. `worktree_releasing` means that chat is still deleting the lane's worktree: try again in a few seconds. A lane goes on from its own saved conversation, so finished steps are not done again. One that was cut off before its first step gets the chat's history. A workflow that waits for a reply is not resumed here (`waits_for_reply`): the receipt names the command that answers it. |
| `/cancel-task <id>` | Stop one lane, or a task with several attempts and all of them. The answer names the patch that holds each one's changes, and `/task <id>` does so later. To stop the orchestration run and its active lanes, use [`/scripts cancel <runId>`](orchestration-script-runs.md#cancel-a-run). |
| `/continue-task <id> <message>` | Send a follow-up to the same agent in the same lane, not a [handoff](../orchestration/handoffs-and-teams.md); a script lane is refused with `script_lane` ([Lanes](orchestration-script-runs.md#lanes)). See [Continue a background lane](#continue-a-background-lane) for eligible lanes and receipts. |
| `/workflows` | List saved workflows and their last run, or print the guide with `/workflows help`. See [Find and run a saved workflow](#find-and-run-a-saved-workflow). |
| `/<name> [input]` | Start a saved workflow in the background. Input is text or a JSON object or array. |
| `/workflow-approve <task-id>` | [Decide a waiting approval](#decide-a-saved-workflow-approval-from-tasks). |
| `/ps` | Show the foreground turn and every lane. |

In the full-screen chat, each lane, team, workflow, plan and command that runs has one row below the message box. Down leads into the rows, Enter or a click opens one, and Esc goes back to writing. [`/team`](#see-who-does-what-team) opens the board, where a lane has its own page: choose "Stop it" there with Enter; `/ps` opens the process panel, where `k` stops a command.

| When a lane is done or fails | What the chat does |
| --- | --- |
| The chat is open. | It says so, and your next message takes the result (up to 2,000 characters) to the model. Recalled memory can also hold the answer of a finished lane, for that message and later ones; with `--lean` it does not. |
| The model should answer at once. | No model call starts by itself. In the full-screen chat, `/schedule on-event background:done <prompt>` starts one. |
| The task ran on a model of your own computer or server, and the chat went on with another model by itself, or it is another chat now. | The chat says that the result is not sent to that model, and a task tree stops there. `/task <id>` shows it. When you change the model yourself with `/model`, results go along with the chat. |
| A script runs the chat. | Nothing changes: no line, and no result in the next message. |

### Find and run a saved workflow

Run `/workflows` in `omega chat`:

<!-- verified-by: packages/cli/src/chat/slash-command-runtime-saved-workflows.test.ts -->
```text
  Saved workflows:
    /fixture-flow · workflow: Fixture fixture-flow (workspace)
      run       /fixture-flow [input]
      last run  bg-4 waiting for approval: release-approval (step approve) — /workflow-approve bg-4
  Save, run or fix a saved workflow: /workflows help
```

For `no run in this session`, use the `run` row. `bg-4 cancelled` and `bg-4 stale — stored run waiting for approval: release-approval (step approve)` are not live waits. For `bg-4 failed at build`, inspect `/task bg-4`, fix the cause and rerun. Running `/<name>` reloads an edited file.

With none saved, the list prints `No saved workflows.` and where to save one. For missing workflows, see [names and directory trust](#lane-tools-and-permissions).

### Save and fix a workflow

In text-mode chat, `/workflows help` prints:

<!-- verified-by: packages/cli/src/chat/workflow-guide-surface.test.ts -->
```text
  Saved workflows: save, run and fix
  Save     .omega/workflows/<name>.workflow.json in this project, or
           $OMEGA_HOME/workflows/<name>.workflow.json (default ~/.omega),
           as the JSON that `omega workflow run` accepts; /exit and start
           omega chat again to register /<name>
  Run      /<name> [input] starts it in the background; /tasks has its id
  Follow   /task bg-1 shows steps and errors; /tasks lists every task
  Approve  /workflow-approve bg-1 [--reject --reason <why>] decides one wait;
           with several waits, /task bg-1 lists them: add --approval <id>
  Failed   /workflows shows "bg-1 failed" (plus "at <step>" when known);
           /task bg-1 shows the error
  Refused  "Workflow not started: /<name> (<reason>)"; most add a fix hint
  Fix      omega workflow validate <file> checks the JSON; then /exit, start
           omega chat again and run /<name> [input]
  Missing  omega chat --no-tui prints startup skip notes; with no note,
           check the directory and the .workflow.json suffix
  Setup guides: /recipe list; full receipt (JSON): /workflows --json
  https://docs.futureagi.com/docs/omega/chat/background-tasks#save-and-fix-a-workflow
```

| Row | What it means and what to do if it fails |
| --- | --- |
| `Save` | A non-default `OMEGA_PROFILE` adds `profiles/<slug>` to the Omega home. The file name is the command; see [names and directory trust](#lane-tools-and-permissions). |
| `Run`, `Follow` | Input is text or a JSON object or array. The line chat prints `Started background workflow bg-1: ...`; the full-screen chat says that it has begun and shows its steps by name. `/tasks` has the task ID in both. |
| `Approve` | A decision takes effect at once. See [Decide a saved workflow approval](#decide-a-saved-workflow-approval-from-tasks). |
| `Failed` | `/task <id>` shows step rows and the `error` row. Fix the cause, restart chat if you edited the file, and run `/<name>` again. |
| `Refused` | No task starts. Most reasons end with a hint, such as `use omega workflow run`. |
| `Fix` | Checks the JSON without running steps, not directory trust or chat refusals. |
| `Missing` | Line-mode startup prints `workflows: skipped <file> (<scope>): <detail>`, or a count when the directory runs reduced: type `/trust` at a terminal, then restart chat; see [directory trust](sandbox-and-safety-trust.md#directory-trust). A file without the `.workflow.json` suffix gets no note. |

`/recipe list` prints the setup guides. `/workflows --json` and `/workflows help --json` print the full receipt.

### Decide a saved workflow approval from /tasks

Read the notice or `/tasks`, then inspect the task ID and decide:

| What to run | What you see and what to do |
| --- | --- |
| `/tasks`, then `/task bg-4` | The notice says `bg-4 /fixture-flow is waiting for approval release-approval (step approve) — /workflow-approve bg-4 [--reject --reason <why>]`. `/tasks` shows `workflow: waiting for approval: release-approval (step approve)`; `/task bg-4` lists `approval release-approval (step approve)` and any reason. The suffix appears only for distinct IDs. The full-screen chat prints one line when a workflow needs you, `Fixture flow needs your yes before it goes on: “...” Answer with /workflow-approve bg-4 [--reject --reason <why>]`, and none for each step. |
| `/workflow-approve bg-4` or `/workflow-approve bg-4 --reject --reason Needs review` | Approval prints `Approved release-approval: decision accepted; bg-4 is resuming. Follow it with /task bg-4.`, or in the full-screen chat `You said yes. Fixture flow goes on.` If you see `bg-4 is not waiting for approval approve; it waits for release-approval (step approve).`, retry with `/workflow-approve bg-4 --approval release-approval`. Use the ID before the parentheses. For multiple approvals, `/task bg-4` lists the IDs and `--approval <id>` is required. |
| `/task bg-4` if cancelled or stale | Use its `omega workflow approve` line with the printed run ID and `--run-store` path. |
| `/workflow-approve bg-4 --json` for refusal codes | `not_waiting` means the task has no pending approval. A failed scan, `workflow_changed`, or `workflow_file_changed` records no decision: chat compares the stored and saved definitions before claiming a run. Formatting and key order do not count. Restart `omega chat` and relaunch to use an edited file. |

| To check | What to run and what you see |
| --- | --- |
| Delivered follow-ups | `/task <id>` shows attempts and a count such as `1 steer`, not the message. A missing `task.executionReceipt.attempts[].steersDelivered` in `/task <id> --json` does not confirm delivery. |
| A denied tool | `bg-1 /cleanup: step clean done (1 attempt) (2/3 steps) · 1 tool denied: terminal_exec (approval) · /task bg-1 for details`. In `/task bg-1 --json`, `task.workflowRun.executionReceipt.tools` gives refusal codes, not arguments or outputs. The full-screen chat says it at the step: `1 tool was not allowed: terminal_exec (approval)`. |
| A workflow result | `/tasks` prints the result and `artifact: none (workflow lane; output above)`. Inspect steps and the stored run ID with `/task <id>`; there is nothing to merge. |

### Lane tools and permissions

Lanes use a strict tool allowlist. `OMEGA_BACKGROUND_LANE_VERIFY=1` opts into the [completion-claim check](index.md#answer-display-and-check-calls) if a verifier is available; objections can trigger repair and recheck calls.

| Lane rule | Detail |
| --- | --- |
| First model call | Ordinary background agent lanes take turns on the first model call, then run concurrently. |
| Transcript | Each lane keeps its own: its prompt, its assistant turns, its tool calls with their arguments, its tool results and the follow-ups folded into it, without the parent chat history it started with. At most 160 messages and 64,000 characters; a tool result over 4,000 characters, or another message over 8,000, is clipped and marked, and the oldest whole tool-call groups are dropped first, so no tool result loses its call. The same caps apply again when a stored transcript loads. |
| Where it is stored | On the task record in the session, as the chat history is, and saved after each step while the lane works, so a restarted chat goes on from it. It holds tool output, which can include text read from files. `/tasks --json` reports the message count, not the text. A lane recorded before transcripts existed continues from its task and its result. |
| Pending follow-ups | A follow-up that waits for a running lane's next tool result is saved with the lane. If the chat ends first, the exit prints `↪ bg-1 was still running when the session ended — your message is kept for it: <message> — /resume-task bg-1`, and the resumed lane gets it at its next tool result. Cancelling the lane drops it. In a chat that is not saved the exit still says `not delivered` with the `/continue-task` command. |
| You leave with a lane running | The lane stops. In the next session `/tasks` lists it as `stale`, and `/resume-task <id>` goes on from the lane's last saved step, in the same worktree if the lane had one. If the model had already given its last answer, the chat first saves it: it waits up to 3 s in line chat and 1 s in full screen. |
| A workflow that waits for a reply | Its lane stays and needs you: `/tasks` shows `needs reply` and the whole command, `omega workflow resume <run> --run-store <file> --value REPLY`. Answer it in any terminal, and the lane settles with the result, also after the chat was closed and opened. `/cancel-task` takes the lane away; the stored run stays. |
| States and reasons | `/tasks --json` gives each lane a `childStatus` with one of the states of the team page and, where there is one, a reason: `approval`, `reply`, `provider_limit`, `timed_out`, `not_started`, `error`, `cancelled`, `interrupted`. |
| A silent lane | After a minute without a sign `/tasks`, the tray and the running work mark it `stalled` and say what it waits for. A lane in a long command is not silent. After five minutes one notification is sent (event `lane-settled`). |
| Piped input ends | When a piped session (`omega chat --no-tui < steps.txt`) reads its last line while a lane runs, it prints `input ended while bg-1 is running — waiting up to 60 s for it to settle (Ctrl-C stops waiting)`. The lane finishes, a pending follow-up reaches its next tool result, and the session prints `lanes after input ended: bg-1 done` before it exits. A lane still running after 60 s is detached and restores as `stale` in the next session. |
| Tools withheld from lanes | Worktree lanes, artifact-only lanes and saved-workflow agent steps cannot call `start_background_task`, `continue_background_task`, task-tree execution and retry tools (including `advance_task_tree`), `request_background_merge`, `schedule_task`, `delegate_to_society`, `forge_tool` or `improve_tool`. Foreground chat and operator commands still control that work. Planning and inspection can be offered. A prompt that a lane's settle event starts, such as a scheduled `on-event background:done` prompt, runs as your own turn. |
| Lane tool refusal | If the runtime allowlist refuses a withheld lane tool, the tool does not run. Text views show the name and code, for example `schedule_task (inside_background_lane)`. In JSON, look for `reason: "inside_background_lane"` in the lane’s `executionReceipt.tools`, or in `workflowRun.executionReceipt.tools` for a saved workflow. Continued lanes keep prior recorded refusals in the receipt’s `attempts[].tools`. The `continue_background_task`, `schedule_task`, and `delegate_to_society` handlers also refuse lane calls with `inside_background_lane`. |
| Follow-up arguments | If the task ID or message is missing, `/continue-task --json` reports `commandError.reason: "missing-arguments"`. `missing_message` is an empty-message refusal from the tool or runtime, not a slash-command argument error. |
| Follow-up refusals | `not_found`, `missing_message`, `worktree_released` (a coder lane whose worktree was released, or is being released right now; start a new one with `/background coder <task>`), `open_elsewhere` (runs in another window), `task_tree_lane` (task-tree lanes keep their own retry rules), `workflow_lane` (use `/workflow-approve`), `cancelled` (a cancelled lane; start a new one), `unknown_agent`, `tool_budget_exhausted` and `background_runtime_shutdown`. |
| Saved workflow names | A lower-case letter followed by up to 47 lower-case letters, digits or hyphens; a file over 512 KiB is skipped, by its size before it is read, and a symlink (`symlink`) or anything that is not a regular file, such as a FIFO (`not_regular_file`), is skipped without being read. A workspace file wins over a user file of the same name. A name that a built-in command, an alias, an extension, a palette entry or a full-screen command claims is skipped with a note, unless that built-in is newer than 1.9.0 (such as `/pr`): then the workflow runs, and [`/omega:pr` runs the built-in](slash-commands.md#add-your-own-commands). A skill of the same name loses to the workflow. |
| Saved workflow trust | Workspace files need directory trust at load and launch; `--trust-directory reduced` admits none. The Omega home `workflows` folder loads either way. |
| Saved workflow isolation | Workflows run in your checkout under chat's gate, not in a worktree. Runs use `.omega/workflow-runs.json`. |
| Saved workflow refusals | At any depth: `unknown_agent:<id>` for another agent or an inline `config.agent` spec (`unknown_agent:inline` without an ID); `tool_step:<id>` for a tool step. Replace it with an agent step using chat's approval gate. Scans over 1,024 levels or 262,144 objects and arrays refuse with `workflow_scan_limit:depth` or `workflow_scan_limit:nodes`. |
| Lane approvals at the chat's gate | Artifact-only and saved-workflow lanes share the chat runtime, but their session grants apply only to that lane run. They do not read or write the foreground session grants or saved command rules. The lane run input omits the foreground's approved command prefixes. A later foreground edit approval cannot switch a running lane into `auto-edit` in either line mode or the full-screen interface. Both the full-screen overlay and the shared line-mode prompt identify the lane separately from the action, for example `background lane bg-1 · workflow`. The overlay opens on deny and shows one approval card at a time, queuing other requests; line mode denies a blank or unrecognized answer. Neither offers or accepts a saved-rule choice. Without an approval channel, an action that needs confirmation is denied. |
| Worktree approvals | A worktree lane also does not inherit the foreground chat's session grants or saved command rules. Worktree lane cards do not offer project rules. A line reader on its own cannot ask for tool approval in a worktree lane. A foreground edit choice cannot switch a running worktree lane into `auto-edit`. The mode must be active when the lane starts, continues, or resumes. |
| Consequential browser confirmations | A shared-runtime lane uses its approval channel. A worktree lane uses the foreground browser confirmation path, including its line prompt if available. Both name the lane separately from the page origin shown in the action. |

### Forge controls in lanes

| What to check | What you see and what to do |
| --- | --- |
| A background lane or a saved-workflow agent step | At start and resume, `forge_tool` and `improve_tool` are withheld. Registering either after launch does not let the lane call it. Run `/task bg-1` with your lane ID after a denial; look for `forge_tool (inside_background_lane)` or `improve_tool (inside_background_lane)`. `/task bg-1 --json` reports `reason: "inside_background_lane"` in the recorded tool entry. |
| A call that reaches the forge handler | The error is `forge_tool is refused inside a background lane: it can change the shared tool registry.` or `improve_tool is refused inside a background lane: it can change the shared tool registry.` Instead of retrying the lane, run `omega chat --forge-tools`, check `/forge`, and request creation or repair in foreground chat. |

<details><summary>Source</summary>

The follow-up command is in `packages/cli/src/chat/background-lane-surface.ts`, its tool in `packages/cli/src/chat/background-continue-tool.ts`, the transcript in `packages/cli/src/chat/lane-transcript.ts`, and the steer framing `frameLaneSteer` in `packages/cli/src/chat/steer-delivery.ts`. Saved workflows load in `packages/cli/src/chat/saved-workflows.ts` and run in `packages/cli/src/chat/saved-workflow-lane.ts`; the per-step view is `packages/cli/src/chat/workflow-lane-progress.ts`. The loader stats a workflow file before it reads it at `packages/cli/src/chat/saved-workflows.ts:195-199`. The start check is `savedWorkflowStartRefusal` (`packages/cli/src/chat/saved-workflow-lane.ts:143-155`), and the walk it reads, with its depth and object budgets, is `scanSavedWorkflow` (`packages/cli/src/chat/saved-workflow-lane.ts:199-228`). A stored transcript is capped again at `packages/cli/src/chat/lane-transcript.ts:225-244`. The tools a lane is not offered are at `packages/cli/src/chat/tool-surface.ts:116-139`, the refusal inside a lane at `packages/cli/src/chat/background-continue-tool.ts:49-56`, and the settle hook runs outside the lane at `packages/cli/src/chat/background-runtime.ts:769-775`. A lane's approval at the chat's gate takes its origin at `packages/cli/src/chat/approval-gate.ts:2983-2985`, from `packages/cli/src/chat/lane-approval-origin.ts:24-70`.

The lane commands are `CHAT_TEAM_COMMAND_REFERENCE` (`packages/cli/src/chat/subagents.ts:53-68`). The allowlist and the verifier opt-in are `packages/cli/src/chat/background-runtime.ts:1361-1411`. The session's turn is `createBackgroundLaneGate` (`packages/cli/src/chat/background-lane-gate.ts:38-94`), taken around each lane attempt at `packages/cli/src/chat/background-runtime.ts:1376`.

</details>

### Continue a background lane

| Lane state | Command, receipt and next step |
| --- | --- |
| Served run | `omega serve` records no steer, so Studio shows no receipt. `/continue-task` is for terminal `omega chat`; use the eligible lane rows below to send a follow-up and check its receipt. |
| Running ordinary background agent lane | For saved-workflow and task-tree lanes, see **Refused** below. Enter `/continue-task bg-1 Summarize the risks` for an agent lane. A `↪ steering background lane bg-1` receipt acknowledges the queued text. Delivery at the next tool result prints `↪ steer delivered to background lane bg-1 at a tool boundary — folded into the lane's context`. If the lane finishes or fails first, the `not delivered` notice prints the command to resend. If you cancel the lane, the queued text is dropped without that notice; start a new lane with `/background researcher Summarize the risks` (or use the original lane's agent). |
| Eligible settled lane | First run `/tasks` and check that the lane is `done`, `failed` or `stale`. For a finished researcher lane `bg-1` on its first attempt, `/continue-task bg-1 Summarize the risks --json` returns `{"continueTask":{"protocol":"omega-chat-background-lane/v0","ok":true,"id":"bg-1","mode":"continued","status":"running","attempt":2}}`. This adds an attempt with that lane's transcript and recorded worktree, if it has one; it does not prepare another worktree. Inspect it with `/task bg-1`. If the receipt says `ok: false`, use the refusal reason to pick the next action below. |
| Refused | For a cancelled lane, `/continue-task bg-1 Summarize the risks` prints `Not continued: bg-1 — cancelled (cancelled, status cancelled).` and `Next: /task bg-1`. Inspect it with `/task bg-1`, or start fresh with `/background researcher Summarize the risks` (or use the original lane's agent). For `worktree_released`, start a new coder lane with `/background coder <task>`; for `task_tree_lane`, use `/task-tree`; for `workflow_lane` waiting on approval, use `/workflow-approve <id>`. See the [lane rules](#run-work-in-the-background) for other refusals. |
| Follow-up from the main agent | The main chat agent can use the high-risk `continue_background_task` tool. The lane reads those follow-ups as coming from the chat agent, not from you. |

<details><summary>Source</summary>

The receipt is formatted in `packages/cli/src/chat/background-lane-surface.ts:519-563`. The runtime checks whether a lane can continue in `packages/cli/src/chat/background-runtime.ts:2281-2316` and records a new attempt in `packages/cli/src/chat/background-runtime.ts:2329-2344`. The undelivered notice and cancellation exception are in `packages/cli/src/chat/background-runtime.ts:1347-1359`, and the delivery confirmation is in `packages/cli/src/chat/steer-delivery.ts:369-375`.

</details>

## Coder lanes get their own git worktree

In git, lanes that may edit files (`coder`, `writer` or a role of your project) write in temporary worktrees on `omega/chat/<session>/<task>-<uuid>` branches, starting from `HEAD` without uncommitted changes, or from [dependencies' work](#dependent-lanes) in a task tree. Your working tree changes only when you merge: a finished lane waits for your review, and `/tasks` shows `attention: ready-to-review`.

`/merge-task <id>` runs one governed turn in your main session. The agent applies the lane's artifact with the normal tools, so the approval gate and the sandbox decide what lands. It is told each new file by name and can read the lane's checkout until the turn ends. It cannot write binary files. In a directory that you trust, in `auto-edit` or `full-access`, Omega copies those over after the turn when your project still has them as the lane found them, but never into a hidden or protected place. The others are left to the `git apply` command that Omega prints for files still missing. Afterwards Omega [compares the files](sessions-and-context-details.md#a-merge-that-is-not-complete) and says when the merge is not complete.

Chat removes a coder lane's worktree when nothing in it is unsaved and no other window has it. Cancel and exit first save uncommitted files as a patch in `.omega/background-recovery`; ignored files go. Unmerged commits, changed submodules, inner repositories and anything Git cannot check in time keep the worktree. `/tasks` names the patch or path.

| Command | What you see and what to do |
| --- | --- |
| `/task <id>` | `worktree: released` confirms the checkout is gone. Otherwise the task shows its path; `git -C <project> worktree remove --force <path>` removes it. The start-up sweep removes saved worktrees older than 24 hours (`OMEGA_WORKTREE_SWEEP_MAX_AGE_H`). |
| `/continue-task <id> <message>` | If chat reports `worktree_released`, start a fresh lane with `/background coder <task>`. From a follow-up sent by the chat agent, the tool result reads `not delivered: bg-1 worktree was released (worktree_released). Next: /background coder <task>` (with your lane ID). |

| Docker Compose containers | What happens |
| --- | --- |
| Started by the lane in its worktree | Chat stops them before it deletes the worktree, also when you quit the full-screen chat or when the sweep removes an old worktree. The chat without the full screen leaves both to your next chat. They must carry the lane's own `COMPOSE_PROJECT_NAME`. |
| Of any other project | Never touched. To keep a stack running after the lane, have the lane start it with `docker compose -p my-stack up -d`. |
| After the stop | Containers, networks and volumes are kept. Chat prints the command that removes them. |
| Docker does not answer, or cannot stop one | Chat says so, with the command to run, and still deletes the worktree. When you quit, Docker gets about one second. When Docker is not running on this computer, chat says nothing. |

<details><summary>Source</summary>

The branch and the path are `packages/cli/src/chat/background-worktrees.ts:214-221`. The worktree is added at `packages/cli/src/chat/background-worktrees.ts:227` from `HEAD`, or from the base commit a task-tree lane passes (`packages/cli/src/chat/background-worktrees.ts:206`). Merge review is `packages/cli/src/chat/background-merge-review.ts:13-33`. The merge turn's instructions are `buildMergeBackgroundArtifactPrompt` (`packages/cli/src/chat/background-tasks.ts:1376-1393`); from a subfolder workspace `/merge-task` adds `backgroundMergeWorkspaceNote` (`packages/cli/src/chat/background-worktree-base.ts:345-368`) and prints its `outside` and `continue` lines (`packages/cli/src/chat/background-lane-surface.ts:314-337`). The sweep is `packages/cli/src/chat/worktree-sweep.ts:6-24`.

</details>

## Plan a task tree

`/task-tree run <task>` asks a planner for an acyclic tree of at most 8 nodes. Each node has an objective, role, lane, dependencies, success criteria and expected evidence.

- Roles: `researcher`, `coder`, `reviewer`, `integrator`, `memory_steward`, `critic` and `owner`.
- Lanes: `researcher` and `coder` run in the background; `society` runs a team (elastic by default); `direct` decides without tools from dependencies' evidence.
- A missing lane defaults from its role: `researcher` -> `researcher`, `coder` or `reviewer` -> `coder`, other roles -> `society`. A `reviewer` runs read-only.

For an [Omega request](#choose-how-turns-run), chat adds missing review, outside-research or synthesis nodes.

The run dispatches the first ready wave, then drives within its step and launch limits ([Options](#options)). Only finished trees end `done`; others report `not done` with next steps.

`/task-tree drive` (or `continue`) resumes the latest tree without re-planning, and `/task-tree` shows its state. Both take `--receipt-id <id>` for an earlier tree.

A run does not re-plan, auto-merge or claim verification (`verified: false`); coder edits wait for your merge.

<details><summary>Source</summary>

The plan schema is `packages/cli/src/chat/task-tree-tool.ts:30-60`, the node limit `packages/cli/src/chat/task-tree-tool.ts:91`, and the planner's reply is checked for ids, dependencies and cycles at `packages/cli/src/chat/task-tree-tool.ts:188-262`. The lanes are `packages/cli/src/chat/task-tree-plan-lanes.ts:10-64`: `laneForRole` picks a lane from the role, and `withExecutableDirectLanes` moves a dependency-free `direct` node, applied to every plan at `packages/cli/src/chat/task-tree-tool.ts:414-426`. The run's description and bounds are `packages/cli/src/chat/task-tree-run/tool.ts:21-78`, and the stop reasons `packages/cli/src/chat/task-tree-drive/types.ts:17-25`. The slash command's arguments are parsed at `packages/cli/src/chat/task-tree-surface/input.ts:55-298`: `drive` and `continue`, `--receipt-id` and the flags. Missing nodes are added to a draft tree about Omega only (`packages/cli/src/chat/task-tree-plan-fallback.ts:72-74`) at `packages/cli/src/chat/task-tree-plan-fallback.ts:167-300`. `/task-tree run` passes the request to the task-tree tool (`packages/cli/src/chat/slash-command-composition.ts:2648-2672`); the review node, its lane and its two objectives are `packages/cli/src/chat/task-tree-review.ts:30-95`. The plan becomes a `createAgentOrchestrationPlan` from `@omega/core` (`packages/cli/src/chat/task-tree-tool.ts:1-3`).

</details>

### Drive until done

| `--until-done` ends | Cause | `continue` names |
| --- | --- | --- |
| `done` | every node is done; meanwhile it drove on as lanes settled, printing each node state change | |
| time budget | `--budget-ms` ran out: no new step starts after it, and a step already running finishes first | `/task-tree drive --until-done` |
| step budget | `--max-steps` steps ran; the plan and its first wave are step 1 | `/task-tree drive --until-done` |
| merge review | nothing else can run; the rest waits for `/merge-task` | each `/merge-task <id>`, then `/task-tree drive --until-done` |
| blocked | a lane failed, went stale or was cancelled, so the nodes after it cannot start | for a failed or stale lane, `/task <id>` and `/resume-task <id>`; for a cancelled one, `/task-tree --json`; then `/task-tree drive --until-done` |
| a step failed, or no node changed | the failure text follows on a `why` line | `/task-tree drive --until-done`; after `dependency_base_conflict` or `dependency_worktree_missing`, each `/merge-task <id>` it names first; after `dependency_new_files_missing`, the `/code <objective>` of each lane it names first, in a chat at the repository root for a lane with a file outside a subfolder workspace ([Dependent lanes](#dependent-lanes)) |
| stopped | you stopped the command (Esc in the full-screen terminal); its lanes keep running | `/task-tree drive --until-done` |
| the run saved no tree | the planner chose a single path, the run failed, or you stopped it before it saved its tree (the bounded run ends `not done  this run saved no tree`) | `/tasks` when you stopped it after its lanes started, still running or settled (running the task again would start them twice or redo them); else ask it as a normal turn |
| (while running) | a step or wait with no other line for 15 seconds prints `still running`; without `--until-done` or `--json`, the run or drive prints `still working` every 15 seconds before it prints its receipt | |

<!-- include: examples/docs/chat/ch2/until-done.session -->
```text
/mode auto-edit
/task-tree run Write NOTE.md naming the test command, check it, then sum up --until-done
/tasks
/merge-task bg-1
/task-tree drive --until-done
```

<!-- verified-by: examples/docs/chat/ch2/until-done.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/until-done.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/until-done.ts timeout=120 -->
```text
/task-tree run --until-done:
  step 1: planned 3 nodes and dispatched the first wave
  step 2: started check (background)
  step 3: ran final (direct)
  not done (merge_pending): 2 of 3 nodes done
  merge: draft -> /merge-task bg-1
  continue: /merge-task bg-1, then /task-tree drive --until-done
/tasks: bg-1 coder done
/tasks: bg-2 researcher done (read-only)
  said: NOTE.md names `npm test`, which matches package.json.
/tasks: bg-3 direct done (read-only)
/merge-task bg-1: main agent ran file_write ok
/task-tree drive --until-done:
  done: 3 of 3 nodes done
```

### Dependent lanes

| The node depends on a lane that | Its lane starts from |
| --- | --- |
| changed files in its checkout | a commit of that checkout as it is, uncommitted and untracked files included (ignored files are not), made through a scratch index so the checkout, its index and its branch do not change; several such lanes are combined |
| went through `/merge-task` | your workspace's current files, your uncommitted and untracked ones included (ignored ones are not) |
| changed nothing, such as a researcher, society or direct node | `HEAD` |
| changed files whose checkout is gone, unmerged | nothing: the lane does not start, `dependency_worktree_missing:<id>`. No command runs a done lane again, and planning the same task again can reuse that lane. Run `/merge-task <id>`: its merge turn applies what the lane's artifact recorded (the diff of tracked files, cut at 6,000 characters; an unstaged new file's content went with the checkout), then `/task-tree drive --until-done` starts the lane from the workspace (for a lane that made new files and whose every merge changed nothing, see the next row) |
| made new files it did not stage, lost its checkout, and every `/merge-task` of it changed nothing (`no_changes`) | nothing while your workspace lacks those files: the lane does not start and the tree is not done. With `--until-done`, the `why` line names the lane, its node, how many of its new files are missing and the first three, such as `check: dependency_new_files_missing:bg-1 (draft): 1 new file not in the workspace (NOTES.md)`. `continue` is `/code <that node's objective>`, which has the main agent redo the work in your workspace, then `/task-tree drive --until-done`, which starts the lane from the workspace. A merge that applied any change is not checked. When `omega chat` runs in a subfolder of its repository, a new file inside the subfolder is named from the subfolder and looked for there, where `/code` writes it. A lane with a file outside the subfolder has its files named from the repository root, which the `why` line prints (`1 new file not in the workspace, 1 outside it; paths from the repository root "/work/project" (NOTES.md)`), and `continue` is `cd /work/project && omega chat, then in that chat /code <objective>, then in this chat /task-tree drive --until-done`: start `omega chat` at the root as you started this one, run the `/code` there, then drive here. A `/code` in the subfolder cannot bring such a file back: that holds for its file tools, and for its shell commands under the default `OMEGA_SHELL_CONFINEMENT=auto` (macOS Seatbelt and Linux Landlock), unless the repository is inside a temporary folder (`$TMPDIR`, `/tmp`, `/var/tmp`), which the confined shell may also write. Where shell confinement is off or unavailable, an approved shell command could write outside the subfolder. `/merge-task` from the subfolder names a lane's changes outside it, with the same `continue` line |
| changed the same lines as another dependency | nothing: the lane does not start, `dependency_base_conflict:<lanes>`. Merging only one leaves the other in conflict with your workspace, so `/merge-task` every lane it names (each merge turn applies its change to the workspace as it is), then `/task-tree drive --until-done` starts the lane from the workspace |
| changed files, in every case above | the lane's diff is its own change on top of that work: merge the dependency first |

<details><summary>Source</summary>

The loop is `driveTaskTreeUntilDone` (`packages/cli/src/chat/task-tree-run/until-done.ts:169-222`), with its defaults at `packages/cli/src/chat/task-tree-run/until-done.ts:17-29` and its last lines at `packages/cli/src/chat/task-tree-run/until-done.ts:281-293`. Its `continue` line is `continueCommandFor` (`packages/cli/src/chat/task-tree-run/until-done.ts:360-408`), which after a `dependency_base_conflict` or a `dependency_worktree_missing` names each `/merge-task` first, and after a `dependency_new_files_missing` each lane's `/code <objective>` (`packages/cli/src/chat/task-tree-run/until-done.ts:457-461`), run from the repository root for a lane with a file outside a subfolder workspace (`packages/cli/src/chat/task-tree-run/until-done.ts:415-421`). The command runs it at `packages/cli/src/chat/task-tree-run/until-done-command.ts:169-271`, and the bounded run's end lines are `packages/cli/src/chat/task-tree-run/until-done-command.ts:123-148`; a run that saved no tree continues with `/tasks` when it was stopped after its lanes started (`packages/cli/src/chat/task-tree-run/until-done-command.ts:84-102`). The flags are parsed at `packages/cli/src/chat/task-tree-surface/input.ts:143-145` (drive) and `packages/cli/src/chat/task-tree-surface/input.ts:239-241` (run), and `--budget-ms` alone is refused at `packages/cli/src/chat/task-tree-surface/input.ts:202-204` and `packages/cli/src/chat/task-tree-surface/input.ts:283-285`. A review node's read-only lane is `taskTreeLaneAgentId` (`packages/cli/src/chat/background-worktree-base.ts:37-43`); where a lane starts is `taskTreeLaneBaseFor` (`packages/cli/src/chat/background-worktree-base.ts:94-143`), built by `commitTaskTreeLaneBase` (`packages/cli/src/chat/background-worktree-base.ts:267-306`) through `snapshotCheckout` (`packages/cli/src/chat/background-worktree-base.ts:309-326`), and applied when a lane starts at `packages/cli/src/chat/background-runtime.ts:1918-1927`. A merged lane's new files are its recorded `??` paths (`packages/cli/src/chat/background-worktree-base.ts:129-133`), looked for at `packages/cli/src/chat/background-worktree-base.ts:274-275` by `taskTreeMissingNewFiles` (`packages/cli/src/chat/background-worktree-base.ts:196-213`), each where its name points (`taskTreeWorkspacePath`, `packages/cli/src/chat/background-worktree-base.ts:186-189`), and named by `taskTreeNewFilesMissingReason` (`packages/cli/src/chat/background-worktree-base.ts:161-168`).

</details>

## A team works a task inside chat

This example runs the loop in a small git project whose tests run with `npm test`.

<!-- include: examples/docs/chat/ch2/team.session -->
```text
/mode auto-edit
/task-tree run Add a CONTRIBUTING.md that tells contributors how to run the tests --route elastic --wait-ms 2000 --max-steps 6
/tasks
/merge-task bg-2
/task-tree drive --wait-ms 2000 --max-steps 6
/task-tree
/diff
```

`team.ts` pipes the session into `omega chat --json` with a scripted model and prints receipt summaries. The planner, lanes, worktree, approval gate and tools are real.

<!-- verified-by: examples/docs/chat/ch2/team.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/team.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/team.ts timeout=120 -->
```text
/mode auto-edit: auto-edit — file edits auto-approved; delete & shell still ask
/task-tree run: 3 nodes, waves survey -> draft -> check
  survey researcher researcher lane done          bg-1
  draft  coder      coder lane      merge_pending bg-2
  check  reviewer   researcher lane done          bg-3
  stopped: drive_merge_pending; verified: false
/tasks: bg-2 coder done (worktree omega/chat/<session>/bg-2-<uuid>): file_write ok
/tasks: bg-1 researcher done (read-only): file_read ok
/tasks: bg-3 researcher done (read-only): file_read ok, inspect_background_tasks ok
  said: bg-2 names `npm test`, which matches package.json. It is not merged yet: run /merge-task bg-2.
/merge-task bg-2: main agent ran file_write ok
  said: Applied CONTRIBUTING.md from bg-2. It tells contributors to run `npm test`.
/task-tree drive: survey done, draft done, check done; complete: true
/task-tree: 3 of 3 nodes done; complete: true; verified: false
/diff: CONTRIBUTING.md (new, 4 lines added)
```



1. The planner split the work into `survey` (read-only researcher), `draft` (coder) and `check` (read-only reviewer).
2. The coder wrote `CONTRIBUTING.md` in its worktree; the reviewer noted that it was unmerged.
3. The run stopped on `drive_merge_pending`: coder nodes wait for you.
4. `/merge-task bg-2` wrote the file through the approval gate, and the tree finished.

Without `/mode auto-edit`, both writes are refused: a piped session cannot ask. For a live model, set `OMEGA_LIVE_MODEL` to `vendor:model` with its key.

> [!CAUTION]
> This calls the vendor's API and bills your account.

<!-- verified-by: examples/docs/chat/ch2/chat.live.test.ts -->
```text title="Run by the live test, not by CI: calls Vertex AI"
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json \
  node --import tsx examples/docs/chat/ch2/team.ts
```

## Choose how turns run

`/route` sets how the next turns run. In the full-screen terminal the same control is `/workflow`.

| Route | What a turn does |
| --- | --- |
| `auto` (default) | Answers directly. The model starts agents when you ask for them or the work needs them. |
| `direct` | One agent every time. |
| `organism` | The full task tree; its society nodes run as an elastic crew. Here and on `society` and `elastic` the plan is the planner's plan for your request: only a request about Omega itself gets Omega's workstream contract, the `organism_status` check and the nodes the chat adds to a planned tree ([Plan a task tree](#plan-a-task-tree)). Such a request names Omega, its organism or chat OS, an Omega workspace package or an organism tool, or asks for a map of the chat's own capabilities; when the chat's workspace is Omega's own repository, a routed turn that names the repository, or one of its modules as a path (`packages/core/src/memory.ts`), a hyphenated module name (`chat-command`) or "the memory package", counts too, but a module name as a bare word ("core", "memory", "gateway") does not. A request that names neither Omega nor one of its modules, such as "fix the bridge fast", "complete handover doc" or "Audit diagnostics", is not about Omega. A `workstreamContract` that a `run_task_tree` call passes counts only when the call's own task is about Omega. For any other request with no planned tree, the chat runs a generic tree: inspect, then integrate, with research, implement, review or coordinate nodes when the request calls for them. Line mode (without `--json`) prints the plan before its first lane starts, with `added by Omega: <why>` under each node the chat added; the receipts keep the label. |
| `society` | A fixed-roster team for explicit delegated work. In line mode (`--no-tui`, or piped) the task tree plans the request and each society step of that plan runs one fixed-roster team, or the parallel teams below; the full-screen terminal runs the team directly for a turn its router does not send to the task tree. The chat derives parallel teams only for a request about Omega. On the workstream plan Omega builds itself for a distributed-worktree or a parallel roadmap and benchmark request, its society integration runs one team per Omega workstream (3 or 2). On a planned tree, a society step that is not an integrator or recommend step runs one team per workstream step it depends on; a planner's integrator or recommend step does not fan out, and a node the chat added to a planned tree does not fan out or seed a team. Teams a tool call names in `parallelTeams` (any number; more than 4 share one limit of 16 model calls at once, as many as 4 teams run, or `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY` when it is set, their planning included) run as given on a fixed-society step, for any request, an integrator included; an elastic step drops them. |
| `elastic` | The recommended multi-agent route: an adaptive team sized to the work. Line mode plans the request with the task tree, as for `society`, and each society step runs one elastic team. |

`/route last` prints the last routing receipt. Aliases: `single` (`direct`), `task-tree` (`organism`), `fixed` (`society`), `team` or `parallel` (`elastic`).

On `auto`, [the model decides about agents](index.md#how-agents-work-together-inside-it). To be sure of agents at a terminal, run `/task-tree run <task>` or choose a route. In a script (piped input or `--json`), an explicit request such as "use the task tree" goes to it.

Starting a task tree needs consent. In the full-screen terminal, an explicit request, a multi-agent route or team replies count as consent unless the directory runs reduced; otherwise a card asks. Consent to plan does not approve lane edits or commands.

<details><summary>Source</summary>

The routes, aliases and descriptions are `packages/cli/src/chat/workflow-route-override.ts:3-74`, and what line mode does on a team route is `packages/cli/src/chat/workflow-route-surface.ts:22-32`. Whether a request is about Omega is `taskTreeRequestConcernsOmega` (`packages/cli/src/chat/task-tree-planning-intent.ts:137-171`), with Omega's repository and the code-like forms of its module names at `packages/cli/src/chat/task-tree-omega-workspace.ts:67-122`; a tool call's contract is checked against its own task at `packages/cli/src/chat/task-tree-planning-intent.ts:173-186`, applied at `packages/cli/src/chat/task-tree-run/input.ts:89` and `packages/cli/src/chat/task-tree-dispatch/dispatch.ts:155-159`; the generic tree is `packages/cli/src/chat/task-tree-plan-fallback.ts:89-165`; the nodes the chat adds are labelled at `packages/cli/src/chat/task-tree-plan-labels.ts:40-58`, and line mode prints the plan at `packages/cli/src/chat-command/member-tool-bridge.ts:64-77` from `packages/cli/src/chat/task-tree-plan-labels.ts:66-84`. Parallel teams, named or derived, are chosen at `packages/cli/src/chat/task-tree-society-parallel-teams.ts:69-157`. The explicit-request rule is `packages/cli/src/chat/organism-workflow-choice/explicit-request.ts:4-25`, with the capability questions at `packages/cli/src/chat/organism-workflow-choice/explicit-request.ts:207-221`, and the signal opt-in, by variable or by route, `packages/cli/src/chat/organism-workflow-choice/auto-route.ts:1-23`, applied in line mode at `packages/cli/src/chat-command.ts:3154-3155` and in the full-screen terminal at `packages/cli/src/chat/tui/live-controller.ts:9712`. The orchestration consent is `packages/cli/src/chat/approval-gate.ts:506-567`, bound to the turn at `packages/cli/src/chat/tui/live-controller.ts:4087-4094`.

</details>

## Teams inside the full-screen terminal



| Command | What it does |
| --- | --- |
| `/society-mode` with `on`, `elastic`, `auto` or `off` | Controls team replies; bare `/society-mode` toggles. In `auto`, a zero-call heuristic picks one agent, a fixed team or an elastic team. `--society-auto`, `--no-society-auto` and `OMEGA_SOCIETY_AUTO` (`1` or `0`) set the launch default. |
| `/society-mode status`, `/society-mode last` | The first shows the route, the second prints the last routing receipt. |
| `/talk <role>` | Directs messages to one member while keeping team replies on. Bare `/talk` lists members, and `/talk all` (`off`, `none`) resets. |
| `/society-config depth <0-4>`, `/society-config agents <n>` | Cap split depth and member count. More than 10 agents need the same command a second time; it says first at which limit they all stop. |

- A fixed team runs `runSocietyTree` with a recalled, model-derived or default roster (`manager`, `researcher`, `implementer`, `critic`).
- An elastic team runs one member per independent part through `runElasticSociety`, then joins the answers.

Short questions get a direct answer in every team mode. Messages of 14 words or fewer (like "What happened?", "status" or "how's it going?") go to one agent when they contain no file, link, `@` mention, work order or analysis words; "What are the pros and cons of these two caching approaches?" does not. On a team route, chat then prints `answered directly — conversational question — answered directly, no agents assigned. Say "use the team" to fan this one out anyway.`

Include "use the team", "fan this out", "in parallel" or "split this up" to lift that check for one turn. The members of these team replies only read, unless a fixed team works in copies (`/society-config member-copies on`). So a request that changes files goes to one agent: `answered directly — this task changes files or runs commands, and team members can only read, so one agent does it.` That agent can still start a [team that writes](#agents-that-write-files) with `delegate_to_society`, which refuses small talk: `This is a conversational turn — answer it directly. delegate_to_society is for decomposable multi-lane work.`

In a delegated team, parts that name `files` write them and the others only read. 16 agents work at the same time, up to 32 when you ask for more, 4 under a cost limit, and they slow down together when the provider refuses calls. In a team of up to 8, agents can ask each other with `ask_member`. Unrequested delegation asks first, and is declined where nobody can answer outside `full-access`. Members use the same approvals.

Before more than 10 agents start for one message, chat asks: how many, how many at the same time, and the cost where the price is known. From 21 agents on you can also start with 10 first. A no holds for every way of starting agents until you write again. Under `full-access`, scripts and `wide_research` start without the question. A run nobody can answer goes on and says so on stderr.

A member's `FORGED_TOOL:` tool is saved after its offline, read-only tests pass and any approval card settles ([team tools](mcp-plugins-and-skills.md#let-the-agent-build-its-own-tools)).

Teams recall prior verified solutions and save newly verified ones. Runnable code blocks are checked by exit code; `bash` and `python` require `OMEGA_SOCIETY_VERIFY_UNCONFINED` (below). Failed results are not saved, and unchecked answers stay unverified hints.

### Agents that write files

In `delegate_to_society`, a part that names `files` writes them, in a copy of the folder. No file belongs to two parts. Where edits ask when the agents are done, one question names every file before your folder changes. In plan mode nothing comes in.

In the full-screen chat such a team works beside the chat, as a team that only reads does. You go on writing, ask how it is going, or start another team; its results come in a later turn.

- While it works, the main agent and other teams cannot change its files.
- It keeps the permissions it started with: a looser level that you choose later does not reach it, a stricter one does.
- Under `--max-budget-usd` one team works after the other. In line mode, in scripts and with `-p`, a team holds the answer until it is done.
- Tool rules apply to each file as it is read or written, by the name it has in your folder.
- `PreToolUse` hooks run before each write in the copy, `PostToolUse` and `FileChanged` hooks once for each file that has arrived.
- These agents run no commands: the chat runs the tests. `/undo` takes all files back together, and `/undo <file>` takes back one.
- Files that you do not take are kept in `.omega/society-copies`, also after a stop or a crash. Write "bring them in" to see them again: no agent starts.
- In a chat started in your home folder, such a team works in one folder below it: the one you name, or a new one such as `~/space-game`. Before it uses a folder of yours that you did not name, Omega asks, and the answer then waits for the team. Nothing else there is touched.

### See who does what: `/team`

`/team` opens the team board. Up and Down move, Enter opens, Esc goes back.

| On the board | What it shows or does |
| --- | --- |
| `/team` | Works before there is a team (it says what one is), while it works and afterwards. It sends no request; `status`, `show` and `list` behind it do the same. `/team <job>` asks the model for a team for that job, and the line under the input says so. `/team stop` asks, then ends all helpers of the team that works, background lanes too. When another team works beside it, the question says how many go on there, and `/team stop` again ends those |
| The row in the chat | How many helpers work and what one of them said last. While Omega works it is one of the rows above the input; afterwards it is a row of its own until your next message, and longer while lanes work in the background. For a message with a team `Ctrl+O` opens the board, `/team` always; Ctrl+A opens it too, on an empty line while they work |
| The team | Who works for whom, and for each helper what it does now, for how long and with how many tokens. `?` is a count the provider did not send, `≥` one that is not complete, `–` one that has not begun. A silent helper stays "working", with the time since it was last heard. A team that is longer than the window has a row for each group of helpers, by team, role or folder, with how many are done, work and failed, their tokens and what they cost; Enter opens the group |
| The files | Which file a helper changes, or has read last. A line below the list opens all changed files with who changes them, the ones that several change first. A change made by a command is not seen |
| The messages | A line below the list opens them, in order of time: tasks, questions between helpers, answers, results, failures. Down reads a long one to its end |
| An opened helper | Its task, its steps with their output, its messages; below them "Write to it", "Stop it" and "Back", where possible. A stop asks first, No is marked. Move with the arrow keys and choose with Enter or a click |
| An agent that needs your yes | Stands first, and its name is on the question. No question opens over the board: Enter on its row leads to it, and the board comes back after your answer. Its row says how long the question waits. The agent's time stands still until your answer, so it does not end while it waits for you, and it has the rest of its time after that |
| Stopping | While the answer waits for helpers, the first Esc in the chat asks and the second stops them all; a stopped helper cannot go on. Teams beside the chat and background lanes go on after Esc: `/team stop`, or the stop row on the page of one of them, stops them. For a fixed team (`/society-mode on`), the page of a helper has rows chosen with Enter: "Write to it", "Stop only this one" and "Pause it", after which it begins no new task and goes on with the one it works on. "Hold the team" on the page of the team does the same for all of them. The row then reads "Let it go on" or "Let the team go on". "Sort and filter" and "Save or shorten messages" are rows of the team's page too |
| Afterwards | How each helper ended and why. One that says itself, in English, that it could not do its part is "could not" and not "done", with its own sentence. The board has all of this also in a chat you resume on another day. The team is kept in the chat's folder under `tool-output` and is deleted with the chat. A very long one is read while you can go on, and the board says how much of it is read |
| Tried again | A helper that a recoverable error ends gets one automatic second try and goes on from what it had. A task that an elastic team gives out once more keeps its row, with the number of tries |
| `wide_research` | Each item is one helper that can only report. Here and in an elastic team the board says how many tasks are done out of all, and after a stop or a time limit how many were never begun |
| Background lanes | Stand on the board of the message that started them, with what they read at once below them, until the last one ends. They make their first request one after another: until its turn comes a lane is "waiting", and one that is stopped before that is "not begun". Lanes you start with `/background` have a page of their own; "Everything in this chat" leads to the earlier ones |

Preview without a key via `omega chat --tui --demo`, `/society-mode on` and any prompt, or follow the [terminal agent tutorial](../tutorials/terminal-agent.md). `/society` inspects team setup.

<details><summary>Source</summary>

The society launch defaults are `packages/cli/src/chat/tui/live-controller.ts:1006-1031`; the gate is `packages/cli/src/society/engagement-gate.ts:1-9`. The roster is `packages/cli/src/society/roster.ts:1-24` and the static team wraps `runSocietyTree` (`packages/cli/src/society/run-society.ts:1-9`). The elastic team is `packages/cli/src/society/elastic-turn.ts:1-17` and calls `runElasticSociety` at `packages/cli/src/society/elastic-turn.ts:466`. `/society-mode` and `/talk` are parsed at `packages/cli/src/chat/tui/slash.ts:860-909`; `status` shows the route at `packages/cli/src/chat/tui/App.tsx:6396-6401`, and `/talk` is handled at `packages/cli/src/chat/tui/App.tsx:6455-6493`. The delegation wiring is `packages/cli/src/chat/delegate-society-wiring.ts:1-24` and `packages/cli/src/chat/delegate-society-wiring.ts:379`; the fan-out limits are `packages/core/src/fan-out-limits.ts:46-55`, and an out-of-range value throws at `packages/core/src/fan-out-limits.ts:69-78`. The shared brain is `packages/cli/src/society/brain.ts:1-10` and the execution check `packages/cli/src/society/execution-verifier.ts:1-15`; what a team saves, whether it is marked verified, and the skip of a substituted plan, is `packages/cli/src/society/society-turn.ts:536-592`, and for the elastic team `packages/cli/src/society/elastic-turn.ts:648-680`; the note on a substituted plan's answer is `packages/cli/src/society/society-turn.ts:594-598`, and the elastic team's `packages/cli/src/society/elastic-turn.ts:592-597` and `packages/cli/src/society/elastic-turn.ts:643`. The tool line and its tests: `packages/cli/src/society/society-turn.ts:310-319`, `packages/cli/src/chat/forged-tool-tests.ts:1-123` (the budget refusal at `:147-153`), `packages/cli/src/chat/forged-tools.ts:173-259`. The demo's scripted team run is `packages/cli/src/chat/tui/mock-controller.ts:68-111`. The views are `packages/cli/src/chat/tui/components/TodoPanel.tsx:2-6`, the team board `packages/cli/src/chat/tui/team-draw.ts:1-4` with its rows `packages/cli/src/chat/tui/team-rows.ts:1-9` and what is kept of it `packages/cli/src/chat/tui/team-log.ts:1-6`, and the ⌃A binding `packages/cli/src/chat/tui/keybindings.ts:62`. The short-question check is `isConversationalTurn` (`packages/cli/src/society/engagement-gate.ts:230-271`), with its 14-word limit at `packages/cli/src/society/engagement-gate.ts:186` and the phrases that lift it at `packages/cli/src/society/engagement-gate.ts:141-144`; the plan applies the read-only check and then the short-question check to the typed words at `packages/cli/src/society/engagement-gate.ts:282-305`, and the read-only check is `packages/cli/src/society/read-only-team-floor.ts:160-181`. The terminal builds the plan and prints the notice at `packages/cli/src/chat/tui/live-controller.ts:9877-9919`, and keeps a "use the team" turn under `/route society` or `/route elastic` in its own team at `packages/cli/src/chat/tui/workflow-task-tree-entry.ts:36-44`. The `delegate_to_society` refusal is `packages/cli/src/chat/delegate-society-wiring.ts:441-457`.

</details>

## Schedule a prompt

In the full-screen terminal, `/schedule` runs a prompt later, on a repeat, or when something happens:

- `in <duration>` and `every <duration>`, with durations such as `30s`, `5m`, `2h` or `1d`, and `at <time>` with an ISO time.
- `when-file <path>` fires once the file exists, and `when-url <url>` once the URL answers with a 2xx status.
- `when <command> then <prompt>` fires once the command first exits 0. The sandbox and the [rules for tools](managed-settings.md) check the command when you create the schedule and at each run. A refused command is not scheduled, or stops its schedule; a risky one, or one that a `tools.ask` rule names, asks you first.
- `on-event <name>` fires on `/schedule fire-event <name>`.
- `list` shows the schedules, and `cancel <id>` removes one.

A plain prompt that fires runs as a turn and sends a `schedule-fired` notification in full-screen chat. The model can schedule with `schedule_task`, which asks first.

Line mode stores `in`, `at`, `every` and `on-event` schedules in `.omega/scheduled-tasks.json` and checks for due tasks at startup and between input lines. It has no monitors or `fire-event`.

| What happens | What the chat does |
| --- | --- |
| A task is due while several windows are open. | One of them runs it, once. |
| Several tasks are due together. | They run one after the other. |
| `.omega/scheduled-tasks.json` cannot be saved, for example on a full disk. | The chat says so once. No task of the file starts until Omega can save that it is taken. A task that only this chat holds still runs here, unless a task of the file waits for it. |
| A due task comes from a chat on a model of your own computer or server, and this chat's model is elsewhere. | The chat says so once and does not send it. The task runs in the next chat on such a model. To send it here, schedule it again in this chat. A task that an earlier version of Omega planned does not say where; it runs as before when this folder was trusted then and nothing on this computer speaks of a model of your own. |
| The saved workflow of a schedule is not loaded in this chat, for example because its file is gone or was saved after the chat began. | The chat says so once and the task stays due: it runs in the next chat that has it. The same holds for one that waits for another task or for an event: it is due from the moment that task has started or the event came. |
| A window is killed while a task runs, or is killed or closed while a task waits its turn. | The next window you open names the task with its prompt. That run is not repeated. A script start (`--json`, a prompt argument, a pipe) leaves the notice for you. |
| A full-screen window is killed or closed while a one-time prompt waits at its first approval card, before it changed anything. | The prompt is not used up: it is due again, and one other window names it and asks. It runs once, after your answer. Tasks chained to it still wait for it. |

### Scheduled tasks run prompt text only

A schedule can target a saved workflow: put `workflow /<name> [input]` after the trigger, as in `/schedule every 1d workflow /nightly release notes`. Each fire reloads the file and starts it as a background lane; an invalid edit is refused for that run. Without an open chat, the workflow stays due.

Otherwise the target is plain prompt text.

| What to run | What you see and what to do |
| --- | --- |
| In `omega chat` or `omega chat --no-tui`, enter `/schedule in 5s /help`. In line mode, enter `/schedule list` after five seconds. | A scheduled prompt whose first non-space character is `/` is skipped when due. Text mode reports: `Scheduled task skipped: a scheduled task runs prompt text only, so its slash command (/help) did not run. Next: edit the task in .omega/scheduled-tasks.json to plain prompt text, or type the command yourself.` |
| To check a quick-shell line, enter `/schedule in 5s !echo hello`. In line mode, enter `/schedule list` after five seconds. | A scheduled prompt whose first non-space character is `!` is also skipped. Text mode reports: `Scheduled task skipped: a scheduled task runs prompt text only, so its shell line (!echo) did not run. Next: edit the task in .omega/scheduled-tasks.json to plain prompt text, or type the command yourself.` This rule applies to the prompt after `then`, not to the command that a `when` monitor checks. |
| Check `/schedule list` after the skip. | The skip consumes a one-shot or advances a recurring task to its next time. It emits no `task:<id>` completion event, so dependent tasks do not fire from the skip. `omega chat --no-tui --json` skips it without a notice record. Run `/help` directly for command output, or create a replacement such as `/schedule in 5s Summarize the project README`. |

<details><summary>Source</summary>

The grammar is `parseScheduleCommand`, `packages/cli/src/chat/scheduler.ts:115-266`. Firing, and the sandboxed command run, are `packages/cli/src/chat/tui/live-controller.ts:3631-3719`; every schedule is created through `packages/cli/src/chat/tui/live-controller.ts:3738-3751`, which checks a command at `packages/cli/src/chat/schedule-monitor-admission.ts:94-130`. The model's tool is `packages/cli/src/chat/schedule-tool.ts:1-84`. Both terminals keep schedules in `.omega/scheduled-tasks.json` in a trusted folder; in any other folder they stay in memory for the session (`packages/cli/src/chat/tui/live-controller.ts:3602-3604`). Line mode writes the file, in a trusted folder only, in `packages/cli/src/chat/schedule-surface.ts:75-126`, checks it at `packages/cli/src/chat-command.ts:2385-2445`, and answers a bare `/schedule` with `packages/cli/src/chat/schedule-surface.ts:166-207`.

</details>

## Options

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `/task-tree run --route <route>` | `elastic`, `society`, `background`, `direct`, `auto` | `elastic` | Which nodes the drive advances: `elastic` runs background lanes, then direct nodes, then society nodes as an elastic crew; `society` runs society nodes as fixed teams; `background` and `direct` advance only those lanes; `auto` is a fixed-society compatibility route |
| `/task-tree run --wait-ms <n>` | whole number | `0` | How long the run waits for fast lanes, at most 2000 ms |
| `/task-tree run --max-steps <n>` | whole number | `3` | How many drive steps follow the dispatch, at most 6 |
| `/task-tree run --max-launches <n>` | whole number | `3` | How many newly unblocked lanes one step may start, at most 4. `/task-tree drive` takes these four flags too |
| `/task-tree run --until-done` | flag | off | Stops when every node is done or a limit is reached. Prints one line per node state change; with `--json`, one `taskTreeProgress` record per line, the outcome last. With it, `--max-steps` is the whole command's step budget (`24`, at most 100) and `--wait-ms` the longest wait between checks (`1000`, at most 10000). `/task-tree drive` takes it too |
| `/task-tree run --budget-ms <n>` | whole number | `900000` | The `--until-done` time budget, at most 4 hours: no new step starts after it, and a step already running finishes first. Refused without `--until-done`. `/task-tree drive` takes it too |
| `/task-tree drive --receipt-id <id>` | receipt id | the latest tree | Which tree to continue; `/task-tree --receipt-id <id>` shows one |
| `/route <route>` | `auto`, `direct`, `organism`, `society`, `elastic` | `auto` | How the next turns run, as in the table above |
| `/mode auto-edit` | permission mode | `default` | Lets file edits through the approval gate. A lane can use it only if the mode was active when that attempt started, continued, or resumed. |
| `OMEGA_BACKGROUND_LANE_VERIFY` | `1` or unset | unset | `1` removes the background run's skeptic skip, if its runtime has a verifier. The model skeptic reviews completion claims, not a correctness guarantee. With the model skeptic, each checked answer adds one model call; an objection or a failed skeptic call can add repair and recheck calls. Leave the variable unset (or remove it) to keep the background skip. [Foreground check-call details](index.md#answer-display-and-check-calls) |
| `OMEGA_WORKTREE_SWEEP_MAX_AGE_H` | hours | `24` | The age after which a worktree that holds no unsaved work is swept |
| `OMEGA_CHAT_ORGANISM_AUTO` | `1` or unset | unset | `1` routes turns to the task tree on complexity signals, not only when you ask |
| `--society-auto`, `OMEGA_SOCIETY_AUTO` | flag; `1` or `0` | off | Starts the full-screen terminal with team replies on `auto` |
| `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY` | whole number from 1 to 32 | unset | Fixes how many agents of a team work at once. Any other value stops the chat at startup |
| `OMEGA_SOCIETY_MAX_WALL_CLOCK_MS` | whole number of milliseconds from 1 to 2147483647 | `1800000` | The time of a fixed team's reply: roster, members and synthesis. It begins anew when a member finishes its part, and stands still while all who work wait for you or for the model; any other value fails the reply with an error that names the variable |
| `OMEGA_SOCIETY_SHARE_TOOLS` | `1` or `0` | `0` | `1` lets a fixed team's members share a tool one of them writes on a `FORGED_TOOL:` line with its tests. The plane publishes the tool if its tests pass, even without `"publish": true`. Its tests and calls run confined, as the paragraph under this table says. The terminal passes no approval handler, so each call of a shared tool is refused, and a member that runs through the chat's tool runner sees it as advisory text only |
| `OMEGA_SOCIETY_VERIFY_UNCONFINED` | `1` or `0` | `0` | `1` lets the execution check run `bash` and `python` answers, with no approval, and chat says so at startup (on stderr with `--json`). They inherit only `PATH`, `HOME` and temp variables, and have network. `bash` runs in the workspace: it reads any file you can (on macOS the kernel denies `~/.ssh`, `~/.aws`, `~/.gnupg` and `~/.config/gcloud`, unless `OMEGA_SHELL_CONFINEMENT=off`) and writes the workspace and temp folders on macOS (Seatbelt) and Linux 5.13+ (Landlock), or anywhere you can without kernel confinement (`OMEGA_SHELL_CONFINEMENT=off`). `python` runs on macOS only, in its own temp folder: it reads any file you can and writes only there and in temp folders. With `0`, empty or unset, they are not run and the answer stays unverified. `node` answers run either way, only confined: in their own temp folder, reading only it, with no network and only `PATH`, `HOME` and temp variables; where the host cannot hold that (Linux or Windows with Node older than 25) they are not run. Any other value is refused with an error that names the variable and the values it takes: line-mode chat stops at startup, and the full-screen chat says so at startup, fails a team run that would check its answers, and answers `TUI-BRIDGE-001` to the slash commands it runs offline when its session failed to start |
| `OMEGA_SOCIETY_TREE` | set or unset | unset | Keeps the team above the input while it works |

Shared tools' tests and calls run model-written code as `node` subprocesses in one temp folder; each can read the others' scripts. They inherit only `PATH`, `HOME` and temp variables (on Windows also `SystemRoot` and `WINDIR`). Access depends on the platform:

- **macOS:** it reads only that folder (Node's permission model). The kernel (Seatbelt) also denies it every socket and these home credential paths: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gcloud`, `~/.netrc`, `~/.docker`, `~/.kube`, `~/.git-credentials`, `~/.config/gh`, `~/.npmrc`, `~/.pypirc` and `~/.azure`. It has no network, unless a home path contains a double quote or backslash: Seatbelt is then off, and with a permission-capable Node older than 25 the report says `HAS network`.
- **Linux and Windows:** only Node's permission model limits its reads to that folder, not the kernel. Node documents that model as a seat belt for trusted code, not as protection from malicious code. With Node 25 or later it has no network; with an older Node it has network, and Omega prints a warning once.
- **A `node` without the stable `--permission` flag** (older than 22.13, or 23.0 to 23.4): on Linux and Windows the code does not run, because nothing can limit its reads. On macOS it runs with the kernel's denials only.

Omega gives shared tools no network wherever the host can refuse it, so a tool that needs the network is written by hand and registered as an ordinary tool ([Tools](../components/tools.md)). For untrusted tool code, run Omega in a container or a VM, or use the [Docker sandbox](../components/sandbox.md#dockersandbox).

<details><summary>Source</summary>

The protected paths and the network rule: `packages/cli/src/society/share-tools-sandbox.ts:54-67`. The command it builds: `packages/cli/src/society/share-tools-sandbox.ts:176-207`. What it reports, the refusal and the warning: `packages/cli/src/society/share-tools-sandbox.ts:224-282`. The turn builds it for both the tests and the calls at `packages/cli/src/society/society-turn.ts:135-139`.

</details>

The run's other bounds: an elastic node gets 6 members by default and at most 8, runs 3 at a time by default and at most 6, and a delegated team recurses at most 4 levels deep.

Team members ask each other. The fixed team (`/route society`, `/task-tree run --route society`, team replies) and a `delegate_to_society` delegation run with core's `askMember: true`: up to 2 asks per member per subtask, with up to 60 seconds to wait for each reply, or less if the subtask's time runs out first. A member of these teams may work for 20 minutes. Time in which it waits for you or for the model does not count. After 2 hours it ends in any case; only the time it waited for you is added.

The ask is the `ask_member` tool, in line mode as in the full-screen terminal; a member that cannot ask is told why in one line. These teams run no peer review rounds (`maxPeerRounds: 0`). Elastic crew members do not ask each other, and are told so.

## How it behaves under failure

- Unknown sub-agents are refused: `/delegate reviewer <task>` returns `status: "unknown-agent"` with valid agent names.
- Valid AgentSpec JSON files in `.omega/agents` join the roster under their `id` in a trusted directory. They share chat's model and sandbox, read-only unless `tools` names chat tools (which keep the approval gate). Duplicate `id`s are skipped, and `.claude/agents` files are listed only.
- Outside git, coder lanes run read-only (`worktreeUnavailableReason: "not_git_workspace"`).
- A disallowed lane tool call records `ok: false` with a reason, and the lane continues.
- Invalid planner output (non-JSON, under two nodes, unknown dependency, cycle) falls back to a minimal inspect-then-integrate tree.
- Piped sessions decline task trees that a turn starts; `/task-tree run` still works.
- `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY` that is no whole number from 1 to 32 exits at startup with `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY must be an integer between 1 and 32`.

## Limits

> [!WARNING]
> **Limits.**
>
> - The task tree dispatches and drives work but does not verify it, and an elastic team's check only confirms the answer is not empty.
>
>   Review lanes and merge review are how results are checked.
>
> - Past a chat budget, no further society-route or task-tree member starts; `delegate_to_society`, `plan_task_tree` and `wide_research` are unbound.
>
> - Kernel read confinement of secret paths is macOS Seatbelt (or an optional Linux mount namespace); on Linux 5.13+ Landlock confines shell writes, and hosts without Landlock fall back to the [command-line check](approvals-and-safety.md).
>
> - `/background @name <task>` refuses a name that is no agent. A file at the beginning of a task, such as `@src/file.ts`, stays part of the task.
>
> - The full-screen views and the full-screen `/schedule` are described from the source; the docs tests drive line mode.
>
## Related

<!-- cards -->
- [Society](../orchestration/society.md): `runSociety`, `runSocietyTree` and the mesh bus the chat's teams are built on.
- [Scale workers elastically](../how-to/multi-agent/scale-workers-elastically.md): `runElasticSociety`, which runs the chat's elastic teams.
- [Let a model delegate](../how-to/multi-agent/let-a-model-delegate.md): `delegate_to_society` in your own agents.
- [Verify a task tree](../how-to/multi-agent/verify-a-task-tree.md): the library's task tree, which accepts a node only when your check passes.
<!-- /cards -->

## Next steps

<!-- cards -->
- [Slash commands](slash-commands.md): every command, with what it sends to the model.
- [MCP servers, plugins and skills](mcp-plugins-and-skills.md): give the team more tools.
- [Customize the terminal agent](customize.md): theme, keys and notifications for long runs.
<!-- /cards -->
