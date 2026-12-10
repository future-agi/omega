// Layout H: a custom ASGI mount passes the host configuration (the child uid and gid) to the app start, so the app takes the hand-off.
// The app start is replaced by a recorder here: no uvicorn.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const started: Array<Record<string, unknown>> = [];
vi.mock("@omega/studio-adapter-bridge", async (importOriginal) => {
  const original = await importOriginal<typeof import("@omega/studio-adapter-bridge")>();
  return {
    ...original,
    startAsgiApplication: async (options: Record<string, unknown>) => {
      started.push(options);
      return { fetch: async () => new Response("x"), close: async () => undefined, lastLine: () => "" };
    }
  };
});
import { createCustomMount } from "./custom.js";

const dirs: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); started.length = 0; await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("ASGI-MOUNT-HOST-CONFIGURATION", () => {
  it("ASGI-MOUNT-PASSES-HOST-CONFIGURATION: the mount's app start carries bridgeHostConfiguration of the host environment, and only those names", async () => {
    vi.stubEnv("OMEGA_BRIDGE_CHILD_UID", "2001");
    vi.stubEnv("OMEGA_BRIDGE_CHILD_GID", "2002");
    vi.stubEnv("OMEGA_UNRELATED_SECRET", "x");
    const root = await mkdtemp(path.join(tmpdir(), "custom-asgi-hostconfig-"));
    dirs.push(root);
    await writeFile(path.join(root, "app.py"), "app = None\n");
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], http: { mounts: [{ prefix: "/python/", asgi: "app:app", authorize: { method: "GET", path: "/studio/v1/info" } }] } }));
    const mount = await createCustomMount(root);
    try {
      expect(started).toHaveLength(1);
      expect(started[0]!.hostConfiguration).toEqual({ OMEGA_BRIDGE_CHILD_UID: "2001", OMEGA_BRIDGE_CHILD_GID: "2002" });
    } finally { await mount.close(); }
  });
});
