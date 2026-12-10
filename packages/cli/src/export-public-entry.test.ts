import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// Public entry: the BUILT omega binary, not the export handler. Build the workspace first.
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const definition = {
  schemaVersion: "omega-workforce-agent/v1", exportedAt: "2026-01-01T00:00:00Z",
  agent: { name: "Helpful Writer", role: "Writing assistant", purpose: "Make prose clear.", responsibilities: ["Keep the meaning."], workMode: "on_demand", examples: [{ prompt: "Hello", response: "Hello there." }] },
  notCarried: [{ item: "Run history", reason: "Runs and their receipts stay where they happened." }]
};

function omega(args: string[], cwd: string, home: string) {
  // A clean environment: no ambient provider keys, config or update checks.
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1" };
  const result = spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

describe("omega export through the built binary", () => {
  it("writes a closed-capability project and a JSON echo companion that runs from a clean directory", () => {
    expect(existsSync(CLI), "build packages/cli first").toBe(true);
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "export-public-entry-")));
    roots.push(root);
    const home = path.join(root, "home"), input = path.join(root, "omega-agent.json"), out = path.join(root, "project");
    writeFileSync(input, JSON.stringify(definition));
    const exported = omega(["export", "--definition", input, "--out", out], root, home);
    expect(exported.code, exported.stderr).toBe(0);
    expect(readdirSync(out).sort()).toEqual([".env.example", "README.md", "agent.ts", "omega.smoke.agent.json", "omega.studio.json", "skills.json"]);
    const agent = readFileSync(path.join(out, "agent.ts"), "utf8");
    expect(agent).toContain("tools: [], skills: []");
    const smoke = JSON.parse(readFileSync(path.join(out, "omega.smoke.agent.json"), "utf8")) as Record<string, unknown>;
    expect(smoke.model).toBe("echo"); expect(smoke.tools).toEqual([]); expect(smoke.skills).toEqual([]);
    expect(readFileSync(path.join(out, "README.md"), "utf8")).toContain("Echo: export smoke");
    // The README's smoke, run by the built CLI from the export directory with an isolated HOME and no capabilities.
    const ran = omega(["run", "--spec", "omega.smoke.agent.json", "--input", "export smoke", "--no-learned-skills", "--no-route-policy", "--no-context-repair-policy"], out, home);
    expect(ran.code, ran.stderr).toBe(0);
    expect(ran.stdout).toContain("Echo: export smoke");
  }, 60_000);
});
