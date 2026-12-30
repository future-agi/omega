# Operate a desktop app with an agent
<!-- page: type=tutorial status=ready evidence=ci applies-to=sdk -->

> **Experimental package surface:** `@future-agi/omega-computer-use-provider`. These entry points may change in a minor release without a deprecation period; pin the version and review the changelog.

> Install the published computer-use provider with `npm install @future-agi/omega-computer-use-provider @future-agi/omega-core`.

Build a computer-use agent: it operates a Linux desktop by looking at screenshots and using the mouse and the keyboard, the way a person does. The desktop runs in a Docker container with no network, so the agent does not touch your own screen. It opens an editor, types a note and saves it, and you check the note on the desktop's disk. Then you limit which apps it may open and approve each click and keystroke yourself.

## What you'll build

<!-- learn -->
- How to start a sandboxed desktop the agent can see and operate, and what it can reach
- How an agent turns screenshots into clicks and keystrokes, and how each one is numbered in a session record
- How to check what the agent did on the desktop itself, not from what it says
- How to limit the apps it may open, and make a person approve each action
<!-- /learn -->

Three steps, each a complete program. At the end the agent tries to open a terminal it may not use, types a note in the editor with a person's approval, and a person refuses the click on Save, so nothing is written:

```text title="Captured on 2026-10-08 (Colima on macOS): checkpoint.ts 3"
asked a person: open_app editor (medium): yes
asked a person: click 300,300 (medium): yes
asked a person: type "Hello from Omega" (medium): yes
asked a person: click 57,32 (medium): no
#1 session.started (1280x800)
#2 action.refused computer_open_app open_app terminal ('terminal' is not an allowed app; allowed: editor)
#3 action computer_open_app open_app editor -> xedit
#5 action computer_wait wait 1500ms -> xedit
#7 action computer_click click 300,300 -> xedit
#9 action computer_type type "Hello from Omega" -> xedit
#11 action.refused computer_click click 57,32 (refused by the approver)
answer: I typed the note, but a person refused the click on Save, and the terminal is not allowed.
note.txt: not saved
```

Level: intermediate. Uses: [Computer use](../integrations/tools/computer-use.md), [Approvals and human in the loop](../components/approvals-and-hitl.md).

The project, as it sits in the repository:

<!-- tree: examples/docs/tutorials/computer-use -->

## When to use

