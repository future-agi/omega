import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// The real CLI command with an offline backend; no credentials or provider network calls.
vi.mock("./chat/backend-resolution.js", async (original) => ({
  ...(await original<typeof import("./chat/backend-resolution.js")>()),
  resolveChatBackend: async () => ({ ok: true, provider: {
    id: "fixture", supports: ["text"],
    async generate() { return { content: "cut answer", raw: { choices: [{ finish_reason: "length" }] } }; }
  } })
}));

let workspace: string | undefined;
const cwd = process.cwd();
afterEach(async () => {
  process.chdir(cwd);
  vi.restoreAllMocks();
  if (workspace !== undefined) await rm(workspace, { recursive: true, force: true });
});

describe("plain omega run output limit notice", () => {
  it.each([false, true])("prints the signal (durable=%s)", async (durable) => {
    workspace = await mkdtemp(path.join(tmpdir(), "omega-output-limit-"));
    process.chdir(workspace);
    const spec = path.join(workspace, "agent.json");
    await writeFile(spec, JSON.stringify({ id: "a", name: "A", instructions: "Answer.", model: "echo", sandbox: { mode: "none" } }));
    let stdout = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { stdout += chunk.toString(); return true; });
    const { main } = await import("./index.js");
    await main(["run", "--spec", spec, "--input", "Explain.", "--backend", "fake", "--no-route-policy", ...(durable ? ["--durable"] : [])]);
    expect(stdout).toContain("cut answer");
    expect(stdout).toContain("truncated: output limit\nThis answer is not complete.");
  }, 60_000);
});
