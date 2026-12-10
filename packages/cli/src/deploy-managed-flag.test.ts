// `omega deploy --local-docker --managed`: a named, default-off opt-in to the managed revision deployer (candidate
// readiness and acknowledged activation; a different-port redeploy keeps the old revision serving until then).
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const record = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock("@omega/agent-server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@omega/agent-server")>()),
  readLocalRecord: vi.fn(() => record.value)
}));
const { DEPLOY_FLAGS, deployHelp, localDockerOptions, parseDeployArgs } = await import("./deploy-command.js");
const { readLocalRecord } = await import("@omega/agent-server");

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const resolved = { projectPath: FIXTURE, name: "serve-fixture", secrets: {}, log: () => undefined };
afterEach(() => { record.value = undefined; });

describe("omega deploy --managed", () => {
  it("--managed asks the local deployer for a managed revision at the record's committed admission generation", () => {
    expect(parseDeployArgs(["--local-docker", "--managed"])).toMatchObject({ target: "local-docker", managed: true });
    // A first managed deploy: no record yet.
    expect(localDockerOptions(parseDeployArgs(["--local-docker", "--managed"]), resolved).managedRevision).toEqual({ frontCutover: true, expectedAdmissionGeneration: 0 });
    expect(vi.mocked(readLocalRecord)).toHaveBeenLastCalledWith(FIXTURE, "serve-fixture");
    // A managed deployment redeploys to another port at its committed generation.
    record.value = { port: 43123, revisions: [{ revision: 1 }], managed: { receipt: { committedAdmissionGeneration: 3 } } };
    expect(localDockerOptions(parseDeployArgs(["--local-docker", "--managed", "--port", "43124"]), resolved).managedRevision)
      .toEqual({ frontCutover: true, expectedAdmissionGeneration: 3 });
    // A record with no revisions yet starts at 0.
    record.value = { revisions: [] };
    expect(localDockerOptions(parseDeployArgs(["--local-docker", "--managed"]), resolved).managedRevision).toEqual({ frontCutover: true, expectedAdmissionGeneration: 0 });
    expect(deployHelp()).toContain("--managed");
    expect(DEPLOY_FLAGS.find((flag) => flag.names[0] === "--managed")?.value).toBeUndefined();
  });

  it("with --unmanaged, the local deployer is not asked for a managed revision", () => {
    record.value = { managed: { receipt: { committedAdmissionGeneration: 3 } } };
    expect(Object.hasOwn(localDockerOptions(parseDeployArgs(["--local-docker", "--unmanaged"]), resolved), "managedRevision")).toBe(false);
  });

  it("--managed adopts a never-managed deployment at generation 0, and refuses a record whose generation is invalid, before docker runs", () => {
    // Deployed without --managed, or torn down with --keep-data and never managed: its volume holds no admission row, so it starts at 0.
    record.value = { port: 43123, revisions: [{ revision: 1 }] };
    expect(localDockerOptions(parseDeployArgs(["--local-docker", "--managed", "--port", "43124"]), resolved).managedRevision).toEqual({ frontCutover: true, expectedAdmissionGeneration: 0 });
    record.value = { port: 43123, revisions: [{ revision: 1 }], managed: { receipt: {} } };
    expect(() => localDockerOptions(parseDeployArgs(["--local-docker", "--managed", "--port", "43124"]), resolved))
      .toThrow("Invalid admission generation in the local deployment record");
  });

  it("--managed uses the record's kept admission generation after a plain deploy or a keep-data teardown", () => {
    const managedOptions = () => localDockerOptions(parseDeployArgs(["--local-docker", "--managed", "--port", "43124"]), resolved).managedRevision;
    record.value = { port: 43123, revisions: [{ revision: 1, status: "live" }], admission: { generation: 5 } };
    expect(managedOptions()).toEqual({ frontCutover: true, expectedAdmissionGeneration: 5 });
    record.value = { port: 43123, revisions: [{ revision: 1, status: "live" }], admission: { generation: -1 } };
    expect(managedOptions).toThrow("Invalid admission generation in the local deployment record");
  });

  it("--managed reads a recoverable record: a pending bootstrap's generation, or failed-only revisions as a fresh start", () => {
    const managedOptions = () => localDockerOptions(parseDeployArgs(["--local-docker", "--managed", "--port", "43124"]), resolved).managedRevision;
    // A first managed deploy interrupted after its reservation: the new revision is recorded failed and nothing is current.
    record.value = { port: 43123, current: null, revisions: [{ revision: 1, status: "failed" }], pendingBootstrap: { expectedAdmissionGeneration: 2, revision: 1, controlPort: 1 } };
    expect(managedOptions()).toEqual({ frontCutover: true, expectedAdmissionGeneration: 2 });
    record.value = { port: 43123, revisions: [{ revision: 1, status: "failed" }, { revision: 2, status: "failed" }] };
    expect(managedOptions()).toEqual({ frontCutover: true, expectedAdmissionGeneration: 0 });
    // Never managed (live, or replaced after a failed attempt): adopted at 0, as the volume holds no admission row.
    record.value = { port: 43123, revisions: [{ revision: 1, status: "live" }] };
    expect(managedOptions()).toEqual({ frontCutover: true, expectedAdmissionGeneration: 0 });
    record.value = { port: 43123, revisions: [{ revision: 1, status: "failed" }, { revision: 2, status: "replaced" }] };
    expect(managedOptions()).toEqual({ frontCutover: true, expectedAdmissionGeneration: 0 });
    // A cutover left pending without a managed record is not adoptable: recovery owns it.
    record.value = { port: 43123, revisions: [{ revision: 1, status: "live" }], pendingCutover: { candidatePort: 43124 } };
    expect(managedOptions).toThrow("--managed starts a new deployment or redeploys a managed one");
  });

  it("--managed on a stopped deployment without a managed record says to resume it first, and a non-array revisions is invalid", () => {
    const managedOptions = () => localDockerOptions(parseDeployArgs(["--local-docker", "--managed", "--port", "43124"]), resolved).managedRevision;
    record.value = { port: 43123, revisions: [{ revision: 1, status: "live" }], stopped: { at: "2026-01-01T00:00:00Z" } };
    expect(managedOptions).toThrow("resume it first");
    record.value = { port: 43123, revisions: "none" };
    expect(managedOptions).toThrow("Invalid revisions in the local deployment record");
  });

  it("a same-port managed redeploy asks the deployer for a front cutover at the committed generation, also under --watch", () => {
    record.value = { port: 43123, revisions: [{ revision: 1 }], managed: { receipt: { committedAdmissionGeneration: 3 } } };
    for (const args of [["--local-docker", "--managed"], ["--local-docker", "--managed", "--port", "43123"]]) {
      const options = localDockerOptions(parseDeployArgs(args), resolved).managedRevision;
      expect(options).toEqual({ frontCutover: true, expectedAdmissionGeneration: 3 });
    }
    expect(localDockerOptions(parseDeployArgs(["--local-docker", "--watch", "--managed"]), resolved).managedRevision).toEqual({ frontCutover: true, expectedAdmissionGeneration: 3 });
  });

  it("--managed is refused outside omega deploy --local-docker", () => {
    expect(() => parseDeployArgs(["--control-plane", "https://cp.example", "--token-file", "t", "--managed"])).toThrow("--managed is for omega deploy --local-docker");
    expect(() => parseDeployArgs(["teardown", "--local-docker", "--managed"])).toThrow("--managed is for omega deploy --local-docker");
    expect(() => parseDeployArgs(["--local-docker", "--name", "app", "--image-uri", `acme/app@sha256:${"a".repeat(64)}`, "--managed"]))
      .toThrow("--image-uri cannot use build options");
  });
});
