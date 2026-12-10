// `omega deploy env list --local-docker` reads the recorded environment of a revision. Records are written by hand;
// nothing here has a docker, and the read must not need one.
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localDockerEnv } from "./local-docker-env.js";
import * as records from "./local-record.js";

const NAME = "env-fixture", PREFIX = records.DEFAULT_RESOURCE_PREFIX, NAMES = records.localNames(PREFIX, NAME);
let root: string;
function save(current: number): void {
  const revision = (n: number, environment?: unknown) => ({ revision: n, image: NAMES.image(n), container: NAMES.container(n), createdAt: `2026-11-0${n}T00:00:00Z`,
    status: n === current ? "live" as const : "replaced" as const, bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64), ...(environment === undefined ? {} : { environment }) });
  records.writeLocalRecord(root, { schema: records.LOCAL_RECORD_SCHEMA, name: NAME, prefix: PREFIX, port: 43123, volume: NAMES.volume, studio: false, current,
    revisions: [revision(1), revision(2, { env: { GREETING: "hi", MODE: "prod" }, secrets: ["API_KEY"] }), revision(3, { env: {}, secrets: [] })] } as records.LocalDeploymentRecord);
}
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "omega-local-env-")); save(2); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

describe("localDockerEnv", () => {
  it("ENV-LOCAL-LIST reads the live revision: settings with values, secrets by name", async () => {
    expect(await localDockerEnv({ projectRoot: root, name: NAME })).toEqual({ name: NAME, revision: 2, live: true, recorded: true,
      env: { GREETING: "hi", MODE: "prod" }, secrets: ["API_KEY"] });
  });
  it("ENV-LOCAL-LIST-REVISION reads revision n, live or not, and refuses one the deployment never had", async () => {
    expect(await localDockerEnv({ projectRoot: root, name: NAME, revision: 3 })).toMatchObject({ revision: 3, live: false, recorded: true, env: {}, secrets: [] });
    await expect(localDockerEnv({ projectRoot: root, name: NAME, revision: 9 })).rejects.toThrow(/no revision 9/i);
  });
  it("ENV-LOCAL-LIST-NOT-RECORDED reports a revision from before the field, without an error", async () => {
    expect(await localDockerEnv({ projectRoot: root, name: NAME, revision: 1 })).toEqual({ name: NAME, revision: 1, live: false, recorded: false });
  });
  it.each([
    ["a non-string setting value", { env: { A: 1 }, secrets: [] }],
    ["secrets that are not a list", { env: {}, secrets: "x" }],
    ["a non-string secret name", { env: {}, secrets: [1] }],
    ["settings that are a list", { env: ["A"], secrets: [] }],
    ["a missing secrets field", { env: {} }]
  ])("ENV-LOCAL-LIST-NOT-RECORDED refuses %s rather than printing it", async (_label, environment) => {
    const file = path.join(root, ".omega", "deploy", "local", NAME, "deployment.json");
    const record = JSON.parse(readFileSync(file, "utf8"));
    record.revisions[1].environment = environment;
    records.writeLocalRecord(root, record);
    await expect(localDockerEnv({ projectRoot: root, name: NAME })).rejects.toThrow(/environment/i);
  });
  it("ENV-LOCAL-RECORDS-NAMES-NOT-SECRET-VALUES never records the deployment's own variables, and keeps secrets as names", () => {
    expect(records.recordedEnvironment({ B: "2", A: "1", OMEGA_SERVE_TOKEN: "t", OMEGA_REVISION_CONTROL_DIGEST: "d" },
      { Z: "zz-secret", OMEGA_SERVE_TOKEN: "t", OMEGA_REVISION_CONTROL_DIGEST: "d", Y: "yy-secret" }))
      .toEqual({ env: { A: "1", B: "2" }, secrets: ["Y", "Z"] });
    expect(records.recordedEnvironment(undefined, ["K", "OMEGA_REVISION_CONTROL_DIGEST"])).toEqual({ env: {}, secrets: ["K"] });
  });
  it("ENV-LOCAL-LIST-NO-DOCKER answers from the record alone: no docker module, and no docker on the PATH", async () => {
    vi.stubEnv("PATH", "");
    expect(await localDockerEnv({ projectRoot: root, name: NAME })).toMatchObject({ recorded: true });
    const source = readFileSync(new URL("./local-docker-env.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/docker-runner|spawnDocker|dockerOk|inspect|child_process/);
  });
  it("answers undefined when there is no deployment", async () => {
    expect(await localDockerEnv({ projectRoot: root, name: "nothing-here" })).toBeUndefined();
  });
});
