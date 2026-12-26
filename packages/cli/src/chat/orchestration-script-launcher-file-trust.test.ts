import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { resolveOrchestrationBwrapLayout } from "./orchestration-script-launcher.js";

const fixture = vi.hoisted(() => ({
  systemFiles: new Map<string, string>(),
  node: "",
  nodeReal: "",
  library: "",
  foreignOwner: undefined as string | undefined
}));

vi.mock("@omega/studio/module-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@omega/studio/module-scope")>()),
  ownCliCommand: () => ({ command: fixture.node, args: [] })
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const redirect = (file: string): string => fixture.systemFiles.get(file) ?? file;
  const statSync = (file: string) => {
    const stat = real.statSync(redirect(file));
    if (file === fixture.foreignOwner) stat.uid = process.getuid?.() === 65534 ? 65533 : 65534;
    return stat;
  };
  return {
    ...real, statSync,
    accessSync: (file: string, mode?: number) => real.accessSync(redirect(file), mode),
    realpathSync: Object.assign((file: string) => real.realpathSync(redirect(file)), { native: real.realpathSync.native })
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    execFile: (_file: string, [target]: string[], _options: unknown, done: (error: null, stdout: string, stderr: string) => void) => {
      done(null, target === fixture.nodeReal ? `libfixture.so => ${fixture.library} (0x1000)\n` : "", "");
    }
  };
});

it.runIf(process.platform === "linux").each([
  ["Node binary", "group-writable", 0o775],
  ["Node binary", "world-writable", 0o757],
  ["Node binary", "foreign-owned", undefined],
  ["Node library", "group-writable", 0o775],
  ["Node library", "world-writable", 0o757],
  ["Node library", "foreign-owned", undefined]
] as const)("ISO-N1: refuses a %s that is %s", async (kind, _state, mode) => {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-bwrap-file-trust-"));
  const node = path.join(dir, "node-real");
  const library = path.join(dir, "libfixture.so");
  fixture.node = path.join(dir, "node-link");
  fixture.nodeReal = node;
  fixture.library = library;
  try {
    for (const name of ["bwrap", "prlimit", "env", "ldd"]) {
      const file = path.join(dir, name);
      writeFileSync(file, "", { mode: 0o755 });
      fixture.systemFiles.set(`/usr/bin/${name}`, file);
    }
    writeFileSync(node, "", { mode: 0o755 });
    writeFileSync(library, "", { mode: 0o644 });
    symlinkSync(node, fixture.node);
    const trusted = await resolveOrchestrationBwrapLayout();
    expect(trusted).toMatchObject({ ok: true, layout: { node, binds: expect.arrayContaining([{ source: library, target: library }]) } });

    const target = kind === "Node binary" ? node : library;
    if (mode === undefined) fixture.foreignOwner = target;
    else chmodSync(target, mode);
    expect(await resolveOrchestrationBwrapLayout()).toMatchObject({ ok: false, message: expect.stringContaining(path.basename(target)) });
  } finally {
    fixture.systemFiles.clear();
    fixture.foreignOwner = undefined;
    rmSync(dir, { recursive: true, force: true });
  }
});
