import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LABELS } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";

// A planted record or runtime stop can carry the deployment's own access token as its actor or reason. Status masks that token
// in the headline, the stop lines and --json. The token is a synthetic marker string. Real record, status producer and CLI;
// only the Docker daemon and HTTP responses are scripted.
const docker = vi.hoisted(() => vi.fn<(argv: readonly string[]) => Promise<{ code: number; stdout: string; stderr: string }>>());
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, localDockerStatus: (input: Parameters<typeof actual.localDockerStatus>[0]) => actual.localDockerStatus({ ...input, docker }) };
});
const TOKEN = "synthetic-marker-deployment-token-r3";
const id = "a".repeat(64), port = 43127, at = "2026-11-19T10:00:00.000Z";
const planted = { at, by: TOKEN, reason: `incident ${TOKEN}`, cancelInFlight: true };
let root: string;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "omega-status-token-mask-")); });
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

function plant(recorded: object | undefined, runtime: object | null): void {
  const directory = path.join(root, ".omega/deploy/local/sample");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "token"), `${TOKEN}\n`);
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: "sample", prefix: "omega-deploy",
    port, volume: "omega-deploy-sample-data", studio: true, current: 1, stopped: recorded,
    revisions: [{ revision: 1, container: "omega-deploy-sample-r1", image: "omega-deploy-sample:r1", status: "live",
      bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64), createdAt: at }],
    managed: { containerId: id, controlUrl: "http://127.0.0.1:8791", receipt: { phase: "active", operationId: "bootstrap",
      runtime: { deploymentId: "sample", revision: 1, runtimeId: `runtime-${id}`, incarnation: "boot" }, committedAdmissionGeneration: 1 } } }));
  const labels = { [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex"), [LABELS.name]: "sample",
    [LABELS.prefix]: "omega-deploy", [LABELS.revision]: "1", [LABELS.managed]: "local-docker" };
  docker.mockImplementation(async (argv) => ({ code: 0, stderr: "", stdout: argv.includes("{{.State.Status}}") ? "running"
    : argv[0] === "context" ? "unix:///var/run/docker.sock" : argv.includes("port") ? `127.0.0.1:${port}` : argv.some((arg) => arg.includes(".Config.Labels")) ? JSON.stringify({ id, labels }) : "{}" }));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url) === `http://127.0.0.1:${port}/health`) return Response.json({ status: "ok" });
    if (String(url) !== `http://127.0.0.1:${port}/studio/v1/deployment/stop`) throw new Error("unexpected URL");
    if (init?.method !== "GET" || new Headers(init.headers).get("authorization") !== `Bearer ${TOKEN}`) return new Response(null, { status: 401 });
    return Response.json({ stopped: runtime });
  });
}
async function status(json = false): Promise<{ readonly lines: readonly string[]; readonly text: string }> {
  const out: string[] = [], err: string[] = [];
  await deployCommand(["status", "--local-docker", "--project", root, "--name", "sample", ...(json ? ["--json"] : [])],
    { print: (line) => { out.push(line); }, printError: (line) => { err.push(line); }, env: {} });
  expect(err).toEqual([]);
  return { lines: out.join("\n").split("\n"), text: out.join("\n") };
}

it("masks the deployment token in the headline when a recorded emergency stop names it as its actor", async () => {
  plant(planted, null);
  const [headline] = (await status()).lines;
  expect(headline).toMatch(/^sample: emergency stop at 2026-11-19T10:00:00\.000Z by \[redacted\] \(/u);
  expect(headline).not.toContain(TOKEN);
});
it("masks the deployment token in every stop line, from the record and from the runtime", async () => {
  plant(planted, { ...planted, reason: `runtime ${TOKEN}` });
  const { lines, text } = await status();
  const stopLines = lines.filter((line) => line.startsWith("  stopped at "));
  expect(stopLines).toHaveLength(2);
  expect(stopLines[0]).toContain("by [redacted]: incident [redacted]");
  expect(stopLines[1]).toContain("by [redacted]: runtime [redacted]");
  expect(text).not.toContain(TOKEN);
});
it("masks the deployment token in --json's runtime stop", async () => {
  plant(undefined, { ...planted, reason: `runtime ${TOKEN}` });
  const { text } = await status(true);
  const parsed = JSON.parse(text) as { readonly runtimeStop: { readonly stop: { readonly by: string; readonly reason: string } } };
  expect(parsed.runtimeStop.stop).toMatchObject({ by: "[redacted]", reason: "runtime [redacted]" });
  expect(text).not.toContain(TOKEN);
});
it("masks the deployment token in --json's recorded stop (record.stopped by and reason)", async () => {
  plant(planted, null);
  const { text } = await status(true);
  const parsed = JSON.parse(text) as { readonly record: { readonly stopped: { readonly at: string; readonly by: string; readonly reason: string; readonly cancelInFlight: boolean } } };
  expect(parsed.record.stopped).toEqual({ at, by: "[redacted]", reason: "incident [redacted]", cancelInFlight: true });
  expect(text).not.toContain(TOKEN);
});
it("masks the deployment token in a planted recorded stop's own key in --json", async () => {
  plant({ ...planted, [`note ${TOKEN}`]: "planted" }, null);
  const { text } = await status(true);
  expect(text).toContain('"note [redacted]": "planted"');
  expect(text).not.toContain(TOKEN);
});
