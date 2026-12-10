import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSandbox, LocalSandbox, type Sandbox } from "./index.js";

// A LocalSandbox that does not set `inheritEnv` starts a command from PATH, HOME and the temp
// directory variables only (plus `env` and `secretEnv`), not from the whole host environment, so a
// host API key does not reach every command (known issue: "LocalSandbox inherits the host
// environment by default"). `inheritEnv: true` still passes everything.

const HOST_SECRET = "OMEGA_SANDBOX_DEFAULT_ENV_HOST_SECRET";
const PRINT_ENV = `console.log(JSON.stringify({ secret: process.env.${HOST_SECRET} ?? null, path: process.env.PATH ?? null, home: process.env.HOME ?? process.env.USERPROFILE ?? null }))`;

let root: string;
let previous: string | undefined;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-default-env-"));
  previous = process.env[HOST_SECRET];
  process.env[HOST_SECRET] = "host-only-value";
});
afterEach(async () => {
  if (previous === undefined) delete process.env[HOST_SECRET];
  else process.env[HOST_SECRET] = previous;
  await rm(root, { recursive: true, force: true });
});

async function printEnv(sandbox: Sandbox): Promise<{ secret: string | null; path: string | null; home: string | null }> {
  const result = await sandbox.run({ command: process.execPath, args: ["-e", PRINT_ENV] });
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout.trim()) as { secret: string | null; path: string | null; home: string | null };
}

describe("LocalSandbox environment default", () => {
  it("does not pass a host variable to a command when inheritEnv is unset (root string)", async () => {
    const seen = await printEnv(new LocalSandbox(root));
    expect(seen.secret).toBeNull();
    expect(seen.path).toBe(process.env.PATH ?? null);
    expect(seen.home).not.toBeNull();
  });

  it("does not pass a host variable when createSandbox gets a local policy without inheritEnv", async () => {
    const seen = await printEnv(createSandbox({ mode: "local", root }));
    expect(seen.secret).toBeNull();
    expect(seen.path).toBe(process.env.PATH ?? null);
  });

  it("still passes a variable named in secretEnv, and everything with inheritEnv: true", async () => {
    expect((await printEnv(new LocalSandbox({ mode: "local", root, secretEnv: [HOST_SECRET] }))).secret).toBe("host-only-value");
    expect((await printEnv(new LocalSandbox({ mode: "local", root, inheritEnv: true }))).secret).toBe("host-only-value");
  });
});
