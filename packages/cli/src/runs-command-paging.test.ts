import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileDurableRunStore, summarizeDurableRun, type AgentSpec, type DurableRunRecord } from "@omega/core";
import * as runStores from "./run-stores.js";
import { runsCommand } from "./runs-command.js";
import { shortRunId } from "./runs-list-table.js";

const agent: AgentSpec = { id: "desk", name: "Desk", instructions: "Answer.", model: "echo" };
const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function storeWithRuns(): Promise<{ file: string; dir: string; ordered: DurableRunRecord[] }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-runs-paging-"));
  dirs.push(dir);
  const file = path.join(dir, "runs.json");
  const store = new FileDurableRunStore(file);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const oldest = await store.create({ agent, input: { input: "oldest" }, status: "queued" });
    vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
    const first = await store.create({ agent, input: { input: "first tie" }, status: "queued" });
    const second = await store.create({ agent, input: { input: "second tie" }, status: "succeeded" });
    expect(first.createdAt).toBe(second.createdAt);
    expect(Date.parse(first.createdAt)).toBeGreaterThan(Date.parse(oldest.createdAt));
    const ties = [first, second].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    return { file, dir, ordered: [...ties, oldest] };
  } finally {
    vi.useRealTimers();
  }
}

function capture() {
  let text = "";
  return { io: { stdout: (chunk: string) => { text += chunk; } }, text: () => text };
}

function records(text: string): DurableRunRecord[] {
  expect(text.endsWith("\n")).toBe(true);
  return text.trimEnd().split("\n").map((line) => JSON.parse(line) as DurableRunRecord);
}

describe("omega runs paging and JSONL export", () => {
  it("orders newest first with ascending id ties and stable pages, keeping the JSON shape", async () => {
    const { file, ordered } = await storeWithRuns();
    const first = capture();
    const second = capture();
    expect(await runsCommand(["list", "--run-store", file, "--limit", "2", "--json"], first.io)).toBe(0);
    expect(await runsCommand(["list", "--run-store", file, "--limit", "2", "--offset", "2", "--json"], second.io)).toBe(0);
    expect(JSON.parse(first.text())).toEqual({ store: file, runs: ordered.slice(0, 2).map(summarizeDurableRun) });
    expect(JSON.parse(second.text())).toEqual({ store: file, runs: ordered.slice(2).map(summarizeDurableRun) });
    const all = capture();
    expect(await runsCommand(["list", "--run-store", file, "--json"], all.io)).toBe(0);
    expect(JSON.parse(all.text())).toEqual({ store: file, runs: ordered.map(summarizeDurableRun) });
  });

  it("adds the exact more line only when a limit leaves records, accounting for offset", async () => {
    const { file, ordered } = await storeWithRuns();
    const first = capture();
    expect(await runsCommand(["list", "--run-store", file, "--limit", "1", "--offset", "1"], first.io)).toBe(0);
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts).
    expect(first.text().split("\n")[1]).toMatch(new RegExp(`^${shortRunId(ordered[1]!.id)}  ${ordered[1]!.status} +desk +\\d+[smhd] ago +unknown +unknown$`));
    expect(first.text()).toContain("\n1 more; use --offset 2\n");
    const last = capture();
    expect(await runsCommand(["list", "--run-store", file, "--limit", "1", "--offset", "2"], last.io)).toBe(0);
    expect(last.text()).not.toContain("more;");
    const unbounded = capture();
    expect(await runsCommand(["list", "--run-store", file, "--offset", "1"], unbounded.io)).toBe(0);
    expect(unbounded.text()).not.toContain("more;");
    const empty = capture();
    expect(await runsCommand(["list", "--run-store", file, "--offset", "99", "--json"], empty.io)).toBe(0);
    expect(JSON.parse(empty.text())).toEqual({ store: file, runs: [] });
  });

  it("exports full records as one JSON object per line, with matching ordering and paging", async () => {
    const { file, ordered } = await storeWithRuns();
    const all = capture();
    expect(await runsCommand(["export", "--run-store", file], all.io)).toBe(0);
    expect(records(all.text())).toEqual(ordered);
    expect(all.text().trimEnd().split("\n")).toHaveLength(3);
    const page = capture();
    expect(await runsCommand(["export", "--run-store", file, "--format", "jsonl", "--limit", "1", "--offset", "1"], page.io)).toBe(0);
    expect(records(page.text())).toEqual(ordered.slice(1, 2));
    const empty = capture();
    expect(await runsCommand(["export", "--run-store", file, "--offset", "99"], empty.io)).toBe(0);
    expect(empty.text()).toBe("");
  });

  it("exports to a create-only file and refuses to overwrite an existing file", async () => {
    const { file, dir, ordered } = await storeWithRuns();
    const destination = path.join(dir, "export.jsonl");
    const output = capture();
    expect(await runsCommand(["export", "--run-store", file, "--out", destination], output.io)).toBe(0);
    expect(output.text()).toBe("");
    expect(records(await readFile(destination, "utf8"))).toEqual(ordered);
    await writeFile(destination, "preserve this\n");
    const refused = capture();
    expect(await runsCommand(["export", "--run-store", file, "--out", destination], refused.io)).toBe(2);
    expect(refused.text()).toContain("error:");
    expect(await readFile(destination, "utf8")).toBe("preserve this\n");
  });

  it("filters export by status before pagination", async () => {
    const { file, ordered } = await storeWithRuns();
    const output = capture();
    expect(await runsCommand(["export", "--run-store", file, "--status", "queued", "--limit", "1", "--offset", "1"], output.io)).toBe(0);
    expect(records(output.text())).toEqual(ordered.filter((run) => run.status === "queued").slice(1, 2));
  });

  for (const action of ["list", "export"]) {
    it.each([
      ["--limit", "0"], ["--limit", "-1"], ["--limit", "1001"], ["--limit", "1.5"],
      ["--limit", "NaN"], ["--limit", "1e2"], ["--limit", ""], ["--limit"],
      ["--offset", "-1"], ["--offset", "0.5"], ["--offset", "Infinity"],
      ["--offset", "9007199254740992"], ["--offset", ""], ["--offset"],
      ["--format", "json"], ["--format"], ["--status", "done"], ["--status"]
    ])(`${action} rejects invalid %s %s before opening the store`, async (...flags: string[]) => {
      const open = vi.spyOn(runStores, "withDurableRunStore");
      const output = capture();
      expect(await runsCommand([action, "--run-store", "unused-runs.json", ...flags], output.io)).toBe(2);
      expect(output.text()).toContain(`error: ${flags[0]}`);
      expect(open).not.toHaveBeenCalled();
    });
  }

  it("accepts boundary pagination values", async () => {
    const { file, ordered } = await storeWithRuns();
    const output = capture();
    expect(await runsCommand(["export", "--run-store", file, "--limit", "1000", "--offset", "0"], output.io)).toBe(0);
    expect(records(output.text())).toEqual(ordered);
  });

  it("documents export and paging in help and the unknown-action message", async () => {
    const help = capture();
    expect(await runsCommand(["help"], help.io)).toBe(0);
    expect(help.text()).toContain("omega runs export");
    for (const option of ["--limit", "--offset", "--out", "--format jsonl"]) expect(help.text()).toContain(option);
    const unknown = capture();
    expect(await runsCommand(["unknown"], unknown.io)).toBe(2);
    expect(unknown.text()).toContain("Use list, export, search, get, pause, resume or cancel.");
  });
});
