import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileWorkflowRunStore, createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep, waitStep } from "@omega/core";
import { main } from "./index.js";

let dir: string;
let out: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-cli-expire-"));
  out = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => { out += String(chunk); return true; });
  process.exitCode = undefined;
});
afterEach(async () => { vi.restoreAllMocks(); process.exitCode = undefined; await rm(dir, { recursive: true, force: true }); });

// Runs park on a clock an hour behind, so their 20 ms deadline has passed by the time the CLI reads the real clock.
const parkedClock = { now: () => Date.now() - 3_600_000 };
const quick = defineWorkflow({
  name: "Reply or move on quickly",
  steps: [
    inputStep(),
    waitStep("reply", { resumeKey: "customer-reply", expiresAfterMs: 20, onExpire: { value: "no reply" } }),
    outputStep("final", { input: { answer: "{{nodes.reply.value}}", expired: "{{nodes.reply.expired}}" } })
  ]
});

async function parkQuick(storePath: string): Promise<string> {
  const run = await createOmega().runWorkflow(quick, "hello", parkedClock);
  expect(run.status).toBe("waiting");
  return (await new FileWorkflowRunStore(storePath).save({ workflow: quick.workflow, input: { input: "hello" }, run })).id;
}

async function parkToolRun(storePath: string): Promise<string> {
  const refundOrder = tool({
    name: "refund_order", description: "Refund an order once a person says yes.", inputSchema: { order: "string" },
    execute: ({ order }: { order: string }) => ({ refunded: order })
  });
  const flow = defineWorkflow({
    name: "Refund with a check and a deadline",
    steps: [
      inputStep(),
      toolStep("refund", refundOrder, { arguments: { order: "{{input.order}}" } }),
      waitStep("reply", { resumeKey: "customer-reply", expiresAfterMs: 20, onExpire: { value: "no reply" } }),
      outputStep("final", { inputFrom: "nodes.reply.value" })
    ]
  });
  const run = await createOmega().runWorkflow(flow, { order: "A-1" }, parkedClock);
  expect(run.status).toBe("waiting");
  return (await new FileWorkflowRunStore(storePath).save({ workflow: flow.workflow, input: { input: { order: "A-1" } }, run })).id;
}

describe("omega workflow expire", () => {
  it("resumes a due run with the echo provider, prints its line and the count, exits 0", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await parkQuick(storePath);
    await main(["workflow", "expire", "--run-store", storePath]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(out).toMatch(new RegExp(`- ${id} expired at \\S+: resumed, succeeded`));
    expect(out).toContain("Expired runs: 1 resumed, 0 skipped");
    const record = (await new FileWorkflowRunStore(storePath).get(id))!;
    expect(record.status).toBe("succeeded");
    expect(JSON.stringify(record.run.output)).toContain("no reply");
  });

  it("--dry-run lists the due run and resumes none", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await parkQuick(storePath);
    const before = (await new FileWorkflowRunStore(storePath).get(id))!;
    await main(["workflow", "expire", "--dry-run", "--run-store", storePath]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(out).toContain(`- ${id} expired at`);
    expect(out).toContain("Due runs: 1");
    const after = (await new FileWorkflowRunStore(storePath).get(id))!;
    expect(after.status).toBe("waiting");
    expect(after.run).toEqual(before.run); // opening the store may write an expiry mark (metadata only), never a step
  });

  it("skips a run whose tool the CLI lacks and exits 1, leaving the run unchanged", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await parkToolRun(storePath);
    const store = new FileWorkflowRunStore(storePath);
    const before = (await store.get(id))!;
    await main(["workflow", "expire", "--run-store", storePath]);
    expect(process.exitCode ?? 0).toBe(1);
    expect(out).toMatch(new RegExp(`- ${id} skipped: Tool refund_order is not available to the CLI`));
    expect(out).toContain("Expired runs: 0 resumed, 1 skipped");
    const after = (await store.get(id))!;
    expect(after.status).toBe("waiting");
    expect(after.run).toEqual(before.run); // opening the store may write an expiry mark (metadata only), never a step
  });

  it("evidence on a past-deadline run prints Status: expired", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await parkQuick(storePath);
    await main(["workflow", "evidence", id, "--run-store", storePath]);
    expect(out).toContain("Status: expired");
  });

  it("help lists omega workflow expire", async () => {
    await main(["workflow", "--help"]);
    expect(out).toContain("omega workflow expire");
  });
});
