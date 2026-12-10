import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileDurableRunStore, summarizeDurableRun, type AgentSpec, type DurableRunRecord, type DurableRunPatch } from "@omega/core";
import * as runStores from "./run-stores.js";
import { RUNS_COMMAND_USAGE, runsCommand } from "./runs-command.js";
import { shortRunId } from "./runs-list-table.js";

const agent: AgentSpec = { id: "desk", name: "Support Desk", instructions: "Answer.", model: "echo" };
const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true });
});
function capture() {
  let text = "";
  return { io: { stdout: (chunk: string) => { text += chunk; } }, text: () => text };
}
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-runs-filters-"));
  dirs.push(dir);
  const file = path.join(dir, "runs.json"), store = new FileDurableRunStore(file);
  vi.useFakeTimers({ toFake: ["Date"] });
  async function add(day: number, patch: DurableRunPatch, spec = agent) {
    vi.setSystemTime(new Date(`2026-01-0${day}T12:00:00.000Z`));
    const row = await store.create({ agent: spec, input: { input: "fixture" }, status: "queued" });
    return store.update(row.id, patch);
  }
  try {
    const old = await add(1, { startedAt: "2026-01-03T00:00:00.000Z", error: "old error" });
    const unstarted = await add(3, { status: "failed", error: "unstarted error" });
    const other = await add(4, { startedAt: "2026-01-03T10:00:00.000Z", error: "other error" }, { ...agent, id: "other", name: "Other" });
    const noError = await add(5, { status: "failed", startedAt: "2026-01-03T14:00:00.000Z" });
    const upper = await add(6, { startedAt: "2026-01-04T00:00:00.000Z", error: "upper error" });
    const recent = await add(7, { startedAt: "2026-01-03T18:00:00.000Z", error: "recent error" });
    const emptyError = await add(8, { startedAt: "2026-01-03T20:00:00.000Z", error: "" });
    return { dir, file, old, unstarted, other, noError, upper, recent, emptyError,
      all: [emptyError, recent, upper, noError, other, unstarted, old] };
  } finally { vi.useRealTimers(); }
}
function expectOutput(action: string, output: string, file: string, rows: DurableRunRecord[]) {
  if (action === "list") {
    expect(JSON.parse(output)).toEqual({ store: file, runs: rows.map(summarizeDurableRun) });
    expect(output.split("\n")).toHaveLength(2);
  } else expect(output).toBe(rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
}
const windowFlags = ["--since", "2026-01-03", "--until", "2026-01-04", "--agent", "desk", "--error"];

describe("runs list/export filters", () => {
  for (const action of ["list", "export"]) {
    it(`${action} filters a real file store before paging, reading once`, async () => {
      const { file, unstarted } = await fixture();
      const list = vi.spyOn(FileDurableRunStore.prototype, "list");
      const open = vi.spyOn(runStores, "withDurableRunStore");
      const output = capture();
      expect(await runsCommand([action, "--run-store", file, ...windowFlags, "--offset", "1", "--limit", "1", "--json"], output.io)).toBe(0);
      expectOutput(action, output.text(), file, [unstarted]);
      expect(open).toHaveBeenCalledTimes(1);
      expect(list).toHaveBeenCalledTimes(1);
    });
    it(`${action} includes since, excludes until and prefers startedAt over createdAt`, async () => {
      const { file, recent, unstarted, old } = await fixture();
      const output = capture();
      expect(await runsCommand([action, "--run-store", file, ...windowFlags, "--json"], output.io)).toBe(0);
      expectOutput(action, output.text(), file, [recent, unstarted, old]);
    });
    it(`${action} accepts timezone offsets and exact agent names, intersecting status`, async () => {
      const { file, unstarted } = await fixture();
      const output = capture();
      expect(await runsCommand([action, "--run-store", file, "--since", "2026-01-03T02:00:00+02:00", "--until", "2026-01-03T19:00:00-05:00", "--agent", "Support Desk", "--status", "failed", "--error", "--json"], output.io)).toBe(0);
      expectOutput(action, output.text(), file, [unstarted]);
    });
    it(`${action} error is independent of failed status and excludes empty errors`, async () => {
      const { file, all } = await fixture();
      const output = capture();
      expect(await runsCommand([action, "--run-store", file, "--error", "--json"], output.io)).toBe(0);
      expectOutput(action, output.text(), file, all.filter((row) => Boolean(row.error)));
    });
    it.each(["Desk", "DESK", "desk ", "Support", "missing"])(`${action} agent does not match substring or case variant %s`, async (name) => {
      const { file } = await fixture();
      const output = capture();
      expect(await runsCommand([action, "--run-store", file, "--agent", name, "--json"], output.io)).toBe(0);
      expectOutput(action, output.text(), file, []);
    });
    it(`${action} supports either time bound alone and equal bounds as an empty window`, async () => {
      const { file, all, upper } = await fixture();
      for (const [flags, rows] of [
        [["--since", "2026-01-04"], [upper]],
        [["--until", "2026-01-04"], all.filter((row) => row.id !== upper.id)],
        [["--since", "2026-01-03", "--until", "2026-01-03"], []]
      ] as [string[], DurableRunRecord[]][]) {
        const output = capture();
        expect(await runsCommand([action, "--run-store", file, ...flags, "--json"], output.io)).toBe(0);
        expectOutput(action, output.text(), file, rows);
      }
    });
    it.each([
      ["--since"], ["--until"], ["--agent"], ["--since", ""], ["--until", " "], ["--agent", " "],
      ["--agent", "--error"], ["--since", "yesterday"], ["--until", "2026-02-30"],
      ["--since", "2026-02-29"], ["--since", "2026-13-01"], ["--until", "2026-01-01T00:00:00"],
      ["--since", "2026-01-01T24:00:00Z"], ["--until", "2026-01-01T00:00:00+24:00"],
      ["--since", "2026-01-01T00:00:00.1234Z"], ["--until", "2026-01-01T00:60:00Z"],
      ["--since", "2026-01-04", "--until", "2026-01-03"],
      ["--since", "2026-01-03", "--since", "2026-01-03"],
      ["--until", "2026-01-04", "--until", "2026-01-04"],
      ["--agent", "desk", "--agent", "desk"], ["--error", "--error"], ["--error", "false"],
      ["--error=false"], ["--since=2026-01-03"], ["--agent=desk"], ["--until=2026-01-04"]
    ])(`${action} rejects malformed filters %j without opening a store`, async (...flags: string[]) => {
      const open = vi.spyOn(runStores, "withDurableRunStore");
      const output = capture();
      expect(await runsCommand([action, "--run-store", "unused.json", ...flags], output.io)).toBe(2);
      expect(output.text()).toContain("error:");
      expect(open).not.toHaveBeenCalled();
    });
    it(`${action} accepts a leap date and fractional timezone timestamps`, async () => {
      const { file } = await fixture();
      const output = capture();
      expect(await runsCommand([action, "--run-store", file, "--since", "2024-02-29", "--until", "2024-03-01T00:00:00.123Z", "--json"], output.io)).toBe(0);
      expectOutput(action, output.text(), file, []);
    });
  }
  it("counts only filtered remaining rows and exports filtered records create-only", async () => {
    const { file, dir, recent, unstarted, old } = await fixture();
    const output = capture();
    expect(await runsCommand(["list", "--run-store", file, ...windowFlags, "--limit", "1"], output.io)).toBe(0);
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts).
    expect(output.text()).toContain(shortRunId(recent.id));
    expect(output.text()).toContain("\n2 more; use --offset 1\n");
    const destination = path.join(dir, "selected.jsonl");
    const exported = capture();
    const args = ["export", "--run-store", file, ...windowFlags, "--offset", "1", "--out", destination];
    expect(await runsCommand(args, exported.io)).toBe(0);
    expect(exported.text()).toBe("");
    expectOutput("export", await readFile(destination, "utf8"), file, [unstarted, old]);
    expect(await runsCommand(args, capture().io)).toBe(2);
    expectOutput("export", await readFile(destination, "utf8"), file, [unstarted, old]);
  });
  it("documents filters on both usage lines and retains search dispatch", async () => {
    for (const action of ["list", "export"]) {
      const usage = RUNS_COMMAND_USAGE.find((line) => line.startsWith(`omega runs ${action} `));
      for (const flag of ["--since", "--until", "--agent", "--error"]) expect(usage).toContain(flag);
    }
    const { file } = await fixture();
    const output = capture();
    expect(await runsCommand(["search", "fixture", "--run-store", file, "--json"], output.io)).toBe(0);
    expect(output.text()).toContain('"query":"fixture"');
  });
});