- **The work is only possible through an app's screen.** A desktop program with no API, no command line and no file format you can write yourself. See [step 2](#2-let-an-agent-operate-the-editor).
- **You need to see what an agent would do in an app before it does it.** Every action is numbered in a session record, with a screenshot after it. See [step 2](#2-let-an-agent-operate-the-editor).
- **A person must approve each click and keystroke.** See [step 3](#3-approve-each-action).

## When not to use

- **The app is a web site.** Drive a browser instead: the agent reads the page as text and names the element to click, which is faster and more reliable than pixels. See [Browse the web inside an allow-list](browse-the-web.md).
- **The app has an API or a command line.** Call it as a tool ([Call a REST API](../how-to/tools/call-a-rest-api.md)) or run it in a [sandbox](../integrations/tools/sandboxes.md). Each screenshot costs a model call, and a click can miss.
- **You want the agent to operate your own computer.** Omega's computer use runs only in the container's desktop; nothing here controls the host's screen, mouse or keyboard.

## Before you start

- Install published packages: `npm install @future-agi/omega-computer-use-provider @future-agi/omega-core`. Snippets use these names; run a saved block with `npx tsx main.ts`. Fixture: `examples/docs/tutorials/computer-use/`.
- Docker, or another runtime with a Docker-compatible CLI such as Colima or Podman, and the desktop image, built once:

<!-- verified-by: examples/docs/tutorials/computer-use/checkpoints.test.ts -->
```bash
docker build -t omega-computer-use:local docker/computer-use
```

- No API key. Every Checkpoint below drives the real desktop container, with a scripted model in place of a vision model: only the model is scripted. [Run it on a real model](#run-it-on-a-real-model) switches to Gemini on Vertex AI or another vision model.
- Read [Quickstart](../get-started/quickstart.md) first if you have not run an agent.

Run it from your checkout: the steps live in `examples/docs/tutorials/computer-use/`. The first command runs every Checkpoint as a test against the real container, and the second prints one step's Checkpoint:

<!-- verified-by: examples/docs/tutorials/computer-use/checkpoints.test.ts -->
```bash
OMEGA_COMPUTER_USE_DOCKER_LIVE=1 node --import tsx --import ./examples/docs/_shared/preload.ts \
  --test examples/docs/tutorials/computer-use/checkpoints.test.ts
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/computer-use/checkpoint.ts 1
```

Without `OMEGA_COMPUTER_USE_DOCKER_LIVE=1` the test file runs only the checks that need no container.

## 1. Start the desktop

`DockerDesktop` starts one container from the image and drives it through `docker exec`. Start it, take a screenshot, and look at what the container can reach:

<!-- include: examples/docs/tutorials/computer-use/01-start-the-desktop.ts#L3-L28 -->
```ts
import { DockerDesktop, pngSize, type DockerDesktopOptions } from "@future-agi/omega-computer-use-provider";

export async function main(options: DockerDesktopOptions = {}) {
  const desktop = new DockerDesktop(options); // (1)
  try {
    await desktop.start(); // (2)
  } catch (error) {
    console.log(`no desktop: ${(error as Error).message}`); // (3)
    return undefined;
  }
  try {
    const shot = pngSize(await desktop.screenshot()); // (4)
    const devices = (await desktop.readFile("/proc/net/dev")).split("\n").slice(2);
    const networks = devices.map((line) => line.split(":")[0]!.trim()).filter(Boolean); // (5)
    const status = await desktop.readFile("/proc/self/status");
    const uid = /^Uid:\s+(\d+)/m.exec(status)?.[1]; // (6)
    console.log(`screen: ${desktop.screen.width}x${desktop.screen.height}`);
    console.log(`screenshot: ${shot?.width}x${shot?.height} png`);
    console.log(`apps: ${desktop.apps.join(", ")}`);
    console.log(`network interfaces: ${networks.join(", ")}`);
    console.log(`runs as uid: ${uid}`);
    return { shot, networks, uid };
  } finally {
    await desktop.stop(); // (7)
  }
}
```

<!-- annotations -->
1. Each desktop is a new container. Options set its name, screen size, apps, memory and CPU limits, and the container CLI (`dockerPath`).
2. Starts the container and waits for the display and the window manager to start.
3. With no runtime, or no image, it says why. The image's error names the `docker build` command.
4. The whole screen as a PNG, the same picture the agent gets.
5. The network interfaces inside the container. The default network is `none`.
6. The user the container's commands run as.
7. Removes the container. Call it in `finally`, so a failed run leaves nothing behind.

**Checkpoint.** The screen is 1280x800 and the screenshot matches it. The desktop has four apps. The container has only the loopback interface, so nothing in it can reach a network, and it runs as an unprivileged user:

```text title="Captured on 2026-10-08 (Colima on macOS): checkpoint.ts 1"
screen: 1280x800
screenshot: 1280x800 png
apps: terminal, editor, calculator, clock
network interfaces: lo
runs as uid: 1000
```

With no runtime, the step prints one line and starts nothing. The test runs this case without Docker:

```text title="checkpoints.test.ts, the case with no runtime"
no desktop: could not start the desktop container: spawn /nonexistent/docker ENOENT.
```

<details><summary>Source</summary>

The `docker run` flags: no pull, network `none`, every capability dropped, no new privileges, a read-only root and user 1000 (`packages/computer-use-provider/src/docker-desktop.ts:78-106`). The four default apps (`packages/computer-use-provider/src/desktop.ts:127`). The test behind this Checkpoint (`examples/docs/tutorials/computer-use/checkpoints.test.ts`).

</details>

## 2. Let an agent operate the editor

`createComputerUseAgent` gives a model nine computer tools over one desktop: `computer_screenshot`, `computer_click`, `computer_move`, `computer_drag`, `computer_type`, `computer_key`, `computer_scroll`, `computer_wait` and `computer_open_app`. A desktop that supports them, as the default `DockerDesktop` does, adds `computer_zoom`, `computer_hold_key` and `computer_cursor_position`; `tools: { extendedTools: false }` keeps the nine. Each action returns a fresh screenshot, so the model sees the result before its next call. Give it a task, then read the note back from the desktop:

<!-- include: examples/docs/tutorials/computer-use/02-operate-an-app.ts#L3-L30 -->
```ts
import type { ModelProvider } from "@future-agi/omega-core";
import { createComputerUseAgent, formatComputerUseEvent } from "@future-agi/omega-computer-use-provider";
import { providerFromCommandLine } from "./model.ts";

export const NOTE = "/home/omega/note.txt";
export const TASK = "Open the editor, write 'Hello from Omega' in it and click Save.";

export async function main(model: ModelProvider = providerFromCommandLine(), name?: string) {
  const agent = createComputerUseAgent({
    model: model.id, // (1)
    desktop: { apps: { editor: ["xedit", NOTE] }, ...(name ? { name } : {}) } // (2)
  });
  try {
    const result = await agent.run(TASK, { providers: [model], maxTurns: 12 }); // (3)
    const events = agent.record.events(); // (4)
    for (const event of events) {
      if (event.kind !== "screenshot") console.log(formatComputerUseEvent(event));
    }
    const shots = events.filter((event) => event.kind === "screenshot").length;
    console.log(`screenshots the model saw: ${shots}`);
    console.log(`answer: ${result.content}`);
    const saved = await agent.controller.desktop.readFile(NOTE).catch(() => undefined); // (5)
    console.log(`note.txt: ${saved === undefined ? "not saved" : JSON.stringify(saved)}`);
    return { result, events, saved };
  } finally {
    await agent.close(); // (6)
  }
}
```

<!-- annotations -->
1. A vision model's id. The model must read the images a tool returns; when its provider is passed in `providers`, the agent refuses to start one that drops them.
2. The desktop's apps, by id. Here the editor opens the note file, so a click on Save writes it.
3. Runs the task. Each tool call passes the computer-use policy before it reaches the desktop.
4. The session record: every action, refusal and screenshot, numbered in order.
5. Reads the note from the desktop's disk. This is the check: what was saved, not what the model says it saved.
6. Stops and removes the container.

In the Checkpoint a scripted model plays the vision model's part. These are the calls it makes, in order:

<!-- include: examples/docs/tutorials/computer-use/checkpoint.ts#L18-L27 -->
```ts
/** The calls a vision model makes for step 2's task: look, open the editor, type, click Save. */
export const STEP2_TURNS: readonly ScriptedTurn[] = [
  call("computer_screenshot", {}),
  call("computer_open_app", { app: "editor" }),
  call("computer_wait", { ms: 1500 }),
  call("computer_click", { x: 300, y: 300 }),
  call("computer_type", { text: "Hello from Omega" }),
  call("computer_click", { x: 57, y: 32 }),
  "I opened the editor, typed 'Hello from Omega' and clicked Save."
];
```

**Checkpoint.** The editor opened, the text went in, and the click on Save wrote the note: `note.txt` on the desktop holds it. The record numbers each action, with the window that had the focus after it. The even numbers are the screenshots, one after each action:

```text title="Captured on 2026-10-08 (Colima on macOS): checkpoint.ts 2"
#1 session.started (1280x800)
#3 action computer_open_app open_app editor -> xedit
#5 action computer_wait wait 1500ms -> xedit
#7 action computer_click click 300,300 -> xedit
#9 action computer_type type "Hello from Omega" -> xedit
#11 action computer_click click 57,32 -> xedit
screenshots the model saw: 6
answer: I opened the editor, typed 'Hello from Omega' and clicked Save.
note.txt: "Hello from Omega"
```

The test checks these lines and the note against the real container. A model that cannot see a tool's images is refused before any container starts:

```text title="checkpoints.test.ts, a model whose provider drops tool images"
the model provider 'text-only' drops images a tool returns, so the agent would act blind.
```

<details><summary>Source</summary>

The agent composes the desktop, the controller, the tools and both gates, and refuses a provider that drops tool images (`packages/computer-use-provider/src/agent.ts:88-136`, `packages/computer-use-provider/src/agent.ts:143-156`). The controller runs and records each action, with a screenshot after it (`packages/computer-use-provider/src/controller.ts:252-364`). The tool names (`packages/computer-use-provider/src/tools.ts:23-33`) and the four extra names (`packages/computer-use-provider/src/tools.ts:40`).

</details>

## 3. Approve each action

The agent asks for actions; a policy decides each one before it runs. Limit the apps it may open, and ask a person about every action at medium risk or above, which is every click, keystroke and app:

<!-- include: examples/docs/tutorials/computer-use/03-approve-each-action.ts#L28-L56 -->
```ts
export async function main(
  model: ModelProvider = providerFromCommandLine(),
  person: ComputerActionApprover = askOnTheTerminal,
  name?: string
) {
  const apps = { ...DEFAULT_COMPUTER_USE_APPS, editor: ["xedit", NOTE] }; // (1)
  const agent = createComputerUseAgent({
    model: model.id,
    desktop: { apps, ...(name ? { name } : {}) },
    policy: {
      allowedApps: ["editor"], // (2)
      approvalThreshold: "medium", // (3)
      approve: person // (4)
    }
  });
  try {
    const task = `${TASK} Also open the terminal.`;
    const result = await agent.run(task, { providers: [model], maxTurns: 12 });
    for (const event of agent.record.events()) {
      if (event.kind !== "screenshot") console.log(formatComputerUseEvent(event)); // (5)
    }
    console.log(`answer: ${result.content}`);
    const saved = await agent.controller.desktop.readFile(NOTE).catch(() => undefined);
    console.log(`note.txt: ${saved === undefined ? "not saved" : JSON.stringify(saved)}`);
    return { result, saved };
  } finally {
    await agent.close();
  }
}
```

<!-- annotations -->
1. The desktop keeps all four apps, so the agent can ask for the terminal.
2. Only the editor may open. Any other app is refused without asking anyone. Allowing `terminal` would let the agent run any command inside the container (still without a network).
3. Screenshots, waits, moves and scrolls are low risk and run. Clicks, drags, typing, keys and opening an app are medium risk, so each is asked about.
4. The person: a function that gets the action, its risk and the reason, and answers yes or no.
5. A refused action is in the record too, with the reason the model was given.

When you run the file yourself, the person is you, at the terminal. The question shows the whole text a `type` action sends, with a newline as `\n`, because the session record cuts it at 40 characters:

<!-- include: examples/docs/tutorials/computer-use/03-approve-each-action.ts#L16-L26 -->
```ts
/** The question: the whole text a type action sends, with a newline shown as \n. */
export const questionFor = (request: ComputerActionApprovalRequest) =>
  `${describeComputerActionInFull(request.action)} (${request.risk})? [y/N] `;

/** Asks on the terminal: y approves the action, anything else refuses it. */
export const askOnTheTerminal: ComputerActionApprover = async (request) => {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await terminal.question(questionFor(request));
  terminal.close();
  return answer.trim().toLowerCase() === "y";
};
```

**Checkpoint.** The task also asks for the terminal. The allow-list refused it without asking the person. The person approved opening the editor, the click and the typing, and refused the click on Save, so the note was not written. Both refusals are numbered in the record, and the model was told why:

```text title="Captured on 2026-10-08 (Colima on macOS): checkpoint.ts 3"
asked a person: open_app editor (medium): yes
asked a person: click 300,300 (medium): yes
asked a person: type "Hello from Omega" (medium): yes
asked a person: click 57,32 (medium): no
#1 session.started (1280x800)
#2 action.refused computer_open_app open_app terminal ('terminal' is not an allowed app; allowed: editor)
#3 action computer_open_app open_app editor -> xedit
#5 action computer_wait wait 1500ms -> xedit
#7 action computer_click click 300,300 -> xedit
#9 action computer_type type "Hello from Omega" -> xedit
#11 action.refused computer_click click 57,32 (refused by the approver)
answer: I typed the note, but a person refused the click on Save, and the terminal is not allowed.
note.txt: not saved
```

<details><summary>Source</summary>

The risk of each action type (`packages/computer-use-provider/src/policy.ts:11-27`), and the decision: a take-over, a denied type and an app off the list refuse; at or above the threshold asks (`packages/computer-use-provider/src/policy.ts:122-156`). The runtime's approval handler asks the approver and records a refusal (`packages/computer-use-provider/src/governance.ts:29-59`, `packages/computer-use-provider/src/controller.ts:213-222`).

</details>

## Run it on a real model

Each step file runs on a real vision model when you run it yourself, and the code does not change: the command picks the model. Step 3 asks you at the terminal before each action.

> [!CAUTION]
> These commands call the vendor's API, and the vendor bills your account. Step 2 makes about six model calls, five of them with a screenshot.

<!-- verified-by: examples/docs/tutorials/computer-use/checkpoints.live.test.ts -->
```text title="Not run by CI: calls Vertex AI"
export OMEGA_LIVE_VERTEX=1
export OMEGA_VERTEX_CREDS=/path/to/key.json
node --import tsx --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs \
  examples/docs/tutorials/computer-use/02-operate-an-app.ts
```

The project comes from the key file, or from `OMEGA_VERTEX_PROJECT` when you set it. [Use Vertex AI](../how-to/models/use-vertex-ai.md) covers the service account.

Another vision model runs the same way: pass its `vendor:model` id after the file name, such as `anthropic:claude-sonnet-4-6`, with its key set. The id wins over `OMEGA_LIVE_VERTEX=1`. Only Gemini on Vertex AI is tested with this tutorial. The model must read images in tool results; the agent refuses one whose provider drops them, before the desktop starts.

The loader resolves `@future-agi/omega-computer-use-provider`, which the repository root does not link. A live model picks its own coordinates and words: it may click a different spot in the text area, or skip the first screenshot. The policy decides every call the same way, whatever the model asks for.

Two runs of step 2 on `vertex:gemini-3.5-flash`, on 2026-10-08, against the real desktop (`checkpoints.live.test.ts`). Both saved the note, each with five tool calls:

```text title="Captured output (yours will differ)"
run 1:
#1 session.started (1280x800)
#3 action computer_open_app open_app editor -> xedit
#5 action computer_click click 150,300 -> xedit
#7 action computer_type type "Hello from Omega" -> xedit
#9 action computer_click click 45,40 -> xedit
screenshots the model saw: 5
answer: I have opened the editor (`xedit`), typed the message 'Hello from Omega' into it, and successfully saved the file to `/home/omega/note.txt` by clicking the **Save** button.
note.txt: "Hello from Omega"
run 2:
#1 session.started (1280x800)
#3 action computer_open_app open_app editor -> xedit
#5 action computer_click click 100,250 -> xedit
#7 action computer_type type "Hello from Omega" -> xedit
#9 action computer_click click 45,40 -> xedit
screenshots the model saw: 5
answer: I have opened the editor (`xedit`), typed the text `"Hello from Omega"`, and clicked the **Save** button. The interface now confirms `"Saved file: /home/omega/note.txt"`.
note.txt: "Hello from Omega"
saved in 2 of 2 runs
```

What to look at:

- The model found Save on its own. Gemini clicks on a 0-999 grid, and `createComputerUseAgent` turns that into pixels for Gemini models by default, so its 45,40 is pixel 57,32, the spot the scripted model used. The note on disk proves the click landed. It clicked a different spot in the text area each run.
- In run 2 the model read the editor's status line in the last screenshot to check its work, which is why it quotes it.

## Limits

> [!WARNING]
> **Limits.**
> - The computer-use provider is published as `@future-agi/omega-computer-use-provider`; this tutorial still needs the image from `docker/computer-use`.
> - The desktop is Linux with X11 and four small apps. There is no Windows or macOS desktop.
> - A model does not succeed every time. The live test reports a success rate over several runs, and passes when at least one run succeeds.
> - Step 3's person answers in memory, and the run waits for the answer. A waiting run does not survive a restart.
> - A call whose arguments do not match a tool's schema, such as an app id the desktop does not have, is rejected by the runtime before the policy sees it, and is not in the session record.

## What you learned

- `DockerDesktop` is a container with no network and an unprivileged user; the agent sees it only through screenshots and acts on it only through the computer tools.
- `createComputerUseAgent` wires the tools, the policy and a numbered session record into every run, and refuses a model that cannot see the screenshots.
- Check a computer-use agent's work on the desktop itself, such as a file it saved.
- An app allow-list refuses without asking; an approval threshold puts a person in front of every action at or above it, and refusals are recorded and explained to the model.

## Next steps

<!-- cards -->
- [Give an agent a computer](../how-to/tools/give-an-agent-a-computer.md): set up the desktop and choose which actions need approval.
- [Computer use](../integrations/tools/computer-use.md): every tool, the policy, the session record, take-over, and vendor-native tool formats.
- [Approvals and human in the loop](../components/approvals-and-hitl.md): approvals that another process answers, and permission grants.
- [Browse the web inside an allow-list](browse-the-web.md): the same governance for a web browser, without pixels.
- [Sandboxes](../integrations/tools/sandboxes.md): run commands in a container when the app has a command line.
<!-- /cards -->
