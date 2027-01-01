/** The two questions about the kernel that a sandbox asks, asked ahead of it. An interrupted probe leaves the question open. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({ groupHelpers: false }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    accessSync(file: string, mode?: number) {
      if (host.groupHelpers && /\/(?:unshare|setpriv|id|newuidmap|newgidmap)$/u.test(file)) return;
      fs.accessSync(file, mode);
    },
    readFileSync(...args: Parameters<typeof fs.readFileSync>) {
      const [file] = args;
      if (host.groupHelpers && (file === "/etc/subuid" || file === "/etc/subgid"))
        return `${process.getuid?.()}:100000:65536\n`;
      return fs.readFileSync(...args);
    },
  };
});

const spawnSync = vi.fn();
const execFile = vi.fn();
vi.mock("./own-programs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./own-programs.js")>()),
  spawnSync: (...given: unknown[]) => spawnSync(...given),
  execFile: (...given: unknown[]) => execFile(...given),
}));
const { askLinuxLandlock, probeLinuxLandlock, resetLinuxLandlockProbeForTests } = await import(
  "./sandbox-linux-landlock.js"
);
const {
  askLinuxGroupIsolation,
  askLinuxMountConfinement,
  lookForLinuxSocketsAhead,
  planLinuxMountConfinement,
  probeLinuxGroupIsolation,
  probeLinuxMountConfinement,
  setLinuxGroupIsolationProbeForTests,
  setLinuxMountProbeForTests,
} = await import("./sandbox-linux-mount-confinement.js");
const { prepareSandboxProbes } = await import("./sandbox.js");

type Done = (error: Error | null, stdout: string, stderr: string) => void;
const answers = (error: Error | null, stdout = ""): void => {
  execFile.mockImplementation((...given: unknown[]) =>
    setImmediate(() => (given.at(-1) as Done)(error, stdout, "")),
  );
};
const reset = (): void => {
  host.groupHelpers = false;
  spawnSync.mockReset();
  execFile.mockReset();
  resetLinuxLandlockProbeForTests();
  setLinuxMountProbeForTests(undefined);
  setLinuxGroupIsolationProbeForTests(undefined);
};
beforeEach(reset);
afterEach(reset);

describe.skipIf(process.platform !== "linux")("asked ahead", () => {
  it("landlock: the same program with the same options, and then no other one", async () => {
    answers(null, "6\n");
    await askLinuxLandlock();
    expect(probeLinuxLandlock()).toMatchObject({ ok: true, abi: 6 });
    expect(spawnSync).not.toHaveBeenCalled();
    const ahead = execFile.mock.calls[0]!.slice(0, 3);
    resetLinuxLandlockProbeForTests();
    spawnSync.mockReturnValue({ status: 0, stdout: "6", stderr: "" });
    probeLinuxLandlock();
    expect(ahead).toEqual(spawnSync.mock.calls[0]);
  });

  it("mounts: the same program with the same options, and then no other one", async () => {
    answers(null);
    await askLinuxMountConfinement();
    expect(probeLinuxMountConfinement()).toMatchObject({ ok: true });
    expect(spawnSync).not.toHaveBeenCalled();
    const ahead = execFile.mock.calls[0]!.slice(0, 3);
    setLinuxMountProbeForTests(undefined);
    spawnSync.mockReturnValue({ status: 0, stdout: "", stderr: "" });
    probeLinuxMountConfinement();
    expect(ahead).toEqual(spawnSync.mock.calls[0]);
  });

  it.each([
    ["it fails", new Error("no"), "6"],
    ["it says something else", null, "nothing"],
    ["it says that there is none", null, "0"],
  ])("landlock is asked again when %s", async (_what, error, stdout) => {
    answers(error, stdout);
    await askLinuxLandlock();
    spawnSync.mockReturnValue({ status: 1, stdout: "", stderr: "not here" });
    expect(probeLinuxLandlock()).toMatchObject({
      ok: false,
      reason: expect.stringContaining("not here"),
    });
    expect(spawnSync).toHaveBeenCalledTimes(1);
  });

  it("a mount that could not be made ahead is tried again, and its reason is told", async () => {
    answers(new Error("no"));
    await askLinuxMountConfinement();
    spawnSync.mockReturnValue({ status: 1, stdout: "", stderr: "unshare: no" });
    expect(probeLinuxMountConfinement()).toMatchObject({
      ok: false,
      reason: expect.stringContaining("unshare: no"),
    });
  });

  it("a mount that this host refuses twice is not tried again, and the reason is the one that is told otherwise", async () => {
    const programs: string[] = [];
    execFile.mockImplementation((...given: unknown[]) =>
      setImmediate(() => {
        programs.push(String(given[0]));
        const done = given.at(-1) as Done;
        if (given[0] === "/bin/cat") done(null, "1\n", "");
        else done(Object.assign(new Error("Command failed"), { code: 1 }), "", "unshare: no\n");
      }),
    );
    await askLinuxMountConfinement();
    const ahead = probeLinuxMountConfinement();
    expect(spawnSync).not.toHaveBeenCalled();
    expect(programs).toEqual([expect.stringContaining("unshare"), programs[0], "/bin/cat"]);
    setLinuxMountProbeForTests(undefined);
    spawnSync.mockImplementation((command: unknown) =>
      command === "/bin/cat"
        ? { status: 0, stdout: "1\n", stderr: "" }
        : { status: 1, stdout: "", stderr: "unshare: no\n" },
    );
    expect(ahead).toEqual(probeLinuxMountConfinement());
    expect(ahead).toMatchObject({
      ok: false,
      reason: expect.stringContaining("apparmor_restrict_unprivileged_userns=1"),
    });
  });

  it("a mount that is made at the second try is a yes", async () => {
    let tries = 0;
    execFile.mockImplementation((...given: unknown[]) =>
      setImmediate(() => {
        tries += 1;
        const error = tries === 1 ? Object.assign(new Error("busy"), { code: 1 }) : null;
        (given.at(-1) as Done)(error, "", "");
      }),
    );
    await askLinuxMountConfinement();
    expect(probeLinuxMountConfinement()).toMatchObject({ ok: true });
    expect(tries).toBe(2);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it.each([
    ["was stopped after its time", { killed: true, signal: "SIGTERM", code: null }],
    ["could not be started", { code: "EAGAIN" }],
  ])("a mount program that %s says nothing about this host", async (_what, how) => {
    answers(Object.assign(new Error("no"), how));
    await askLinuxMountConfinement();
    spawnSync.mockReturnValue({ status: 0, stdout: "", stderr: "" });
    expect(probeLinuxMountConfinement()).toMatchObject({ ok: true });
    expect(spawnSync).toHaveBeenCalledTimes(1);
  });

  it("a mount program that cannot be started is no yes, also with a status on Object.prototype", async () => {
    execFile.mockImplementation(() => {
      throw new Error("EAGAIN");
    });
    Object.defineProperty(Object.prototype, "status", { value: 0, configurable: true });
    try {
      await askLinuxMountConfinement();
    } finally {
      Reflect.deleteProperty(Object.prototype, "status");
    }
    spawnSync.mockReturnValue({ status: 1, stdout: "", stderr: "not here" });
    expect(probeLinuxMountConfinement()).toMatchObject({ ok: false });
    expect(spawnSync).toHaveBeenCalled();
  });

  it("groups: the same programs with the same options and the same answer, and then no other one", async () => {
    answers(null, "0\n");
    await askLinuxGroupIsolation();
    const ahead = {
      calls: execFile.mock.calls.map((call) => call.slice(0, 3)),
      answer: probeLinuxGroupIsolation(),
    };
    expect(spawnSync).not.toHaveBeenCalled();
    setLinuxGroupIsolationProbeForTests(undefined);
    spawnSync.mockReturnValue({ status: 0, stdout: "0\n", stderr: "" });
    expect(probeLinuxGroupIsolation()).toEqual(ahead.answer);
    expect(ahead.calls).toEqual(spawnSync.mock.calls);
  });

  it("groups: a host that refuses the helper trial twice is not asked synchronously", async () => {
    host.groupHelpers = true;
    execFile.mockImplementation((...given: unknown[]) =>
      setImmediate(() => {
        const done = given.at(-1) as Done;
        if ((given[1] as string[]).includes("--help")) done(null, "--map-auto", "");
        else done(Object.assign(new Error("unshare denied"), { code: 1 }), "0", "");
      }),
    );
    await askLinuxGroupIsolation();
    expect(execFile.mock.calls.map((call) => call[1])).toEqual([
      ["--help"],
      expect.arrayContaining(["--user", "--map-auto"]),
      expect.arrayContaining(["--user", "--map-auto"]),
    ]);
    expect(probeLinuxGroupIsolation()).toMatchObject({ helpers: false });
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("caches a completed group probe that the host refused", async () => {
    answers(Object.assign(new Error("unshare denied"), { code: 1 }));
    await askLinuxGroupIsolation();
    expect(probeLinuxGroupIsolation().helpers).toBe(false);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("groups are asked about again when a program failed", async () => {
    answers(new Error("no"));
    await askLinuxGroupIsolation();
    spawnSync.mockReturnValue({ status: 1, stdout: "", stderr: "" });
    expect(probeLinuxGroupIsolation().helpers).toBe(false);
    expect(spawnSync).toHaveBeenCalled();
  });

  it("looking for sockets ahead hides nothing from the plan: one that is made afterwards is found", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-sockets-")));
    const [workspace, run] = ["shop", "run"].map((name) => path.join(root, name)) as [
      string,
      string,
    ];
    const servers: Server[] = [];
    const listen = (file: string): Promise<void> =>
      new Promise((resolve) => servers.push(createServer().listen(file, () => resolve())));
    try {
      mkdirSync(workspace);
      mkdirSync(path.join(run, "deep"), { recursive: true });
      await listen(path.join(run, "one.sock"));
      const hidden = (): readonly string[] =>
        planLinuxMountConfinement({ root: workspace, socketCensusRoots: [run] }).hidden;
      await lookForLinuxSocketsAhead(workspace, [run, path.join(root, "gone")]);
      expect(hidden()).toEqual([path.join(run, "one.sock")]);
      await listen(path.join(run, "deep", "two.sock"));
      expect([...hidden()].sort()).toEqual([
        path.join(run, "deep", "two.sock"),
        path.join(run, "one.sock"),
      ]);
    } finally {
      for (const server of servers) server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("looking for sockets ahead lets the event loop go on, however many folders there are, and keeps what a plan saw meanwhile", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-sockets-")));
    const [workspace, few, many] = ["shop", "few", "many"].map((name) => path.join(root, name)) as [
      string,
      string,
      string,
    ];
    const server = createServer();
    const hidden = (): readonly string[] =>
      planLinuxMountConfinement({ root: workspace, socketCensusRoots: [many] }).hidden;
    const turnsWhile = async (
      work: Promise<void>,
      atTurn?: () => Promise<void>,
    ): Promise<number> => {
      let turns = 0;
      let isDone = false;
      void work.then(() => (isDone = true));
      while (!isDone) {
        await new Promise((resolve) => setImmediate(resolve));
        turns += 1;
        if (turns === 2) await atTurn?.();
      }
      return turns;
    };
    try {
      for (const folder of [workspace, few, many]) mkdirSync(folder);
      for (let n = 0; n < 4_000; n += 1) mkdirSync(path.join(many, `folder-${n}`));
      const least = await turnsWhile(lookForLinuxSocketsAhead(workspace, [few]));
      const late = path.join(many, "folder-3999", "late.sock");
      const turns = await turnsWhile(lookForLinuxSocketsAhead(workspace, [many]), async () => {
        await new Promise<void>((resolve) => server.listen(late, () => resolve()));
        expect(hidden()).toEqual([late]);
      });
      expect(turns).toBeGreaterThan(least + 2);
      expect(hidden()).toEqual([late]);
    } finally {
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("an answer that is there is not replaced by a later one", async () => {
    answers(null, "6");
    const asked = askLinuxLandlock();
    spawnSync.mockReturnValue({ status: 1, stdout: "", stderr: "first" });
    expect(probeLinuxLandlock().ok).toBe(false);
    await asked;
    expect(probeLinuxLandlock().ok).toBe(false);
  });

  it("both together, and a program that cannot be started rejects nothing", async () => {
    execFile.mockImplementation(() => {
      throw new Error("EAGAIN");
    });
    await expect(prepareSandboxProbes()).resolves.toBeUndefined();
    expect(execFile).toHaveBeenCalledTimes(3);
    answers(null, "6");
    await prepareSandboxProbes();
    expect([probeLinuxLandlock().ok, probeLinuxMountConfinement().ok]).toEqual([true, true]);
  });
});
