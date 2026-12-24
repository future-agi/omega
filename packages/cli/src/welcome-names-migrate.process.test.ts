import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";

const home = mkdtempSync(path.join(tmpdir(), "omega-welcome-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

it("omega without a command names the way to bring a setup along", () => {
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const run = spawnSync(process.execPath, [cli], {
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_BRAIN_DIR: path.join(home, "brain"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  expect(run.stdout).toContain("omega migrate");
}, 60_000);
