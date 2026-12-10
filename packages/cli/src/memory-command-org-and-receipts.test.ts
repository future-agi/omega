import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

let tmp: string;
let storePath: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-l16-"));
  storePath = path.join(tmp, "memory.json");
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function run(args: string[]): Promise<{ code: number | void; stdout: string; error?: Error }> {
  const chunks: string[] = [];
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => chunks.push(chunk) },
    stdin: (async function* () {})()
  };
  try {
    const code = await memoryCommand(args, io);
    return { code, stdout: chunks.join("") };
  } catch (error) {
    return { code: 1, stdout: chunks.join(""), error: error as Error };
  }
}

async function json(args: string[]): Promise<any> {
  const result = await run([...args, "--json"]);
  if (result.error) throw result.error;
  return JSON.parse(result.stdout);
}

describe("memory CLI org scope (--org-id)", () => {
  it("puts an org-scoped record and finds it with search and list", async () => {
    const put = await json([
      "put", "--store", storePath, "--scope", "org", "--org-id", "acme",
      "--content", "Acme deploys on Tuesdays.", "--importance", "0.6"
    ]);
    expect(put.record.scope).toBe("org");
    expect(put.record.orgId).toBe("acme");

    const found = await json(["search", "--store", storePath, "--query", "deploys", "--scope", "org", "--org-id", "acme"]);
    expect(found.count).toBe(1);
    expect(found.results[0].record.orgId).toBe("acme");

    const other = await json(["search", "--store", storePath, "--query", "deploys", "--scope", "org", "--org-id", "globex"]);
    expect(other.count).toBe(0);

    const listed = await json(["list", "--store", storePath, "--org-id", "acme"]);
    expect(listed.count).toBe(1);
    const listedOther = await json(["list", "--store", storePath, "--org-id", "globex"]);
    expect(listedOther.count).toBe(0);
  });
});

describe("memory put --importance range", () => {
  it.each(["5", "-0.1", "1.01"])("refuses --importance %s", async (value) => {
    const result = await run(["put", "--store", storePath, "--scope", "global", "--content", "x", "--importance", value]);
    expect(result.error?.message).toMatch(/between 0 and 1/);
  });

  it.each(["0", "1", "0.5"])("accepts --importance %s", async (value) => {
    const put = await json(["put", "--store", storePath, "--scope", "global", "--content", "x", "--importance", value]);
    expect(put.record.importance).toBe(Number(value));
  });
});

describe("memory delete --verify --receipt-out", () => {
  it("writes the erasure receipt to a file", async () => {
    const put = await json([
      "put", "--store", storePath, "--scope", "global", "--content", "erase me", "--importance", "0.5"
    ]);
    const receiptPath = path.join(tmp, "receipts", "erase.json");
    const out = await json([
      "delete", put.record.id, "--store", storePath, "--verify", "--receipt-out", receiptPath
    ]);
    const written = JSON.parse(await readFile(receiptPath, "utf8"));
    expect(written).toEqual(out.receipt);
    expect(written.verified).toBe(true);
    expect(out.receiptOut).toBe(receiptPath);
  });
});

describe("memory rest-cycle --apply against the --store file", () => {
  async function seedDuePressure(): Promise<string> {
    for (const note of ["Release branch cut.", "QA sign-off pending.", "Changelog drafted."]) {
      await json(["put", "--store", storePath, "--content", note, "--importance", "0.3", "--workspace-id", "acme", "--kind", "working"]);
    }
    const pressurePath = path.join(tmp, "pressure.json");
    await json(["consolidation", "pressure", "--store", storePath, "--max-working-memory-age-ms", "0", "--out", pressurePath]);
    return pressurePath;
  }

  async function storedRecords(): Promise<Array<{ id: string; kind?: string }>> {
    return (await json(["list", "--store", storePath])).records;
  }

  it("--apply without a reviewer is blocked only by the review gate; the store is bound", async () => {
    const pressurePath = await seedDuePressure();
    const before = await storedRecords();
    const tick = await json(["rest-cycle", "--pressure", pressurePath, "--store", storePath, "--apply"]);
    expect(tick.applied).toBe(false);
    const failed = tick.consolidationReceipt.checks
      .filter((check: { status: string }) => check.status === "failed")
      .map((check: { name: string }) => check.name);
    expect(failed).toEqual(["plan_status_ready"]);
    expect(await storedRecords()).toEqual(before);
  });

  it("--apply --approved-by applies the plan to the store and keeps record ids", async () => {
    const pressurePath = await seedDuePressure();
    const before = await storedRecords();
    expect(before.map((record) => record.kind)).toEqual(["working", "working", "working"]);
    const tick = await json([
      "rest-cycle", "--pressure", pressurePath, "--store", storePath, "--apply", "--approved-by", "ops-lead"
    ]);
    expect(tick.applied).toBe(true);
    expect(tick.consolidationReceipt.outcome).toBe("applied");
    expect(tick.approvedBy).toBe("ops-lead");
    expect(tick.rollbackRef).toBeDefined();
    const after = await storedRecords();
    expect(after.map((record) => record.id).sort()).toEqual(before.map((record) => record.id).sort());
    expect(after.map((record) => record.kind)).toEqual(["episodic", "episodic", "episodic"]);
  });

  it("--approved-by without --apply stays a dry run", async () => {
    const pressurePath = await seedDuePressure();
    const before = await storedRecords();
    const tick = await json(["rest-cycle", "--pressure", pressurePath, "--store", storePath, "--approved-by", "ops-lead"]);
    expect(tick.applied).toBe(false);
    expect(tick.consolidationReceipt.outcome).toBe("dry_run");
    expect(await storedRecords()).toEqual(before);
  });
});
