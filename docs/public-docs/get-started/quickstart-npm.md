# Quickstart from npm
<!-- page: type=tutorial status=ready evidence=ci-replay -->

Install Omega from npm, write a small workflow in an empty folder, run it in Studio, change one rule and test it. You need no clone, no build and no API key.

## What you'll build

A refund desk in one file. A tool decides whether a refund can be paid at once or needs a person, and an agent writes the reply. The agent runs on the built-in `echo` model, which repeats what it is given, so every answer on this page is the same on your machine. For order `A-7` and an amount of 120 the reply is:

```text
Echo: Order A-7: ask a person
```

<!-- learn -->
- How to install the `omega` command and the library from npm
- How a workflow passes data from its input to a tool, an agent and an answer
- How to run it in Studio, and what happens when you save a change
- How to keep a test in your project, and one in Studio
<!-- /learn -->

Level: first steps. Uses: [Workflows](../orchestration/workflows.md), [Tools](../components/tools.md), [`omega dev`](../reference/cli/dev.md).

To start from a checkout of the repository, follow the [Quickstart](quickstart.md).

## Before you start

- Node.js <!-- n: node-tested -->22<!-- /n -->, release 22.18 or later. [Installation](installation.md#if-node-is-missing-or-old) says how to get it.
- npm, which comes with Node.js. With pnpm or Yarn, read [why they can install an older version than the newest](../help/troubleshooting/install-and-build.md#pnpm-or-yarn-installs-an-older-version-than-the-newest) first.

The two files of this page are in [`examples/docs/get-started/npm-quickstart/`](../../../examples/docs/get-started/npm-quickstart) of the repository, where CI runs them.

## 1. Install Omega

`@future-agi/omega` is the command. `@future-agi/omega-core` is the library your code imports, so it goes into the project:

<!-- verified-by: scripts/release/install-test.mjs -->
```bash
npm install -g @future-agi/omega@latest
mkdir refund-desk && cd refund-desk
npm init -y
npm pkg set type=module
npm install @future-agi/omega-core@latest
```

`npm pkg set type=module` writes `"type": "module"` into `package.json`, which Node.js 22 and npm 12+ need to run ES module `.ts` files and top-level `await` directly. If the first line ends with `EACCES`, npm wants to write into a system folder: [Installation](installation.md#before-you-start) shows how to give it a folder you own.

**Checkpoint.** `omega --version` prints a version number.

## 2. Write the workflow

Save this as `workflow.ts` in the folder:

<!-- include: examples/docs/get-started/npm-quickstart/workflow.ts -->
```ts
import {
  agentStep,
  createOmega,
  defineWorkflow,
  EchoModelProvider,
  inputStep,
  outputStep,
  tool,
  toolStep,
} from "@future-agi/omega-core";

const checkRefund = tool({
  name: "check_refund",
  description: "Decide whether a refund needs a person.",
  inputSchema: { order: "string", amount: "number" },
  execute: ({ order, amount }: { order: string; amount: number }) => ({
    order,
    decision: amount <= 100 ? "pay now" : "ask a person",
  }),
});

export const workflow = defineWorkflow({
  id: "refunds",
  name: "Refund desk",
  metadata: {
    inputSchema: {
      type: "object",
      properties: { order: { type: "string" }, amount: { type: "number" } },
      required: ["order", "amount"],
    },
  },
  steps: [
    inputStep(),
    toolStep("check", checkRefund, {
      arguments: { order: "{{input.order}}", amount: "{{input.amount}}" },
    }),
    agentStep(
      "reply",
      {
        id: "writer",
        name: "Writer",
        instructions: "Tell the customer what happens next.",
        model: "echo",
        tools: [],
      },
      { input: "Order {{nodes.check.content.order}}: {{nodes.check.content.decision}}" },
    ),
    outputStep("answer", { inputFrom: "nodes.reply.content" }),
  ],
});

export const app = (studio: Record<string, unknown> = {}) =>
  createOmega({ ...studio, providers: [new EchoModelProvider()] });
```

- **The tool** decides. It is ordinary code: its rule is the one line you change in step 4.
- **`inputSchema`** under `metadata` describes what a run needs. Studio draws the form from it.
- **The steps** run in order. `{{input.amount}}` reads the run's input, and `{{nodes.check.content.decision}}` reads what the step `check` returned.
- **`app`** names the model provider. Studio calls it with its own settings, so that approvals and traces work there.

## 3. Run it in Studio

Start Studio in the folder:

<!-- verified-by: examples/docs/get-started/npm-quickstart/studio.test.ts -->
```bash title="Runs until you press q"
omega dev --workflow workflow.ts
```

```text title="Excerpt of the output (your port and key differ)"
Studio is ready at http://127.0.0.1:4191/#t=<key>  (open this link; press o to open it in your browser)
Project workflow · 1 agent ready · Omega
Models: echo (offline stub — repeats your message); …
Press o to open Studio, q to stop
```

Your browser opens Studio. When it does not, open the link, which holds the key of this project.

1. On the card **Refund desk**, select **Open**. You see a form with **order** and **amount** beside a map of the four steps.
2. Enter `A-7` and `120`, then select **Run**.

**Checkpoint.** The answer is `Echo: Order A-7: ask a person`, and each step on the map says **Done**. Select the step **Check** to see what the tool was called with and what it returned.

The terminal also prints a warning, `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`. It is about workflows that stop and go on later, and this one does not: nothing to do here.

## 4. Change the rule

Leave Studio open. In your editor, change `amount <= 100` to `amount <= 500` in `workflow.ts` and save. The terminal answers:

```text title="Excerpt of the output"
Reloading: workflow.ts changed
Reloaded (worker pid <pid>)
```

Select **Run** again with the same input.

**Checkpoint.** The answer is now `Echo: Order A-7: pay now`. The first run stays above it as **Turn 1**, with its old answer.

You can make the same change in Studio: select the step **Check**, then **Code**, edit the line, select **Review the change** and then **Save to workflow.ts**. **Undo Studio's last save** puts the file back.

Change the rule back to `100` before you go on.

## 5. Test it

### In your project

Studio holds the first terminal. Open a second one in the same folder and leave Studio open. Save this as `workflow.test.ts`:

<!-- include: examples/docs/get-started/npm-quickstart/workflow.test.ts -->
```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { app, workflow } from "./workflow.ts";

test("a small refund is paid without a person", async () => {
  const run = await app().runWorkflow(workflow, { order: "A-7", amount: 40 });
  assert.equal(run.status, "succeeded");
  assert.equal(run.output, "Echo: Order A-7: pay now");
});
```

Run it with Node's own test runner:

<!-- verified-by: examples/docs/get-started/npm-quickstart/workflow.test.ts -->
```bash
node --test
```

```text title="Excerpt of the output (your times differ)"
✔ a small refund is paid without a person (64.115442ms)
ℹ tests 1
ℹ pass 1
ℹ fail 0
```

**Checkpoint.** Change the rule to `amount <= 10` and run the test again. It fails and shows both answers, `ask a person` and `pay now`, and the command exits 1, so a CI job stops there. Change the rule back to `100`.

### In Studio

A run you have looked at can become a test:

1. Select **Refund desk** at the top of the page to get the form again. Run order `C-9` with the amount `40`. The answer is `Echo: Order C-9: pay now`.
2. Select the step **Answer** on the map, then **Keep as a test**, then **Keep**. Studio says **Kept in refunds · 1 test**.
3. Select **Refund desk** at the top of the page again, then **Tests…**.
4. Under **Checks**, tick **Answer matches the reference output**, then select **Run tests**.

**Checkpoint.** The test says **1.00 · passed**.

> [!NOTE]
> At first only **Finishes as Done** is ticked. That check passes for any answer, a wrong one included, so tick the comparison too.
>
> Studio keeps its tests under `.omega/`, which git ignores. For a test that your team and CI run, use the file from the step before.

## Run it on a real model

> [!CAUTION]
> These steps call the vendor with your key, and the vendor bills your account.

In `workflow.ts`, change three places:

| Now | With OpenAI |
| --- | --- |
| `EchoModelProvider` in the import | `createProviderFromModel` |
| `model: "echo"` | `model: "openai:gpt-6-luna"` |
| `new EchoModelProvider()` | `createProviderFromModel("openai:gpt-6-luna")` |

Save the file and select **Run**. Without a key Studio starts no run. A dialog, **Refund desk needs a model**, says `Studio found no OpenAI credentials on this machine.` Paste an OpenAI API key for this session there and select **Continue**. The key is gone when `omega dev` stops. To have it at every start, set `OPENAI_API_KEY` in the terminal before you start Studio.

The model now writes a reply of its own, so the words differ from run to run. In `workflow.test.ts`, compare the tool's decision instead: `run.steps` holds each step, and the output of the step `check` has it under `content.decision`. For other vendors and a limit on what a run may spend, see [First real model](first-real-model.md).

## What you learned

- The command `omega` comes from `@future-agi/omega`, and your code imports `@future-agi/omega-core`.
- A workflow is one file that Studio opens as it is, and Studio reloads it when you save.
- `node --test` checks a workflow in CI. A test kept in Studio compares answers only when you tick that check.

## Next steps

<!-- cards cols=3 icons=layers,terminal,eye -->
- [Workflows](../orchestration/workflows.md): Branches, loops, approvals and parallel steps.
- [Project structure](project-structure.md): A larger project from `omega init`, with evals for CI.
- [`omega dev`](../reference/cli/dev.md): The Studio command, its key and its options.
<!-- /cards -->
