// StartServiceInput: a long-running process in a sandbox workspace, reported as running only once
// its port answers. The local provider runs it on the host; the container provider takes the same
// input and runs it in a container.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalSandboxProvider, supportsServices } from "@omega/core";

const SERVER = `
const http = require("node:http");
console.log("booting the preview server");
http.createServer((req, res) => {
  res.end(JSON.stringify({ path: req.url, greeting: process.env.GREETING, token: process.env.DEMO_TOKEN ? "set" : "unset" }));
}).listen(Number(process.argv[2]), "127.0.0.1", () => console.log("listening"));
`;

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export async function main() {
  process.env.DEMO_TOKEN = "demo-token"; // a host variable
  const baseDir = await mkdtemp(join(tmpdir(), "omega-service-"));
  const provider = createLocalSandboxProvider({ baseDir });
  if (!supportsServices(provider)) throw new Error("This provider cannot run services."); // (1)
  const workspace = await provider.createWorkspace({ files: { "web/server.cjs": SERVER } });
  const lines: string[] = [];
  try {
    const port = await freePort();
    const web = await provider.startService(workspace, {
      id: "web", // (2)
      command: "node",
      argv: ["server.cjs", String(port)],
      cwd: "web",
      env: { GREETING: "hi" },
      envPassthrough: ["DEMO_TOKEN"], // (3)
      ports: [{ containerPort: port, protocol: "http" }], // (4)
      healthPath: "/health", // (5)
      readinessTimeoutMs: 5_000,
      maxLogBytes: 24 // (6)
    });
    const body = await (await fetch(`${web.ports[0]!.url}/hello`)).text();
    lines.push(`web: ${web.status} on ${web.ports[0]!.host}, GET /hello -> ${body}`);

    const again = await provider
      .startService(workspace, { id: "web", command: "node", ports: [{ containerPort: port }] })
      .catch((error: { code: string }) => error.code);
    lines.push(`web started again: ${again}`);

    const logs = await provider.serviceLogs(workspace, "web", { maxBytes: 10 }); // (7)
    lines.push(`logs: ${JSON.stringify(logs.stdout)}, truncated ${logs.truncated}`);

    const silent = await provider
      .startService(workspace, {
        id: "silent",
        command: "node",
        argv: ["-e", "setTimeout(() => {}, 10_000)"],
        ports: [{ containerPort: await freePort() }],
        readinessTimeoutMs: 300 // (8)
      })
      .catch((error: { code: string }) => error.code);
    lines.push(`silent: ${silent}`);
    const stopped = await provider.stopService(workspace, "web");
    lines.push(`web stopped: ${stopped.status} (${stopped.signal})`);
  } finally {
    await provider.destroyWorkspace(workspace);
    await rm(baseDir, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
