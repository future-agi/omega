// RELAY-SNAPSHOT-ONLY (trace relay): the host relay sends the host's trace credential to a destination read from the launch
// snapshot it is handed, not from the project's or session's environment. Real loopback peers; no outside network.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startBridge } from "./kind.js";

interface Seen { readonly url: string | undefined; readonly headers: IncomingHttpHeaders }
const cleanups: Array<() => void> = [];
const roots: string[] = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function peer(): Promise<{ readonly base: string; readonly seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => { seen.push({ url: req.url, headers: req.headers }); res.writeHead(200); res.end(); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("peer did not bind");
  return { base: `http://127.0.0.1:${address.port}`, seen };
}

describe("RELAY-SNAPSHOT-ONLY the bridge trace relay reads its URL and credential from the launch snapshot", () => {
  it("a project-set FI_API_KEY, FI_SECRET_KEY and FI_BASE_URL change neither where the relay sends nor with which key", async () => {
    const launch = await peer();
    const project = await peer();
    const root = mkdtempSync(path.join(tmpdir(), "omega-relay-snap-"));
    roots.push(root);
    const record = path.join(root, "otel.json");
    writeFileSync(path.join(root, "stub.mjs"), `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(record)}, JSON.stringify({ endpoint: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, headers: process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS }));
setTimeout(() => process.exit(1), 2500);
`);
    const starting = startBridge({
      source: { id: "bridge", module: "relay-snapshot", argv: [process.execPath, path.join(root, "stub.mjs")], cwd: root, env: [] }, root,
      dataRoot: path.join(root, ".omega/bridge"), timeoutMs: 3_500, output: () => undefined,
      environment: { PATH: process.env.PATH ?? "/usr/bin", FI_API_KEY: "project-api", FI_SECRET_KEY: "project-secret", FI_BASE_URL: project.base },
      ...({ relayEnvironment: { FI_API_KEY: "launch-api", FI_SECRET_KEY: "launch-secret", FI_BASE_URL: launch.base } } as object)
    });
    const deadline = Date.now() + 3_000;
    while (!existsSync(record) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(record), "the child started with the relay's endpoint").toBe(true);
    const { endpoint, headers } = JSON.parse(readFileSync(record, "utf8")) as { endpoint: string; headers: string };
    const [name, token] = headers.split("=");
    await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", [name!]: token! }, body: '{"resourceSpans":[]}' });
    const waitUntil = Date.now() + 2_000;
    while (launch.seen.length + project.seen.length === 0 && Date.now() < waitUntil) await new Promise((resolve) => setTimeout(resolve, 20));
    await starting.catch(() => undefined);
    expect(project.seen, "nothing goes to the project-chosen destination").toEqual([]);
    expect(launch.seen.length, "the span goes to the launch snapshot's destination").toBe(1);
    expect(launch.seen[0]!.headers["x-api-key"]).toBe("launch-api");
    expect(launch.seen[0]!.headers["x-secret-key"]).toBe("launch-secret");
  }, 20_000);
});
