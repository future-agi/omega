// W7 acceptance 6 and 8, end to end at the API: the BUILT `omega dev` CLI as a real OS process on a copy of the
// Studio fixture project, with its real worker and real SQLite dev store. `support-tools` uses a function model
// (deterministic, streaming, paced) from @omega/core/testing; its agent's instructions carry PROMPT_MARKER, a string
// no input or output holds. The fake detector reads every persisted table through SQLite, including its WAL:
// the marker is present on the default (local) lane and absent with --content-lane=off.
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { getRunCalls, getRunTrace, type StudioModelCall, type StudioNodeToolCall } from "@omega/studio-protocol";
import { listInterrupts, resolveInterrupt } from "@omega/studio-protocol/client";
import { cli, fixtureCopy, killDevs, poll, removeTempDirs, startDev, tempDir } from "./dev-cli.js";

const NOTE = { note: "Customer asked for a refund.", file: "ticket-42.txt" };
const PROMPT_MARKER = "desk-policy-marker-7d1c";

beforeAll(() => { if (!existsSync(cli)) throw new Error(`This e2e drives the built CLI; build it first: ${cli} is missing`); });
afterEach(() => { killDevs(); });
afterAll(async () => { await removeTempDirs(); });

/** Every table's schema and rows through a read-only SQLite connection, with committed WAL writes visible. */
function dump(file: string): string {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' ORDER BY name").all();
    return JSON.stringify(tables.map((table) => ({
      name: table.name, sql: table.sql,
      rows: db.prepare(`SELECT * FROM "${String(table.name).replaceAll('"', '""')}"`).all()
    })), (_key, value: unknown) => typeof value === "bigint" ? value.toString()
      : value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value);
  } finally {
    db.close();
  }
}

async function decidedRun(lane: "local" | "off") {
  const project = await fixtureCopy(`calls-${lane}`);
  const outbox = path.join(await tempDir(`calls-${lane}-outbox`), "outbox");
  const dev = await startDev(project, lane === "off" ? ["--content-lane=off"] : [], { OMEGA_STUDIO_FIXTURE_OUT: outbox });
  const started = await dev.client.run({ entry: "support-tools", input: NOTE }, { background: true });
  const list = await poll(() => listInterrupts(dev.client, { runId: started.id }), (answer) => answer.interrupts.length > 0, "the approval");
  const decided = await resolveInterrupt(dev.client, list.interrupts[0]!.id, { decision: "approve" });
  expect(decided.run.status).toBe("succeeded");
  return { dev, project, runId: started.id, store: path.join(project, ".omega", "studio", "studio.sqlite") };
}

describe("omega dev Calls and the content lane (built CLI, real worker; function model (deterministic))", () => {
  it("fake-detector (function model, deterministic): on the default local lane Calls shows the prompt and the scripted reply, tokens " +
    "or 'unavailable', and studio.sqlite holds the prompt marker (the positive control); the run's trace file is beside it", async () => {
    const { dev, runId, store } = await decidedRun("local");
    const calls = await getRunCalls(dev.client, runId, "assist");
    expect(calls.contentLane).toBe("local");
    const models = calls.calls.filter((row) => row.kind === "model").map((row) => row.call as StudioModelCall);
    expect(models.map((call) => call.usage?.inputTokens ?? "unavailable")).toEqual([32, "unavailable"]);
    expect(models[0]!.content?.prompt[0]!.content).toContain(PROMPT_MARKER);
    expect(models[1]!.content?.response).toContain("The write_file call came back:");
    const write = calls.calls.find((row) => row.kind === "tool")!.call as StudioNodeToolCall;
    expect(write).toMatchObject({ toolName: "write_file", status: "succeeded", arguments: { path: NOTE.file, content: NOTE.note } });
    expect(dump(store)).toContain(PROMPT_MARKER);
    const trace = await getRunTrace(dev.client, runId);
    expect(trace.spans.filter((span) => span.kind === "step").map((span) => span.name)).toEqual(["input", "assist", "export", "sync", "final"]);
    const file = path.join(path.dirname(store), "traces", `${runId}.json`);
    expect(JSON.parse(readFileSync(file, "utf8")).length).toBe(trace.events);
  }, 60_000);

  it("fake-detector (function model, deterministic): with --content-lane=off studio.sqlite holds no prompt marker, and Calls keeps " +
    "the calls with no prompt, text or arguments", async () => {
    const { dev, runId, store } = await decidedRun("off");
    const calls = await getRunCalls(dev.client, runId, "assist");
    expect(calls.contentLane).toBe("off");
    expect(calls.calls.map((row) => row.kind)).toEqual(["model", "tool", "model"]);
    expect(calls.calls.filter((row) => row.kind === "model").map((row) => (row.call as StudioModelCall).content)).toEqual([null, null]);
    expect((calls.calls[1]!.call as StudioNodeToolCall).arguments).toBeNull();
    const stored = dump(store);
    expect(stored).toContain("studio.model.called"); // The calls are stored ...
    expect(stored).not.toContain(PROMPT_MARKER); // ... their prompts are not.
    expect(stored).not.toContain("studio.model.delta");
    dev.child.kill("SIGTERM");
    await dev.exited;
    expect(dump(store)).not.toContain(PROMPT_MARKER);
  }, 60_000);
});
