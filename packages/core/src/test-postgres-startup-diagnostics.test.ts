import { describe, expect, it, vi } from "vitest";
import { postgresStartupFailure } from "../test/postgres-startup-diagnostics.js";

describe("Postgres fixture startup diagnostics", () => {
  it("retains an immediate initdb stderr failure and the last readiness error", () => {
    const docker = vi.fn((args: string[]) => args[0] === "inspect"
      ? { status: 0, stdout: '{"status":"exited","exitCode":1,"oomKilled":false,"error":""}' }
      : { status: 0, stdout: "initdb started", stderr: "initdb: could not create directory: No space left on device" });
    const readiness = Object.assign(new Error("pg_isready failed"), {
      status: 1, stderr: Buffer.from("container is not running")
    });
    const diagnostic = postgresStartupFailure("owned-pg", "postgres never became ready", readiness, docker);
    expect(diagnostic).toContain("postgres never became ready");
    expect(diagnostic).toContain("last readiness failure: pg_isready failed");
    expect(diagnostic).toContain("container is not running");
    expect(diagnostic).toContain('"exitCode":1');
    expect(diagnostic).toContain("stdout: initdb started");
    expect(diagnostic).toContain("stderr: initdb: could not create directory: No space left on device");
    expect(docker.mock.calls.map(([args]) => args[0])).toEqual(["inspect", "logs"]);
    expect(docker.mock.calls.every(([args]) => args.at(-1) === "owned-pg")).toBe(true);
    expect(docker.mock.calls[0]![0].join(" ")).not.toContain(".Config");
  });

  it("keeps the original failure when diagnostic commands cannot run", () => {
    const docker = vi.fn(() => { throw new Error("Docker daemon unavailable"); });
    const result = postgresStartupFailure("owned-pg", "readiness deadline reached", undefined, docker);
    expect(result).toContain("readiness deadline reached");
    expect(result).toContain("last readiness failure: not attempted");
    expect(result).toContain("Docker daemon unavailable");
    expect(docker).toHaveBeenCalledTimes(2);
  });

  it("reports nonzero command output and a bounded capture error without treating either as readiness", () => {
    const result = postgresStartupFailure("owned-pg", "not ready", undefined,
      () => ({ status: 1, stderr: "No such container", error: new Error("capture timeout") }));
    expect(result).toContain("not ready");
    expect(result).toContain("capture timeout");
    expect(result).toContain("exit=1");
    expect(result).toContain("No such container");
  });

  it("bounds every output stream while retaining the final error and redacting connection credentials", () => {
    const result = postgresStartupFailure("owned-pg", "POSTGRES_PASSWORD=private-value", undefined,
      () => ({ status: 1, stderr: "x".repeat(30_000) + "\npostgresql://operator:private-token@localhost/db\nfinal error" }));
    expect(result.length).toBeLessThan(7_000);
    expect(result).toContain("[truncated;");
    expect(result).toContain("final error");
    expect(result).toContain("postgresql://[redacted]@localhost/db");
    expect(result).not.toContain("private-token");
    expect(result).not.toContain("private-value");
  });
});
