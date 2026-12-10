// Synthetic loopback control plane; real CLI parser, bundler, HTTP transport and token persistence.
import { cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { deployCommand } from "./deploy-command.js";

const MANAGEMENT = "row51-synthetic-management";
const ACCESS = "row51-synthetic-deployment-access";
const fixture = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function run(kind: "success" | "failed" | "management" | "secret-url" | "missing" | "identity" | "timeout" | "containing-management" | "malformed-id") {
  const root = await mkdtemp(path.join(tmpdir(), "omega-studio-remote-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  await cp(fixture, path.join(root, "project"), { recursive: true });
  const events: unknown[] = [], output: string[] = [], auth: string[] = [];
  const view = { id: "dep-row51", name: "sample", revision: 1, status: kind === "failed" ? "failed" : kind === "timeout" ? "queued" : "live",
    url: kind === "secret-url" ? `https://agent.example/${MANAGEMENT}` : "https://agent.example/proxy/app",
    studioUrl: null, message: null, liveRevision: 1, urlReach: "network", urlNote: null };
  const server: Server = createServer((req, res) => {
    auth.push(req.headers.authorization ?? ""); req.resume();
    res.writeHead(req.method === "POST" ? 202 : 200, { "content-type": "application/json" });
    const deployment = kind === "identity" && req.method !== "POST" ? { ...view, id: "dep-other" } : view;
    res.end(JSON.stringify(req.method === "POST"
      ? { ...view, ...(kind === "malformed-id" ? { id: "" } : {}), status: "queued", ...(kind === "missing" ? {} : { accessToken: kind === "management" ? MANAGEMENT : kind === "containing-management" ? `prefix-${MANAGEMENT}-suffix` : ACCESS }) }
      : req.url?.endsWith("/workspace/deployments") ? { deployments: [] } : deployment));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const code = await deployCommand(["--control-plane", base, "--project", path.join(root, "project"), "--name", "sample", "--timeout", kind === "timeout" ? "1" : "3", "--json"], {
    env: { OMEGA_CONTROL_PLANE_TOKEN: MANAGEMENT }, print: (line) => output.push(line), printError: (line) => output.push(line), onDeploy: (event) => events.push(event)
  });
  return { code, events, output, auth, stored: await storedFiles(path.join(root, "project", ".omega", "deploy", "control-plane")) };
}
// Only inspect this test's newly created synthetic token-store files, never operator credentials.
async function storedFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await storedFiles(file));
    else files.push(await readFile(file, "utf8"));
  }
  return files;
}
describe("remote Studio callback credential boundary", () => {
  it("hands off a persisted new access token only after a matching successful deployment", async () => {
    const result = await run("success");
    expect(result.code, result.output.join("\n")).toBe(0);
    expect(result.events).toContainEqual({ phase: "bundling" });
    expect(result.events).toContainEqual({ url: "https://agent.example/proxy/app" });
    expect(result.events).toContainEqual({ accessToken: ACCESS });
    expect(result.auth.length).toBeGreaterThan(0);
    expect(result.auth.every((value) => value === `Bearer ${MANAGEMENT}`)).toBe(true);
    expect(JSON.stringify(result.events)).not.toContain(MANAGEMENT);
    expect(result.output.join("\n")).not.toContain(MANAGEMENT);
    expect(result.output.join("\n")).not.toContain(ACCESS);
    expect(result.output).toHaveLength(1);
    const receipt = JSON.parse(result.output[0]!);
    expect((await readFile(receipt.tokenFile, "utf8")).trim()).toBe(ACCESS);
  });
  it.each(["failed", "management", "missing", "identity", "timeout"] as const)("does not reveal a credential for %s", async (kind) => {
    const result = await run(kind);
    expect(result.events.some((event) => typeof event === "object" && event !== null && "accessToken" in event)).toBe(false);
    expect(JSON.stringify(result.events)).not.toContain(MANAGEMENT);
    expect(result.output.join("\n")).not.toContain(ACCESS);
  });
  it.each(["management", "containing-management"] as const)("rejects unsafe %s access tokens before persistence or forwarding", async (kind) => {
    const result = await run(kind);
    expect(result.code).not.toBe(0);
    expect(result.output.join("\n")).toContain("Deployment access token is unsafe.");
    expect(result.output.join("\n")).not.toContain(MANAGEMENT);
    expect(JSON.stringify(result.events)).not.toContain(MANAGEMENT);
    expect(result.events.some((event) => typeof event === "object" && event !== null && "accessToken" in event)).toBe(false);
    expect(result.stored).toEqual([]);
  });
  it.each(["failed", "timeout", "malformed-id"] as const)("retains genuine deployment-token recovery after %s", async (kind) => {
    const result = await run(kind);
    expect(result.code).not.toBe(0);
    expect(result.stored.map((value) => value.trim())).toEqual([ACCESS]);
    expect(result.output.join("\n")).toContain("Deployment access token saved to");
    const failure = kind === "failed" ? "Deployment dep-row51 revision 1 failed"
      : kind === "timeout" ? "Deployment sample is still queued after 1 s."
      : "The control plane's deployment has no id.";
    expect(result.output.join("\n")).toContain(failure);
    if (kind !== "malformed-id") expect(result.events).toContainEqual({ phase: "building" });
    expect(result.output.join("\n")).not.toContain(ACCESS);
    expect(result.output.join("\n")).not.toContain(MANAGEMENT);
    expect(result.events.some((event) => typeof event === "object" && event !== null && "accessToken" in event)).toBe(false);
  });
  it("never forwards a result URL containing management authentication", async () => {
    const result = await run("secret-url");
    expect(result.code, result.output.join("\n")).toBe(0);
    expect(result.events).toContainEqual({ phase: "bundling" });
    expect(JSON.stringify(result.events)).not.toContain(MANAGEMENT);
    expect(result.events.some((event) => typeof event === "object" && event !== null && "url" in event)).toBe(false);
  });
});
