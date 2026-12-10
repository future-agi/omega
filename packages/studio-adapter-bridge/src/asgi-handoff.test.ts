// Layout H for ASGI children: startAsgiApplication forwards the host configuration (and a child owner) to the bridge process start, so an app
// takes the same hand-off as a bridge child: setpriv run as the child (uid and gid in the spawn options), data-directory preparation first.
// Seams only: no uvicorn and no root needed.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

type Call = { options: Record<string, unknown> };
const seen: Call[] = [];
const recorded: { calls: string[]; spawns: Array<{ program: string; args: string[]; options: Record<string, unknown> }> } = { calls: [], spawns: [] };
const SENTINEL = new Error("sentinel-spawn");
vi.mock("./process.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./process.js")>();
  return {
    ...original,
    startBridgeProcess: (options: Record<string, unknown>) => {
      seen.push({ options });
      return original.startBridgeProcessWithSeams(options as never, {
        readStatus: () => "NoNewPrivs:\t1\nCapBnd:\t00000000000000eb\n",
        access: () => { recorded.calls.push("access"); },
        prepareChildDataDirs: () => { recorded.calls.push("prep"); },
        spawn: ((program: string, args: string[], spawnOptions: Record<string, unknown>) => { recorded.calls.push("spawn"); recorded.spawns.push({ program, args, options: spawnOptions }); throw SENTINEL; }) as never
      });
    }
  };
});
import { startAsgiApplication } from "./asgi.js";

const roots: string[] = [];
afterEach(() => { seen.length = 0; recorded.calls.length = 0; recorded.spawns.length = 0; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function options(extra: Record<string, unknown>) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "asgi-handoff-")));
  roots.push(root);
  return { root, app: "app:app", environment: {}, dataDir: path.join(root, ".omega", "asgi", "0"), ...extra } as Parameters<typeof startAsgiApplication>[0];
}

describe("ASGI-HANDOFF: an ASGI child takes the Layout H hand-off", () => {
  it("ASGI-HANDOFF-FORWARDS-HOST-CONFIGURATION: the host configuration and child owner reach the bridge process start", async () => {
    const hostConfiguration = { OMEGA_BRIDGE_CHILD_UID: "2001", OMEGA_BRIDGE_CHILD_GID: "2002" };
    await expect(startAsgiApplication(options({ hostConfiguration, childOwner: { uid: 2001, gid: 2002 } }))).rejects.toBe(SENTINEL);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.options.hostConfiguration).toEqual(hostConfiguration);
    expect(seen[0]!.options.childOwner).toEqual({ uid: 2001, gid: 2002 });
    // The host configuration is not the app's environment.
    expect(seen[0]!.options.environment).not.toHaveProperty("OMEGA_BRIDGE_CHILD_UID");
  });

  it("ASGI-HANDOFF-SPAWNS-THROUGH-SETPRIV-WITH-IDS: with only the host configuration, preparation runs after the setpriv check and the spawn is setpriv with the child's uid and gid", async () => {
    const hostConfiguration = { OMEGA_BRIDGE_CHILD_UID: "2001", OMEGA_BRIDGE_CHILD_GID: "2002" };
    await expect(startAsgiApplication(options({ hostConfiguration }))).rejects.toBe(SENTINEL);
    expect(recorded.calls).toEqual(["access", "prep", "spawn"]);
    expect(recorded.spawns[0]!.program).toBe("/usr/bin/setpriv");
    expect(recorded.spawns[0]!.args.slice(0, 4)).toEqual(["--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--"]);
    expect(recorded.spawns[0]!.options).toMatchObject({ uid: 2001, gid: 2002 });
  });

  it("ASGI-HANDOFF-INHERITED-OPTIONS-IGNORED: an inherited hostConfiguration or childOwner is not read", async () => {
    const inherited = Object.create({ hostConfiguration: { OMEGA_BRIDGE_CHILD_UID: "2001", OMEGA_BRIDGE_CHILD_GID: "2002" }, childOwner: { uid: 2001, gid: 2002 } }) as Record<string, unknown>;
    Object.assign(inherited, options({}));
    await expect(startAsgiApplication(inherited as never)).rejects.toBe(SENTINEL);
    expect(recorded.calls).toEqual(["spawn"]);
    expect(recorded.spawns[0]!.program).not.toBe("/usr/bin/setpriv");
  });
});
