// The check on "Resume after a crash". A child process starts order 7001 with a courier that never
// answers and is killed with SIGKILL while the courier call is in flight. This process then resumes
// the order from the checkpoint the child saved, with the confirmation writer on a recorded model
// reply, and prints what survived, what ran again and what the store holds. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflowCheckpoint } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { killWhen, omega, redact, spawnTs, tempDir } from "../plumbing.ts";
import { resumeOrder, startOrder, type Order } from "./order.ts";
import { serviceCalls, useServiceLog } from "./services.ts";

export const ORDER: Order = { orderId: "7001", sku: "espresso-machine", amountUsd: 249, address: "12 Harbour Road" };
export const CONFIRMATION = "Order 7001 is confirmed: we charged ch_7001, and your tracking number is trk_7001.";

/** The confirmation writer's one reply, made after the resume. */
export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, { id: "01", text: CONFIRMATION }, {
      system: "Write a one-sentence order confirmation from the facts you are given.",
      tools: [],
      userIncludes: ["Order 7001: charge ch_7001, tracking trk_7001."]
    })
  ]
};

export const files = (dir: string) => ({
  checkpoint: join(dir, "order-7001.checkpoint.json"),
  services: join(dir, "services.jsonl"),
  store: join(dir, ".omega/workflow-runs.json")
});

/** Start the order in a child process and kill it while the courier call is in flight. */
export async function crashDuringShipping(dir: string) {
  const child = spawnTs(fileURLToPath(import.meta.url), ["--child", dir], dir);
  const courierCalled = () => serviceCalls(files(dir).services).some((call) => call.service === "courier");
  return killWhen(child, courierCalled, "the courier call");
}

export async function main(): Promise<string[]> {
  const dir = tempDir("omega-howto-crash-");
  const paths = files(dir);
  try {
    const crash = await crashDuringShipping(dir);
    const saved = JSON.parse(readFileSync(paths.checkpoint, "utf8")) as AgentWorkflowCheckpoint;

    useServiceLog(paths.services);
    const { result: run } = await withReplay(fixture, () => resumeOrder(paths.checkpoint, paths.store));
    const count = (service: string) => serviceCalls(paths.services).filter((call) => call.service === service);
    const keys = new Set(count("courier").map((call) => call.idempotencyKey));
    const ranAgain = run.steps.filter((step) => step.superstep > saved.superstep).map((step) => step.nodeId);
    const list = omega(dir, ["workflow", "list"]);
    return [
      `crash: killed by ${crash.signal} while the courier call was in flight`,
      `last checkpoint: ${saved.phase} ${saved.superstep}, done [${saved.completedNodeIds.join(", ")}], ` +
        `next [${saved.nextNodeIds.join(", ")}]`,
      `resumed: ${run.status}; ran ${ranAgain.join(", ")}`,
      `calls: warehouse ${count("warehouse").length}, bank ${count("bank").length}, ` +
        `courier ${count("courier").length} with key ${[...keys].join(", ")}`,
      `output: ${String(run.output)}`,
      "",
      "$ omega workflow list",
      redact(list.stdout.trimEnd())
    ];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) {
  if (process.argv[2] === "--child") {
    const dir = process.argv[3]!;
    useServiceLog(files(dir).services, "hangs");
    await startOrder(ORDER, files(dir).checkpoint); // never returns: the courier hangs
  } else {
    console.log((await main()).join("\n"));
  }
}
