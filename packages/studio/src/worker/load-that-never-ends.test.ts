// A module that never finishes loading, against a REAL worker process and saves in a real folder that the project watcher hands
// over: it is that entry's load error, by its name; the other entry goes on; the repaired file is loaded without a restart.
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { watchStudioProject } from "../watch/watcher.js";
import { StudioWorkerHost, type StudioWorkerHostOptions } from "./host.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const entry = (id: string, top = "") =>
  `${top}
export const app = { runWorkflow() {}, resumeWorkflow() {} };
export const workflow = { id: "${id}", name: "${id}", entryNodeIds: ["in"], outputNodeId: "out", nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output" }], edges: [{ id: "in-out", source: "in", target: "out" }] };
`;
const NEVER = `import { writeFileSync } from "node:fs";
writeFileSync(new URL("./began.log", import.meta.url), "");
await new Promise(() => {});`;

async function start(slow: string, options: Partial<StudioWorkerHostOptions> = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "studio-load-limit-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const write = (name: string, text: string) => writeFileSync(path.join(root, name), text);
  const entries = ["slow", "good"].map((id) => ({
    id,
    kind: "workflow",
    module: `./${id}.mjs`,
    export: "workflow",
  }));
  write("omega.studio.json", JSON.stringify({ entries }));
  write("slow.mjs", slow);
  write("good.mjs", entry("good"));
  const host = await StudioWorkerHost.start({
    target: { kind: "project", path: root },
    root,
    workerEntry: fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url)),
    typescript: { loader: "none", execArgv: [] },
    env: { PATH: path.dirname(process.execPath), HOME: root, TMPDIR: root, LANG: "C", LC_ALL: "C" },
    ...options,
  });
  cleanups.push(() => host.close());
  const events: string[] = [];
  host.subscribe(({ event }) => events.push(event.kind));
  const watcher = watchStudioProject({ root, onChange: (files) => host.reload(files) });
  cleanups.push(() => watcher.close());
  const errors = () =>
    host.project.entries.map((item) => [item.id, item.loadError?.message ?? "loaded"]);
  const began = async () => {
    await vi.waitFor(() => expect(existsSync(path.join(root, "began.log"))).toBe(true), {
      timeout: 30_000,
    });
  };
  return { host, write, events, errors, began };
}

it("names the file for its own entry, loads the other one, and loads the repair", async () => {
  const { host, write, errors } = await start(entry("slow", NEVER), { importLimitMs: 1_500 });
  expect(errors()).toEqual([
    ["slow", 'Entry "slow": ./slow.mjs did not finish loading within 1.5 seconds.'],
    ["good", "loaded"],
  ]);
  let from = Date.now();
  write("slow.mjs", entry("slow"));
  await vi.waitFor(
    () =>
      expect(errors()).toEqual([
        ["slow", "loaded"],
        ["good", "loaded"],
      ]),
    { timeout: 30_000 },
  );
  const afterHang = Date.now() - from;
  expect(host.info().state).toBe("ready");
  // The worker before it, whose import still waits, ends without being waited for: a save after it takes about as long.
  from = Date.now();
  write("good.mjs", "export const gone = true;");
  await vi.waitFor(() => expect(errors()[1]![1]).not.toBe("loaded"), { timeout: 30_000 });
  expect(afterHang).toBeLessThan(Date.now() - from + 2_500);
}, 60_000);

it.each([
  ["waits for ever", NEVER],
  ["never lets go", NEVER.replace("await new Promise(() => {});", "for (;;);")],
])(
  "ends a load that %s with the next save",
  async (_, top) => {
    // Far longer than this test: only the save can end it.
    const { host, write, events, errors, began } = await start(entry("slow"), {
      importLimitMs: 600_000,
    });
    write("slow.mjs", entry("slow", top));
    await began();
    write("slow.mjs", entry("slow"));
    await vi.waitFor(() => expect(events).toContain("studio.worker.reloaded"), { timeout: 30_000 });
    expect(errors()).toEqual([
      ["slow", "loaded"],
      ["good", "loaded"],
    ]);
    expect(events).not.toContain("studio.worker.failed");
    expect(host.info().state).toBe("ready");
  },
  60_000,
);

it("has no limit under serve, where no save would load the module again", async () => {
  const { host, errors } = await start(
    entry("slow", "await new Promise((resolve) => setTimeout(resolve, 3_000));"),
    { importLimitMs: 1_000, reload: "off", startupMode: "serve" },
  );
  expect(errors()).toEqual([
    ["slow", "loaded"],
    ["good", "loaded"],
  ]);
  expect(host.info().state).toBe("ready");
}, 60_000);
