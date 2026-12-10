// The erase route hands the bridge erase the host's launch environment, taken when the server started, and not the live
// process.env that project code can change afterwards.
import { afterEach, describe, expect, it, vi } from "vitest";
import { eraseDeploymentData } from "./routes/deployment-erase.js";
import type { StudioRouteContext } from "./routes/route.js";

const erase = vi.hoisted(() => ({ environments: [] as Array<Readonly<Record<string, string | undefined>>> }));
vi.mock("@omega/studio-adapter-bridge", async (importOriginal) => ({
  ...await importOriginal<typeof import("@omega/studio-adapter-bridge")>(),
  eraseBridgePostgres: async (input: { environment: Readonly<Record<string, string | undefined>> }) => { erase.environments.push(input.environment); return false; }
}));

afterEach(() => { vi.unstubAllEnvs(); erase.environments.length = 0; });

const launchEnvironment = { SYNTHETIC_LAUNCH_NAME: "from-launch", PATH: "/usr/bin" };
const context = {
  params: { deploymentId: "dep-a" },
  state: {
    launchEnvironment, identity: { mode: "serve", deployment: { name: "dep-a", revision: 1 } }, project: { root: "/tmp/erase-environment-root" }, dev: undefined,
    controls: { deploymentStop: { state: () => ({ stopped: { at: "x", by: "t", cancelInFlight: false } }), stop: async () => undefined } },
    devStore: { threads: { list: () => [] } }
  }
} as unknown as StudioRouteContext;

describe("the erase route's bridge environment", () => {
  it("ERASE-ENV-LAUNCH-ONLY: a host name written to process.env after the server started does not reach the bridge erase", async () => {
    vi.stubEnv("OMEGA_BRIDGE_POSTGRES_ADMIN_PATH", "/tmp/planted-admin-path");
    vi.stubEnv("HTTPS_PROXY", "http://planted.invalid:1");
    vi.stubEnv("SYNTHETIC_LATE_NAME", "late");
    await eraseDeploymentData(context);
    expect(erase.environments).toHaveLength(1);
    const seen = erase.environments[0]!;
    expect(seen["SYNTHETIC_LAUNCH_NAME"]).toBe("from-launch");
    expect(seen["OMEGA_BRIDGE_POSTGRES_ADMIN_PATH"]).toBeUndefined();
    expect(seen["HTTPS_PROXY"]).toBeUndefined();
    expect(seen["SYNTHETIC_LATE_NAME"]).toBeUndefined();
    expect(seen).not.toBe(process.env);
  });
});
