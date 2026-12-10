import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand, parseDeployArgs } from "./deploy-command.js";
import { readControlPlaneToken } from "./deploy-connection-output.js";
import { controlPlaneTokenStore } from "./deploy-control-plane-token.js";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "c26-brk-deploy-")); roots.push(root);
  const project = path.join(root, "project");
  cpSync(fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url)), project, { recursive: true });
  const token = randomUUID(), file = path.join(root, "management"); writeFileSync(file, token, { mode: 0o600 });
  const base = "https://deploy.example";
  const store = controlPlaneTokenStore(project, base, "serve-fixture");
  const out: string[] = [], err: string[] = [];
  const run = () => deployCommand(["--project", project, "--control-plane", base, "--token-file", file, "--json"], {
    env: {}, print: (line) => out.push(line), printError: (line) => err.push(line)
  });
  return { root, project, token, file, base, store, out, err, run };
}
function view(status: "live" | "failed") {
  return new Response(JSON.stringify({ id: "fixture", name: "serve-fixture", revision: 1, status,
    url: status === "live" ? "https://served.example" : null, studioUrl: null,
    message: status === "failed" ? "remote-build-failed-witness" : null }), { status: 200 });
}
describe("C26-CLI-BRK", () => {
  it("cli-a-17", () => {
    const token = randomUUID(); vi.stubEnv("OMEGA_CONTROL_PLANE_TOKEN", token);
    let usable = false;
    try { usable = readControlPlaneToken(undefined) === token; } catch { /* regression witness */ }
    expect(usable, "environment bearer remains a usable authentication source").toBe(true);
  });
  it("cli-b-04", () => {
    const token = randomUUID(); vi.stubEnv("OMEGA_CONTROL_PLANE_TOKEN", token);
    for (const action of ["status", "teardown"]) {
      let usable = false;
      try { usable = parseDeployArgs([action, "--control-plane", "https://deploy.example", "--name", "fixture"]).action === action; } catch { /* regression witness */ }
      expect(usable, "management commands accept environment authentication without a token file").toBe(true);
    }
  });
  it("cli-a-21", async () => {
    const f = fixture();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      mkdirSync(f.store.file("fixture"), { recursive: true });
      return view("live");
    });
    const code = await f.run();
    expect(code === 0 && f.err.length === 0, "local recovery lookup cannot fail remote success").toBe(true);
    const receipt = JSON.parse(f.out.at(-1)!);
    expect(receipt.status === "live" && receipt.tokenFile === null && receipt.tokenNotice.includes("result is unchanged"), "successful status retained with nonfatal recovery note").toBe(true);
    expect(!f.out.join("").includes(f.token), "no credential output").toBe(true);
  });
  it("cli-a-m05", async () => {
    const f = fixture();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      mkdirSync(f.store.file("fixture"), { recursive: true });
      return view("failed");
    });
    const code = await f.run();
    expect(code === 1 && f.err.join("\n").includes("remote-build-failed-witness"), "original deployment failure must survive recovery failure").toBe(true);
    expect(f.err.join("\n").includes("result is unchanged") && !f.err.join("").includes(f.token), "nonfatal recovery metadata accompanies the original error without credentials").toBe(true);
  });
  for (const [shape, raw] of [["whitespace", "https://deploy.example\n"], ["backslash", "https://deploy.example\\other"], ["empty-userinfo", "https://@deploy.example"]]) {
    it("cli-a-m07 " + shape, () => {
      const f = fixture(); let refused = false;
      try { controlPlaneTokenStore(f.project, raw!, "fixture"); } catch { refused = true; }
      expect(refused, "raw spelling is refused before WHATWG repair").toBe(true);
    });
  }
});
