import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createHostRequirementProbe, NETWORK_PROBE_HOST } from "./host-requirements.js";

describe("createHostRequirementProbe", () => {
  it("asks each seam once and caches the answer", async () => {
    let docker = 0;
    let network = 0;
    const probe = createHostRequirementProbe({
      env: {},
      dockerAvailable: () => (docker += 1) > 0,
      networkAvailable: async () => (network += 1) > 0,
    });
    expect(
      await Promise.all([probe("docker"), probe("docker"), probe("network"), probe("network")]),
    ).toEqual([true, true, true, true]);
    expect(docker).toBe(1);
    expect(network).toBe(1);
  });

  it("OMEGA_OFFLINE=1 means no network without probing; a throwing or false probe also means no network", async () => {
    let asked = 0;
    const offline = createHostRequirementProbe({
      env: { OMEGA_OFFLINE: "1" },
      networkAvailable: async () => {
        asked += 1;
        return true;
      },
    });
    expect(await offline("network")).toBe(false);
    expect(asked).toBe(0);
    expect(
      await createHostRequirementProbe({
        env: {},
        networkAvailable: async () => {
          throw new Error("dns");
        },
      })("network"),
    ).toBe(false);
    expect(
      await createHostRequirementProbe({ env: {}, networkAvailable: async () => false })("network"),
    ).toBe(false);
  });

  it("a dataset requirement holds only when its path exists, or its own readiness check says so", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-hostreq-"));
    try {
      const file = join(dir, "data.jsonl");
      await writeFile(file, "{}\n");
      expect(await createHostRequirementProbe({ datasetPath: file })("dataset")).toBe(true);
      expect(
        await createHostRequirementProbe({ datasetPath: join(dir, "missing") })("dataset"),
      ).toBe(false);
      expect(await createHostRequirementProbe({})("dataset")).toBe(false);
      expect(
        await createHostRequirementProbe({ datasetAvailable: async () => true })("dataset"),
      ).toBe(true);
      expect(
        await createHostRequirementProbe({
          datasetAvailable: async () => {
            throw new Error("no");
          },
        })("dataset"),
      ).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a model-grader requirement is not probed", async () => {
    expect(await createHostRequirementProbe({})("model-grader")).toBe(true);
  });

  it("the default docker probe runs the real `docker info`: false when the CLI cannot reach a daemon, true when it can", async () => {
    const previous = process.env["DOCKER_HOST"];
    try {
      process.env["DOCKER_HOST"] = "unix:///nonexistent/omega-el-l04.sock";
      expect(await createHostRequirementProbe({})("docker")).toBe(false);
    } finally {
      if (previous === undefined) delete process.env["DOCKER_HOST"];
      else process.env["DOCKER_HOST"] = previous;
    }
    if (process.env["OMEGA_SANDBOX_DOCKER_LIVE"] === "1")
      expect(await createHostRequirementProbe({})("docker")).toBe(true);
  }, 30_000);

  it("the default network probe resolves the probe host over real DNS, unless the run is offline", async () => {
    expect(NETWORK_PROBE_HOST).toBe("example.com");
    expect(await createHostRequirementProbe({ env: { OMEGA_OFFLINE: "1" } })("network")).toBe(
      false,
    );
    if (process.env["OMEGA_TEST_ONLINE"] === "1")
      expect(await createHostRequirementProbe({ env: {} })("network")).toBe(true);
  });
});
