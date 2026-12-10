// The record keeps the volume's admission generation outside `managed`, so a plain deploy or a keep-data teardown
// does not lose it. The booting runtime still checks the value against the volume, so a wrong record fails closed.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readLocalRecord, recordDirectory, retireManagedBoots, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";

const NAME = "admission-fixture";
const RUNTIME = { deploymentId: NAME, revision: 1, runtimeId: "old-runtime", incarnation: "old-boot" };
const MANAGED = { containerId: "a".repeat(64), controlUrl: "http://127.0.0.1:19001",
  receipt: { phase: "active" as const, operationId: "bootstrap", runtime: RUNTIME, committedAdmissionGeneration: 7 } };
const SCRATCH = fileURLToPath(new globalThis.URL("../../.omega", import.meta.url));
type Fields = LocalDeploymentRecord & { managed?: unknown; admission?: { generation: number } };
let root: string;
const read = () => readLocalRecord(root, NAME)! as Fields;
const base = (): LocalDeploymentRecord => ({
  schema: "omega-local-deployment/1", name: NAME, prefix: "fixture", port: 18080, volume: "fixture-data", studio: true, current: 1,
  revisions: [{ revision: 1, image: "fixture:r1", container: "fixture-r1", createdAt: "2026-01-01T00:00:00Z", status: "live", bundleSha256: "a", contentSha256: "b" }]
} as LocalDeploymentRecord);
const withoutManaged = (): Fields => { const copy = { ...read() }; delete copy.managed; return copy; };

beforeEach(async () => {
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "admission-"));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("record admission generation", () => {
  it("a managed write records the committed generation, and a later write that omits it carries it over", () => {
    writeLocalRecord(root, { ...base(), managed: MANAGED } as LocalDeploymentRecord, 0);
    expect(read().admission).toEqual({ generation: 7 });
    writeLocalRecord(root, withoutManaged(), 1);
    expect(read()).not.toHaveProperty("managed");
    expect(read().admission).toEqual({ generation: 7 });
  });

  it("retireManagedBoots keeps admission and drops managed", () => {
    writeLocalRecord(root, { ...base(), managed: MANAGED } as LocalDeploymentRecord, 0);
    retireManagedBoots(root, NAME, 1);
    expect(read()).not.toHaveProperty("managed");
    expect(read().admission).toEqual({ generation: 7 });
  });

  it("a lower or invalid admission generation never lowers the kept one", () => {
    writeLocalRecord(root, { ...base(), managed: MANAGED } as LocalDeploymentRecord, 0);
    // A caller writing back a copy of an older read carries a lower value: the kept one wins.
    writeLocalRecord(root, { ...withoutManaged(), admission: { generation: 3 } }, 1);
    expect(read().admission).toEqual({ generation: 7 });
    expect(() => writeLocalRecord(root, { ...withoutManaged(), admission: { generation: -1 } }, 2)).toThrow(/admission generation/i);
    expect(read().admission).toEqual({ generation: 7 });
    writeLocalRecord(root, { ...withoutManaged(), admission: { generation: 9 } }, 2);
    expect(read().admission).toEqual({ generation: 9 });
  });

  it("a legacy record without admission still has none after keep-data teardown", async () => {
    const directory = recordDirectory(root, NAME);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "deployment.json"), JSON.stringify({ ...base(), managed: MANAGED, generation: 1 }));
    retireManagedBoots(root, NAME, 1);
    expect(read()).not.toHaveProperty("managed");
    expect(read()).not.toHaveProperty("admission");
  });
});
