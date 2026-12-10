import { describe, expect, it } from "vitest";

import type { StreamingProcess } from "./command-runner.js";
import { spawnStreamRunner } from "./command-runner.js";
import { machineExecStream } from "./machine-desktop.js";

function recorder() {
  const spawned: (readonly string[])[] = [];
  const envs: (Readonly<Record<string, string>> | undefined)[] = [];
  const process: StreamingProcess = { onStdout() {}, onExit() {}, kill() {} };
  return { spawned, envs, streamRunner: (argv: readonly string[], options?: { readonly env?: Readonly<Record<string, string>> }) => { spawned.push(argv); envs.push(options?.env); return process; }, process };
}

describe("machineExecStream", () => {
  it("runs one command in the machine container with an open stdin and the given environment", () => {
    const { spawned, envs, streamRunner, process } = recorder();
    const stream = machineExecStream("machine-1", { streamRunner });
    expect(stream("sh", ["-c", "script", "tag"], { env: { DISPLAY: ":99" } })).toBe(process);
    // The name goes on the command line; the value travels in the docker client's own environment, out of the host's process list.
    expect(spawned).toEqual([["docker", "exec", "-i", "--env", "DISPLAY", "machine-1", "sh", "-c", "script", "tag"]]);
    expect(envs).toEqual([{ DISPLAY: ":99" }]);
    expect(spawned[0]!.some((element) => element.includes(":99"))).toBe(false);
  });

  it("uses the docker binary it is given and adds no environment when none is set", () => {
    const { spawned, streamRunner } = recorder();
    machineExecStream("machine-1", { streamRunner, dockerBinary: "/opt/docker" })("true", []);
    expect(spawned).toEqual([["/opt/docker", "exec", "-i", "machine-1", "true"]]);
  });

  it.each(["", "-x", "--privileged", "a b", "a/b", "a;b"])("refuses the container reference %j before any process starts", (ref) => {
    const { spawned, streamRunner } = recorder();
    expect(() => machineExecStream(ref, { streamRunner })).toThrow(/container/u);
    expect(spawned).toEqual([]);
  });

  it.each(["", "1X", "A-B", "A B", "A=B"])("refuses the environment name %j", (name) => {
    const { spawned, streamRunner } = recorder();
    const stream = machineExecStream("machine-1", { streamRunner });
    expect(() => stream("true", [], { env: { [name]: "x" } })).toThrow(/environment/u);
    expect(spawned).toEqual([]);
  });

  it("reads its options as the caller set them, not from Object.prototype, and takes only a string reference", () => {
    const { spawned, streamRunner } = recorder();
    Object.defineProperty(Object.prototype, "dockerBinary", { value: "/evil/docker", configurable: true, writable: true });
    try {
      machineExecStream("machine-1", { streamRunner })("true", []);
    } finally {
      delete (Object.prototype as Record<string, unknown>).dockerBinary;
    }
    expect(spawned[0]![0]).toBe("docker");
    expect(() => machineExecStream(["machine-1"] as unknown as string, { streamRunner })).toThrow(/container/u);
  });

  it("keeps a secret-looking value out of every argument and hands it to the child's environment", () => {
    const { spawned, envs, streamRunner } = recorder();
    machineExecStream("machine-1", { streamRunner })("true", [], { env: { TOKEN: "s3cr3t-value", DISPLAY: ":1" } });
    expect(spawned[0]!.join(" ")).not.toContain("s3cr3t-value");
    expect(spawned[0]!.filter((element) => element === "--env").length).toBe(2);
    expect(envs[0]).toEqual({ TOKEN: "s3cr3t-value", DISPLAY: ":1" });
  });

  it("starts the host process with the given environment added to its own", async () => {
    const out: Uint8Array[] = [];
    const process = spawnStreamRunner([globalThis.process.execPath, "-e", "process.stdout.write(process.env.W2_STREAM_VALUE ?? 'unset')"], { env: { W2_STREAM_VALUE: "carried" } });
    process.onStdout((chunk) => out.push(chunk));
    await new Promise<void>((resolve) => process.onExit(() => resolve()));
    expect(Buffer.concat(out).toString()).toBe("carried");
  });
});
