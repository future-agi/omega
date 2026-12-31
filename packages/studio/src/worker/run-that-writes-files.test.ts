// An agent that writes files into its own project while it works: a real worker, a real server, and the project watcher on a real
// folder. The run is not stopped by what it wrote, other agents go on meanwhile, and the file is loaded once no run is going.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient, type StudioRunTotals, type StudioRunView } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { watchStudioProject } from "../watch/watcher.js";
import { StudioWorkerHost, type StudioWorkerHostOptions } from "./host.js";
import { mayBeRunData } from "./run-data.js";

const PAGES = 12;
const flow = (id: string, body: string) => `
import { appendFileSync, mkdirSync } from "node:fs";
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep } from "@omega/core";
const work = tool({ name: "${id}", description: "Work.", inputSchema: { type: "object", properties: {} }, execute: async () => { ${body} } });
export const workflow = defineWorkflow({ id: "${id}", name: "${id}", steps: [inputStep("input"), toolStep("work", work, { arguments: {} }), outputStep("final")] });
export const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
`;
const WRITES = flow(
  "writes",
  `mkdirSync("data", { recursive: true });
  for (let page = 1; page <= ${PAGES}; page += 1) { appendFileSync("data/catalog.jsonl", JSON.stringify({ page }) + "\\n"); await new Promise((next) => setTimeout(next, 250)); }
  return { pages: ${PAGES} };`,
);

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function open(options: Partial<StudioWorkerHostOptions> = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-run-writes-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const write = (name: string, text: string) => writeFileSync(path.join(root, name), text);
  write(
    "omega.studio.json",
    JSON.stringify({
      entries: ["writes", "quick"].map((id) => ({
        id,
        kind: "workflow",
        module: `./${id}.mjs`,
        export: "workflow",
      })),
    }),
  );
  write("writes.mjs", WRITES.replaceAll('"data', `"${root}/data`));
  write("quick.mjs", flow("quick", "return { done: true };"));
  mkdirSync(path.join(root, "node_modules/@omega"), { recursive: true });
  symlinkSync(
    realpathSync(fileURLToPath(new URL("../../../core", import.meta.url))),
    path.join(root, "node_modules/@omega/core"),
    "dir",
  );
  const terminal: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    terminal.push(String(chunk));
    return true;
  });
  const host = await StudioWorkerHost.start({
    target: { kind: "project", path: root },
    root,
    graceMs: 500,
    workerEntry: fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url)),
    typescript: { loader: "none", execArgv: [] },
    env: { HOME: root, TMPDIR: root, LANG: "C" },
    ...options,
  });
  cleanups.push(() => host.close());
  expect(host.project.entries.map((entry) => entry.loadError)).toEqual([undefined, undefined]);
  const reloads: string[][] = [];
  host.subscribe(({ event }) => {
    if (event.kind === "studio.worker.reloading") reloads.push([...event.files]);
  });
  // The store is outside of the project, as nothing here is about Studio's own files.
  const data = mkdtempSync(path.join(tmpdir(), "omega-run-writes-store-"));
  cleanups.push(() => rmSync(data, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(data, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ dev: host, devStore });
  cleanups.push(() => server.close());
  const watcher = watchStudioProject({ root, onChange: (files) => host.reload(files) });
  cleanups.push(() => watcher.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const send = (entry: string) =>
    client.send<StudioRunView>(
      "POST",
      "/studio/v1/runs",
      { entry, input: {} },
      { Prefer: "respond-async" },
    );
  const ended = async (id: string) => {
    await vi.waitFor(
      async () =>
        expect(["running", "queued", "starting"]).not.toContain((await client.getRun(id)).status),
      { timeout: 30_000, interval: 50 },
    );
    return (await client.getRun(id)).status;
  };
  const pages = () =>
    readFileSync(path.join(root, "data/catalog.jsonl"), "utf8").trim().split("\n").length;
  const writing = () => vi.waitFor(() => expect(pages()).toBeGreaterThan(1), { timeout: 20_000 });
  return { client, host, write, send, ended, pages, writing, reloads, terminal };
}

describe.each([["restart"], ["defer"]] as const)(
  "a run that writes into its project (--reload %s)",
  (reload) => {
    it("goes on to its end, holds nobody up, and is followed by one reload", async () => {
      const { host, send, ended, pages, writing, reloads, terminal } = await open({ reload });
      const run = await send("writes");
      await writing();
      await vi.waitFor(() => expect(terminal.join("")).toContain("changed while a run is going"));
      expect(await ended((await send("quick")).id)).toBe("succeeded");
      expect(pages()).toBeLessThan(PAGES);
      expect(reloads).toEqual([]);
      expect(await ended(run.id)).toBe("succeeded");
      expect(pages()).toBe(PAGES);
      await vi.waitFor(() => expect(host.info()).toMatchObject({ generation: 2, state: "ready" }), {
        timeout: 30_000,
      });
      // What the watcher told of late is loaded already.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(reloads).toHaveLength(1);
      expect(host.info().generation).toBe(2);
      expect(reloads[0]).toContain("data/catalog.jsonl");
      expect(terminal.join("").match(/changed while a run is going/gu)).toHaveLength(1);
    }, 90_000);
  },
);

it("a save of code still loads at once, and takes the written file along", async () => {
  const { client, host, write, send, ended, writing, reloads } = await open();
  const run = await send("writes");
  await writing();
  write("quick.mjs", flow("quick", "return { done: 2 };"));
  expect(await ended(run.id)).toBe("interrupted");
  await vi.waitFor(() => expect(host.info()).toMatchObject({ state: "ready" }), {
    timeout: 30_000,
  });
  expect(reloads[0]).toContain("quick.mjs");
  expect(host.info().generation).toBeGreaterThan(1);
  // The agent of the run is the same, so the run can go on.
  expect((await client.runDrift(run.id)).continues).toBe(true);
  // Its time ends with the cut.
  const [view, totals] = [
    await client.getRun(run.id),
    await client.send<StudioRunTotals>("GET", `/studio/v1/runs/${run.id}/totals`),
  ];
  expect(totals.endedAt).toBe(view.interruptedAt);
}, 90_000);

it("a run whose own agent was changed is told apart: Continue is refused with what to do instead", async () => {
  const { client, host, write, send, ended, writing } = await open();
  const run = await send("writes");
  await writing();
  write(
    "writes.mjs",
    flow("writes", "return { pages: 0 };").replace(
      'name: "writes", steps',
      'name: "Writes now", steps',
    ),
  );
  expect(await ended(run.id)).toBe("interrupted");
  await vi.waitFor(() => expect(host.info()).toMatchObject({ state: "ready" }), {
    timeout: 30_000,
  });
  expect((await client.runDrift(run.id)).continues).toBe(false);
  await expect(client.continueRun(run.id)).rejects.toThrow(
    /writes was changed since.*run it again from the beginning/u,
  );
}, 90_000);

it("tells data from code and settings", () => {
  const entries = ["./agent.json", "./src/a.ts"];
  for (const file of [
    "data/catalog.jsonl",
    "report.md",
    "out.csv",
    "data/result.json",
    "chart.png",
    "omega.studio.json.bak",
  ])
    expect(mayBeRunData(file, entries), file).toBe(true);
  for (const file of [
    "src/a.ts",
    "tools/x.py",
    "omega.studio.json",
    "agent.json",
    "tsconfig.build.json",
    ".env.local",
    "pyproject.toml",
  ])
    expect(mayBeRunData(file, entries), file).toBe(false);
});
