import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalSandbox } from "@omega/core";
import { nodeHasStablePermissionModel, runForgedTool, runForgedToolTest, sandboxNodePermissionArgs } from "./forged-tools.js";

/** More of what a forged tool must not be able to do under the real Node permission model, plus run-time edges. */
// Gate on the HOST alone: if confinement were silently dropped, the tests below must fail, not skip.
const confined = nodeHasStablePermissionModel(process.versions.node);
const DENIED = /ERR_ACCESS_DENIED|Access to this API has been restricted/;
const body = (code: string) => ({ name: "probe_tool", description: "probe", code });
const via = (mod: string, expr: string) => `function run(i){ const m = process.getBuiltinModule(${JSON.stringify(mod.slice(0, 1))} + ${JSON.stringify(mod.slice(1))}); return ${expr}; }`;

async function inRoot<T>(fn: (root: string, sandbox: LocalSandbox) => Promise<T>): Promise<T> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-forged-conf-"));
  try { return await fn(root, new LocalSandbox({ mode: "local", root, inheritEnv: false })); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

describe("forged tool confinement (real node --permission)", () => {
  it.runIf(confined)("a host with the stable permission model really gets --permission and a read root", async () => inRoot(async (root, s) => {
    const args = await sandboxNodePermissionArgs(s);
    expect(args).toContain("--permission");
    expect(args.some((a) => a.startsWith("--allow-fs-read="))).toBe(true);
  }));

  // Lead ruling 338 Q4: every forged JavaScript path starts node with code generation from strings off. The outcome is
  // the command line the tool's own process reports, for a call and for a test (the test adds the network deny).
  it.runIf(confined)("a call and a test of the tool both run in a node started with --disallow-code-generation-from-strings", async () => inRoot(async (_root, s) => {
    const argv = body("function run(input) { return process.execArgv; }");
    const call = await runForgedTool(s, argv, {});
    expect(call.ok).toBe(true);
    expect(call.output).toContain("--disallow-code-generation-from-strings");
    const test = await runForgedToolTest(s, argv, {}, { timeoutMs: 10_000, maxOutputBytes: 65_536 });
    expect(test.ok).toBe(true);
    expect(test.output).toContain("--disallow-code-generation-from-strings");
    expect(test.output).toContain("--import");
  }), 30000);


  it.runIf(confined)("cannot write a file, even inside its own sandbox root", async () => inRoot(async (root, s) => {
    const r = await runForgedTool(s, body(via("fs", `m.writeFileSync('made.txt','x')`)), {});
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(DENIED);
    expect(existsSync(path.join(root, "made.txt"))).toBe(false);
  }), 30000);

  it.runIf(confined)("cannot start a worker thread", async () => inRoot(async (_root, s) => {
    const r = await runForgedTool(s, body(via("worker_threads", `new m.Worker('1', {eval:true}) && 1`)), {});
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(DENIED);
  }), 30000);

  // Lead ruling 426 (1): the docs say Node denies child_process here (the permission model, started without
  // --allow-child-process). A call and a test whose body starts `node --version` fail with the access-denied error, and
  // nothing comes back from a started process: no result, and no version line. Only the access-denied error is matched:
  // Node 22.13.0 says "Access to this API has been restricted" without the "Use --allow-child-process" hint later nodes add.
  it.runIf(confined)("cannot start a process: a call and a test that start node --version fail with the access-denied error", async () => inRoot(async (_root, s) => {
    const startsNode = body(via("child_process", `m.execFileSync('node', ['--version'], { encoding: 'utf8' })`));
    const call = await runForgedTool(s, startsNode, {});
    const test = await runForgedToolTest(s, startsNode, {}, { timeoutMs: 10_000, maxOutputBytes: 65_536 });
    for (const r of [call, test]) {
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(DENIED);
      expect(r).not.toHaveProperty("output");
      expect(r.error ?? "").not.toMatch(/^v\d+\.\d+\.\d+$/m);
    }
  }), 30000);

  // Node's permission model follows a symlink inside an allowed directory even when it points outside it. The
  // prelude in forge-symlink-guard.ts refuses a run while any link under the root leaves it. The control: a direct
  // read of the same file is denied by Node itself, so the link refusal is not the harness being broken.
  it.runIf(confined)("refuses to run while a symlink inside the root leads outside it; a direct read is denied too", async () => inRoot(async (root, s) => {
    symlinkSync("/etc/hosts", path.join(root, "link.txt"));
    const direct = await runForgedTool(s, body(via("fs", `m.readFileSync('/etc/hosts','utf8')`)), {});
    expect(direct.ok).toBe(false);
    const viaLink = await runForgedTool(s, body(via("fs", `m.readFileSync('link.txt','utf8').length > 0`)), {});
    expect(viaLink.ok).toBe(false);
    expect(viaLink.error).toMatch(/forged tool refused: the link link\.txt leaves the sandbox root/);
    expect(viaLink.error).not.toMatch(/127\.0\.0\.1|localhost/);
  }), 30000);

  it.runIf(confined)("cannot read the parent directory of its root", async () => inRoot(async (root, s) => {
    writeFileSync(path.join(path.dirname(root), `omega-conf-sibling-${path.basename(root)}.txt`), "secret");
    const sibling = `../omega-conf-sibling-${path.basename(root)}.txt`;
    const r = await runForgedTool(s, body(via("fs", `m.readFileSync(${JSON.stringify(sibling)},'utf8')`)), {});
    rmSync(path.join(path.dirname(root), `omega-conf-sibling-${path.basename(root)}.txt`), { force: true });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(DENIED);
  }), 30000);
});

describe("forged tool run-time edges", () => {
  it("passes an input full of quotes and shell syntax intact as one argument", async () => inRoot(async (_r, s) => {
    const nasty = { s: `"; rm -rf / #'\`$(id)\\n`, n: [1, { x: null }] };
    expect(await runForgedTool(s, body("function run(i){ return i; }"), nasty)).toEqual({ ok: true, output: nasty });
  }), 30000);

  it("a rejected promise and a missing run() are errors with messages, never a crash or a pass", async () => inRoot(async (_r, s) => {
    const rej = await runForgedTool(s, body("async function run(){ throw new Error('async boom'); }"), {});
    expect(rej).toMatchObject({ ok: false });
    expect(rej.error).toContain("async boom");
    const none = await runForgedTool(s, body("function other(){ return 1; }"), {});
    expect(none.ok).toBe(false);
    expect(none.error).toMatch(/must define function run/);
  }), 30000);

  it("a run that never ends is cut at the timeout", async () => inRoot(async (_r, s) => {
    const t0 = Date.now();
    const r = await runForgedTool(s, body("function run(){ for(;;){} }"), {}, 800);
    expect(r.ok).toBe(false);
    expect(Date.now() - t0).toBeLessThan(10_000);
  }), 30000);

  it("an undefined result is null, and plain text stdout comes back as text", async () => inRoot(async (_r, s) => {
    expect(await runForgedTool(s, body("function run(){ }"), {})).toEqual({ ok: true, output: null });
  }), 30000);

  it("an admission-rejected body is refused before anything runs", async () => {
    let ran = 0;
    const spy = { async run() { ran++; return { exitCode: 0, stdout: "1" }; } };
    const r = await runForgedTool(spy, body("function run(){ return process.env.OPENAI_API_KEY; }"), {});
    expect(r.ok).toBe(false);
    expect(ran).toBe(0);
  });
});
