// SandboxPolicy.network on a local sandbox: "none" refuses every connection, and "egress" admits only
// egressAllowlist, through a proxy the sandbox starts. A server on 127.0.0.1 stands in for a remote host.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox, type LocalSandboxPolicy } from "@omega/core";

export async function main() {
  const server = createServer((_request, response) => response.end("hello"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}/`;
  const root = await mkdtemp(join(tmpdir(), "omega-network-"));
  const get = { command: "curl", args: ["-s", "-o", "/dev/null", "-w", "%{http_code}", url] }; // (1)
  const policies: [string, Partial<LocalSandboxPolicy>][] = [
    ["full", { network: "full" }],
    ["none", { network: "none" }], // (2)
    ["egress, allowed", { network: "egress", egressAllowlist: ["127.0.0.1"], egressAllowedPorts: [80, 443, port] }], // (3)
    ["egress, not allowed", { network: "egress", egressAllowlist: ["api.example.com"], egressAllowedPorts: [80, 443, port] }]
  ];
  const lines: string[] = [];
  try {
    for (const [label, policy] of policies) {
      const sandbox = new LocalSandbox({ mode: "local", root, ...policy });
      const outcome = await sandbox.run(get).then(
        (result) => `HTTP ${result.stdout} (curl exit ${result.exitCode})`,
        (error: Error) => `refused: ${error.message}` // (4)
      );
      lines.push(`${label.padEnd(20)} ${outcome}`);
      await sandbox.dispose(); // (5)
    }
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
