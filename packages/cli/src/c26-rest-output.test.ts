import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli-main.js";
import { workflowApprovalCommand } from "./workflow-approval-display.js";
// `omega init` here goes through main, where no io can carry pnpmVersion: never ask the machine's real pnpm.
vi.mock("./init-wording.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("./init-wording.js")>()), probePnpmVersion: () => "10.12.1" }));
let root: string, exitCode: typeof process.exitCode;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "c26-rest-output-")); exitCode = process.exitCode;
  const home = path.join(root, "home"); mkdirSync(home);
  vi.stubEnv("HOME", home); vi.stubEnv("OMEGA_HOME", home); vi.stubEnv("OMEGA_BRAIN_DIR", path.join(root, "brain"));
});
afterEach(() => { process.exitCode = exitCode; vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
async function capture(args: string[]) {
  let out = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation(chunk => { out += String(chunk); return true; });
  try { await main(args); return out; } finally { spy.mockRestore(); }
}
describe("C26-CLI-REST", () => {
  it("cli-a-12 workflow human output cannot inject hidden controls", async () => {
    const id = "missing-\u202e-run";
    const out = await capture(["workflow", "get", id, "--run-store", path.join(root, "runs.json")]);
    expect(out.length).toBeGreaterThan(0);
    expect(out.includes("\u202e"), "human display must not emit a raw direction override").toBe(false);
    expect(out).toContain("Workflow run not found: missing--run");
  });
  it("cli-a-14 hidden approval identifiers suppress pasteable commands", () => {
    const out = workflowApprovalCommand("run", "approval\u202e");
    expect(out.includes("omega workflow approve "), "a changed displayed identifier is not pasteable").toBe(false);
    expect(out).toContain("--json");
  });
  it("NEW-cli-016 workflow JSON escapes display controls without changing values", async () => {
    const id = "missing-\u0085-\u202e-\u2028-\u2029";
    const out = await capture(["workflow", "get", id, "--run-store", path.join(root, "runs.json"), "--json"]);
    expect(JSON.parse(out).id).toBe(id);
    expect(/[\u0085\u202e\u2028\u2029]/u.test(out), "JSON display bytes contain no raw control/separator").toBe(false);
  });
  it("NEW-cli-020 init suppresses changed next-command bytes", async () => {
    const target = path.join(root, "project-\u202e");
    const out = await capture(["init", "--dir", target, "--name", "Fixture", "--id", "fixture", "--sandbox", "none"]);
    expect(out, "commands containing hidden path characters require exact JSON recovery").toContain("Command not shown as pasteable; use --json");
    expect(out.includes("\u202e")).toBe(false);
  }, 120000);
});
