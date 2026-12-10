import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox, createSandbox, validateAgentSpec } from "@omega/core";
import { createTerminalBenchAgentSpec, loadTerminalBenchTask } from "./terminal-bench.js";

// A local sandbox now holds `network` (L05-F01), and "egress" without an allowlist is refused when the
// sandbox is built. The Terminal-Bench agent spec declared "egress" with no allowlist, which a local run
// never enforced; it now declares "full", what a local run has always had.
describe("Terminal-Bench agent spec sandbox network", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function task() {
    const taskDir = await mkdtemp(path.join(tmpdir(), "omega-tbench-net-"));
    roots.push(taskDir);
    await writeFile(path.join(taskDir, "task.yaml"), "instruction: |-\n  Write omega into answer.txt.\n", "utf8");
    return loadTerminalBenchTask(taskDir);
  }

  it("is a valid agent spec", async () => {
    const spec = createTerminalBenchAgentSpec(await task(), { model: "echo" });
    expect(validateAgentSpec(spec).issues).toEqual([]);
  });

  it("builds its local sandbox from the spec, and says the network is not restricted", async () => {
    const spec = createTerminalBenchAgentSpec(await task(), { model: "echo" });
    const sandbox = createSandbox(spec.sandbox);
    expect(sandbox).toBeInstanceOf(LocalSandbox);
    expect((sandbox as LocalSandbox).describeConfinement().network).toMatchObject({ requested: "full", enforcement: "unrestricted" });
    await (sandbox as LocalSandbox).dispose();
  });
});
