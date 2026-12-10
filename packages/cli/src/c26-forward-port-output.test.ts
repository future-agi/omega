import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli-main.js";

let root: string, token: string, oldExit: typeof process.exitCode;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "c26-brk-output-")); token = randomUUID(); oldExit = process.exitCode;
  const home = path.join(root, "home"); mkdirSync(home);
  vi.stubEnv("HOME", home); vi.stubEnv("OMEGA_HOME", home); vi.stubEnv("OMEGA_BRAIN_DIR", path.join(root, "brain"));
  vi.stubEnv("OMEGA_C26_BRK_PASSPHRASE", token);
});
afterEach(() => { process.exitCode = oldExit; vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
async function capture(args: string[]) {
  let text = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { text += String(chunk); return true; });
  try { await main(args); return text; } finally { spy.mockRestore(); }
}
describe("C26-CLI-BRK", () => {
  for (const [surface, json] of [["workflow-list", false], ["workflow-list", true], ["dispatch-receipt", false], ["dispatch-receipt", true], ["init", true]] as const) {
    it("cli-b-13 " + surface + (json ? " JSON" : " text"), async () => {
      const target = path.join(root, token);
      const args = surface === "init" ? ["init", "--dir", target, "--name", "Fixture", "--id", "fixture", "--sandbox", "none"]
        : surface === "workflow-list" ? ["workflow", "list", "--run-store", target]
        : ["workflow", "dispatch-policy-receipt", "list", "--store", target];
      const shown = await capture([...args, ...(json ? ["--json"] : [])]);
      expect(shown.length > 0 && !shown.includes(token) && shown.includes("[redacted]"), "programmatic main emits command-local credential-masked receipts without executable wrapper").toBe(true);
      if (json) expect(() => JSON.parse(shown)).not.toThrow();
    }, 120_000);
  }
  for (const action of ["get", "evidence"]) {
    it("cli-b-m02 " + action, async () => {
      const id = "missing-" + String.fromCharCode(0xd800) + "-run";
      const shown = await capture(["workflow", action, id, "--run-store", path.join(root, "runs.json"), "--json"]);
      const receipt = JSON.parse(shown);
      expect(receipt.found === false && receipt.id === id && receipt.id.includes(String.fromCharCode(0xd800)), "not-found JSON retains lone UTF-16 units with an active credential mask").toBe(true);
      expect(!shown.includes(token), "credential mask stays active").toBe(true);
    });
  }
});
