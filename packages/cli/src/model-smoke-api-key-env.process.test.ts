// The real bin, from dist, in an empty directory with a bare environment: `omega model smoke-suite --api-key-env <a key>`
// with --out, --suite-out and --save-proof exits non-zero, prints no key bytes, and leaves no key bytes in any file it
// could have written. The refusal comes before any check, so no request is made (the base URL is a closed local port).
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/index.js");
const KEY = "sk-proj-Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4Gf6Js0A";

describe("model smoke-suite through the bin", () => {
  it("no key bytes reach the terminal or any written file", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "omega-smoke-bin-"));
    try {
      const result = spawnSync(process.execPath, [
        CLI, "model", "smoke-suite", "--provider", "chat-completions", "--base-url", "http://127.0.0.1:9/v1", "--model", "m",
        "--api-key-env", KEY, "--out", "out.json", "--suite-out", "suite.json", "--save-proof", "--json"
      ], { cwd: home, encoding: "utf8", timeout: 90_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: home, NO_COLOR: "1" } });
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}${result.stderr}`).not.toContain(KEY);
      expect(`${result.stdout}${result.stderr}`).toContain("omega model smoke-suite: --api-key-env takes the name of the variable that holds the key. Each suite-file apiKeyEnv takes a variable name too. 1 value fails the variable-name checks (not shown), so no checks run and nothing is written.");
      const entries = await readdir(home, { withFileTypes: true, recursive: true });
      for (const entry of entries.filter((item) => item.isFile())) {
        const file = path.join(entry.parentPath, entry.name);
        expect(await readFile(file, "utf8"), file).not.toContain(KEY);
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 180_000);
});
