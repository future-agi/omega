import { beforeEach, describe, expect, it, vi } from "vitest";

const spawnSync = vi.fn();
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: (...args: unknown[]) => spawnSync(...args),
}));

const { probeLinuxLandlock, resetLinuxLandlockProbeForTests } = await import(
  "./sandbox-linux-landlock.js"
);

beforeEach(() => {
  spawnSync.mockReset();
  resetLinuxLandlockProbeForTests();
});

describe("probeLinuxLandlock", () => {
  it.skipIf(process.platform !== "linux")(
    "runs python3 isolated (-I -S) from / so a ctypes.py in the caller's working directory never loads",
    () => {
      spawnSync.mockReturnValue({ status: 0, stdout: "6", stderr: "" });
      const probe = probeLinuxLandlock(() => true);
      expect(probe).toEqual({ ok: true, abi: 6, pythonPath: "/usr/bin/python3" });
      expect(spawnSync).toHaveBeenCalledTimes(1);
      const [command, args, options] = spawnSync.mock.calls[0] as [
        string,
        string[],
        { cwd?: string; env?: NodeJS.ProcessEnv },
      ];
      expect(command).toBe("/usr/bin/python3");
      expect(args.slice(0, 3)).toEqual(["-I", "-S", "-c"]);
      expect(options.cwd).toBe("/");
      expect(options.env).toEqual({ PATH: "/usr/bin:/bin" });
    },
  );

  it.skipIf(process.platform !== "linux")(
    "names a Python without ctypes in one line, not with a traceback",
    async () => {
      const { spawnSync: run } =
        await vi.importActual<typeof import("node:child_process")>("node:child_process");
      spawnSync.mockImplementation((command: string, args: string[], options: object) =>
        run(
          command,
          [...args.slice(0, 3), `import sys; sys.modules["ctypes"] = None\n${args[3]}`],
          { ...options, encoding: "utf8" },
        ),
      );
      const probe = probeLinuxLandlock(() => true);
      expect(probe).toEqual({
        ok: false,
        reason:
          "Linux Landlock LSM probe failed (/usr/bin/python3 has no ctypes module: install the full python3 package, python3-minimal is not enough)",
      });
    },
  );
});
