import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileAgentMailboxStore } from "@omega/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setAsideRefusedWorkers } from "./delegated-work-refused-worker.js";

const SESSION = "refused-worker-session";
const ID = "--worker-one";
const REFUSAL = `The id "${ID}" begins with "--", as an option does, so no worker was started for it.`;

describe("a queued message with an id no worker can be started for", () => {
  let dir: string;
  let mailbox: FileAgentMailboxStore;

  beforeAll(async () => {
    await import("./index.js");
  }, 120_000);
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-refused-worker-"));
    await writeFile(path.join(dir, "runs"), "");
    mailbox = new FileAgentMailboxStore(path.join(dir, "mailbox.json"));
    await mailbox.saveSession({
      id: SESSION,
      objective: "Finish the queue.",
      participants: [
        { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
        { role: "worker", endpoint: { id: "agent:a", kind: "subagent" } },
      ],
    });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function queue(id: string, to: string, metadata?: Record<string, string>): Promise<void> {
    await mailbox.appendDelivery({
      id,
      sessionId: SESSION,
      message: {
        from: { id: "agent:main", kind: "agent" },
        to: { id: to, kind: "subagent" },
        intent: "delegation",
        content: "Work.",
        timestamp: "2026-06-01T15:40:10.000Z",
        ...(metadata !== undefined ? { metadata } : {}),
      },
    });
  }
  /** Runs the lanes with a worker that adds an x to the file `runs`, or fails. */
  async function start(name: "worker-pool" | "dispatch-run", flags: string[] = [], fails = false) {
    let out = "",
      err = "";
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      err += String(chunk);
      return true;
    });
    try {
      const { delegatedWork } = await import("./index.js");
      const script = `require('fs').appendFileSync(${JSON.stringify(path.join(dir, "runs"))},'x');process.exitCode=${fails ? 3 : 0}`;
      const code = await delegatedWork([
        name,
        name === "dispatch-run" ? path.join(dir, "plan.json") : SESSION,
        ...["--mailbox-store", path.join(dir, "mailbox.json")],
        ...["--store", path.join(dir, "work.json")],
        ...["--subagent-session-store", path.join(dir, "subagents.json")],
        ...["--command", process.execPath, "--arg", "-e", "--arg", script],
        ...["--cwd", dir, "--json"],
        ...flags,
      ]);
      const runs = (await readFile(path.join(dir, "runs"), "utf8")).length;
      return { code, json: JSON.parse(out), err, runs };
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  }
  const states = async (): Promise<Record<string, string>> =>
    Object.fromEntries(
      (await mailbox.snapshot(SESSION)).deliveries.map((item) => [item.id, item.status]),
    );
  async function plan(...to: string[]): Promise<void> {
    await writeFile(
      path.join(dir, "plan.json"),
      JSON.stringify({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        id: "refused-worker-plan",
        sessionId: SESSION,
        objective: "Finish the plan.",
        from: "agent:main",
        workItems: to.map((worker) => ({ id: `item-${worker}`, to: worker, content: "Work." })),
      }),
    );
  }

  it("worker-pool counts its worker as failed, runs the others and sets the message aside", async () => {
    await queue("first", "agent:a");
    await queue("other", ID);
    await queue("last", "agent:b");
    const result = await start("worker-pool");
    expect(result).toMatchObject({ code: 1, runs: 2 });
    expect(result.json.workers).toEqual([
      expect.objectContaining({ workerId: ID, exitCode: 1, error: REFUSAL }),
      expect.objectContaining({ workerId: "agent:a", exitCode: 0 }),
      expect.objectContaining({ workerId: "agent:b", exitCode: 0 }),
    ]);
    expect(result.json.poolRecord.artifact.workers).toContainEqual(
      expect.objectContaining({ workerId: ID, status: "failed", deliveryIds: ["other"] }),
    );
    expect(result.err).toBe(
      `omega delegated-work worker-pool: ${REFUSAL} Set aside as failed: "other".\n`,
    );
    expect(await states()).toEqual({
      first: "acknowledged",
      other: "failed",
      last: "acknowledged",
    });
    expect((await mailbox.getDelivery("other"))?.acknowledgement?.summary).toBe(REFUSAL);

    await queue("next", "agent:a");
    expect(await start("worker-pool")).toMatchObject({ code: 0, err: "", runs: 3 });
  }, 60_000);

  it("worker-pool does not send it again with --max-retries, and does so for a worker that failed", async () => {
    await queue("first", "agent:a");
    await queue("other", ID);
    const result = await start("worker-pool", ["--max-retries", "1"], true);
    expect(result).toMatchObject({ code: 1, runs: 2 });
    expect(Object.values(await states())).toEqual(["failed", "failed", "failed"]);
    expect((await mailbox.snapshot(SESSION)).deliveries.map((item) => item.message.to.id)).toEqual([
      "agent:a",
      ID,
      "agent:a",
    ]);
  }, 60_000);

  it("worker-pool ends with 1 when it is the only one", async () => {
    await queue("other", ID);
    expect(await start("worker-pool")).toMatchObject({ code: 1, runs: 0 });
    expect(await states()).toEqual({ other: "failed" });
  }, 60_000);

  it("worker-pool leaves it alone when the workers are named", async () => {
    await queue("first", "agent:a");
    await queue("other", ID);
    expect(await start("worker-pool", ["--worker", "agent:a"])).toMatchObject({ code: 0, err: "" });
    expect(await states()).toEqual({ first: "acknowledged", other: "queued" });
  }, 60_000);

  it("dispatch-run counts its worker as failed, runs the others and sets the message aside", async () => {
    await queue("other", ID);
    await plan("agent:a", "agent:b");
    const result = await start("dispatch-run");
    expect(result).toMatchObject({ code: 1, runs: 2, json: { dispatched: 3, pending: 0 } });
    expect(result.json.workers).toContainEqual(
      expect.objectContaining({ workerId: ID, deliveryCount: 1, exitCode: 1, error: REFUSAL }),
    );
    expect(result.err).toContain("Set aside as failed: ");
    expect(Object.values(await states()).sort()).toEqual([
      "acknowledged",
      "acknowledged",
      "failed",
    ]);
  }, 60_000);

  it("dispatch-run does the same for the adapter id of a message, and keeps the worker's other messages", async () => {
    await queue("first", "agent:a");
    await queue("other", "agent:a", { workerAdapterRecordId: ID });
    await plan("agent:b");
    expect(await start("dispatch-run")).toMatchObject({ code: 1, runs: 1 });
    expect(await states()).toMatchObject({ first: "queued", other: "failed" });
    await plan("agent:c");
    expect(await start("dispatch-run")).toMatchObject({ code: 0, err: "", runs: 3 });
    expect(await states()).toMatchObject({ first: "acknowledged", other: "failed" });
  }, 60_000);

  it.each([
    ["the id of a worker", { to: ID }, REFUSAL],
    ["an adapter id", { metadata: { workerAdapterRecordId: ID } }, REFUSAL],
    [
      "two adapters for one worker",
      { metadata: { workerAdapterRecordId: "one", workerAdapterId: "two" } },
      "Worker agent:b has multiple adapter routes in dispatch deliveries: one, two",
    ],
  ])(
    "dispatch-run saves nothing of a plan it refuses for %s",
    async (_what, wrong, reason) => {
      const file = path.join(dir, "plan.json");
      await plan("agent:a", "agent:b");
      const good = JSON.parse(await readFile(file, "utf8"));
      const [first, second] = good.workItems;
      await writeFile(
        file,
        JSON.stringify({ ...good, workItems: [first, { ...second, ...wrong }] }),
      );
      await expect(start("dispatch-run")).rejects.toThrow(reason);
      expect(await states()).toEqual({});
      await writeFile(file, JSON.stringify(good));
      expect(await start("dispatch-run")).toMatchObject({ code: 0, err: "", runs: 2 });
    },
    60_000,
  );

  it("says so when a message cannot be set aside", async () => {
    await queue("other", ID);
    const { deliveries } = await mailbox.snapshot(SESSION);
    const written = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const none = { kind: "file", mailboxStorePath: path.join(dir, "none.json") } as const;
    await setAsideRefusedWorkers("worker-pool", none, [
      { workerId: ID, refusal: REFUSAL, deliveries },
    ]);
    const [line] = written.mock.calls.map(([text]) => String(text));
    written.mockRestore();
    expect(line).toContain(`${REFUSAL} Not set aside and still queued: "other" (`);
  });
});
