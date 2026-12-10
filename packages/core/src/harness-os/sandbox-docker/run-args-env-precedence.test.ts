import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildScrubbedEnv } from "../sandbox/exec.js";
import { buildCliEnv, projectEnvArgs } from "./run-args.js";

describe("W4-A05-4 container environment precedence", () => {
  beforeEach(() => {
    vi.stubEnv("OMEGA_REPRO_MODE", "host");
    vi.stubEnv("OMEGA_REPRO_PASSTHROUGH", "forwarded");
    vi.stubEnv("OMEGA_REPRO_UNSET", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["explicit", "", "value=with spaces"])(
    "keeps explicit value %j over host passthrough, matching local execution",
    (explicit) => {
      const input = {
        env: { OMEGA_REPRO_MODE: explicit },
        envPassthrough: ["OMEGA_REPRO_MODE", "OMEGA_REPRO_PASSTHROUGH"]
      };
      const localEnv = buildScrubbedEnv(input.env, input.envPassthrough);
      const projected = projectEnvArgs(input);

      expect(localEnv.OMEGA_REPRO_MODE).toBe(explicit);
      expect(localEnv.OMEGA_REPRO_PASSTHROUGH).toBe("forwarded");
      // A later bare --env OMEGA_REPRO_MODE would replace the explicit value with the host value.
      expect(projected.args).toEqual([
        "--env", `OMEGA_REPRO_MODE=${explicit}`,
        "--env", "OMEGA_REPRO_PASSTHROUGH"
      ]);
      expect(projected.cliEnvKeys).toEqual(["OMEGA_REPRO_PASSTHROUGH"]);
      const cliEnv = buildCliEnv(projected.cliEnvKeys);
      expect(Object.hasOwn(cliEnv, "OMEGA_REPRO_MODE")).toBe(false);
      expect(cliEnv.OMEGA_REPRO_PASSTHROUGH).toBe(localEnv.OMEGA_REPRO_PASSTHROUGH);
    }
  );

  it("excludes every overlapping passthrough occurrence without changing other duplicates", () => {
    expect(projectEnvArgs({
      env: { OMEGA_REPRO_MODE: "explicit" },
      envPassthrough: [
        "OMEGA_REPRO_MODE", "OMEGA_REPRO_PASSTHROUGH",
        "OMEGA_REPRO_MODE", "OMEGA_REPRO_PASSTHROUGH"
      ]
    })).toEqual({
      args: [
        "--env", "OMEGA_REPRO_MODE=explicit",
        "--env", "OMEGA_REPRO_PASSTHROUGH",
        "--env", "OMEGA_REPRO_PASSTHROUGH"
      ],
      cliEnvKeys: ["OMEGA_REPRO_PASSTHROUGH", "OMEGA_REPRO_PASSTHROUGH"]
    });
  });

  it("preserves distinct-key ordering and skips unset host variables", () => {
    expect(projectEnvArgs({
      env: { OMEGA_REPRO_MODE: "explicit" },
      envPassthrough: ["OMEGA_REPRO_PASSTHROUGH", "OMEGA_REPRO_UNSET"]
    })).toEqual({
      args: ["--env", "OMEGA_REPRO_MODE=explicit", "--env", "OMEGA_REPRO_PASSTHROUGH"],
      cliEnvKeys: ["OMEGA_REPRO_PASSTHROUGH"]
    });
  });

  it("still forwards host values when the explicit map is absent or empty", () => {
    const envPassthrough = ["OMEGA_REPRO_MODE", "OMEGA_REPRO_UNSET"];
    const expected = { args: ["--env", "OMEGA_REPRO_MODE"], cliEnvKeys: ["OMEGA_REPRO_MODE"] };
    expect(projectEnvArgs({ envPassthrough })).toEqual(expected);
    expect(projectEnvArgs({ env: {}, envPassthrough })).toEqual(expected);
    expect(buildCliEnv(expected.cliEnvKeys).OMEGA_REPRO_MODE).toBe("host");
  });

  it("does not mistake an inherited explicit-map entry for an override", () => {
    const env = Object.assign(
      Object.create({ OMEGA_REPRO_MODE: "inherited" }) as Record<string, string>,
      { OMEGA_REPRO_EXPLICIT: "own" }
    );
    expect(projectEnvArgs({ env, envPassthrough: ["OMEGA_REPRO_MODE"] })).toEqual({
      args: ["--env", "OMEGA_REPRO_EXPLICIT=own", "--env", "OMEGA_REPRO_MODE"],
      cliEnvKeys: ["OMEGA_REPRO_MODE"]
    });
  });

  it("still forwards a non-overlapping empty host value", () => {
    vi.stubEnv("OMEGA_REPRO_PASSTHROUGH", "");
    const projected = projectEnvArgs({ envPassthrough: ["OMEGA_REPRO_PASSTHROUGH"] });
    expect(projected).toEqual({
      args: ["--env", "OMEGA_REPRO_PASSTHROUGH"],
      cliEnvKeys: ["OMEGA_REPRO_PASSTHROUGH"]
    });
    expect(buildCliEnv(projected.cliEnvKeys).OMEGA_REPRO_PASSTHROUGH).toBe("");
  });
});
