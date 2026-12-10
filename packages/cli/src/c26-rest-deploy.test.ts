import { createHash, randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";
import { controlPlaneTokenStore } from "./deploy-control-plane-token.js";
import { remoteStatusCommand } from "./deploy-connection-output.js";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(base = "https://deploy.example/omega") {
  const root = mkdtempSync(path.join(tmpdir(), "c26-rest-deploy-")); roots.push(root);
  const project = path.join(root, "project");
  cpSync(fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url)), project, { recursive: true });
  const management = randomUUID(), file = path.join(root, "management"); writeFileSync(file, management, { mode: 0o600 });
  const store = controlPlaneTokenStore(project, base, "serve-fixture"), out: string[] = [], err: string[] = [];
  return { root, project, base, management, store, out, err, run: () => deployCommand([
    "--project", project, "--control-plane", base, "--token-file", file, "--json"
  ], { env: {}, print: line => out.push(line), printError: line => err.push(line) }) };
}
function response(id = "dep_1", name = "serve-fixture") {
  return new Response(JSON.stringify({ id, name, revision: 1, status: "live", url: "https://served.example", studioUrl: null, message: null }), { status: 200 });
}
describe("C26-CLI-REST", () => {
  it("cli-a-20 refuses redirect without forwarding authenticated deployment", async () => {
    let sinkHits = 0;
    const server = createServer((req, res) => {
      req.resume();
      if (req.url === "/sink") {
        sinkHits++; res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "dep_1", name: "serve-fixture", revision: 1, status: "live", url: null, studioUrl: null, message: null }));
      } else { res.writeHead(302, { location: "/sink" }); res.end(); }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address(); if (address === null || typeof address === "string") throw new Error("fixture address unavailable");
      const f = fixture(`http://127.0.0.1:${address.port}`);
      const code = await f.run();
      expect(sinkHits, "authenticated redirect target must never receive a request").toBe(0);
      expect(code).toBe(1);
      expect(f.err.join("").includes(f.management)).toBe(false);
    } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  }, 30000);
  it("NEW-cli-011 isolates schemes and unifies same-origin base paths", () => {
    const f = fixture();
    const at = (url: string) => controlPlaneTokenStore(f.project, url, "serve-fixture").file("dep_1");
    expect(at("http://localhost:8443/omega") === at("https://localhost:8443/omega"), "different origins must not share credentials").toBe(false);
    expect(at("https://deploy.example/one") === at("https://deploy.example/two"), "same origin uses one namespace").toBe(true);
  });
  it("NEW-cli-012 reports legacy bytes as unbound without adopting them", async () => {
    const f = fixture(), url = new URL(f.base);
    const host = `${url.host}_${createHash("sha256").update(url.pathname).digest("hex").slice(0, 16)}`;
    const legacy = path.join(f.project, ".omega/deploy/control-plane", host, "serve-fixture", "dep_1", "token");
    mkdirSync(path.dirname(legacy), { recursive: true, mode: 0o700 });
    const old = randomUUID(); writeFileSync(legacy, old, { mode: 0o600 });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => response());
    expect(await f.run()).toBe(0);
    const receipt = JSON.parse(f.out.at(-1)!);
    expect(receipt.tokenFile === null && receipt.legacyTokenCandidate === legacy, "legacy candidate is not an origin-bound credential").toBe(true);
    expect(readFileSync(legacy, "utf8") === old).toBe(true);
    expect(f.out.join("").includes(old)).toBe(false);
  });
  it("NEW-cli-018 shell quoting survives later mutation of split", () => {
    const name = "fixture'quoted", expected = remoteStatusCommand("https://deploy.example", "/tmp/fixture", name);
    const original = String.prototype.split, descriptor = Object.getOwnPropertyDescriptor(String.prototype, "split")!;
    let actual: string;
    try {
      Object.defineProperty(String.prototype, "split", { ...descriptor, value: function(this: string, ...args: unknown[]) {
        return String(this) === name ? ["incorrect-argument"] : Reflect.apply(original, this, args);
      } });
      actual = remoteStatusCommand("https://deploy.example", "/tmp/fixture", name);
    } finally { Object.defineProperty(String.prototype, "split", descriptor); }
    expect(actual!, "captured literal splitting preserves original quoted argument").toBe(expected);
  });
  it("NEW-cli-019 mismatched response identity cannot acquire local token metadata", async () => {
    const f = fixture(); f.store.save(randomUUID(), "foreign");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => response("foreign", "another-deployment"));
    expect(await f.run()).toBe(0);
    const receipt = JSON.parse(f.out.at(-1)!);
    expect(receipt.tokenFile, "different returned deployment name cannot claim the local credential").toBeNull();
    expect(receipt.tokenNotice).toContain("identity did not match");
  });
});
