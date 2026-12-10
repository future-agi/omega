// services: also check the provider's long-running services. The kit starts an HTTP server inside a
// workspace with the command server() returns, reaches it on loopback, then stops it.
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalSandboxProvider, runSandboxConformance } from "@omega/core";
import type { ConformanceServer } from "@omega/core";

const READY = "server ready";

function nodeServer(port: number, body: string): ConformanceServer {
  const script =
    `require("http").createServer((_, res) => res.end(${JSON.stringify(body)}))` +
    `.listen(${port}, "127.0.0.1", () => console.log(${JSON.stringify(READY)}))`;
  return { command: process.execPath, argv: ["-e", script], startupLog: READY }; // (1)
}

export async function main(ports: readonly number[] = [48_211, 48_212, 48_213, 48_214]) {
  const baseDir = await mkdtemp(join(tmpdir(), "omega-conformance-"));
  let next = 0;
  try {
    const report = await runSandboxConformance(createLocalSandboxProvider({ baseDir }), {
      label: "local",
      timeoutKillMs: 1_000,
      services: {
        server: nodeServer, // (2)
        pickPort: () => ports[next++ % ports.length]! // (3)
      }
    });
    for (const result of report.cases.filter((c) => c.name.startsWith("service-"))) {
      console.log(`${result.ok ? "pass" : "FAIL"}  ${result.name}`);
    }
    console.log(`${report.passed} passed, ${report.failed} failed`);
    return report;
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
}

/** Ports nothing listens on right now, so the example does not collide with another server. */
export async function freePorts(count: number): Promise<number[]> {
  const ports: number[] = [];
  for (let i = 0; i < count; i += 1) {
    ports.push(
      await new Promise<number>((resolve, reject) => {
        const probe = net.createServer().once("error", reject);
        probe.listen(0, "127.0.0.1", () => {
          const { port } = probe.address() as net.AddressInfo;
          probe.close(() => resolve(port));
        });
      })
    );
  }
  return ports;
}

if (process.argv[1] === import.meta.filename) await main(await freePorts(4));
