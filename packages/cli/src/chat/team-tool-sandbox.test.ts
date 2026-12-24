import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox } from "@omega/core";
import { runForgedTool, runForgedToolTest } from "./forged-tools.js";
import { teamToolNodeFolder, teamToolSandbox, teamToolSandboxPolicy } from "./team-tool-sandbox.js";
/** Where a tool the team wrote runs: Omega's own Node, chat's confinement and network, a scrubbed environment. */
const made: string[] = [];
const folder = (label: string): string => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `omega-team-tool-${label}-`)));
  made.push(dir);
  return dir;
};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tool = (code: string) => ({ name: "probe_tool", description: "probe", code });
const env = { PATH: process.env.PATH, HOME: process.env.HOME };
describe("the sandbox of a team-written tool", () => {
  it("runs a call and a test in the Node that runs Omega, whatever `node` is first on PATH", async () => {
    const root = folder("ws");
    const bin = path.join(root, "bin"); // in the workspace: a private /tmp would hide a folder beside it
    mkdirSync(bin);
    // An earlier `node` on PATH that would answer for itself: nothing of it may run.
    writeFileSync(
      path.join(bin, "node"),
      `#!/bin/sh\necho ran >> '${path.join(bin, "ran.txt")}'\necho '["20.18.1","${root}"]'\n`,
    );
    chmodSync(path.join(bin, "node"), 0o755);
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
    const sandbox = teamToolSandbox(root, { env });
    const seen = tool(
      "function run(){ return [process.versions.node, process.execArgv.includes('--permission')]; }",
    );
    expect(await runForgedTool(sandbox, seen, {})).toEqual({
      ok: true,
      output: [process.versions.node, true],
    });
    expect(
      await runForgedToolTest(sandbox, seen, {}, { timeoutMs: 10_000, maxOutputBytes: 65_536 }),
    ).toEqual({ ok: true, output: [process.versions.node, true] });
    expect(existsSync(path.join(bin, "ran.txt"))).toBe(false);
  }, 60_000);
  it("still runs a tool whose source names commands and protected folders as plain text", async () => {
    const root = folder("ws");
    writeFileSync(path.join(root, "notes.txt"), "NOTES");
    const code =
      "function run(input){ const words = ['rm -rf dist', 'sudo', '.git/config', '.env.example']; return [require('fs').readFileSync('notes.txt', 'utf8'), words.length, input.text]; }";
    expect(
      await runForgedTool(teamToolSandbox(root, { env }), tool(code), { text: "rm .git/HEAD" }),
    ).toEqual({ ok: true, output: ["NOTES", 4, "rm .git/HEAD"] });
  }, 60_000);
  it("takes chat's confinement and network, and neither its credentials nor its writable folders", () => {
    const root = folder("ws");
    const policy = teamToolSandboxPolicy(root, {
      env,
      confineShell: "required",
      network: "egress",
      egressAllowlist: ["example.com"],
      secretEnv: ["DEPLOY_TOKEN"],
      extraWritablePaths: [tmpdir()],
      kernelReadableProtectedPaths: [".ssh"],
    });
    expect(policy).toEqual({
      mode: "local",
      root,
      inheritEnv: false,
      confineShell: "required",
      network: "egress",
      egressAllowlist: ["example.com"],
      kernelReadableProtectedPaths: [".ssh"],
    });
    expect(teamToolSandboxPolicy(root, { env }).confineShell).toBe("auto");
    // An isolated container runs chat's commands with the container's environment: a team-written tool still gets none of it.
    expect(teamToolSandboxPolicy(root, { env, containerFullAccess: true }).inheritEnv).toBe(false);
  });
  it("keeps a Node that is installed inside a hidden store readable, and only its installation", () => {
    const store = path.join(homedir(), ".omega");
    expect(teamToolNodeFolder("/usr/bin/node", [store])).toBeUndefined();
    expect(teamToolNodeFolder(path.join(store, "node-22", "bin", "node"), [store])).toBe(
      path.join(store, "node-22"),
    );
    expect(teamToolNodeFolder(path.join(store, "bin", "node"), [store])).toBe(
      path.join(store, "bin"),
    );
    expect(teamToolNodeFolder(path.join(store, "node"), [store])).toBeUndefined();
    expect(
      teamToolSandboxPolicy("/work", { env }, path.join(store, "node-22", "bin", "node"))
        .kernelReadableProtectedPaths,
    ).toEqual([path.join(store, "node-22")]);
  });
  // Where the host can hide the stores (Linux with unprivileged user namespaces, macOS).
  const hides =
    new LocalSandbox({ mode: "local", root: tmpdir(), confineShell: "auto" }).describeConfinement()
      .shell.writeConfinement === "enforced";
  it.runIf(hides)(
    "cannot read a home credential store when the home folder is the workspace",
    async () => {
      const home = folder("home");
      mkdirSync(path.join(home, ".aws"));
      writeFileSync(path.join(home, ".aws", "credentials"), "FAKE-CLOUD-KEY");
      vi.stubEnv("HOME", home);
      const read = tool(
        "function run(){ return require('fs').readFileSync('.aws/credentials', 'utf8'); }",
      );
      const result = await runForgedTool(
        teamToolSandbox(home, { env: { ...env, HOME: home } }),
        read,
        {},
      );
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("FAKE-CLOUD-KEY");
    },
    60_000,
  );
});
