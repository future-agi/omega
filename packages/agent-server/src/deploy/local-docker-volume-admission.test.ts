// The run store's own admission row, read by a throwaway container: a bootstrap starts from it when the record fell behind,
// and a reserved boot below it (which can never commit) is recognised. The probe can only raise a floor, never lower one.
import { describe, expect, it } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { bootstrapAdmissionFloor, bootstrapCannotCommit, parseVolumeAdmission, probeVolumeAdmission } from "./local-docker.js";

const OK: DockerResult = { code: 0, stdout: "", stderr: "" };

function fakeDocker(reply: Partial<DockerResult>, volumeExists = true) {
  const calls: string[][] = [];
  const docker: DockerRunner = async (args) => {
    calls.push([...args]);
    if (args[0] === "volume" && args[1] === "inspect") return volumeExists ? { ...OK, stdout: "fixture-data\n" } : { code: 1, stdout: "", stderr: "no such volume" };
    if (args[0] === "run") return { ...OK, ...reply };
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  return { docker, calls };
}

describe("run store admission probe", () => {
  it("parses the probe's one line strictly", () => {
    expect(parseVolumeAdmission('{"generation":7,"revision":4}\n')).toEqual({ generation: 7, revision: 4 });
    expect(parseVolumeAdmission("none\n")).toBeUndefined();
    for (const bad of ["", "7", '{"generation":0,"revision":4}', '{"generation":7}', '{"generation":7.5,"revision":4}', '{"generation":7,"revision":4}\nextra', "not json"]) {
      expect(parseVolumeAdmission(bad)).toBeUndefined();
    }
  });

  it("reads the row through an isolated, read-only container of a recorded image", async () => {
    const { docker, calls } = fakeDocker({ stdout: '{"generation":7,"revision":4}\n' });
    expect(await probeVolumeAdmission(docker, "fixture:r4", "fixture-data", "fixture")).toEqual({ generation: 7, revision: 4 });
    const run = calls.find((args) => args[0] === "run")!;
    for (const flag of ["--rm", "--read-only", "--network", "none", "--cap-drop", "ALL", "no-new-privileges", "node", "fixture:r4"]) expect(run).toContain(flag);
    // The probe runs a deployment's own image: the run-store volume is mounted read-only, so it cannot modify the store.
    expect(run[run.indexOf("--volume") + 1]).toBe("fixture-data:/data:ro");
    expect(run[run.length - 1]).toBe("fixture");
  });

  it("never creates a missing volume and treats every failure as no evidence", async () => {
    const missing = fakeDocker({ stdout: '{"generation":7,"revision":4}\n' }, false);
    expect(await probeVolumeAdmission(missing.docker, "fixture:r4", "fixture-data", "fixture")).toBeUndefined();
    expect(missing.calls.some((args) => args[0] === "run")).toBe(false);
    expect(await probeVolumeAdmission(fakeDocker({ code: 1, stdout: "" }).docker, "fixture:r4", "fixture-data", "fixture")).toBeUndefined();
    expect(await probeVolumeAdmission(fakeDocker({ stdout: "garbage" }).docker, "fixture:r4", "fixture-data", "fixture")).toBeUndefined();
    expect(await probeVolumeAdmission(fakeDocker({}).docker, undefined, "fixture-data", "fixture")).toBeUndefined();
    const throwing: DockerRunner = async () => { throw new Error("spawn failed"); };
    expect(await probeVolumeAdmission(throwing, "fixture:r4", "fixture-data", "fixture")).toBeUndefined();
  });

  it("a bootstrap starts from the largest known generation and never from a lower one", () => {
    expect(bootstrapAdmissionFloor(4, 4, 7)).toBe(7);
    expect(bootstrapAdmissionFloor(4, 6, undefined)).toBe(6);
    expect(bootstrapAdmissionFloor(8, 4, 7)).toBe(8);
    expect(bootstrapAdmissionFloor(4, undefined, undefined)).toBe(4);
  });

  it("a reserved boot below another revision's row can never commit; its own row or an equal generation can", () => {
    expect(bootstrapCannotCommit({ revision: 5, expectedAdmissionGeneration: 4 }, { generation: 7, revision: 4 })).toBe(true);
    expect(bootstrapCannotCommit({ revision: 5, expectedAdmissionGeneration: 4 }, { generation: 5, revision: 5 })).toBe(false);
    expect(bootstrapCannotCommit({ revision: 5, expectedAdmissionGeneration: 7 }, { generation: 7, revision: 4 })).toBe(false);
    expect(bootstrapCannotCommit({ revision: 5, expectedAdmissionGeneration: 4 }, undefined)).toBe(false);
  });
});
