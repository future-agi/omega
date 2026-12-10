/**
 * Cookbook 39: a crash-safe workflow. An order-fulfilment workflow saves a checkpoint after every
 * superstep, is killed with SIGKILL halfway, and resumes in another process without charging the
 * card twice.
 *
 * The workflow checks stock (a flaky warehouse API, retried), charges the card, books a courier and
 * has an agent write the confirmation. An onEvent handler writes each checkpoint to disk before the
 * next superstep starts. The recipe runs the workflow in a child process whose courier call never
 * returns, kills the child, and resumes from the saved checkpoint in this process: the stock check
 * and the charge are not run again, the courier booking is, and the agent writes the confirmation.
 *
 * Keyless by default: a scripted model plays the confirmation writer. With OMEGA_LIVE_VERTEX=1 it
 * runs on Gemini through Vertex AI (one call, made after the resume; the killed run never gets there).
 *
 *     node examples/cookbook/39-crash-safe-workflow/index.mjs
 */
import { spawn } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep
} from "@omega/core";
import { appendJsonLine, isMain, readJsonLines, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

export const ORDER = { orderId: "7001", customer: "Ada", sku: "espresso-machine", quantity: 1, amountUsd: 249, address: "12 Harbour Road" };

const effectsFile = (dir) => join(dir, "effects.jsonl");
export const readEffects = (dir) => readJsonLines(effectsFile(dir));
const checkpointFile = (dir) => join(dir, "checkpoint.json");

// 1. The outside world as tools. Each call appends a line to effects.jsonl, so a test can count how
//    often the warehouse, the bank and the courier were called. The warehouse can be flaky (the
//    first check of an order fails) or down; the courier can accept or hang forever.
export function createTools(dir, { warehouse = "flaky", courier = "accepts" } = {}) {
  const checkStock = tool({
    name: "check_stock",
    description: "Ask the warehouse whether an item is in stock.",
    inputSchema: { sku: "string", quantity: "number" },
    execute: ({ sku, quantity }) => {
      const earlier = readEffects(dir).filter((e) => e.system === "warehouse").length;
      appendJsonLine(effectsFile(dir), { system: "warehouse", op: "check", sku, attempt: earlier + 1 });
      if (warehouse === "down" || (warehouse === "flaky" && earlier === 0)) throw new Error("warehouse API returned 503");
      return { sku, quantity, inStock: true };
    }
  });
  const chargeCard = tool({
    name: "charge_card",
    description: "Charge the customer's card.",
    inputSchema: { orderId: "string", amountUsd: "number" },
    execute: ({ orderId, amountUsd }) => {
      appendJsonLine(effectsFile(dir), { system: "bank", op: "charge", orderId, amountUsd });
      return { chargeId: `ch_${orderId}`, amountUsd };
    }
  });
  const bookCourier = tool({
    name: "book_courier",
    description: "Book a courier for the order.",
    inputSchema: { orderId: "string", address: "string" },
    execute: async ({ orderId, address }) => {
      // An idempotency key derived from the order lets a real courier API spot a repeated booking.
      appendJsonLine(effectsFile(dir), { system: "courier", op: "book", orderId, idempotencyKey: `book-${orderId}` });
      if (courier === "hangs") await new Promise(() => setInterval(() => {}, 1_000));
      return { trackingId: `trk_${orderId}`, address };
    }
  });
  return [checkStock, chargeCard, bookCourier];
}

// 2. The confirmation writer: the one agent in the workflow. Keyless, a scripted model writes the
//    confirmation from the facts it is given; live, Gemini does.
export const WRITER_TURNS = [
  (request) => {
    const facts = request.messages.findLast((message) => message.role === "user").content;
    const [, customer, orderId, amount, chargeId, trackingId] =
      /for (\w+): order (\S+), charged \$(\S+) \((\S+)\), courier tracking (\S+)\./.exec(facts);
    return { content: `Hi ${customer}, order ${orderId} is confirmed. We charged $${amount} (${chargeId}) and your courier tracking number is ${trackingId}.` };
  }
];

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-confirmation-writer", turns: WRITER_TURNS }, maxCalls: 1 });
}

export const writerSpec = (model) => ({
  id: "confirmation-writer",
  name: "Confirmation writer",
  instructions: "Write a two-sentence order confirmation for the customer from the facts you are given. Use every number exactly.",
  model: model.id,
  tools: [] // offered no tools, so the writer can never call check_stock, charge_card or book_courier itself
});

