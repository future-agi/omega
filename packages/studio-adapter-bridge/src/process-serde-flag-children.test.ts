// The host's serde decision reaches the Python children the product starts through startBridgeProcess itself (real spawn, no seam):
// a project's bridge child started the way Studio's worker starts it (startBridge), and an ASGI application child. A stub interpreter
// records the variable it received, then exits; the start fails and the test reads what the stub saw.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startBridge } from "./kind.js";

const NAME = "OMEGA_BRIDGE_SERDE_RESTRICTED";
const SINGLE = "OMEGA_BRIDGE_SERDE_SINGLE_TENANT";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const scratch = () => { const root = mkdtempSync(path.join(tmpdir(), "omega-serde-child-")); roots.push(root); return root; };

async function workerChildSaw(hostConfiguration?: Record<string, string>): Promise<string | null> {
  const root = scratch();
  const record = path.join(root, "seen.txt");
  writeFileSync(path.join(root, "stub.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(record)}, process.env.${NAME} ?? "<absent>");\nprocess.exit(1);\n`);
  await startBridge({
    source: { id: "bridge", module: "serde-flag", argv: [process.execPath, path.join(root, "stub.mjs")], cwd: root, env: [] }, root,
    dataRoot: path.join(root, ".omega/bridge"), timeoutMs: 3_000, environment: { PATH: process.env.PATH ?? "/usr/bin" }, output: () => undefined,
    ...(hostConfiguration === undefined ? {} : { hostConfiguration })
  });
  return existsSync(record) ? readFileSync(record, "utf8") : null;
}

async function asgiChildSaw(hostConfiguration?: Record<string, string>): Promise<string | null> {
  const root = scratch();
  const record = path.join(root, "seen.txt");
  mkdirSync(path.join(root, ".venv/bin"), { recursive: true });
  const stub = path.join(root, ".venv/bin/python");
  writeFileSync(stub, `#!/bin/sh\nprintf '%s' "\${${NAME}-<absent>}" > ${JSON.stringify(record)}\nexit 1\n`);
  chmodSync(stub, 0o755);
  const module = await import(/* @vite-ignore */ new URL("../dist/asgi.js", import.meta.url).href) as {
    startAsgiApplication(options: Record<string, unknown>): Promise<{ close(): Promise<void> }>;
  };
  await module.startAsgiApplication({
    root, app: "app:app", environment: { PATH: process.env.PATH }, dataDir: path.join(root, ".omega/bridge"), timeoutMs: 3_000, output: () => undefined,
    ...(hostConfiguration === undefined ? {} : { hostConfiguration })
  }).then((application) => application.close(), () => undefined);
  return existsSync(record) ? readFileSync(record, "utf8") : null;
}

describe("SERDE-FLAG-ON-STARTED-CHILDREN: every Python child the host starts is told the decision", () => {
  it("a project bridge child started like Studio's worker gets the flag: restricted by default, off only for the single-tenant host setting", async () => {
    expect(await workerChildSaw()).toBe("1");
    expect(await workerChildSaw({})).toBe("1");
    expect(await workerChildSaw({ [SINGLE]: "1" })).toBe("0");
  });

  it("an ASGI application child gets the flag the same way", async () => {
    expect(await asgiChildSaw()).toBe("1");
    expect(await asgiChildSaw({ [SINGLE]: "1" })).toBe("0");
  });
});
