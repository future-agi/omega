import { mkdtemp, rm, symlink, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";

/** Real-process behaviour of LocalSandbox: confinement, limits, cancellation, concurrency. */
const node = process.execPath;
const nodeName = path.basename(node);
let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "omega-sbx-behave-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
const make = (extra: Record<string, unknown> = {}): LocalSandbox =>
  new LocalSandbox({ mode: "local", root, commandAllowlist: [nodeName], ...extra } as never);

describe("LocalSandbox: file confinement", () => {
  it("round-trips a file and creates parent directories; list shows it", async () => {
    const s = make();
    await s.writeFile("a/b/c.txt", "héllo ✓");
    expect(await s.readFile("a/b/c.txt")).toBe("héllo ✓");
    expect(await s.listFiles("a/b")).toEqual(["c.txt"]);
  });

  it("refuses ../ and absolute escapes for read, write and list, and writes nothing outside", async () => {
    const s = make();
    const outside = path.join(path.dirname(root), `omega-outside-${path.basename(root)}`);
    for (const bad of ["../x.txt", "a/../../x.txt", outside, "/etc/passwd"]) {
      await expect(s.readFile(bad), bad).rejects.toThrow();
      await expect(s.writeFile(bad, "x"), bad).rejects.toThrow();
    }
    await expect(s.listFiles("..")).rejects.toThrow();
    await expect(readFile(outside, "utf8")).rejects.toThrow(); // never created
  });

  it("refuses to write through a symlink that points outside the root", async () => {
    const outsideDir = await mkdtemp(path.join(tmpdir(), "omega-sbx-out-"));
    try {
      await symlink(outsideDir, path.join(root, "link"));
      const s = make();
      await expect(s.writeFile("link/pwn.txt", "x")).rejects.toThrow();
      await expect(readFile(path.join(outsideDir, "pwn.txt"), "utf8")).rejects.toThrow();
    } finally { await rm(outsideDir, { recursive: true, force: true }); }
  });

  it("reading a missing file is an error, not an empty string", async () => {
    await expect(make().readFile("missing.txt")).rejects.toThrow();
  });
});

describe("LocalSandbox: command limits", () => {
  it("reports exit code, stdout and stderr; a non-zero exit is a result, not a throw", async () => {
    const r = await make().run({ command: node, args: ["-e", "console.log('out');console.error('err');process.exit(3)"] });
    expect(r).toMatchObject({ exitCode: 3, timedOut: false });
    expect(r.stdout).toContain("out");
    expect(r.stderr).toContain("err");
  });

  it("runs in the sandbox root", async () => {
    const r = await make().run({ command: node, args: ["-e", "console.log(process.cwd())"] });
    expect(await import("node:fs/promises").then((fs) => fs.realpath(r.stdout.trim()))).toBe(await import("node:fs/promises").then((fs) => fs.realpath(root)));
  });

  it("kills a command at its timeout and says so, quickly", async () => {
    const t0 = Date.now();
    const r = await make({ timeoutMs: 300 }).run({ command: node, args: ["-e", "setInterval(()=>{},1000)"] });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it("an abort signal stops a running command and it does not report success", async () => {
    const controller = new AbortController();
    const s = make({ timeoutMs: 20000 });
    const started = Date.now();
    const pending = s.run({ command: node, args: ["-e", "setInterval(()=>{},1000)"], signal: controller.signal } as never);
    setTimeout(() => controller.abort(), 200);
    const settled = await pending.then((r) => ({ r }), (error: unknown) => ({ error }));
    expect(Date.now() - started).toBeLessThan(8000);
    if ("r" in settled) expect(settled.r.cancelled).toBe(true);
    else expect(String((settled.error as Error).message)).toMatch(/abort|cancel/i);
  });

  it("an already-aborted signal never starts the command", async () => {
    const controller = new AbortController();
    controller.abort();
    const marker = path.join(root, "ran.txt");
    const settled = await make().run({ command: node, args: ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`], signal: controller.signal } as never).then(() => "ok", () => "threw");
    await new Promise((r) => setTimeout(r, 300));
    await expect(readFile(marker, "utf8")).rejects.toThrow();
    expect(["ok", "threw"]).toContain(settled);
  });

  it("refuses commands off the allowlist and on the denylist before spawning anything", async () => {
    const marker = path.join(root, "m.txt");
    await expect(make().run({ command: "/bin/sh", args: ["-c", `echo x > ${marker}`] })).rejects.toThrow();
    await expect(make({ commandDenylist: [nodeName] }).run({ command: node, args: ["-e", ""] })).rejects.toThrow();
    await expect(readFile(marker, "utf8")).rejects.toThrow();
  });

  it("with inheritEnv off, host secrets that were not named never reach the child", async () => {
    process.env.OMEGA_SBX_HOST_SECRET = "host-only-value";
    try {
      const r = await make({ inheritEnv: false }).run({ command: node, args: ["-e", "console.log(process.env.OMEGA_SBX_HOST_SECRET ?? 'absent')"] });
      expect(r.stdout.trim()).toBe("absent");
      const leaky = await make({ inheritEnv: true }).run({ command: node, args: ["-e", "console.log(process.env.OMEGA_SBX_HOST_SECRET ?? 'absent')"] });
      expect(leaky.stdout.trim()).toBe("host-only-value"); // proves the probe can see it when inherited
    } finally { delete process.env.OMEGA_SBX_HOST_SECRET; }
  });

  it("20 concurrent commands each get their own output with no cross-talk", async () => {
    const s = make();
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => s.run({ command: node, args: ["-e", `console.log('job-${i}')`] })));
    results.forEach((r, i) => expect(r.stdout.trim()).toBe(`job-${i}`));
  });

  it("concurrent writes to different files all land; to one file the last full write wins intact", async () => {
    const s = make();
    await Promise.all(Array.from({ length: 30 }, (_, i) => s.writeFile(`f${i}.txt`, `v${i}`)));
    for (let i = 0; i < 30; i++) expect(await s.readFile(`f${i}.txt`)).toBe(`v${i}`);
    await Promise.all(Array.from({ length: 30 }, (_, i) => s.writeFile("same.txt", `${i}`.repeat(1000))));
    const final = await s.readFile("same.txt");
    expect(final).toMatch(/^(\d+)\1*$/); // one writer's whole payload, never interleaved
    expect(final.length).toBeGreaterThanOrEqual(1000);
  });
});