// 3. The workflow. Steps run in order, one per superstep. Tool steps name tools the runner's registry
//    holds. check_stock retries up to three times with a 20 ms pause between attempts. Templates pull
//    values from the input and from earlier nodes.
export function orderWorkflow(model) {
  return defineWorkflow({
    id: "order-fulfilment",
    name: "Order fulfilment",
    steps: [
      inputStep(),
      toolStep("check_stock", "check_stock", { arguments: { sku: "{{input.sku}}", quantity: "{{input.quantity}}" }, retry: { maxAttempts: 3, backoffMs: 20 } }),
      toolStep("charge_card", "charge_card", { arguments: { orderId: "{{input.orderId}}", amountUsd: "{{input.amountUsd}}" } }),
      toolStep("book_courier", "book_courier", { arguments: { orderId: "{{input.orderId}}", address: "{{input.address}}" } }),
      agentStep("confirm", writerSpec(model), {
        input:
          "Write the confirmation for {{input.customer}}: order {{input.orderId}}, charged ${{nodes.charge_card.content.amountUsd}} " +
          "({{nodes.charge_card.content.chargeId}}), courier tracking {{nodes.book_courier.content.trackingId}}."
      }),
      outputStep("final", { inputFrom: "nodes.confirm.content" })
    ]
  }).workflow;
}

// 4. The checkpoint saver. The runner awaits onEvent, so each checkpoint is on disk before the next
//    superstep starts. Writing to a temp file and renaming it means a kill mid-write leaves the
//    previous checkpoint intact. checkpoints.jsonl keeps the history for inspection.
export function checkpointSaver(dir) {
  return (event) => {
    if (event.kind !== "workflow.checkpointed") return;
    writeFileSync(`${checkpointFile(dir)}.tmp`, JSON.stringify({ workflowRunId: event.workflowRunId, checkpoint: event.checkpoint }));
    renameSync(`${checkpointFile(dir)}.tmp`, checkpointFile(dir));
    appendJsonLine(join(dir, "checkpoints.jsonl"), { phase: event.checkpoint.phase, superstep: event.checkpoint.superstep, next: event.checkpoint.nextNodeIds });
  };
}
export const readSavedCheckpoint = (dir) => JSON.parse(readFileSync(checkpointFile(dir), "utf8"));

export function createRunner(dir, { model, warehouse, courier, onEvent = checkpointSaver(dir) }) {
  const tools = new ToolRegistry();
  for (const definition of createTools(dir, { warehouse, courier })) tools.register(definition);
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(model) });
  return new AgentWorkflowRunner({ runtime, agents: [writerSpec(model)], onEvent });
}

// 5. The crash: a child process runs the workflow with a courier that never answers. Once the courier
//    has been called, the parent kills the child with SIGKILL.
export async function crashDuringCourierBooking(dir) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--run-with-hanging-courier", dir], { stdio: "ignore" });
  const exited = new Promise((resolveExit) => child.once("exit", (code, signal) => resolveExit({ code, signal })));
  for (const started = Date.now(); !readEffects(dir).some((e) => e.system === "courier"); ) {
    if (child.exitCode !== null || Date.now() - started > 30_000) throw new Error("the workflow child never reached the courier");
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  child.kill("SIGKILL");
  return exited;
}

// 6. The resume: load the last saved checkpoint and continue from it. Completed nodes are not run
//    again; the runner starts at the checkpoint's nextNodeIds with the saved node outputs.
export async function resumeFromDisk(dir, { model = createModel(), warehouse = "up", courier = "accepts", onEvent } = {}) {
  const { checkpoint } = readSavedCheckpoint(dir);
  const runner = createRunner(dir, { model, warehouse, courier, ...(onEvent ? { onEvent } : {}) });
  return runner.resume(orderWorkflow(model), { input: checkpoint.state.input }, { checkpoint });
}

export async function runCrashAndResume({ dir = tempDir("omega-cookbook-39-"), model = createModel() } = {}) {
  const crash = await crashDuringCourierBooking(dir);
  const saved = readSavedCheckpoint(dir);
  const resumed = await resumeFromDisk(dir, { model });
  return { dir, crash, saved, resumed, effects: readEffects(dir), model };
}

if (process.argv[2] === "--run-with-hanging-courier") {
  const dir = process.argv[3];
  const model = createModel();
  await createRunner(dir, { model, courier: "hangs" }).run(orderWorkflow(model), { input: ORDER });
} else if (isMain(import.meta.url)) {
  const { crash, saved, resumed, effects } = await runCrashAndResume();
  const count = (system) => effects.filter((e) => e.system === system).length;
  const stock = resumed.steps.find((step) => step.nodeId === "check_stock");
  console.log(`crash: workflow child killed by ${crash.signal} during book_courier`);
  console.log(`saved checkpoint: ${saved.checkpoint.phase} at superstep ${saved.checkpoint.superstep}, completed [${saved.checkpoint.completedNodeIds.join(", ")}], next [${saved.checkpoint.nextNodeIds.join(", ")}]`);
  console.log(`resumed: ${resumed.status}; ran after the resume: ${resumed.steps.filter((s) => s.superstep > saved.checkpoint.superstep).map((s) => s.nodeId).join(", ")}`);
  console.log(`check_stock took ${stock.attempts} attempts before the crash; warehouse calls ${count("warehouse")}, bank charges ${count("bank")}, courier bookings ${count("courier")}`);
  console.log(`output: ${resumed.output}`);
}
