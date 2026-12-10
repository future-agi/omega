// GRAPH-ENV-OPERATOR-ALLOWLIST: a project child's environment (a graph's agent process, and the auth worker built the same way)
// takes the server's value of a name the project declares only where the operator allows it. OMEGA_BRIDGE_ENV_PASSTHROUGH lists
// the names; with per-deployment child identities its default is empty; without them and without it, a declared name takes the
// server's value as before. Looked up at call time, so the tests-only commit fails by assertion, not at collection.
import { describe, expect, it } from "vitest";
import * as bridge from "./index.js";

type Passthrough = (environment: Readonly<Record<string, string | undefined>>, layoutH: boolean) => ReadonlySet<string> | undefined;
type Build = (input: {
  readonly base: Readonly<Record<string, string | undefined>>; readonly declared: readonly string[]; readonly project: Readonly<Record<string, string>>;
  readonly server: Readonly<Record<string, string | undefined>>; readonly passthrough: ReadonlySet<string> | undefined; readonly refused?: (name: string) => boolean;
}) => { readonly env: Record<string, string>; readonly dropped: number };
function exported<T>(name: string): T {
  const fn = Object.hasOwn(bridge, name) ? (bridge as Record<string, unknown>)[name] : undefined;
  expect(fn, `${name} export`).toBeTypeOf("function");
  return fn as T;
}
const SERVER = { PATH: "/usr/bin", HOME: "/home/alice", ALLOWED: "server-allowed", NOT_ALLOWED: "server-not-allowed", UNDECLARED: "server-undeclared", BOTH: "server-both" };

describe("GRAPH-ENV-OPERATOR-ALLOWLIST: a graph child's declared names and the operator allowlist", () => {
  it("GRAPH-ENV-OPERATOR-ALLOWLIST: OMEGA_BRIDGE_ENV_PASSTHROUGH lists the names; empty by default with child identities, no limit without them", () => {
    const passthrough = exported<Passthrough>("bridgeEnvPassthrough");
    expect([...passthrough({ OMEGA_BRIDGE_ENV_PASSTHROUGH: " ALLOWED, BOTH ,,not a name" }, false)!].sort()).toEqual(["ALLOWED", "BOTH"]);
    expect([...passthrough({}, true)!]).toEqual([]);
    expect(passthrough({}, false)).toBeUndefined();
    expect([...passthrough({ OMEGA_BRIDGE_ENV_PASSTHROUGH: "" }, false)!]).toEqual([]);
  });

  it("GRAPH-ENV-OPERATOR-ALLOWLIST: a declared name on the allowlist takes the server's value", () => {
    const { env } = exported<Build>("projectChildEnvironment")({ base: SERVER, declared: ["ALLOWED", "BOTH"], project: { BOTH: "project-both" }, server: SERVER, passthrough: new Set(["ALLOWED", "BOTH"]) });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/alice", ALLOWED: "server-allowed", BOTH: "server-both" });
  });

  it("GRAPH-ENV-DECLARED-NOT-ALLOWLISTED: a declared name off the allowlist gets only the project's own value, else nothing; undeclared names do not pass", () => {
    const built = exported<Build>("projectChildEnvironment")({ base: SERVER, declared: ["NOT_ALLOWED", "BOTH"], project: { BOTH: "project-both" }, server: SERVER, passthrough: new Set(["ALLOWED", "UNDECLARED"]) });
    expect(built.env).toEqual({ PATH: "/usr/bin", HOME: "/home/alice", BOTH: "project-both" });
    expect(built.dropped).toBe(1);
  });

  it("GRAPH-ENV-NO-LIMIT: without an operator limit a declared name takes the server's value first, as before", () => {
    const { env } = exported<Build>("projectChildEnvironment")({ base: SERVER, declared: ["NOT_ALLOWED", "BOTH", "PROJECT_ONLY"], project: { BOTH: "project-both", PROJECT_ONLY: "p" }, server: SERVER, passthrough: undefined });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/alice", NOT_ALLOWED: "server-not-allowed", BOTH: "server-both", PROJECT_ONLY: "p" });
  });

  it("GRAPH-ENV-REFUSED: a refused name is left out and counted, whatever the allowlist says; the base names stay the host's", () => {
    const built = exported<Build>("projectChildEnvironment")({ base: SERVER, declared: ["PATH", "HTTPS_PROXY"], project: { PATH: "/evil" }, server: { ...SERVER, HTTPS_PROXY: "http://evil" },
      passthrough: new Set(["PATH", "HTTPS_PROXY"]), refused: (name) => name === "PATH" || name === "HTTPS_PROXY" });
    expect(built.env).toEqual({ PATH: "/usr/bin", HOME: "/home/alice" });
    expect(built.dropped).toBe(2);
  });
});
