import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Execute the built bin as the real entrypoint: no test catch that replaces the message.
const bin = fileURLToPath(new URL("../dist/index.js", import.meta.url)); // the built bin, as cli-subcommand-help.test.ts runs it
// No tsx loader: import.meta.resolve("tsx") does not resolve in every installed tree (E2B web r4c); the build step already ran.
interface Receipt { text: string; error: string; code: number | null }
async function invoke(root: string, args: readonly string[]): Promise<Receipt> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "home"), OMEGA_BRAIN_DIR: path.join(root, "brain"), NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    const out: Buffer[] = [], err: Buffer[] = [];
    let spawnFailed = false, expired = false;
    const timer = setTimeout(() => { expired = true; child.kill("SIGKILL"); }, 45_000);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", () => { spawnFailed = true; });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ text: Buffer.concat(out).toString("utf8"), error: Buffer.concat(err).toString("utf8"), code: spawnFailed || expired ? -1 : code });
    });
  });
}
async function fixture(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-wfe-"));
  try { await mkdir(path.join(root, "home")); await run(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}
function controls(): string {
  return "node" + String.fromCodePoint(27) + "]0;title" + String.fromCodePoint(7, 10) + "forged-row" + String.fromCodePoint(0x202e, 0x85, 0x2028) + "tail";
}
function needles(text: string): number { return text.match(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu)?.length ?? 0; }
function json(text: string): any { try { return JSON.parse(text); } catch { throw new Error("WFE-JSON"); } }
function refusal(result: Receipt, value: string, diagnostic: string, rows = 1): void {
  expect(result.code === 1, "WFE-EXIT").toBe(true);
  // --json never promised a JSON error receipt here: keep stdout empty and stderr human.
  expect(result.text === "" && result.error.includes(diagnostic), "WFE-LEGACY-SHAPE").toBe(true);
  expect(needles(result.error) === 0 && !result.error.includes(value), "WFE-INERT-DIAGNOSTIC").toBe(true);
  expect(result.error.split("\n").length === rows + 1 && !result.error.split("\n").some((line) => line.startsWith("forged-row")), "WFE-ONE-AUTHORED-ROW").toBe(true);
  expect(needles(value) > 0 && value.split("\n").length > 1, "WFE-PREDECESSOR-NEEDLE-COUNT").toBe(true);
}
function workflow(node: string) {
  return {
    id: "wfe", name: "WFE", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [{ id: "input", kind: "input" }, { id: node, kind: "approval", config: { approvalId: "ship" } }, { id: "final", kind: "output" }],
    edges: [{ id: "a", source: "input", target: node }, { id: "b", source: node, target: "final" }]
  };
}

describe("WFE", () => {
  for (const [id, command] of [["WFE-001", "run"], ["WFE-002", "eval"]] as const) {
    it(id, async () => fixture(async (root) => {
      const value = controls(), graph = workflow(value), source = path.join(root, "workflow.json");
      graph.nodes.push({ id: value, kind: "input" });
      await writeFile(source, JSON.stringify(graph));
      const before = await readFile(source, "utf8");
      for (const flags of [[], ["--json"]]) {
        const args = ["workflow", command, source, "--provider", "echo", ...(command === "eval" ? ["--suite", path.join(root, "unused-suite.json")] : []), ...flags];
        const result = await invoke(root, args);
        refusal(result, value, "Duplicate node ID");
        expect((await readFile(source, "utf8")) === before, "WFE-GRAPH-NON-MUTATION").toBe(true);
      }
    }), 120_000);
  }

  it("WFE-003", async () => fixture(async (root) => {
    const source = path.join(root, "workflow.json"), store = path.join(root, "runs.json"), value = controls();
    await writeFile(source, JSON.stringify(workflow("gate")));
    const initial = await invoke(root, ["workflow", "run", source, "--provider", "echo", "--run-store", store, "--json"]);
    expect(initial.code === 0, "WFE-SEED-EXIT").toBe(true);
    const runId = json(initial.text).run.id as string, before = await readFile(store, "utf8");
    for (const flags of [[], ["--json"]]) {
      const result = await invoke(root, ["workflow", "resume", runId, "--checkpoint", value, "--run-store", store, "--provider", "echo", ...flags]);
      refusal(result, value, "checkpoint");
      expect((await readFile(store, "utf8")) === before, "WFE-CHECKPOINT-LOOKUP-NON-MUTATION").toBe(true);
    }
  }), 150_000);

  it("WFE-004", async () => fixture(async (root) => {
    const source = path.join(root, "workflow.json");
    await writeFile(source, JSON.stringify(workflow("gate")));
    for (const flags of [[], ["--json"]]) {
      const result = await invoke(root, ["workflow", "run", source, "--provider", "unknown-provider", ...flags]);
      expect(result.code === 2 && result.text === "" && result.error.length > 0 && needles(result.error) === 0, "WFE-USAGE-EXIT-PRESERVED").toBe(true);
    }
  }), 120_000);
});

// R4c: real bin failures from init, before any receipt has been emitted.
describe("WFE-INIT", () => {
  it("WFE-005", async () => fixture(async (root) => {
    const value = controls(), target = path.join(root, value), before = "unchanged-file";
    await writeFile(target, before);
    for (const flags of [[], ["--json"]]) {
      const result = await invoke(root, ["init", "--dir", target, "--name", "Demo", "--id", "demo", "--sandbox", "none", ...flags]);
      refusal(result, value, "a file with that name is in the way (EEXIST)", 2); // the reason, then a command to run instead
      expect((await readFile(target, "utf8")) === before, "WFE-INIT-MKDIR-ORIGINAL-TARGET").toBe(true);
    }
  }), 120_000);

  it("WFE-006", async () => fixture(async (root) => {
    const value = controls(), target = path.join(root, value), blocked = path.join(target, "omega.agent.json");
    // A directory where a generated file belongs fails at writeFile even as root.
    // --force bypasses the earlier overwrite refusal, not filesystem semantics.
    await mkdir(blocked, { recursive: true });
    const marker = path.join(blocked, "marker.txt"); await writeFile(marker, "unchanged-directory");
    for (const flags of [[], ["--json"]]) {
      const result = await invoke(root, ["init", "--dir", target, "--name", "Demo", "--id", "demo", "--sandbox", "none", "--force", ...flags]);
      refusal(result, value, "EISDIR");
      expect((await readFile(marker, "utf8")) === "unchanged-directory", "WFE-INIT-WRITE-ORIGINAL-TARGET").toBe(true);
    }
  }), 120_000);
});
