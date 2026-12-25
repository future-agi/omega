import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const refuse = vi.hoisted(() => ({
  times: 0,
  target: "",
  onRefusal: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("node:fs/promises", async (load) => {
  const actual = await load<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      if (refuse.times > 0 && String(to).endsWith(refuse.target)) {
        refuse.times -= 1;
        await refuse.onRefusal?.();
        throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
      }
      await actual.rename(from, to);
    },
  };
});

import { withFileStoreLock } from "./file-store-lock.js";
import { FileTraceSink } from "./file-trace-sink.js";
import { FilePermissionStore } from "./permissions.js";
import { onceFileIsFree } from "./windows-open-file.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

describe("a store that another process looks at on Windows", () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-open-store-"));
    file = path.join(dir, "store.json");
    refuse.onRefusal = undefined;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  });
  afterEach(async () => {
    refuse.times = 0;
    Object.defineProperty(process, "platform", platform);
    await rm(dir, { recursive: true, force: true });
  });

  it("gives its lock back once the other process has looked away", async () => {
    refuse.target = ".dead";
    refuse.times = 2;
    expect(await withFileStoreLock(file, "test", async () => 42)).toBe(42);
    expect(await readdir(dir)).toEqual([]);
  });

  it("does not clear a stale lock that another process took over during the wait", async () => {
    const lock = `${file}.lock`;
    const owner = (token: string, age: number) =>
      JSON.stringify({
        pid: process.pid,
        token,
        createdAt: new Date(Date.now() - age).toISOString(),
      });
    await mkdir(lock);
    await writeFile(path.join(lock, "owner.json"), owner("stale", 60_000));
    refuse.target = ".dead";
    refuse.times = 1;
    refuse.onRefusal = () => writeFile(path.join(lock, "owner.json"), owner("new holder", 0));
    let ran = false;
    await expect(
      withFileStoreLock(file, "test", async () => {
        ran = true;
      }),
    ).rejects.toMatchObject({ code: "EPERM" });
    expect(ran).toBe(false);
    expect(await readFile(path.join(lock, "owner.json"), "utf8")).toContain("new holder");
  });

  it("saves the permission request whose file was being read", async () => {
    refuse.target = "store.json";
    refuse.times = 2;
    const at = new Date().toISOString();
    const saved = await new FilePermissionStore(file).createRequest({
      id: "request-1",
      status: "pending",
      toolName: "send",
      callId: "call",
      runId: "run",
      traceId: "trace",
      agentId: "agent",
      sessionId: "session",
      reason: "test",
      arguments: {},
      argumentKeys: [],
      permissions: [],
      requestedAt: at,
      updatedAt: at,
    });
    expect(refuse.times).toBe(0);
    expect((await new FilePermissionStore(file).listRequests()).map((each) => each.id)).toEqual([
      saved.id,
    ]);
    expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("keeps the trace event whose file was being read", async () => {
    refuse.target = "store.json";
    refuse.times = 1;
    await new FileTraceSink(file).record({
      id: "e",
      traceId: "t",
      runId: "r",
      kind: "run.started",
      timestamp: "2026-01-01T00:00:00.000Z",
      data: {},
    } as never);
    expect(await new FileTraceSink(file).list("t")).toHaveLength(1);
  });

  it("reads the clock only once an operation is refused", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const now = vi.spyOn(Date, "now");
    try {
      await onceFileIsFree(async () => undefined);
      expect(now).not.toHaveBeenCalled();
      let held = true;
      await onceFileIsFree(async () => {
        if (!held) return;
        held = false;
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      });
      expect(now).toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });
});
