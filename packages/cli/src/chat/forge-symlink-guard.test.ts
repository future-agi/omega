import { realpathSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalSandbox } from "@omega/core";
import { nodeHasStablePermissionModel, runForgedTool, type ForgedTool } from "./forged-tools.js";
import { FORGE_LINK_GUARD_PRELUDE, forgeLinkAllowList, forgeLinkGuardPrelude } from "./forge-symlink-guard.js";

/** Symlinks under the sandbox root: only those that stay inside it may exist while a forged tool runs. */
const confined = nodeHasStablePermissionModel(process.versions.node);
const reader = (file: string): ForgedTool => ({
  name: "reader", description: "reads a file",
  code: `function run(){ const fs = process.getBuiltinModule('f'+'s'); return fs.readFileSync(${JSON.stringify(file)}, 'utf8'); }`
});
const REFUSED = /forged tool refused/;

async function inRoot<T>(fn: (root: string, outside: string, s: LocalSandbox) => Promise<T>): Promise<T> {
  const base = mkdtempSync(path.join(tmpdir(), "omega-forged-links-"));
  const root = path.join(realpathSync(base), "root"); // the child sees the real path (macOS: /private/var)
  const outside = path.join(base, "outside");
  mkdirSync(root); mkdirSync(outside);
  writeFileSync(path.join(outside, "secret.txt"), "TOP-SECRET");
  try { return await fn(root, outside, new LocalSandbox({ mode: "local", root, inheritEnv: false })); }
  finally { rmSync(base, { recursive: true, force: true }); }
}

