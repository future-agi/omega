import { describe, expect, it } from "vitest";

import { spawnStreamRunner } from "./command-runner.js";
import { machineExecStream } from "./machine-desktop.js";

/** A name in the environment of a streamed command must not change the host's own `docker` process. */
const RESERVED = ["DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "PATH", "HOME", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "HTTPS_PROXY", "https_proxy", "XDG_CONFIG_HOME", "SSH_AUTH_SOCK"];

describe("environment names that reach the docker CLI", () => {
  it.each(RESERVED)("F2P-ENV-RESERVED: machineExecStream refuses %s before any process starts", (name) => {
    const started: unknown[] = [];
    const stream = machineExecStream("machine-1", { streamRunner: (argv) => { started.push(argv); throw new Error("must not start"); } });
    expect(() => stream("true", [], { env: { [name]: "x" } })).toThrow(/host's own|reserved|not allowed/u);
    expect(started).toEqual([]);
  });

  it.each(RESERVED)("F2P-ENV-RESERVED: spawnStreamRunner refuses %s", (name) => {
    expect(() => spawnStreamRunner([process.execPath, "-e", "0"], { env: { [name]: "x" } })).toThrow(/host's own|reserved|not allowed/u);
  });

  it("still passes an ordinary name such as DISPLAY, as the desktop does", () => {
    const seen: unknown[] = [];
    machineExecStream("machine-1", { streamRunner: (argv, options) => { seen.push([argv, options?.env]); return {} as never; } })("true", [], { env: { DISPLAY: ":99", W5_VALUE: "v" } });
    expect(seen).toEqual([[["docker", "exec", "-i", "--env", "DISPLAY", "--env", "W5_VALUE", "machine-1", "true"], { DISPLAY: ":99", W5_VALUE: "v" }]]);
  });
});
