// The kernel rules: the plan is derived from the policy on every platform; the enforcement itself
// runs only where the host has a mechanism (macOS seatbelt), so that half is skipped elsewhere.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LocalSandbox } from "@omega/core";
import { main } from "./kernel-rules.ts";

test("each protected path gets a kernel class, and each denied program a rule", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines } = await main();
  assert.deepEqual(lines, [
    ".ssh           secret",
    "creds          secret",
    ".env           toolchain-config",
    "apps/web/.env  secret",
    "secrets        toolchain-config",
    ".git           history-state",
    ".omega         history-state",
    "no read or write: .ssh, apps/web/.env, creds",
    "no write:         .env, secrets, .git, .omega",
    "no move:          (the root), apps, apps/web",
    "no exec:          mkfs, shutdown, sudo",
    "text guard only:  rm, dd"
  ]);
});

const seatbelt = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

test("under seatbelt, a program the line never names still cannot read a secret or write .env", { skip: !seatbelt }, async () => {
  const root = await mkdtemp(join(tmpdir(), "omega-kernel-"));
  try {
    await mkdir(join(root, ".ssh"));
    await writeFile(join(root, ".ssh/id_ed25519"), "PRIVATE");
    await writeFile(join(root, ".env"), "TOKEN=example\n");
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      confineShell: "auto",
      commandDenylist: ["sudo"],
      antiLeak: { forbiddenPaths: [".ssh", ".env"] }
    });
    const node = (code: string) => sandbox.run({ command: process.execPath, args: ["-e", code] });
    const readSecret = await node("process.stdout.write(require('fs').readFileSync('.ss'+'h/id_ed25519','utf8'))");
    assert.equal(readSecret.exitCode, 1);
    assert.match(readSecret.stderr, /EPERM|Operation not permitted/);
    const readEnv = await node("process.stdout.write(require('fs').readFileSync('.e'+'nv','utf8'))");
    assert.equal(readEnv.stdout, "TOKEN=example\n");
    const writeEnv = await node("require('fs').appendFileSync('.e'+'nv','X=1')");
    assert.equal(writeEnv.exitCode, 1);
    assert.match(writeEnv.stderr, /EPERM|Operation not permitted/);
    const sudo = await node("require('child_process').execFileSync('su'+'do',['-n','true'])");
    assert.equal(sudo.exitCode, 1);
    assert.match(sudo.stderr, /EPERM/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