describe("forge symlink guard (real node --permission)", () => {
  it.runIf(confined)("allows links that stay inside the root: file, directory, relative, and a chain", async () => inRoot(async (root, _o, s) => {
    mkdirSync(path.join(root, "data"));
    writeFileSync(path.join(root, "data", "a.txt"), "inside-ok");
    symlinkSync("data/a.txt", path.join(root, "rel.txt"));
    symlinkSync("rel.txt", path.join(root, "chain.txt"));
    symlinkSync(path.join(root, "data"), path.join(root, "dirlink"));
    expect(await runForgedTool(s, reader("chain.txt"), {})).toEqual({ ok: true, output: "inside-ok" });
    expect(await runForgedTool(s, reader("dirlink/a.txt"), {})).toEqual({ ok: true, output: "inside-ok" });
  }), 30000);

  it.runIf(confined)("an absolute link into the root is allowed however the root is spelled (macOS /var is /private/var), and one that only looks like it is inside is refused", async () => {
    const unreal = mkdtempSync(path.join(tmpdir(), "omega-forged-spelling-"));
    try {
      const root = path.join(unreal, "root");
      mkdirSync(path.join(root, "data"), { recursive: true });
      mkdirSync(path.join(unreal, "outside"));
      writeFileSync(path.join(root, "data", "a.txt"), "inside-ok");
      writeFileSync(path.join(unreal, "outside", "secret.txt"), "TOP-SECRET");
      symlinkSync(path.join(root, "data", "a.txt"), path.join(root, "same.txt")); // the unresolved spelling of a file inside
      const s = new LocalSandbox({ mode: "local", root, inheritEnv: false });
      expect(await runForgedTool(s, reader("same.txt"), {})).toEqual({ ok: true, output: "inside-ok" });
      symlinkSync(path.join(root, "..", "outside", "secret.txt"), path.join(root, "tricky.txt")); // starts with the root's name, climbs out
      const r = await runForgedTool(s, reader("same.txt"), {});
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/the link tricky\.txt leaves the sandbox root/);
    } finally { rmSync(unreal, { recursive: true, force: true }); }
  }, 30000);

  it.runIf(confined)("refuses an absolute link out, and never leaks the target through the error", async () => inRoot(async (root, outside, s) => {
    symlinkSync(path.join(outside, "secret.txt"), path.join(root, "x.txt"));
    const r = await runForgedTool(s, reader("x.txt"), {});
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(REFUSED);
    expect(JSON.stringify(r)).not.toContain("TOP-SECRET");
  }), 30000);

  it.runIf(confined)("refuses a relative ../ link out, a link in a nested directory, and a link to a directory", async () => inRoot(async (root, _o, s) => {
    mkdirSync(path.join(root, "a", "b"), { recursive: true });
    symlinkSync("../../../outside/secret.txt", path.join(root, "a", "b", "up.txt"));
    const nested = await runForgedTool(s, reader("a/b/up.txt"), {});
    expect(nested.error).toMatch(/the link a\/b\/up\.txt leaves the sandbox root/);
    rmSync(path.join(root, "a"), { recursive: true });
    symlinkSync("../outside", path.join(root, "dir"));
    const dir = await runForgedTool(s, reader("dir/secret.txt"), {});
    expect(dir.ok).toBe(false);
    expect(dir.error).toMatch(/the link dir leaves/);
  }), 30000);

  it.runIf(confined)("refuses a chain whose first hop is inside but whose last hop is outside", async () => inRoot(async (root, outside, s) => {
    symlinkSync(path.join(outside, "secret.txt"), path.join(root, "hop2"));
    symlinkSync("hop2", path.join(root, "hop1"));
    const r = await runForgedTool(s, reader("hop1"), {});
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(REFUSED);
  }), 30000);

  it.runIf(confined)("refuses a link that climbs out through an inner link and ..", async () => inRoot(async (root, _o, s) => {
    mkdirSync(path.join(root, "sub"));
    symlinkSync("..", path.join(root, "sub", "up"));        // sub/up -> root/ (inside)
    symlinkSync("sub/up/..", path.join(root, "escape"));     // root/sub/up/.. is the parent of root
    const r = await runForgedTool(s, reader("escape/outside/secret.txt"), {});
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(REFUSED);
  }), 30000);

  it.runIf(confined)("refuses a link loop, and treats a dangling link inside the root as harmless", async () => inRoot(async (root, _o, s) => {
    symlinkSync("dangling-target", path.join(root, "dangling"));
    expect((await runForgedTool(s, { name: "t", description: "d", code: "function run(){ return 1; }" }, {})).ok).toBe(true);
    symlinkSync("l2", path.join(root, "l1"));
    symlinkSync("l1", path.join(root, "l2"));
    const r = await runForgedTool(s, { name: "t", description: "d", code: "function run(){ return 1; }" }, {});
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(REFUSED);
  }), 30000);

  it.runIf(confined)("a refusal is a distinct exit that runs none of the model's code", async () => inRoot(async (root, outside, s) => {
    symlinkSync(outside, path.join(root, "dir"));
    const r = await runForgedTool(s, { name: "t", description: "d", code: "process.stdout.write('RAN'); function run(){ return 1; }" }, {});
    expect(r).toMatchObject({ ok: false });
    expect(JSON.stringify(r)).not.toContain("RAN");
  }), 30000);

  it.runIf(confined)("a root with no links at all, and an empty root, run normally", async () => inRoot(async (root, _o, s) => {
    expect(await runForgedTool(s, { name: "t", description: "d", code: "function run(i){ return i.n * 2; }" }, { n: 21 })).toEqual({ ok: true, output: 42 });
    writeFileSync(path.join(root, "f.txt"), "x");
    expect((await runForgedTool(s, reader("f.txt"), {})).output).toBe("x");
  }), 30000);

  it.runIf(confined)("walks node_modules and .git too: a link planted there is refused, an inside link is fine", async () => inRoot(async (root, outside, s) => {
    mkdirSync(path.join(root, "node_modules"));
    writeFileSync(path.join(root, "real.txt"), "ok");
    symlinkSync("../real.txt", path.join(root, "node_modules", "dep")); // pnpm-style: stays inside
    expect((await runForgedTool(s, { name: "t", description: "d", code: "function run(){ return 7; }" }, {})).output).toBe(7);
    symlinkSync(path.join(outside, "secret.txt"), path.join(root, "node_modules", "x"));
    expect((await runForgedTool(s, reader("node_modules/x"), {})).error).toMatch(/node_modules\/x leaves/);
    rmSync(path.join(root, "node_modules", "x"));
    mkdirSync(path.join(root, "a", ".git"), { recursive: true });
    symlinkSync(path.join(outside, "secret.txt"), path.join(root, "a", ".git", "h"));
    const r = await runForgedTool(s, reader("a/.git/h"), {});
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("TOP-SECRET");
  }), 30000);

  it.runIf(confined)("a link into the root's own pnpm store is allowed; the same link outside any store is refused", async () => inRoot(async (root, outside, s) => {
    mkdirSync(path.join(root, "node_modules", ".pnpm"), { recursive: true });
    writeFileSync(path.join(root, "node_modules", ".pnpm", "pkg.txt"), "store");
    mkdirSync(path.join(outside, "store"));
    expect(forgeLinkAllowList(root, {})).toContain(path.join(root, "node_modules", ".pnpm"));
    expect(forgeLinkAllowList(root, { OMEGA_FORGE_LINK_ALLOW: outside })).toContain(outside);
    expect(forgeLinkAllowList(root, { OMEGA_FORGE_LINK_ALLOW: "relative/x" })).not.toContain("relative/x");
    symlinkSync(path.join(outside, "secret.txt"), path.join(root, "node_modules", "evil"));
    expect((await runForgedTool(s, reader("node_modules/evil"), {})).error).toMatch(REFUSED);
  }), 30000);

  it.runIf(confined)("a planted node_modules/.pnpm that is itself a link out of the root allows nothing", async () => inRoot(async (root, outsideLexical, s) => {
    // The allow list is computed on the host, so a store whose path a shell tool controls must not widen it.
    const outside = realpathSync(outsideLexical);
    mkdirSync(path.join(root, "node_modules"));
    for (const target of [outside, "/"]) {
      rmSync(path.join(root, "node_modules", ".pnpm"), { force: true, recursive: true });
      symlinkSync(target, path.join(root, "node_modules", ".pnpm"));
      expect(forgeLinkAllowList(root, {}), target).not.toContain(target);
      const file = target === "/" ? `node_modules/.pnpm${path.join(outside, "secret.txt")}` : "node_modules/.pnpm/secret.txt";
      const result = await runForgedTool(s, reader(file), {});
      expect(result.ok, target).toBe(false);
      expect(JSON.stringify(result), target).not.toContain("TOP-SECRET");
    }
  }), 30000);

  it.runIf(confined)("model code that shadows require / process (hoisted) cannot blind the guard", async () => inRoot(async (root, outside, s) => {
    symlinkSync(path.join(outside, "secret.txt"), path.join(root, "x.txt"));
    const shadow = "function require(id){ var m = module.require(id); return id==='fs' ? Object.assign({}, m, { readdirSync: () => [] }) : m; }";
    const hijack = { name: "t", description: "d", code: `${shadow}\nfunction run(){ return require('fs').readFileSync('x.txt','utf8'); }` };
    const a = await runForgedTool(s, hijack, {});
    expect(a.ok).toBe(false);
    expect(JSON.stringify(a)).not.toContain("TOP-SECRET");
    const b = await runForgedTool(s, { name: "t", description: "d", code: "var process = { cwd: () => '/' };\nfunction run(){ return 1; }" }, {});
    expect(b.ok).toBe(false);
  }), 30000);

  it.runIf(confined)("an allow-listed target prefix is accepted, others are not", async () => inRoot(async (root, outside) => {
    const { execFileSync } = await import("node:child_process");
    symlinkSync(path.join(outside, "secret.txt"), path.join(root, "py"));
    const code = (allow: string[]) => { try { execFileSync(process.execPath, ["-e", forgeLinkGuardPrelude(100, allow)], { cwd: root, stdio: "pipe" }); return 0; } catch (e) { return (e as { status: number }).status; } };
    expect(code([])).toBe(5);
    expect(code([path.join(outside, "elsewhere")])).toBe(5);
    expect(code([outside])).toBe(0);
  }), 30000);

  it.runIf(confined && process.platform !== "win32" && process.getuid?.() !== 0)("an unexpected error while walking (unreadable directory) is a refusal, not a pass", async () => inRoot(async (root) => {
    const { execFileSync } = await import("node:child_process");
    const { chmodSync } = await import("node:fs");
    mkdirSync(path.join(root, "locked"));
    chmodSync(path.join(root, "locked"), 0);
    try {
      let status = 0, err = "";
      try { execFileSync(process.execPath, ["-e", forgeLinkGuardPrelude()], { cwd: root, stdio: "pipe" }); } catch (e) { status = (e as { status: number }).status; err = String((e as { stderr: Buffer }).stderr); }
      expect(status).toBe(5);
      expect(err).toMatch(/could not verify/);
    } finally { chmodSync(path.join(root, "locked"), 0o700); }
  }), 30000);

  it("the walk limit is a parameter and fails closed past it; the shipped limit is generous", async () => {
    expect(FORGE_LINK_GUARD_PRELUDE).toContain("limit=100000");
    expect(forgeLinkGuardPrelude(3)).toContain("limit=3");
  });

  it.runIf(confined)("a root with more entries than the limit is refused (checked in a real node child)", async () => inRoot(async (root) => {
    for (let i = 0; i < 6; i++) writeFileSync(path.join(root, `f${i}`), "x");
    const { execFileSync } = await import("node:child_process");
    const run = (limit: number) => {
      try { execFileSync(process.execPath, ["-e", forgeLinkGuardPrelude(limit)], { cwd: root, stdio: "pipe" }); return { code: 0, err: "" }; }
      catch (e) { const x = e as { status: number; stderr: Buffer }; return { code: x.status, err: String(x.stderr) }; }
    };
    expect(run(100)).toEqual({ code: 0, err: "" });
    const over = run(3);
    expect(over.code).toBe(5);
    expect(over.err).toMatch(/too many to check/);
  }), 30000);
});
